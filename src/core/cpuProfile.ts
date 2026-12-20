/**
 * On-demand CPU profile of the live bot, for the superuser Tracking Pauses page: samples what the
 * process is doing for a few seconds (V8's sampling profiler, about 1 sample per ms) and sums it up
 * by function, by file and by area (a plugin, discord.js, the database, garbage collection...).
 *
 * The raw profile is also saved to data/profiles/ so it can be opened in Chrome DevTools
 * (Performance panel, "Load profile"). One recording at a time; the overhead while recording is
 * small and nothing runs otherwise.
 */
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Session } from "node:inspector/promises";
import { getLogger } from "./logger.js";

const log = getLogger("core");

type CallFrame = { functionName: string; url: string; lineNumber: number; columnNumber: number };
type ProfileNode = { id: number; callFrame: CallFrame; children?: number[] };
type Profile = { nodes: ProfileNode[]; startTime: number; endTime: number; samples?: number[]; timeDeltas?: number[] };

export type CpuProfileRow = { name: string; where: string; selfMs: number; selfPct: number; totalMs: number; totalPct: number };
export type CpuProfileSummary = {
  recordedAt: string;
  seconds: number;
  /** Time the process was busy (not idle), as a share of the recording. */
  busyPct: number;
  gcPct: number;
  areas: Array<{ area: string; selfMs: number; pct: number }>;
  functions: CpuProfileRow[];
  file: string | null;
};

export type CpuProfileState =
  | { state: "idle"; last: CpuProfileSummary | null }
  | { state: "recording"; startedAt: string; seconds: number; last: CpuProfileSummary | null };

let recording: { startedAt: number; seconds: number } | null = null;
let last: CpuProfileSummary | null = null;

export function cpuProfileState(): CpuProfileState {
  return recording
    ? { state: "recording", startedAt: new Date(recording.startedAt).toISOString(), seconds: recording.seconds, last }
    : { state: "idle", last };
}

const SPECIAL = new Set(["(root)", "(program)", "(idle)", "(garbage collector)"]);

/** A short, readable place for a frame: "plugins/stats/functions/voice.ts:120", "discord.js", "node:internal". */
function frameWhere(frame: CallFrame): string {
  const url = frame.url.replace(/\\/g, "/");
  if (!url) return "";
  const nm = url.lastIndexOf("/node_modules/");
  if (nm >= 0) {
    const rest = url.slice(nm + "/node_modules/".length).split("/");
    return rest[0]!.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]!;
  }
  if (url.startsWith("node:")) return url;
  const src = url.search(/\/(src|dist)\//);
  if (src >= 0) return `${url.slice(src + 5).replace(/\.js$/, ".ts")}:${frame.lineNumber + 1}`;
  return url.split("/").slice(-2).join("/");
}

/** The area a frame belongs to: "plugin: stats", "discord.js", "database", "core", "node", ... */
function frameArea(frame: CallFrame): string {
  if (SPECIAL.has(frame.functionName)) return frame.functionName.replace(/[()]/g, "");
  const url = frame.url.replace(/\\/g, "/");
  if (!url) return "native / V8";
  if (/node_modules\/(better-sqlite3|drizzle-orm)\//.test(url)) return "database";
  if (/node_modules\/(discord\.js|@discordjs|@sapphire|discord-api-types)\//.test(url)) return "discord.js";
  if (/node_modules\/(ws|undici)\//.test(url)) return "network";
  if (url.includes("/node_modules/")) return frameWhere(frame);
  if (url.startsWith("node:")) return "node";
  const plugin = url.match(/\/(?:src|dist)\/plugins\/([^/]+)\//);
  if (plugin) return `plugin: ${plugin[1]}`;
  const top = url.match(/\/(?:src|dist)\/([^/]+)\//);
  return top ? top[1]! : "other";
}

export function summariseProfile(profile: Profile, seconds: number): Omit<CpuProfileSummary, "file" | "recordedAt"> {
  const byId = new Map<number, ProfileNode>();
  const parent = new Map<number, number>();
  for (const node of profile.nodes) {
    byId.set(node.id, node);
    for (const child of node.children ?? []) parent.set(child, node.id);
  }
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const totalUs = Math.max(1, profile.endTime - profile.startTime);

  const self = new Map<string, { frame: CallFrame; us: number }>();
  const inclusive = new Map<string, number>();
  const areas = new Map<string, number>();
  let idleUs = 0;
  let gcUs = 0;

  const keyOf = (frame: CallFrame) => `${frame.functionName}|${frame.url}|${frame.lineNumber}`;
  for (let i = 0; i < samples.length; i++) {
    // timeDeltas[i] is the gap before sample i; it belongs to what was running then.
    const us = deltas[i + 1] ?? deltas[i] ?? 0;
    const node = byId.get(samples[i]!);
    if (!node) continue;
    const frame = node.callFrame;
    if (frame.functionName === "(idle)") {
      idleUs += us;
      continue;
    }
    if (frame.functionName === "(garbage collector)") gcUs += us;
    const key = keyOf(frame);
    const entry = self.get(key) ?? { frame, us: 0 };
    entry.us += us;
    self.set(key, entry);
    const area = frameArea(frame);
    areas.set(area, (areas.get(area) ?? 0) + us);
    // Inclusive time: every distinct function on the stack.
    const seen = new Set<string>();
    for (let id: number | undefined = node.id; id !== undefined; id = parent.get(id)) {
      const f = byId.get(id)!.callFrame;
      if (SPECIAL.has(f.functionName)) continue;
      const k = keyOf(f);
      if (seen.has(k)) continue;
      seen.add(k);
      inclusive.set(k, (inclusive.get(k) ?? 0) + us);
    }
  }

  const ms = (us: number) => Math.round(us / 100) / 10;
  const pct = (us: number) => Math.round((us / totalUs) * 1000) / 10;
  const keys = new Set<string>();
  [...self.entries()]
    .filter(([, v]) => !SPECIAL.has(v.frame.functionName))
    .sort((a, b) => b[1].us - a[1].us)
    .slice(0, 25)
    .forEach(([k]) => keys.add(k));
  // Also the heaviest functions by inclusive time from our own code, which is where a fix goes.
  [...inclusive.entries()]
    .filter(([k]) => /\/(src|dist)\//.test(k.replace(/\\/g, "/")) && !k.includes("node_modules"))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .forEach(([k]) => keys.add(k));

  const frames = new Map<string, CallFrame>();
  for (const node of profile.nodes) frames.set(keyOf(node.callFrame), node.callFrame);
  const functions = [...keys]
    .map((k) => {
      const frame = frames.get(k)!;
      const selfUs = self.get(k)?.us ?? 0;
      const totalFnUs = inclusive.get(k) ?? selfUs;
      return {
        name: frame.functionName || "(anonymous)",
        where: frameWhere(frame),
        selfMs: ms(selfUs),
        selfPct: pct(selfUs),
        totalMs: ms(totalFnUs),
        totalPct: pct(totalFnUs),
      };
    })
    .sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs);

  return {
    seconds,
    busyPct: pct(totalUs - idleUs),
    gcPct: pct(gcUs),
    areas: [...areas.entries()]
      .map(([area, us]) => ({ area, selfMs: ms(us), pct: pct(us) }))
      .sort((a, b) => b.selfMs - a.selfMs)
      .slice(0, 15),
    functions,
  };
}

const PROFILE_DIR = path.resolve("data", "profiles");
const KEEP_FILES = 5;

async function saveProfile(profile: Profile): Promise<string | null> {
  try {
    await mkdir(PROFILE_DIR, { recursive: true });
    const name = `cpu-${new Date().toISOString().replace(/[:.]/g, "-")}.cpuprofile`;
    await writeFile(path.join(PROFILE_DIR, name), JSON.stringify(profile));
    // Keep the last few only.
    const files = (await readdir(PROFILE_DIR)).filter((f) => f.endsWith(".cpuprofile")).sort();
    for (const old of files.slice(0, Math.max(0, files.length - KEEP_FILES))) await rm(path.join(PROFILE_DIR, old), { force: true });
    return path.join("data", "profiles", name);
  } catch (error) {
    log.warn("Couldn't save the CPU profile:", error);
    return null;
  }
}

/** Starts a recording in the background. False if one is already running. */
export function startCpuProfile(seconds: number): boolean {
  if (recording) return false;
  const length = Math.max(5, Math.min(60, Math.round(seconds) || 30));
  recording = { startedAt: Date.now(), seconds: length };
  void (async () => {
    const session = new Session();
    try {
      session.connect();
      await session.post("Profiler.enable");
      await session.post("Profiler.setSamplingInterval", { interval: 1000 });
      await session.post("Profiler.start");
      await new Promise((resolve) => setTimeout(resolve, length * 1000));
      const { profile } = (await session.post("Profiler.stop")) as { profile: Profile };
      const file = await saveProfile(profile);
      last = { recordedAt: new Date().toISOString(), ...summariseProfile(profile, length), file };
      log.info(`CPU profile recorded (${length}s, ${last.busyPct}% busy)${file ? `: ${file}` : ""}.`);
    } catch (error) {
      log.warn("CPU profile failed:", error);
    } finally {
      session.disconnect();
      recording = null;
    }
  })();
  return true;
}
