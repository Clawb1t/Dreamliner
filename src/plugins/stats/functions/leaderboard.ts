import type { Guild } from "discord.js";
import { DREAMLINER_ACCENT_HEX } from "../../../core/embeds.js";
import { formatSharePct, sharePctValue } from "./analysis.js";
import { formatStatsWindowLong, isAllTimeWindow, isValidStatsWindow } from "./daily.js";
import { getTopChannelsByDaily, getTopMessagers, getTopUsersByDaily, getTrackedDailyMessagesTotal, getTrackedMessagesTotal } from "./queries.js";
import { renderLeaderboardImage, type LeaderboardRow } from "./charts.js";
import { defaultTranslator, type Translator } from "../../../i18n/index.js";
import { listHiddenFromLeaderboards } from "../../../core/privacy/ghostMode.js";

export type LeaderboardImage = { buffer: Buffer; caption: string };

function windowCaption(days: number, kind: string, t: Translator): string {
  if (!isValidStatsWindow(days)) return t("stats.captionKindDays", "{kind} · {days} days", { kind, days });
  return t("stats.captionKindWindow", "{kind} · {window}", { kind, window: formatStatsWindowLong(days, t).toLowerCase() });
}

/** Ranked users fetched per leaderboard image: Ghost Mode and unresolvable users are skipped and the
 *  next ones fill in. */
const USER_CANDIDATES = 25;
const USER_ROWS = 10;

async function resolveUserRow(
  guild: Guild,
  rank: number,
  userId: string,
  count: number,
  total: number,
): Promise<LeaderboardRow | null> {
  const member = await guild.members.fetch(userId).catch(() => null);
  const user = member?.user ?? (await guild.client.users.fetch(userId).catch(() => null));
  const label = member?.displayName ?? user?.globalName ?? user?.username;
  // Deleted or unknown accounts are left off rather than shown as an ID.
  if (!label || /^deleted_user_[0-9a-f]+$/i.test(user?.username ?? "")) return null;
  return {
    rank,
    label,
    count,
    shareLabel: formatSharePct(count, total),
    sharePct: sharePctValue(count, total),
    avatarURL: user?.displayAvatarURL({ size: 128, extension: "png" }) ?? null,
  };
}

async function resolveChannelRow(
  guild: Guild,
  rank: number,
  channelId: string,
  count: number,
  total: number,
  t: Translator,
): Promise<LeaderboardRow> {
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  const name = channel && "name" in channel ? channel.name : t("stats.unknownChannelFallback", "unknown");
  return {
    rank,
    label: `#${name}`,
    count,
    shareLabel: formatSharePct(count, total),
    sharePct: sharePctValue(count, total),
    avatarURL: null,
    fallbackInitial: name.charAt(0).toUpperCase() || "#",
  };
}

/**
 * The leaderboard's user rows: Ghost Mode users (and anyone hidden from leaderboards) left out,
 * unresolvable accounts skipped, the rest renumbered 1..n, filled to USER_ROWS from further down.
 */
async function userRows(guild: Guild, top: Array<{ userId: string; count: number }>, total: number): Promise<LeaderboardRow[]> {
  const hidden = listHiddenFromLeaderboards();
  const eligible = top.filter((entry) => !hidden.has(entry.userId));
  const rows: LeaderboardRow[] = [];
  for (let i = 0; i < eligible.length && rows.length < USER_ROWS; i += USER_ROWS) {
    const batch = eligible.slice(i, i + USER_ROWS);
    const resolved = await Promise.all(batch.map((entry) => resolveUserRow(guild, 0, entry.userId, entry.count, total)));
    for (const row of resolved) {
      if (row && rows.length < USER_ROWS) rows.push({ ...row, rank: rows.length + 1 });
    }
  }
  return rows;
}

export async function renderUsersLeaderboard(
  guild: Guild,
  days: number,
  title: string,
  subtitle: string,
  t: Translator = defaultTranslator,
): Promise<LeaderboardImage> {
  const guildId = guild.id;
  const [top, total] = await Promise.all([
    isAllTimeWindow(days) ? getTopMessagers(guildId, USER_CANDIDATES) : getTopUsersByDaily(guildId, days, USER_CANDIDATES),
    getTrackedMessagesTotal(guildId, days),
  ]);
  const rows = await userRows(guild, top, total);
  return {
    buffer: await renderLeaderboardImage({ title, subtitle, rows, accentColor: DREAMLINER_ACCENT_HEX }, t),
    caption: windowCaption(days, t("stats.leaderboardTopMessagers", "Top messagers"), t),
  };
}

export async function renderChannelsLeaderboard(
  guild: Guild,
  days: number,
  title: string,
  subtitle: string,
  t: Translator = defaultTranslator,
): Promise<{ buffer: Buffer; caption: string }> {
  const guildId = guild.id;
  const [top, total] = await Promise.all([
    getTopChannelsByDaily(guildId, days, 10),
    getTrackedDailyMessagesTotal(guildId, days),
  ]);
  const rows = await Promise.all(
    top.map((entry, i) => resolveChannelRow(guild, i + 1, entry.channelId, entry.count, total, t)),
  );
  return {
    buffer: await renderLeaderboardImage({ title, subtitle, rows, accentColor: DREAMLINER_ACCENT_HEX }, t),
    caption: windowCaption(days, t("stats.leaderboardTopChannels", "Top channels"), t),
  };
}

export async function renderAllTimeUsersLeaderboard(
  guild: Guild,
  title: string,
  subtitle: string,
  t: Translator = defaultTranslator,
): Promise<LeaderboardImage> {
  const guildId = guild.id;
  const [top, total] = await Promise.all([getTopMessagers(guildId, USER_CANDIDATES), getTrackedMessagesTotal(guildId, 0)]);
  const rows = await userRows(guild, top, total);
  return {
    buffer: await renderLeaderboardImage({ title, subtitle, rows, accentColor: DREAMLINER_ACCENT_HEX }, t),
    caption: t("stats.captionAllTimeTopMessagers", "All-time top messagers"),
  };
}
