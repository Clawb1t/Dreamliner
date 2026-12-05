import { PermissionFlagsBits, type Client } from "discord.js";
import { and, desc, eq, gt } from "drizzle-orm";
import type { ActivityUser } from "./auth.js";
import { get, post, type Route } from "./routes.js";
import { fail, ok, requireGame, type ApiResult } from "./api.js";
import { getDb } from "../db/client.js";
import { minigamePartyStats } from "../db/schema.js";
import { configManager } from "../config/manager.js";
import { resolveEffectivePluginConfig } from "../core/permissionRoles.js";
import { listHiddenFromLeaderboards } from "../core/privacy/ghostMode.js";
import { isPartyGame } from "../plugins/minigames/games.js";
import { partyInviteMessage } from "../plugins/minigames/functions.js";

/*
 * Shared by the live games (Altitude party, Formation): the channel invite with a Join button, and
 * a server's all-time wins.
 */

const SNOWFLAKE = /^\d{17,20}$/;
/** One invite per game per channel this often, so a lobby can't fill the channel with them. */
const INVITE_COOLDOWN_MS = 90_000;
const lastInvite = new Map<string, number>();

/** POST /api/invite { guildId, channelId, game }: posts an invite to the channel the game is open in. */
export async function postInvite(client: Client, user: ActivityUser, body: Record<string, unknown>): Promise<ApiResult> {
  const game = body.game;
  if (!isPartyGame(game)) return fail(400, "That game can't be played live.");
  const access = await requireGame(client, user, body.guildId, game);
  if (!access.ok) return access.result;
  const guildConfig = await configManager.getEffectiveConfig(access.guild.id);
  const pluginConfig = await resolveEffectivePluginConfig(access.guild.id, "minigames", access.member, guildConfig);
  if (pluginConfig.party_invites === false) return fail(403, "Invites are turned off in this server.");

  const channelId = typeof body.channelId === "string" && SNOWFLAKE.test(body.channelId) ? body.channelId : null;
  const channel = channelId ? await access.guild.channels.fetch(channelId).catch(() => null) : null;
  if (!channel || !channel.isTextBased()) return fail(400, "Invites can only be posted to a channel with chat.");
  const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
  if (!channel.permissionsFor(access.member)?.has(needed)) return fail(403, "You can't send messages in this channel.");
  const me = access.guild.members.me;
  if (!me || !channel.permissionsFor(me)?.has(needed)) return fail(403, "Dreamliner can't send messages in this channel.");

  const key = `${channel.id}:${game}`;
  const now = Date.now();
  const last = lastInvite.get(key) ?? 0;
  if (now - last < INVITE_COOLDOWN_MS) {
    const wait = Math.ceil((INVITE_COOLDOWN_MS - (now - last)) / 1000);
    return fail(429, `An invite went out just now. You can send another in ${wait} seconds.`);
  }
  if (lastInvite.size > 2000) for (const [k, at] of lastInvite) if (now - at > INVITE_COOLDOWN_MS) lastInvite.delete(k);
  lastInvite.set(key, now);
  try {
    await channel.send(partyInviteMessage(access.member, game));
  } catch {
    lastInvite.delete(key);
    return fail(502, "Couldn't post the invite. Try again in a moment.");
  }
  return ok({ posted: true });
}

/** GET /api/party/leaderboard?guildId&game: this server's wins in a live game, all time. */
export async function getPartyLeaderboard(client: Client, user: ActivityUser, q: URLSearchParams): Promise<ApiResult> {
  const game = q.get("game");
  if (!isPartyGame(game)) return fail(400, "Unknown game.");
  const access = await requireGame(client, user, q.get("guildId"), game);
  if (!access.ok) return access.result;
  const hidden = listHiddenFromLeaderboards();
  hidden.delete(user.id);
  const rows = (
    await getDb()
      .select({ userId: minigamePartyStats.userId, wins: minigamePartyStats.wins, played: minigamePartyStats.played })
      .from(minigamePartyStats)
      .where(and(eq(minigamePartyStats.guildId, access.guild.id), eq(minigamePartyStats.game, `${game}-party`), gt(minigamePartyStats.played, 0)))
      .orderBy(desc(minigamePartyStats.wins), desc(minigamePartyStats.played))
      .limit(50)
      .all()
  ).filter((r) => !hidden.has(r.userId));
  const members = rows.length ? await access.guild.members.fetch({ user: rows.map((r) => r.userId) }).catch(() => null) : null;
  return ok({
    players: rows
      .filter((r) => members?.has(r.userId))
      .slice(0, 25)
      .map((r) => ({ userId: r.userId, name: members?.get(r.userId)?.displayName || "Member", wins: r.wins, played: r.played })),
  });
}

export const partyRoutes: Route[] = [
  post("/api/invite", ({ client, user, body }) => postInvite(client, user, body), { key: "invite", perMinute: 4 }),
  get("/api/party/leaderboard", ({ client, user, query }) => getPartyLeaderboard(client, user, query)),
];
