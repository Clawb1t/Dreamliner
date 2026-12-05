import { PermissionFlagsBits, type Client, type Guild, type GuildMember } from "discord.js";
import { configManager } from "../config/manager.js";
import { hasPermission, resolveEffectivePluginConfig } from "../core/permissionRoles.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { MINIGAMES, enabledGames, takeLaunch, type MinigameId } from "../plugins/minigames/games.js";
import { MAX_GUESSES, scoreGuess } from "../plugins/minigames/wordliner/game.js";
import { wordlinerShareMessage } from "../plugins/minigames/functions.js";
import { getStats, getTodayInGuild, getTodayState, markShared, submitGuess, unmarkShared } from "../plugins/minigames/wordliner/store.js";
import type { ActivityUser } from "./auth.js";
import { get, post, type Route } from "./routes.js";

/*
 * The Activity's game API. Every call is made by a signed-in Discord user (see auth.ts) from inside
 * a server; each one checks the bot is in that server, the member is in it, Minigames is on, the
 * game is on and the member may play. Nothing here is reachable from the website.
 */

export type ApiResult = { status: number; body: unknown };

export const ok = (body: unknown): ApiResult => ({ status: 200, body });
export const fail = (status: number, error: string): ApiResult => ({ status, body: { error } });

const SNOWFLAKE = /^\d{17,20}$/;

export type Access =
  | { ok: true; guild: Guild; member: GuildMember; games: MinigameId[]; shareResults: boolean }
  | { ok: false; result: ApiResult };

async function resolveAccess(client: Client, user: ActivityUser, guildId: unknown): Promise<Access> {
  if (typeof guildId !== "string" || !SNOWFLAKE.test(guildId)) {
    return { ok: false, result: fail(400, "Open the game from a server to play.") };
  }
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return { ok: false, result: fail(404, "Dreamliner isn't in this server.") };
  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member) return { ok: false, result: fail(403, "You're not a member of this server.") };

  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (!pluginEnabled(guildConfig, "minigames")) {
    return { ok: false, result: fail(403, "Minigames are turned off in this server.") };
  }
  if (!(await hasPermission(guildId, "minigames", "can_play", member, guildConfig))) {
    return { ok: false, result: fail(403, "You don't have permission to play minigames here.") };
  }
  const pluginConfig = await resolveEffectivePluginConfig(guildId, "minigames", member, guildConfig);
  return { ok: true, guild, member, games: enabledGames(pluginConfig), shareResults: pluginConfig.share_results !== false };
}

function displayName(member: GuildMember | null, fallback: string): string {
  return member?.displayName || fallback;
}

/** GET /api/session: who's playing, where, which games are on and which one to open. */
export async function getSession(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await resolveAccess(client, user, q.get("guildId"));
  if (!access.ok) return access.result;
  const channelId = q.get("channelId");
  const asked = channelId && SNOWFLAKE.test(channelId) ? takeLaunch(user.id, channelId) : null;
  // Only a Play button on a shared post asks for a game; /minigames and the App Launcher open the list.
  const open = asked && access.games.includes(asked.game) ? asked.game : null;
  const mode = asked && asked.game === open ? asked.mode : null;
  return ok({
    user: { id: user.id, name: displayName(access.member, user.globalName || user.username) },
    guild: { id: access.guild.id, name: access.guild.name },
    games: MINIGAMES.filter((g) => access.games.includes(g.id)).map((g) => ({ id: g.id, name: g.name, blurb: g.blurb })),
    open,
    mode,
  });
}

export async function requireGame(client: Client, user: ActivityUser, guildId: unknown, game: MinigameId): Promise<Access> {
  const access = await resolveAccess(client, user, guildId);
  if (access.ok && !access.games.includes(game)) return { ok: false, result: fail(403, "This game is turned off in this server.") };
  return access;
}

/** GET /api/wordliner: today's game and the member's stats. */
export async function getWordliner(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "wordliner");
  if (!access.ok) return access.result;
  const [state, stats] = await Promise.all([getTodayState(user.id), getStats(user.id)]);
  return ok({ state, stats, maxGuesses: MAX_GUESSES, shareResults: access.shareResults });
}

/** POST /api/wordliner/guess { guildId, guess } */
export async function postWordlinerGuess(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "wordliner");
  if (!access.ok) return access.result;
  const result = await submitGuess(user.id, String(body.guess ?? ""), access.guild.id);
  if (!result.ok) return fail(422, result.error);
  const stats = result.state.finished ? await getStats(user.id) : null;
  return ok({ state: result.state, stats });
}

/** GET /api/wordliner/today: who has finished today's puzzle in this server (squares only). */
export async function getWordlinerToday(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const access = await requireGame(client, user, q.get("guildId"), "wordliner");
  if (!access.ok) return access.result;
  const rows = await getTodayInGuild(access.guild.id);
  const ids = rows.map((r) => r.userId);
  const members = ids.length ? await access.guild.members.fetch({ user: ids }).catch(() => null) : null;
  return ok({
    players: rows
      .filter((r) => members?.has(r.userId))
      .map((r) => ({
        userId: r.userId,
        name: displayName(members?.get(r.userId) ?? null, "Member"),
        solved: r.solved,
        guesses: r.scores.length,
        scores: r.scores,
      })),
  });
}

/** The channel a result is shared to, after checking sharing is on and both the member and the bot can post there. */
export async function shareChannel(
  access: Extract<Access, { ok: true }>,
  body: Record<string, unknown>,
): Promise<{ channel: import("discord.js").GuildTextBasedChannel } | { result: ApiResult }> {
  if (!access.shareResults) return { result: fail(403, "Sharing results is turned off in this server.") };
  const channelId = typeof body.channelId === "string" && SNOWFLAKE.test(body.channelId) ? body.channelId : null;
  const channel = channelId ? await access.guild.channels.fetch(channelId).catch(() => null) : null;
  if (!channel || !channel.isTextBased()) return { result: fail(400, "Results can only be shared to a text channel.") };
  const me = access.guild.members.me;
  if (!channel.permissionsFor(access.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
    return { result: fail(403, "You can't send messages in this channel.") };
  }
  if (!me || !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
    return { result: fail(403, "Dreamliner can't send messages in this channel.") };
  }
  return { channel };
}

/** POST /api/wordliner/share { guildId, channelId }: posts the member's squares to the channel. */
export async function postWordlinerShare(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const access = await requireGame(client, user, body.guildId, "wordliner");
  if (!access.ok) return access.result;
  const target = await shareChannel(access, body);
  if ("result" in target) return target.result;
  const channel = target.channel;

  const state = await getTodayState(user.id);
  if (!state.finished || !state.answer) return fail(422, "Finish today's puzzle first.");
  const marked = await markShared(user.id);
  if (!marked.ok) return fail(422, marked.error);
  const scores = state.rows.map((r) => scoreGuess(r.word, state.answer!));
  try {
    await channel.send(wordlinerShareMessage(access.member, { day: state.day, solved: state.solved, guesses: state.rows.length, scores }));
  } catch {
    // Not posted, so it doesn't count as today's share.
    await unmarkShared(user.id).catch(() => null);
    return fail(502, "Couldn't post the result. Try again in a moment.");
  }
  return ok({ state: marked.state });
}

/** Avatars fetched in the last hour, so a leaderboard of 50 faces doesn't mean 50 trips to Discord each time. */
const AVATAR_TTL_MS = 60 * 60_000;
const AVATAR_CACHE_MAX = 600;
const avatars = new Map<string, { at: number; type: string; data: Buffer }>();
const avatarsInFlight = new Map<string, Promise<{ status: number; type?: string; data?: Buffer }>>();

/** GET /api/avatar/:userId: a member's Discord avatar, through this server (the Activity can't load the CDN directly). */
export async function getAvatar(client: Client, userId: string): Promise<{ status: number; type?: string; data?: Buffer }> {
  if (!SNOWFLAKE.test(userId)) return { status: 400 };
  const hit = avatars.get(userId);
  if (hit && Date.now() - hit.at < AVATAR_TTL_MS) return { status: 200, type: hit.type, data: hit.data };
  const pending = avatarsInFlight.get(userId);
  if (pending) return pending;
  const run = fetchAvatar(client, userId).finally(() => avatarsInFlight.delete(userId));
  avatarsInFlight.set(userId, run);
  return run;
}

async function fetchAvatar(client: Client, userId: string): Promise<{ status: number; type?: string; data?: Buffer }> {
  const target = await client.users.fetch(userId).catch(() => null);
  if (!target) return { status: 404 };
  const res = await fetch(target.displayAvatarURL({ extension: "png", size: 128 }), { signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!res?.ok) return { status: 502 };
  const type = res.headers.get("content-type") ?? "image/png";
  const data = Buffer.from(await res.arrayBuffer());
  if (avatars.size >= AVATAR_CACHE_MAX) avatars.delete(avatars.keys().next().value!);
  avatars.set(userId, { at: Date.now(), type, data });
  return { status: 200, type, data };
}

/** The shared session route and Wordliner's routes. */
export const coreRoutes: Route[] = [get("/api/session", ({ client, user, query }) => getSession(client, user, query))];

export const wordlinerRoutes: Route[] = [
  get("/api/wordliner", ({ client, user, query }) => getWordliner(client, user, query)),
  get("/api/wordliner/today", ({ client, user, query }) => getWordlinerToday(client, user, query)),
  post("/api/wordliner/guess", ({ client, user, body }) => postWordlinerGuess(client, user, body), { key: "guess", perMinute: 30 }),
  post("/api/wordliner/share", ({ client, user, body }) => postWordlinerShare(client, user, body), { key: "share", perMinute: 5 }),
];

