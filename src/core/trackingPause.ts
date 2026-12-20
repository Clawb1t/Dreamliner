/**
 * Tracking pauses: a platform superuser can stop activity tracking for one server for a set time,
 * for when a very large server's event would otherwise keep the bot busy recording every message
 * and voice change.
 *
 * While paused, plugin events marked `tracking: true` (stats, message and voice counts, activity
 * rewards, message rewards, giveaway message progress) are skipped for that server before they
 * run, and the website shows the server's pages (dashboard, leaderboard, public page) as paused
 * until the end time. Moderation, automod, logs, tickets and commands keep working.
 *
 * Pauses live in memory (read once from the database) so the check on every event is a map
 * lookup. Listeners hear when a pause starts and ends, so stats can close and reopen voice
 * sessions instead of crediting the whole pause to whoever was in a call.
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { guildTrackingPauses } from "../db/schema.js";
import { getLogger } from "./logger.js";

const log = getLogger("tracking-pause");

export const MAX_PAUSE_MINUTES = 30 * 24 * 60;
const SWEEP_MS = 15_000;

export type TrackingPause = { guildId: string; until: Date; reason: string; createdBy: string; createdAt: Date };
type Listener = (guildId: string, paused: boolean) => void | Promise<void>;

let pauses: Map<string, TrackingPause> | null = null;
const listeners: Listener[] = [];
let sweeper: ReturnType<typeof setInterval> | null = null;

function load(): Map<string, TrackingPause> {
  if (pauses) return pauses;
  pauses = new Map();
  try {
    const now = Date.now();
    for (const row of getDb().select().from(guildTrackingPauses).all()) {
      if (row.until.getTime() > now) pauses.set(row.guildId, { ...row });
    }
  } catch (error) {
    // Table missing (migration not run yet): nothing is paused.
    log.warn("Couldn't read tracking pauses:", error);
  }
  startSweeper();
  return pauses;
}

function notify(guildId: string, paused: boolean): void {
  for (const listener of listeners) {
    void Promise.resolve()
      .then(() => listener(guildId, paused))
      .catch((error) => log.warn(`Tracking pause listener failed for ${guildId}:`, error));
  }
}

/** Ends pauses whose time is up and tells the listeners. */
function sweep(): void {
  if (!pauses?.size) return;
  const now = Date.now();
  for (const [guildId, pause] of pauses) {
    if (pause.until.getTime() > now) continue;
    pauses.delete(guildId);
    getDb().delete(guildTrackingPauses).where(eq(guildTrackingPauses.guildId, guildId)).run();
    log.info(`Tracking resumed for ${guildId} (pause ended).`);
    notify(guildId, false);
  }
}

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    try {
      sweep();
    } catch (error) {
      log.warn("Tracking pause sweep failed:", error);
    }
  }, SWEEP_MS);
  sweeper.unref?.();
}

/** The active pause for a server, or null. Cheap: called for every tracked event. */
export function getTrackingPause(guildId: string | null | undefined): TrackingPause | null {
  if (!guildId) return null;
  const pause = load().get(guildId);
  return pause && pause.until.getTime() > Date.now() ? pause : null;
}

export function isTrackingPaused(guildId: string | null | undefined): boolean {
  return getTrackingPause(guildId) !== null;
}

export function listTrackingPauses(): TrackingPause[] {
  const now = Date.now();
  return [...load().values()].filter((p) => p.until.getTime() > now).sort((a, b) => a.until.getTime() - b.until.getTime());
}

/** Starts (or changes the end of) a pause. */
export function pauseTracking(input: { guildId: string; minutes: number; reason?: string; actorId: string }): TrackingPause {
  const minutes = Math.min(MAX_PAUSE_MINUTES, Math.max(1, Math.round(input.minutes)));
  const now = new Date();
  const pause: TrackingPause = {
    guildId: input.guildId,
    until: new Date(now.getTime() + minutes * 60_000),
    reason: (input.reason ?? "").trim().slice(0, 200),
    createdBy: input.actorId,
    createdAt: now,
  };
  const wasPaused = isTrackingPaused(input.guildId);
  getDb()
    .insert(guildTrackingPauses)
    .values(pause)
    .onConflictDoUpdate({ target: guildTrackingPauses.guildId, set: { until: pause.until, reason: pause.reason, createdBy: pause.createdBy, createdAt: pause.createdAt } })
    .run();
  load().set(input.guildId, pause);
  log.info(`Tracking paused for ${input.guildId} for ${minutes} minute(s) by ${input.actorId}.`);
  if (!wasPaused) notify(input.guildId, true);
  return pause;
}

/** Ends a pause now. False when the server wasn't paused. */
export function resumeTracking(guildId: string, actorId: string): boolean {
  const wasPaused = isTrackingPaused(guildId);
  load().delete(guildId);
  getDb().delete(guildTrackingPauses).where(eq(guildTrackingPauses.guildId, guildId)).run();
  if (wasPaused) {
    log.info(`Tracking resumed for ${guildId} by ${actorId}.`);
    notify(guildId, false);
  }
  return wasPaused;
}

/** Hear when a server's tracking pauses (true) or resumes (false). */
export function onTrackingPauseChange(listener: Listener): void {
  listeners.push(listener);
}

/**
 * The server an event is about, from its first argument: a Message, VoiceState, GuildMember,
 * MessageReaction, Interaction, etc. Null when it isn't about one server.
 */
export function eventGuildId(arg: unknown): string | null {
  if (!arg || typeof arg !== "object") return null;
  const a = arg as { guildId?: unknown; guild?: { id?: unknown } | null; message?: { guildId?: unknown } | null };
  if (typeof a.guildId === "string") return a.guildId;
  if (a.guild && typeof a.guild.id === "string") return a.guild.id;
  if (a.message && typeof a.message.guildId === "string") return a.message.guildId;
  return null;
}

/** Tests only. */
export function resetTrackingPausesForTests(): void {
  pauses = null;
  listeners.length = 0;
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}
