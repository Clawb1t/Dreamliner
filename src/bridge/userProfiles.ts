import { count, eq, inArray } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { countResponsesByMember, deleteResponsesByMember } from "../plugins/applications/functions/store.js";
import {
  blueskyAccounts,
  blueskyActions,
  automodHits,
  guildMessageCounts,
  guildStatsUserDaily,
  guildStatsUserVoiceDaily,
  voiceActiveSessions,
  nameHistory,
  birthdayCelebrations,
  birthdayOptouts,
  birthdayWishes,
  userBirthdays,
  guildBirthdays,
  wordlinerPlays,
  altitudePlays,
  minigamePartyStats,
  memberIdentity,
  reminders,
  reviews,
  suggestionBlocks,
  suggestionComments,
  suggestionFollows,
  suggestionVotes,
  userMessageCounts,
  usernameSnapshots,
  userIdentityCache,
  ghostModeAllowlist,
  dashboardPins,
  userCosmeticsEquipped,
  userProfiles,
  userProgressionBadgeHidden,
  welcomeJoinMessages,
} from "../db/schema.js";

const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;
const BIO_MAX_LENGTH = 280;

export type UserProfile = {
  userId: string;
  accentColor: string | null;
  bio: string | null;
  profileVisible: boolean;
  showTradingCards: boolean;
  /** Hide the "As seen in these servers" section on the public profile page. */
  hideServersSection: boolean;
  /** Show the user's Discord avatar decoration over their avatar. On by default. */
  showAvatarDecoration: boolean;
  /** Show Avia on dashboard pages. */
  aviaDashboard: boolean;
  updatedAt: string | null;
};

export function normalizeAccentColor(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (!ACCENT_RE.test(withHash)) return undefined;
  return withHash.toLowerCase();
}

/** Returns `undefined` for "field not provided", `null`/string for a valid value, or throws on invalid input. */
export function normalizeBio(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, BIO_MAX_LENGTH);
}

export async function getUserProfile(userId: string): Promise<UserProfile> {
  const row = await getDb()
    .select()
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId))
    .get();
  return {
    userId,
    accentColor: row?.accentColor ?? null,
    bio: row?.bio ?? null,
    profileVisible: row?.profileVisible ?? true,
    showTradingCards: row?.showTradingCards ?? false,
    hideServersSection: row?.hideServersSection ?? false,
    showAvatarDecoration: row?.showAvatarDecoration ?? true,
    aviaDashboard: row?.aviaDashboard ?? true,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export async function getAccentColorsForUsers(
  userIds: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter(Boolean))];
  const map = new Map<string, string>();
  if (unique.length === 0) return map;

  const rows = await getDb()
    .select({
      userId: userProfiles.userId,
      accentColor: userProfiles.accentColor,
    })
    .from(userProfiles)
    .where(inArray(userProfiles.userId, unique))
    .all();

  for (const row of rows) {
    if (row.accentColor && ACCENT_RE.test(row.accentColor)) {
      map.set(row.userId, row.accentColor.toLowerCase());
    }
  }
  return map;
}

export type UpsertUserProfileInput = {
  accentColor?: string | null;
  bio?: string | null;
  profileVisible?: boolean;
  showTradingCards?: boolean;
  hideServersSection?: boolean;
  showAvatarDecoration?: boolean;
  aviaDashboard?: boolean;
};

export async function upsertUserProfileFields(
  userId: string,
  fields: UpsertUserProfileInput,
): Promise<UserProfile> {
  const now = new Date();
  const existing = await getDb()
    .select()
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId))
    .get();

  const patch: Omit<typeof userProfiles.$inferInsert, "userId"> = { updatedAt: now };
  if ("accentColor" in fields) patch.accentColor = fields.accentColor ?? null;
  if ("bio" in fields) patch.bio = fields.bio ?? null;
  if ("profileVisible" in fields && fields.profileVisible !== undefined) {
    patch.profileVisible = fields.profileVisible;
  }
  if ("showTradingCards" in fields && fields.showTradingCards !== undefined) {
    patch.showTradingCards = fields.showTradingCards;
  }
  if ("hideServersSection" in fields && fields.hideServersSection !== undefined) {
    patch.hideServersSection = fields.hideServersSection;
  }
  if ("showAvatarDecoration" in fields && fields.showAvatarDecoration !== undefined) {
    patch.showAvatarDecoration = fields.showAvatarDecoration;
  }
  if ("aviaDashboard" in fields && fields.aviaDashboard !== undefined) {
    patch.aviaDashboard = fields.aviaDashboard;
  }

  if (existing) {
    await getDb().update(userProfiles).set(patch).where(eq(userProfiles.userId, userId));
  } else {
    await getDb()
      .insert(userProfiles)
      .values({ userId, ...patch });
  }

  return getUserProfile(userId);
}

/** @deprecated use upsertUserProfileFields */
export async function upsertUserAccent(
  userId: string,
  accentColor: string | null,
): Promise<UserProfile> {
  return upsertUserProfileFields(userId, { accentColor });
}

export type DeleteUserDataResult = {
  ok: true;
  userId: string;
  deleted: Record<string, number>;
};

export type UserDataInventoryItem = {
  key: string;
  label: string;
  description: string;
  count: number;
};

export type UserDataInventory = {
  userId: string;
  items: UserDataInventoryItem[];
  totalRecords: number;
  kept: Array<{ label: string; description: string }>;
};

async function countRows(
  run: () => { total: number } | undefined | Promise<{ total: number } | undefined>,
): Promise<number> {
  const row = await Promise.resolve(run());
  return Number(row?.total ?? 0);
}

/** Count personal records that would be erased (does not delete). */
export async function previewUserPersonalData(userId: string): Promise<UserDataInventory> {
  const db = getDb();
  const defs: Array<{
    key: string;
    label: string;
    description: string;
    total: Promise<number>;
  }> = [
    {
      key: "user_profiles",
      label: "Profile accent",
      description: "Your chosen leaderboard color and profile preferences, including which progression badges you hide.",
      total: Promise.all([
        countRows(() =>
          db.select({ total: count() }).from(userProfiles).where(eq(userProfiles.userId, userId)).get(),
        ),
        countRows(() =>
          db
            .select({ total: count() })
            .from(userProgressionBadgeHidden)
            .where(eq(userProgressionBadgeHidden.userId, userId))
            .get(),
        ),
      ]).then(([profile, hidden]) => profile + hidden),
    },
    {
      key: "avia_usage",
      label: "Avia usage",
      description: "How many messages you sent Avia, the help centre assistant, each day (for daily limits). Conversations themselves aren't stored.",
      total: import("../core/avia/usage.js").then((m) => m.aviaUsageForUser(userId).length),
    },
    {
      key: "cosmetics_equipped",
      label: "Equipped cosmetics",
      description: "Which store cosmetic you wear in each slot. The cosmetics stay yours and can be equipped again.",
      total: countRows(() =>
        db.select({ total: count() }).from(userCosmeticsEquipped).where(eq(userCosmeticsEquipped.userId, userId)).get(),
      ),
    },
    {
      key: "guild_message_counts",
      label: "Per-server message counts",
      description: "Lifetime messages tracked in each server (leaderboards & ranks).",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(guildMessageCounts)
          .where(eq(guildMessageCounts.userId, userId))
          .get(),
      ),
    },
    {
      key: "user_message_counts",
      label: "Global message total",
      description: "Your cross-server lifetime message counter.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(userMessageCounts)
          .where(eq(userMessageCounts.userId, userId))
          .get(),
      ),
    },
    {
      key: "guild_stats_user_daily",
      label: "Daily message stats",
      description: "Per-day message activity used for charts and trends.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(guildStatsUserDaily)
          .where(eq(guildStatsUserDaily.userId, userId))
          .get(),
      ),
    },
    {
      key: "guild_stats_user_voice_daily",
      label: "Daily voice activity stats",
      description: "Per-day voice channel time (including muted/deafened/streaming time) used for charts and leaderboards.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(guildStatsUserVoiceDaily)
          .where(eq(guildStatsUserVoiceDaily.userId, userId))
          .get(),
      ),
    },
    {
      key: "name_history",
      label: "Name history",
      description: "Past nicknames / display names Dreamliner recorded.",
      total: countRows(() =>
        db.select({ total: count() }).from(nameHistory).where(eq(nameHistory.userId, userId)).get(),
      ),
    },
    {
      key: "birthday",
      label: "Birthday",
      description:
        "The birthday (and optional birth year and timezone) you set with /birthday, the servers you asked not to celebrate it in, past celebrations and the birthday wishes you sent.",
      total: countRows(() =>
        db.select({ total: count() }).from(userBirthdays).where(eq(userBirthdays.userId, userId)).get(),
      ),
    },
    {
      key: "wordliner",
      label: "Wordliner",
      description: "Your daily Wordliner games: your guesses, results, streaks and shares.",
      total: countRows(() =>
        db.select({ total: count() }).from(wordlinerPlays).where(eq(wordlinerPlays.userId, userId)).get(),
      ),
    },
    {
      key: "altitude",
      label: "Altitude",
      description: "Your daily Altitude climbs (answers, tiers, scores and shares) and your party mode wins in each server.",
      total: countRows(() =>
        db.select({ total: count() }).from(altitudePlays).where(eq(altitudePlays.userId, userId)).get(),
      ),
    },
    {
      key: "bluesky_account",
      label: "Bluesky connection",
      description:
        "Your connected Bluesky account, plus the likes, reposts and follows Dreamliner made for you (kept so they can be undone). Erasing signs Dreamliner out of your Bluesky account.",
      total: countRows(() =>
        db.select({ total: count() }).from(blueskyAccounts).where(eq(blueskyAccounts.discordUserId, userId)).get(),
      ),
    },
    {
      key: "ghost_mode_allowlist",
      label: "Ghost Mode allow list",
      description: "People you chose to still see your live activity while Ghost Mode is on. Your Ghost Mode switch itself is part of your profile preferences.",
      total: countRows(() =>
        db.select({ total: count() }).from(ghostModeAllowlist).where(eq(ghostModeAllowlist.userId, userId)).get(),
      ),
    },
    {
      key: "username_snapshots",
      label: "Username snapshots",
      description: "Stored username snapshots for change tracking.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(usernameSnapshots)
          .where(eq(usernameSnapshots.userId, userId))
          .get(),
      ),
    },
    {
      key: "invite_tracker",
      label: "Invite history",
      description:
        "When you joined servers using Invite Tracker and through which invite, your bonus invites and resets. Erasing also removes your name from joins you invited (the other members' join records stay).",
      total: import("../plugins/invite_tracker/functions/store.js").then(({ countUserInviteData }) => countUserInviteData(userId)),
    },
    {
      key: "team_control",
      label: "Staff team records",
      description:
        "Your time on staff teams using Team Control: shifts, leave, promotions and discipline, ratings you gave or received, onboarding and staff-channel message counts. Erasing also removes managers' notes about you; actions you took on others stay but no longer name you.",
      total: import("../plugins/team_control/functions/store.js").then(({ countUserTeamData }) => countUserTeamData(userId)),
    },
    {
      key: "message_kits",
      label: "Message Kits authorship",
      description:
        "Which Message Kits you created, edited, sent, scheduled or uploaded files to. The kits and messages belong to the server, so erasing removes your name from them and keeps the server's content.",
      total: import("../plugins/message_kits/functions/store.js").then(({ countUserKitData }) => countUserKitData(userId)),
    },
    {
      key: "member_identity",
      label: "Member identity",
      description: "Saved nickname, roles, and timeout used to restore identity on rejoin.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(memberIdentity)
          .where(eq(memberIdentity.userId, userId))
          .get(),
      ),
    },
    {
      key: "reminders",
      label: "Reminders",
      description: "Pending and past reminders you created.",
      total: countRows(() =>
        db.select({ total: count() }).from(reminders).where(eq(reminders.userId, userId)).get(),
      ),
    },
    {
      key: "reviews",
      label: "Reviews",
      description: "Server reviews you submitted.",
      total: countRows(() =>
        db.select({ total: count() }).from(reviews).where(eq(reviews.userId, userId)).get(),
      ),
    },
    {
      key: "form_responses",
      label: "Form responses",
      description: "Applications, RSVPs and other form responses you sent (anonymous ones too), with the staff notes on them.",
      total: Promise.resolve(countResponsesByMember(userId)),
    },
    {
      key: "suggestion_votes",
      label: "Suggestion votes",
      description: "Upvotes / downvotes on suggestions.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(suggestionVotes)
          .where(eq(suggestionVotes.userId, userId))
          .get(),
      ),
    },
    {
      key: "suggestion_follows",
      label: "Suggestion follows",
      description: "Suggestions you follow for updates.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(suggestionFollows)
          .where(eq(suggestionFollows.userId, userId))
          .get(),
      ),
    },
    {
      key: "suggestion_comments",
      label: "Suggestion comments",
      description: "Comments you left on suggestions.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(suggestionComments)
          .where(eq(suggestionComments.authorId, userId))
          .get(),
      ),
    },
    {
      key: "suggestion_blocks",
      label: "Suggestion blocks",
      description: "Block records stored against your user id.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(suggestionBlocks)
          .where(eq(suggestionBlocks.userId, userId))
          .get(),
      ),
    },
    {
      key: "automod_hits",
      label: "Automod hit history",
      description: "Records of automod rule hits attributed to you.",
      total: countRows(() =>
        db.select({ total: count() }).from(automodHits).where(eq(automodHits.userId, userId)).get(),
      ),
    },
    {
      key: "community_health",
      label: "Community Health counts",
      description: "Daily counts per server of your messages read as hostile or kind, and of hostile messages aimed at you. Message text isn't stored.",
      total: import("../plugins/stats/functions/health/tally.js").then((m) => m.countUserCommunityHealth(userId)),
    },
    {
      key: "investigations",
      label: "Investigations",
      description: "Questions you asked Autopilot on a server's Investigations page, with their reports.",
      total: import("../core/investigations/run.js").then((m) => m.countUserInvestigations(userId)),
    },
    {
      key: "welcome_join_messages",
      label: "Welcomer join records",
      description: "Join welcome / wave tracking messages tied to your account.",
      total: countRows(() =>
        db
          .select({ total: count() })
          .from(welcomeJoinMessages)
          .where(eq(welcomeJoinMessages.memberId, userId))
          .get(),
      ),
    },
    {
      key: "plane_hangar",
      label: "Plane cards Hangar",
      description:
        "Your plane cards, Parts, flights, trades, market listings and Pilot Rank. Open trades and listings are cancelled, and your cards leave circulation.",
      total: (async () => {
        const { exportUserHangarData } = await import("../plugins/economy/hangar/erase.js");
        const data = exportUserHangarData(userId);
        return data.copies.length + data.state.length + data.flights.length + data.trades.length + data.listings.length;
      })(),
    },
    {
      key: "site_notifications",
      label: "Website notifications",
      description: "Which notifications from the navbar bell you saw, read or dismissed. The notifications themselves stay; erasing just makes them show as new again.",
      total: import("./siteNotifications.js").then((m) => m.countUserNotificationState(userId)),
    },
    {
      key: "site_notification_prefs",
      label: "Notification settings",
      description: "Which kinds of website notifications you muted in your settings.",
      total: import("./siteNotifications.js").then((m) => m.countUserNotificationPrefs(userId)),
    },
    {
      key: "wrapped_emoji",
      label: "Emoji counts",
      description: "How often you used each emoji in messages and reactions, per year, for Dreamliner Wrapped. Message text isn't stored.",
      total: import("../core/wrapped/store.js").then((m) => m.countUserWrappedData(userId).emoji),
    },
    {
      key: "music_play_log",
      label: "Music play history",
      description: "Tracks you requested through Dreamliner's music player and when they played, for Dreamliner Wrapped.",
      total: import("../core/wrapped/store.js").then((m) => m.countUserWrappedData(userId).music),
    },
    {
      key: "one_gift_redemptions",
      label: "Premium gifts",
      description: "Which server you redeemed each Premium gift link on. The server keeps its days; erasing removes your name from the redemption.",
      total: import("./oneGifts.js").then((m) => m.countUserGiftRedemptions(userId)),
    },
    {
      key: "music_history",
      label: "Server music history",
      description: "Your name and avatar on songs you requested in a server's listening history. The songs stay in the history, just without who asked for them.",
      total: import("../plugins/music/functions/history.js").then((m) => m.countUserMusicHistory(userId)),
    },
    {
      key: "wrapped_commands",
      label: "Command counts",
      description: "How many times you used each Dreamliner command, per year, for Dreamliner Wrapped.",
      total: import("../core/wrapped/store.js").then((m) => m.countUserWrappedData(userId).commands),
    },
    {
      key: "wrapped_views",
      label: "Wrapped editions opened",
      description: "Which years of Dreamliner Wrapped you opened and when, for the Wrapped badges.",
      total: import("../core/wrapped/store.js").then((m) => m.countUserWrappedData(userId).views),
    },
  ];

  const items: UserDataInventoryItem[] = await Promise.all(
    defs.map(async (entry) => ({
      key: entry.key,
      label: entry.label,
      description: entry.description,
      count: await entry.total,
    })),
  );

  return {
    userId,
    items,
    totalRecords: items.reduce((sum, item) => sum + item.count, 0),
    kept: [
      {
        label: "Moderation cases",
        description: "Warns, mutes, bans, and other staff cases stay with the server.",
      },
      {
        label: "Server configuration",
        description: "Guild settings and plugin config are not personal data and are kept.",
      },
      {
        label: "Moderation message log",
        description:
          "The edit/delete audit trail staff use to investigate reports is retained for 42 days regardless of the server's content retention setting.",
      },
      {
        label: "Store credits",
        description:
          "Your top.gg votes, credits, Miles and store purchases (Premium and the cosmetics you own) are kept as transaction records, so the same vote or purchase can never be paid out twice.",
      },
      {
        label: "Premium billing",
        description:
          "Subscriptions bought on the website are billing records, so they're kept. Payments are processed by Stripe, which keeps invoices for accounting. Once nothing is live, the link between your Discord account and those records is removed. A live subscription stays linked so its servers keep Premium; cancel it in Manage billing first.",
      },
      {
        label: "Message content retention",
        description:
          "How long message content is kept is now a per-server setting (Server → Data retention), not a personal one. This deletion doesn't change it.",
      },
    ],
  };
}

/** Erase personal analytics / preference data. Keeps moderation case history. */
export async function deleteUserPersonalData(userId: string): Promise<DeleteUserDataResult> {
  const db = getDb();
  const deleted: Record<string, number> = {};

  const wipe = async (key: string, rows: Promise<unknown[]>) => {
    deleted[key] = (await rows).length;
  };

  await wipe(
    "user_profiles",
    db.delete(userProfiles).where(eq(userProfiles.userId, userId)).returning(),
  );
  deleted.user_profiles! += db
    .delete(userProgressionBadgeHidden)
    .where(eq(userProgressionBadgeHidden.userId, userId))
    .returning()
    .all().length;
  const { deleteEquippedCosmetics } = await import("../core/cosmetics/equip.js");
  deleted.cosmetics_equipped = deleteEquippedCosmetics(userId);
  const { deleteAviaUsageForUser } = await import("../core/avia/usage.js");
  deleted.avia_usage = deleteAviaUsageForUser(userId);
  await wipe(
    "guild_message_counts",
    db.delete(guildMessageCounts).where(eq(guildMessageCounts.userId, userId)).returning(),
  );
  await wipe(
    "user_message_counts",
    db.delete(userMessageCounts).where(eq(userMessageCounts.userId, userId)).returning(),
  );
  await wipe(
    "guild_stats_user_daily",
    db.delete(guildStatsUserDaily).where(eq(guildStatsUserDaily.userId, userId)).returning(),
  );
  await wipe(
    "guild_stats_user_voice_daily",
    db.delete(guildStatsUserVoiceDaily).where(eq(guildStatsUserVoiceDaily.userId, userId)).returning(),
  );
  // Doesn't touch a currently in-progress session in memory (src/plugins/stats/functions/voice.ts)
  // — just the durable row used to recover it across a restart, so a redeploy mid-session can't
  // resurrect time for a user who asked for their data erased.
  await wipe(
    "voice_active_sessions",
    db.delete(voiceActiveSessions).where(eq(voiceActiveSessions.userId, userId)).returning(),
  );
  await wipe(
    "name_history",
    db.delete(nameHistory).where(eq(nameHistory.userId, userId)).returning(),
  );
  await wipe("birthday", db.delete(userBirthdays).where(eq(userBirthdays.userId, userId)).returning());
  await wipe("guild_birthdays", db.delete(guildBirthdays).where(eq(guildBirthdays.userId, userId)).returning());
  await wipe("wordliner", db.delete(wordlinerPlays).where(eq(wordlinerPlays.userId, userId)).returning());
  await wipe("altitude", db.delete(altitudePlays).where(eq(altitudePlays.userId, userId)).returning());
  await wipe("altitude_party", db.delete(minigamePartyStats).where(eq(minigamePartyStats.userId, userId)).returning());
  await wipe(
    "birthday_optouts",
    db.delete(birthdayOptouts).where(eq(birthdayOptouts.userId, userId)).returning(),
  );
  await wipe(
    "birthday_celebrations",
    db.delete(birthdayCelebrations).where(eq(birthdayCelebrations.userId, userId)).returning(),
  );
  await wipe(
    "birthday_wishes",
    db.delete(birthdayWishes).where(eq(birthdayWishes.userId, userId)).returning(),
  );
  await wipe(
    "username_snapshots",
    db.delete(usernameSnapshots).where(eq(usernameSnapshots.userId, userId)).returning(),
  );
  // Cached Discord name/avatar for leaderboard rows (re-fetched from Discord if they rank again).
  await wipe(
    "user_identity_cache",
    db.delete(userIdentityCache).where(eq(userIdentityCache.userId, userId)).returning(),
  );
  (await import("./identityStore.js")).forgetIdentity(userId);
  // Ghost Mode: the switch lives on user_profiles (wiped above, so it turns off like every other
  // profile preference) and the user's own allow list goes here. Entries naming this user on
  // OTHER people's allow lists are those people's choices and stay.
  await wipe(
    "ghost_mode_allowlist",
    db.delete(ghostModeAllowlist).where(eq(ghostModeAllowlist.userId, userId)).returning(),
  );
  await wipe("dashboard_pins", db.delete(dashboardPins).where(eq(dashboardPins.userId, userId)).returning());
  // Date and time format chosen on the website (Settings > Language & region).
  {
    const { userDateFormats } = await import("../db/schema.js");
    await wipe("date_format", db.delete(userDateFormats).where(eq(userDateFormats.userId, userId)).returning());
    (await import("../core/dates/userDateFormat.js")).forgetUserDateFormat(userId);
  }
  const { deleteUserInviteData } = await import("../plugins/invite_tracker/functions/store.js");
  deleted.invite_tracker = deleteUserInviteData(userId);
  const { deleteUserTeamData } = await import("../plugins/team_control/functions/store.js");
  deleted.team_control = deleteUserTeamData(userId);
  const { deleteUserKitData } = await import("../plugins/message_kits/functions/store.js");
  deleted.message_kits = deleteUserKitData(userId);
  await wipe(
    "member_identity",
    db.delete(memberIdentity).where(eq(memberIdentity.userId, userId)).returning(),
  );
  await wipe(
    "reminders",
    db.delete(reminders).where(eq(reminders.userId, userId)).returning(),
  );
  await wipe(
    "reviews",
    db.delete(reviews).where(eq(reviews.userId, userId)).returning(),
  );
  // Forms: every response they sent (anonymous ones are matched by their key) and the notes on them.
  const forms = deleteResponsesByMember(userId);
  deleted.form_responses = forms.responses;
  deleted.form_response_notes = forms.notes;
  await wipe(
    "suggestion_votes",
    db.delete(suggestionVotes).where(eq(suggestionVotes.userId, userId)).returning(),
  );
  await wipe(
    "suggestion_follows",
    db.delete(suggestionFollows).where(eq(suggestionFollows.userId, userId)).returning(),
  );
  await wipe(
    "suggestion_comments",
    db.delete(suggestionComments).where(eq(suggestionComments.authorId, userId)).returning(),
  );
  await wipe(
    "suggestion_blocks",
    db.delete(suggestionBlocks).where(eq(suggestionBlocks.userId, userId)).returning(),
  );
  await wipe(
    "automod_hits",
    db.delete(automodHits).where(eq(automodHits.userId, userId)).returning(),
  );
  const { deleteUserCommunityHealth } = await import("../plugins/stats/functions/health/tally.js");
  deleted.community_health = deleteUserCommunityHealth(userId);
  deleted.investigations = (await import("../core/investigations/run.js")).deleteUserInvestigations(userId);
  const { deleteUserHangarData } = await import("../plugins/economy/hangar/erase.js");
  deleted.plane_hangar = deleteUserHangarData(userId);
  // Dreamliner Wrapped: emoji counts, music play history and command counts (plus the cached recap).
  const { deleteUserWrappedData } = await import("../core/wrapped/store.js");
  const wrappedDeleted = deleteUserWrappedData(userId);
  deleted.wrapped_emoji = wrappedDeleted.emoji;
  deleted.music_play_log = wrappedDeleted.music;
  deleted.wrapped_commands = wrappedDeleted.commands;
  deleted.wrapped_views = wrappedDeleted.views;
  // Server music history: the songs stay, who requested them is removed.
  deleted.music_history = (await import("../plugins/music/functions/history.js")).anonymiseUserMusicHistory(userId);
  (await import("./responseCache.js")).invalidateCached(`wrapped:${userId}:`);
  deleted.site_notifications = (await import("./siteNotifications.js")).deleteUserNotificationState(userId);
  deleted.site_notification_prefs = (await import("./siteNotifications.js")).deleteUserNotificationPrefs(userId);
  await wipe(
    "welcome_join_messages",
    db.delete(welcomeJoinMessages).where(eq(welcomeJoinMessages.memberId, userId)).returning(),
  );

  // Revokes the session on their Bluesky server too, not just the local rows.
  const actions = await db.select({ total: count() }).from(blueskyActions).where(eq(blueskyActions.discordUserId, userId)).get();
  const { disconnect: disconnectBluesky } = await import("../plugins/bluesky/functions/oauth.js");
  deleted.bluesky_account = (await disconnectBluesky(userId)) ? 1 : 0;
  deleted.bluesky_actions = Number(actions?.total ?? 0);

  // Premium on the web: billing records stay (Stripe keeps the invoices), but the link to
  // this account is removed once no subscription is live. A live one keeps its link so its seats
  // keep working; it can be cancelled from Manage billing first.
  deleted.one_billing_link = (await import("../core/billing/stripeOne.js")).anonymiseStripeBilling(userId).anonymised;
  // Premium gift links: the server keeps its days and the link keeps its use; who redeemed
  // it is removed.
  deleted.one_gift_redemptions = (await import("./oneGifts.js")).anonymiseUserGiftRedemptions(userId);
  // Done for good: nothing left to restore, so any pending grace period ends here too.
  (await import("../core/dataDeletion/accountErasure.js")).cancelAccountErasure(userId);

  return { ok: true, userId, deleted };
}
