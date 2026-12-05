import type { Client } from "discord.js";
import type { ActivityUser } from "./auth.js";
import { get, post, type Route } from "./routes.js";
import { fail, ok, requireGame, shareChannel, type ApiResult } from "./api.js";
import { MAX_ANSWER_LENGTH } from "../plugins/minigames/altitude/judge.js";
import { CEILING_FEET, FEET_PER_POINT, LANDMARKS, PROMPTS_PER_DAY, ROUND_SECONDS, TIERS, TIER_ORDER, climbNumber } from "../plugins/minigames/altitude/game.js";
import { answerPrompt, getPartyBoard, getStats, getTodayGlobal, getTodayGlobalRank, getTodayInGuild, getTodayState, markShared, openNextPrompt, unmarkShared } from "../plugins/minigames/altitude/store.js";
import { listHiddenFromLeaderboards } from "../core/privacy/ghostMode.js";
import { altitudeShareMessage } from "../plugins/minigames/functions.js";
import { MAX_FUEL, REFUEL, START_FUEL, answerInfinite, getInfinite, openInfinite } from "../plugins/minigames/altitude/infinite.js";
import { getBestBoard } from "../plugins/minigames/runs.js";

/*
 * Altitude's API: the daily climb (clock kept on the server), infinite runs, the share post and the
 * leaderboards. Party mode runs over the WebSocket (realtime.ts).
 */

const tierInfo = TIER_ORDER.map((id) => ({ id, name: TIERS[id].name, points: TIERS[id].points, line: TIERS[id].line }));

function display(member: { displayName?: string } | null, fallback: string) {
  return member?.displayName || fallback;
}

/** GET /api/altitude?guildId */
export async function getAltitude(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "altitude");
  if (!access.ok) return access.result;
  const [state, stats] = await Promise.all([getTodayState(user.id), getStats(user.id)]);
  return ok({
    state,
    stats,
    config: { roundSeconds: ROUND_SECONDS, prompts: PROMPTS_PER_DAY, feetPerPoint: FEET_PER_POINT, ceiling: CEILING_FEET, tiers: tierInfo, landmarks: LANDMARKS },
    shareResults: access.shareResults,
  });
}

/** POST /api/altitude/open { guildId }: opens the next prompt and starts its clock. */
export async function postAltitudeOpen(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "altitude");
  if (!access.ok) return access.result;
  const result = await openNextPrompt(user.id, access.guild.id);
  return result.ok ? ok({ state: result.state }) : fail(422, result.error);
}

/** POST /api/altitude/answer { guildId, answer } */
export async function postAltitudeAnswer(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "altitude");
  if (!access.ok) return access.result;
  const answer = typeof body.answer === "string" ? body.answer.slice(0, MAX_ANSWER_LENGTH) : "";
  const result = await answerPrompt(user.id, answer);
  if (!result.ok) return { status: 422, body: { error: result.error, retry: result.retry } };
  const stats = result.state.finished ? await getStats(user.id) : null;
  return ok({ state: result.state, round: result.round, stats });
}

/** GET /api/altitude/today?guildId: today's finished climbs from this server (tiers only). */
export async function getAltitudeToday(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "altitude");
  if (!access.ok) return access.result;
  const rows = await getTodayInGuild(access.guild.id);
  const members = rows.length ? await access.guild.members.fetch({ user: rows.map((r) => r.userId) }).catch(() => null) : null;
  return ok({
    players: rows.map((r) => ({ userId: r.userId, name: display(members?.get(r.userId) ?? null, "Someone"), score: r.score, feet: r.feet, tiers: r.tiers })),
  });
}

/** POST /api/altitude/share { guildId, channelId } */
export async function postAltitudeShare(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "altitude");
  if (!access.ok) return access.result;
  const target = await shareChannel(access, body);
  if ("result" in target) return target.result;
  const marked = await markShared(user.id);
  if (!marked.ok) return fail(422, marked.error);
  try {
    await target.channel.send(altitudeShareMessage(access.member, { day: marked.day, score: marked.score, tiers: marked.rounds.map((r) => r.tier) }));
  } catch {
    await unmarkShared(user.id, marked.day).catch(() => null);
    return fail(502, "Couldn't post your climb. Try again in a moment.");
  }
  return ok({ state: await getTodayState(user.id) });
}

/**
 * Today's global top 50, shared by everyone for a few seconds: it's the same for every viewer
 * (only their own rank differs), and a busy evening means many requests a second.
 */
const BOARD_TTL_MS = 10_000;
let board: { at: number; day: number; hiddenKey: string; players: unknown[] } | null = null;
let boardInFlight: Promise<unknown[]> | null = null;

async function globalBoard(client: Client, hidden: ReadonlySet<string>): Promise<unknown[]> {
  const day = climbNumber();
  const hiddenKey = [...hidden].sort().join(",");
  if (board && board.day === day && board.hiddenKey === hiddenKey && Date.now() - board.at < BOARD_TTL_MS) return board.players;
  if (boardInFlight) return boardInFlight;
  boardInFlight = (async () => {
    const rows = await getTodayGlobal(hidden, 50);
    const users = await Promise.all(rows.map((r) => client.users.cache.get(r.userId) ?? client.users.fetch(r.userId).catch(() => null)));
    const players = rows.map((r, i) => ({ userId: r.userId, name: users[i]?.globalName || users[i]?.username || "Pilot", score: r.score, feet: r.feet, tiers: r.tiers }));
    board = { at: Date.now(), day, hiddenKey, players };
    return players;
  })().finally(() => (boardInFlight = null));
  return boardInFlight;
}

/**
 * GET /api/altitude/leaderboard?guildId&scope=global|server|party
 * global: today's climbs from every server (names are Discord display names, not server nicknames).
 * server: today's climbs started in this server. party: this server's party wins, all time.
 * infinite: the highest infinite runs from every server, all time.
 * Members in Ghost Mode (or hiding from leaderboards) are left out for everyone but themselves.
 */
export async function getAltitudeLeaderboard(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "altitude");
  if (!access.ok) return access.result;
  const asked = q.get("scope");
  const scope = asked === "server" || asked === "party" || asked === "infinite" ? asked : "global";
  const hidden = listHiddenFromLeaderboards();
  hidden.delete(user.id);

  if (scope === "infinite") {
    const rows = await getBestBoard("altitude-infinite", hidden, null, 25);
    const users = await Promise.all(rows.map((r) => client.users.cache.get(r.userId) ?? client.users.fetch(r.userId).catch(() => null)));
    return ok({ scope, players: rows.map((r, i) => ({ userId: r.userId, name: users[i]?.globalName || users[i]?.username || "Pilot", feet: r.best, runs: r.runs })) });
  }

  if (scope === "global") {
    const [players, place] = await Promise.all([globalBoard(client, hidden), getTodayGlobalRank(user.id, hidden)]);
    // The viewer's own row is never hidden from themselves, even if the shared copy left it out.
    return ok({ scope, rank: place.rank, total: place.total, players });
  }

  const rows =
    scope === "server"
      ? (await getTodayInGuild(access.guild.id, 50)).filter((r) => !hidden.has(r.userId))
      : (await getPartyBoard(access.guild.id, 50)).filter((r) => !hidden.has(r.userId));
  const ids = rows.map((r) => r.userId);
  const members = ids.length ? await access.guild.members.fetch({ user: ids }).catch(() => null) : null;
  const present = rows.filter((r) => members?.has(r.userId)).slice(0, 25);
  const name = (id: string) => display(members?.get(id) ?? null, "Member");
  if (scope === "server") {
    return ok({
      scope,
      players: (present as Awaited<ReturnType<typeof getTodayInGuild>>).map((r) => ({ userId: r.userId, name: name(r.userId), score: r.score, feet: r.feet, tiers: r.tiers })),
    });
  }
  return ok({
    scope,
    players: (present as Awaited<ReturnType<typeof getPartyBoard>>).map((r) => ({ userId: r.userId, name: name(r.userId), wins: r.wins, played: r.played })),
  });
}

/** GET /api/altitude/infinite?guildId: the member's run (or a full tank) and the rules. */
export async function getAltitudeInfinite(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "altitude");
  if (!access.ok) return access.result;
  return ok({
    state: await getInfinite(user.id),
    config: { roundSeconds: ROUND_SECONDS, feetPerPoint: FEET_PER_POINT, startFuel: START_FUEL, maxFuel: MAX_FUEL, refuel: REFUEL, tiers: tierInfo },
  });
}

/** POST /api/altitude/infinite/open { guildId, fresh }: the next prompt, starting a run if needed. */
export async function postAltitudeInfiniteOpen(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "altitude");
  if (!access.ok) return access.result;
  const result = await openInfinite(user.id, access.guild.id, body.fresh === true);
  return result.ok ? ok({ state: result.state }) : fail(422, result.error);
}

/** POST /api/altitude/infinite/answer { guildId, answer } */
export async function postAltitudeInfiniteAnswer(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "altitude");
  if (!access.ok) return access.result;
  const answer = typeof body.answer === "string" ? body.answer.slice(0, MAX_ANSWER_LENGTH) : "";
  const result = await answerInfinite(user.id, answer);
  if (!result.ok) return { status: 422, body: { error: result.error, retry: result.retry } };
  return ok({ state: result.state, round: result.round });
}

export const altitudeRoutes: Route[] = [
  get("/api/altitude", ({ client, user, query }) => getAltitude(client, user, query)),
  get("/api/altitude/today", ({ client, user, query }) => getAltitudeToday(client, user, query)),
  get("/api/altitude/leaderboard", ({ client, user, query }) => getAltitudeLeaderboard(client, user, query)),
  post("/api/altitude/open", ({ client, user, body }) => postAltitudeOpen(client, user, body), { key: "open", perMinute: 30 }),
  post("/api/altitude/answer", ({ client, user, body }) => postAltitudeAnswer(client, user, body), { key: "answer", perMinute: 40 }),
  post("/api/altitude/share", ({ client, user, body }) => postAltitudeShare(client, user, body), { key: "share", perMinute: 5 }),
  get("/api/altitude/infinite", ({ client, user, query }) => getAltitudeInfinite(client, user, query)),
  post("/api/altitude/infinite/open", ({ client, user, body }) => postAltitudeInfiniteOpen(client, user, body), { key: "open", perMinute: 30 }),
  post("/api/altitude/infinite/answer", ({ client, user, body }) => postAltitudeInfiniteAnswer(client, user, body), { key: "answer", perMinute: 40 }),
];
