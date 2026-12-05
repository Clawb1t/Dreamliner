import type { Client } from "discord.js";
import type { ActivityUser } from "./auth.js";
import { get, post, type Route } from "./routes.js";
import { fail, ok, requireGame, shareChannel, type ApiResult } from "./api.js";
import { allCountries, countryByCode, flagImage } from "../plugins/minigames/geodaily/countries.js";
import { CLUE_LABELS, GUESS_POINTS, MAX_GUESSES, MAX_SCORE, PROMPTS_PER_DAY, ROUND_SECONDS, SPEED_POINTS, geoNumber } from "../plugins/minigames/geodaily/game.js";
import { getStats, getTodayGlobal, getTodayGlobalRank, getTodayInGuild, getTodayState, guessPrompt, markShared, openNextPrompt, unmarkShared } from "../plugins/minigames/geodaily/store.js";
import { LIVES, getGeoInfinite, guessGeoInfinite, openGeoInfinite } from "../plugins/minigames/geodaily/infinite.js";
import { getBestBoard } from "../plugins/minigames/runs.js";
import { listHiddenFromLeaderboards } from "../core/privacy/ghostMode.js";
import { geodailyShareMessage } from "../plugins/minigames/functions.js";

/*
 * Geodaily's API: the daily five (clock kept on the server), endless runs, the share post and the
 * leaderboards. Clues only ever describe a country; its name is sent once the round is over.
 */

const MAX_GUESS_LENGTH = 80;

/** Every country's name, for the guess box's suggestions (sorted, so the list itself gives nothing away). */
let names: { code: string; name: string }[] | null = null;
function countryNames() {
  names ??= allCountries()
    .map((c) => ({ code: c.code, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name, "en-GB"));
  return names;
}

const config = () => ({
  prompts: PROMPTS_PER_DAY,
  roundSeconds: ROUND_SECONDS,
  maxGuesses: MAX_GUESSES,
  guessPoints: GUESS_POINTS,
  speedPoints: SPEED_POINTS,
  maxScore: MAX_SCORE,
  lives: LIVES,
  clues: CLUE_LABELS,
});

/** GET /api/geodaily?guildId */
export async function getGeodaily(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "geodaily");
  if (!access.ok) return access.result;
  const [state, stats] = await Promise.all([getTodayState(user.id), getStats(user.id)]);
  return ok({ state, stats, countries: countryNames(), config: config(), shareResults: access.shareResults });
}

/** POST /api/geodaily/open { guildId } */
export async function postGeodailyOpen(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "geodaily");
  if (!access.ok) return access.result;
  const result = await openNextPrompt(user.id, access.guild.id);
  return result.ok ? ok({ state: result.state }) : fail(422, result.error);
}

/** POST /api/geodaily/guess { guildId, guess } */
export async function postGeodailyGuess(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "geodaily");
  if (!access.ok) return access.result;
  const guess = typeof body.guess === "string" ? body.guess.slice(0, MAX_GUESS_LENGTH) : "";
  const result = await guessPrompt(user.id, guess);
  if (!result.ok) return { status: 422, body: { error: result.error, retry: result.retry } };
  const stats = result.state.finished ? await getStats(user.id) : null;
  return ok({ state: result.state, hint: result.hint, round: result.round, stats });
}

/** POST /api/geodaily/share { guildId, channelId } */
export async function postGeodailyShare(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "geodaily");
  if (!access.ok) return access.result;
  const target = await shareChannel(access, body);
  if ("result" in target) return target.result;
  const marked = await markShared(user.id);
  if (!marked.ok) return fail(422, marked.error);
  try {
    await target.channel.send(
      geodailyShareMessage(access.member, { day: marked.day, score: marked.score, rounds: marked.rounds.map((r) => ({ solved: r.solved, guesses: r.guesses.length })) }),
    );
  } catch {
    await unmarkShared(user.id, marked.day).catch(() => null);
    return fail(502, "Couldn't post your result. Try again in a moment.");
  }
  return ok({ state: await getTodayState(user.id) });
}

/** Today's global top 50, shared by everyone for a few seconds (only the viewer's rank differs). */
const BOARD_TTL_MS = 10_000;
let board: { at: number; day: number; hiddenKey: string; players: unknown[] } | null = null;
let boardInFlight: Promise<unknown[]> | null = null;

async function globalBoard(client: Client, hidden: ReadonlySet<string>): Promise<unknown[]> {
  const day = geoNumber();
  const hiddenKey = [...hidden].sort().join(",");
  if (board && board.day === day && board.hiddenKey === hiddenKey && Date.now() - board.at < BOARD_TTL_MS) return board.players;
  if (boardInFlight) return boardInFlight;
  boardInFlight = (async () => {
    const rows = await getTodayGlobal(hidden, 50);
    const users = await Promise.all(rows.map((r) => client.users.cache.get(r.userId) ?? client.users.fetch(r.userId).catch(() => null)));
    const players = rows.map((r, i) => ({ userId: r.userId, name: users[i]?.globalName || users[i]?.username || "Explorer", score: r.score, results: r.results }));
    board = { at: Date.now(), day, hiddenKey, players };
    return players;
  })().finally(() => (boardInFlight = null));
  return boardInFlight;
}

/**
 * GET /api/geodaily/leaderboard?guildId&scope=global|server|infinite
 * global: today's results from every server. server: today's results started here. infinite: the
 * longest endless runs, all time. Ghost Mode members are left out for everyone but themselves.
 */
export async function getGeodailyLeaderboard(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "geodaily");
  if (!access.ok) return access.result;
  const asked = q.get("scope");
  const scope = asked === "server" || asked === "infinite" ? asked : "global";
  const hidden = listHiddenFromLeaderboards();
  hidden.delete(user.id);

  if (scope === "global") {
    const [players, place] = await Promise.all([globalBoard(client, hidden), getTodayGlobalRank(user.id, hidden)]);
    return ok({ scope, rank: place.rank, total: place.total, players });
  }
  if (scope === "infinite") {
    const rows = await getBestBoard("geodaily-infinite", hidden, null, 25);
    const users = await Promise.all(rows.map((r) => client.users.cache.get(r.userId) ?? client.users.fetch(r.userId).catch(() => null)));
    return ok({ scope, players: rows.map((r, i) => ({ userId: r.userId, name: users[i]?.globalName || users[i]?.username || "Explorer", best: r.best, runs: r.runs })) });
  }
  const rows = (await getTodayInGuild(access.guild.id, 50)).filter((r) => !hidden.has(r.userId));
  const members = rows.length ? await access.guild.members.fetch({ user: rows.map((r) => r.userId) }).catch(() => null) : null;
  return ok({
    scope,
    players: rows
      .filter((r) => members?.has(r.userId))
      .slice(0, 25)
      .map((r) => ({ userId: r.userId, name: members?.get(r.userId)?.displayName || "Member", score: r.score, results: r.results })),
  });
}

/** GET /api/geodaily/infinite?guildId */
export async function getGeodailyInfinite(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "geodaily");
  if (!access.ok) return access.result;
  return ok({ state: await getGeoInfinite(user.id), countries: countryNames(), config: config() });
}

/** POST /api/geodaily/infinite/open { guildId, fresh } */
export async function postGeodailyInfiniteOpen(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "geodaily");
  if (!access.ok) return access.result;
  return ok({ state: await openGeoInfinite(user.id, access.guild.id, body.fresh === true) });
}

/** POST /api/geodaily/infinite/guess { guildId, guess } */
export async function postGeodailyInfiniteGuess(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "geodaily");
  if (!access.ok) return access.result;
  const guess = typeof body.guess === "string" ? body.guess.slice(0, MAX_GUESS_LENGTH) : "";
  const result = await guessGeoInfinite(user.id, guess);
  if (!result.ok) return { status: 422, body: { error: result.error, retry: result.retry } };
  return ok({ state: result.state, hint: result.hint });
}

/**
 * GET /api/geodaily/flag/:code — a country's flag, for answers already revealed. Served without
 * sign-in like avatars (the page loads it as an image); it only shows the flag of a code you
 * already know.
 */
export function flagSvg(code: string): Buffer | null {
  const upper = code.toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper) || !countryByCode(upper)) return null;
  const uri = flagImage(upper);
  return uri ? Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64") : null;
}

export const geodailyRoutes: Route[] = [
  get("/api/geodaily", ({ client, user, query }) => getGeodaily(client, user, query)),
  get("/api/geodaily/leaderboard", ({ client, user, query }) => getGeodailyLeaderboard(client, user, query)),
  post("/api/geodaily/open", ({ client, user, body }) => postGeodailyOpen(client, user, body), { key: "open", perMinute: 30 }),
  post("/api/geodaily/guess", ({ client, user, body }) => postGeodailyGuess(client, user, body), { key: "guess", perMinute: 40 }),
  post("/api/geodaily/share", ({ client, user, body }) => postGeodailyShare(client, user, body), { key: "share", perMinute: 5 }),
  get("/api/geodaily/infinite", ({ client, user, query }) => getGeodailyInfinite(client, user, query)),
  post("/api/geodaily/infinite/open", ({ client, user, body }) => postGeodailyInfiniteOpen(client, user, body), { key: "open", perMinute: 30 }),
  post("/api/geodaily/infinite/guess", ({ client, user, body }) => postGeodailyInfiniteGuess(client, user, body), { key: "guess", perMinute: 40 }),
];
