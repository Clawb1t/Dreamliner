import type http from "node:http";
import type { Client } from "discord.js";
import { buildGuildLoadReport, pluginHandlerReport } from "../core/guildLoad.js";
import { cpuProfileState, startCpuProfile } from "../core/cpuProfile.js";
import { listTrackingPauses, MAX_PAUSE_MINUTES, pauseTracking, resumeTracking, getTrackingPause, type TrackingPause } from "../core/trackingPause.js";

/**
 * Tracking pauses (see core/trackingPause.ts).
 *
 *   GET    /bridge/guilds/:id/tracking-pause                 website server: is this server paused, and until when
 *   GET    /bridge/platform/tracking-pauses?userId=           superusers: active pauses, plus the largest servers to pick from
 *   GET    /bridge/platform/tracking-pauses/load?userId=      superusers: the servers keeping the bot busiest right now (core/guildLoad.ts)
 *   POST   /bridge/platform/tracking-pauses                   superusers: { userId, guildId, minutes, reason? } start or change one
 *   DELETE /bridge/platform/tracking-pauses/:guildId?userId=  superusers: end one now
 */

export type TrackingPauseRouteDeps = {
  client: Client;
  readBody(req: http.IncomingMessage): Promise<string>;
  sendJson(res: http.ServerResponse, status: number, body: unknown): void;
  isSuperuser(userId: string | null | undefined): boolean;
};

const SNOWFLAKE = /^\d{15,22}$/;

type GuildInfo = { id: string; name: string | null; iconUrl: string | null; memberCount: number | null; shard: number | null };

function guildInfo(client: Client, guildId: string): GuildInfo {
  const guild = client.guilds.cache.get(guildId);
  return {
    id: guildId,
    name: guild?.name ?? null,
    iconUrl: guild?.iconURL({ size: 64 }) ?? null,
    memberCount: guild?.memberCount ?? null,
    shard: guild ? guild.shardId + 1 : null,
  };
}

function pauseJson(client: Client, pause: TrackingPause) {
  return {
    guild: guildInfo(client, pause.guildId),
    until: pause.until.toISOString(),
    reason: pause.reason,
    createdBy: pause.createdBy,
    createdAt: pause.createdAt.toISOString(),
  };
}

async function readJson(req: http.IncomingMessage, deps: TrackingPauseRouteDeps): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse((await deps.readBody(req)) || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function handleTrackingPauseRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL, deps: TrackingPauseRouteDeps): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? "GET";

  const statusMatch = /^\/bridge\/guilds\/(\d{15,22})\/tracking-pause$/.exec(path);
  if (statusMatch) {
    if (method !== "GET") {
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const pause = getTrackingPause(statusMatch[1]);
    deps.sendJson(res, 200, pause ? { paused: true, until: pause.until.toISOString(), reason: pause.reason } : { paused: false });
    return true;
  }

  if (path !== "/bridge/platform/tracking-pauses" && !path.startsWith("/bridge/platform/tracking-pauses/")) return false;

  if (method === "GET" && path === "/bridge/platform/tracking-pauses") {
    if (!deps.isSuperuser(url.searchParams.get("userId"))) {
      deps.sendJson(res, 403, { error: "Superusers only" });
      return true;
    }
    const pauses = listTrackingPauses().map((p) => pauseJson(deps.client, p));
    const paused = new Set(pauses.map((p) => p.guild.id));
    // The biggest servers, since those are the ones that need this.
    const largest = [...deps.client.guilds.cache.values()]
      .filter((g) => !paused.has(g.id))
      .sort((a, b) => b.memberCount - a.memberCount)
      .slice(0, 12)
      .map((g) => guildInfo(deps.client, g.id));
    deps.sendJson(res, 200, { pauses, largest, maxMinutes: MAX_PAUSE_MINUTES });
    return true;
  }

  // The busiest servers right now (polled every few seconds by the page).
  if (method === "GET" && path === "/bridge/platform/tracking-pauses/load") {
    if (!deps.isSuperuser(url.searchParams.get("userId"))) {
      deps.sendJson(res, 403, { error: "Superusers only" });
      return true;
    }
    const report = buildGuildLoadReport(Number(url.searchParams.get("limit")) || 15);
    deps.sendJson(res, 200, {
      process: report.process,
      totals: report.totals,
      handlers: pluginHandlerReport(15),
      guilds: report.guilds.map((row) => {
        const pause = getTrackingPause(row.guildId);
        return { ...row, guild: guildInfo(deps.client, row.guildId), pausedUntil: pause ? pause.until.toISOString() : null };
      }),
    });
    return true;
  }

  // CPU profile of the live bot: GET for the state and last result, POST { seconds } to record one.
  if (path === "/bridge/platform/tracking-pauses/profile" && (method === "GET" || method === "POST")) {
    const body = method === "POST" ? ((await deps.readBody(req).then((raw) => JSON.parse(raw || "{}")).catch(() => null)) as { userId?: unknown; seconds?: unknown } | null) : null;
    const userId = method === "POST" ? (typeof body?.userId === "string" ? body.userId : null) : url.searchParams.get("userId");
    if (!deps.isSuperuser(userId)) {
      deps.sendJson(res, 403, { error: "Superusers only" });
      return true;
    }
    if (method === "POST" && !startCpuProfile(Number(body?.seconds) || 30)) {
      deps.sendJson(res, 409, { error: "A recording is already running." });
      return true;
    }
    deps.sendJson(res, 200, cpuProfileState());
    return true;
  }

  if (method === "POST" && path === "/bridge/platform/tracking-pauses") {
    const body = await readJson(req, deps);
    if (!body) {
      deps.sendJson(res, 400, { error: "Invalid body" });
      return true;
    }
    const userId = typeof body.userId === "string" ? body.userId : null;
    if (!deps.isSuperuser(userId)) {
      deps.sendJson(res, 403, { error: "Superusers only" });
      return true;
    }
    const guildId = typeof body.guildId === "string" ? body.guildId.trim() : "";
    const minutes = Number(body.minutes);
    if (!SNOWFLAKE.test(guildId)) {
      deps.sendJson(res, 400, { error: "That isn't a server ID." });
      return true;
    }
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES) {
      deps.sendJson(res, 400, { error: "Pick a length between 1 minute and 30 days." });
      return true;
    }
    const pause = pauseTracking({ guildId, minutes, reason: typeof body.reason === "string" ? body.reason : "", actorId: userId! });
    deps.sendJson(res, 200, { pause: pauseJson(deps.client, pause) });
    return true;
  }

  const oneMatch = /^\/bridge\/platform\/tracking-pauses\/(\d{15,22})$/.exec(path);
  if (method === "DELETE" && oneMatch) {
    const userId = url.searchParams.get("userId");
    if (!deps.isSuperuser(userId)) {
      deps.sendJson(res, 403, { error: "Superusers only" });
      return true;
    }
    deps.sendJson(res, 200, { resumed: resumeTracking(oneMatch[1], userId!) });
    return true;
  }

  deps.sendJson(res, 405, { error: "Method not allowed" });
  return true;
}
