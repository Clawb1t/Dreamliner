import type { Guild, User } from "discord.js";
import { renderRankCard, type RankCardRow } from "./charts.js";
import { formatSharePct, sharePctValue } from "./analysis.js";
import { getActiveMessagerCount, getTotalGuildMessages, getUserMessageCount, getUserMessageRank } from "./queries.js";
import { getGlobalTrackedMessagesTotal } from "./globalQueries.js";
import { globalStatsFor } from "../../../core/privacy/crossServer.js";
import { canViewCrossServerData } from "../../../core/privacy/ghostMode.js";
import { filterBadgesForAccess } from "../../../core/privacy/policy.js";
import { getUserProfile } from "../../../bridge/userProfiles.js";
import { getProgressionBadges, loadBadgeImage } from "../../../core/progressionBadges/index.js";
import { defaultTranslator, type Translator } from "../../../i18n/index.js";
import { retryAsync } from "../../../core/retry.js";
import { getLogger } from "../../../core/logger.js";
const log = getLogger("stats");

export type RankScope = "server" | "global";

export type RankResult = {
  ghost?: false;
  buffer: Buffer;
  rank: number;
  totalRanked: number;
  count: number;
};

/** A global rank asked for someone in Ghost Mode: no card, the command says so instead. */
export type GhostRankResult = { ghost: true };

// The banner is decoration: never let a slow Discord fetch hold the whole reply hostage.
const BANNER_FETCH_BUDGET_MS = 5_000;

function withinBudget<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function progressionIconBuffers(
  badges: Array<{ id: string; imageKey: string }>,
): Promise<Array<{ image: Buffer; accentTint?: boolean }>> {
  const images = await Promise.all(badges.map((badge) => loadBadgeImage(badge.imageKey).catch(() => null)));
  // Art that has gone missing since the badge list was read is just left off the card. The
  // Premium bolt is drawn in the user's accent, like on the site (and /profile).
  return badges.flatMap((badge, index) => {
    const image = images[index];
    return image ? [{ image: image.buffer, accentTint: badge.id === "dreamliner_one" }] : [];
  });
}

function displayName(member: import("discord.js").GuildMember | null, user: User): string {
  return member?.displayName ?? user.username;
}

export async function renderUserRankCard(
  scope: RankScope,
  guild: Guild,
  user: User,
  t: Translator = defaultTranslator,
  /** Who ran the command. Global numbers go through the cross-server gate (core/privacy). */
  viewerId: string | null = null,
): Promise<RankResult | GhostRankResult> {
  // Global scope is activity across every server: someone else's is a 00:00 UTC snapshot, or
  // nothing at all under Ghost Mode. Server scope is this server's own data and stays live.
  const access = scope === "global" ? canViewCrossServerData(viewerId, user.id) : "live";
  if (access === "hidden") return { ghost: true };
  // Banners aren't included on cached User objects — a forced fetch is required to see one.
  // Retried a few times: a single rate limit or network blip here used to mean the card just
  // rendered with no banner, since there was nothing to fall back to and nothing that retried.
  const [member, bannerUser, profile, progression] = await Promise.all([
    withinBudget(guild.members.fetch(user.id).catch(() => null), BANNER_FETCH_BUDGET_MS),
    withinBudget(
      retryAsync(() => guild.client.users.fetch(user.id, { force: true }), {
        onError: (err, attempt) => log.debug(`[rank card] forced user fetch failed for ${user.id} (attempt ${attempt}):`, err),
      }),
      BANNER_FETCH_BUDGET_MS,
    ),
    getUserProfile(user.id),
    getProgressionBadges(guild.client, user.id)
      .then((list) => filterBadgesForAccess(list, canViewCrossServerData(viewerId, user.id)))
      .catch(() => []),
  ]);
  const name = displayName(member, user);
  // Sized for the 4x card: the avatar draws at 256px and the banner spans 1840px.
  const avatarURL = user.displayAvatarURL({ size: 512, extension: "png" });
  const bannerURL = bannerUser?.bannerURL({ size: 2048, extension: "png" }) ?? null;
  // Legacy platform badges are retired: only progression badges are shown.
  const rowBadges: NonNullable<RankCardRow["badges"]> = [];
  const progressionIcons = await progressionIconBuffers(progression);

  if (scope === "global") {
    const view = globalStatsFor(viewerId, user.id);
    if (view.access === "hidden") return { ghost: true };
    const total = await getGlobalTrackedMessagesTotal();
    const count = view.totalMessages;
    const activeUsers = view.activeMessagers;
    const rank = view.globalRank ?? activeUsers + 1;
    const row: RankCardRow = {
      rank,
      name,
      fallbackName: user.username,
      avatarURL,
      bannerURL,
      count,
      sharePct: sharePctValue(count, total),
      shareLabel: formatSharePct(count, total),
      accentColor: profile.accentColor,
      badges: rowBadges,
      progressionIcons,
    };
    const buffer = await renderRankCard({ row }, t);
    return { buffer, rank, totalRanked: Math.max(activeUsers, rank), count };
  }

  const [count, total, activeUsers] = await Promise.all([
    getUserMessageCount(guild.id, user.id),
    getTotalGuildMessages(guild.id),
    getActiveMessagerCount(guild.id),
  ]);
  const rank = count > 0 ? await getUserMessageRank(guild.id, user.id, count) : activeUsers + 1;
  const row: RankCardRow = {
    rank,
    name,
    fallbackName: user.username,
    avatarURL,
    bannerURL,
    count,
    sharePct: sharePctValue(count, total),
    shareLabel: formatSharePct(count, total),
    accentColor: profile.accentColor,
    badges: rowBadges,
    progressionIcons,
  };
  const buffer = await renderRankCard({ row }, t);
  return { buffer, rank, totalRanked: Math.max(activeUsers, rank), count };
}
