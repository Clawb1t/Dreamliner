import { eq, or } from "drizzle-orm";
import { getDb } from "../db/client.js";
import {
  appealEvents,
  appeals,
  quarantineEvents,
  quarantineMessages,
  quarantines,
  blueskyAccounts,
  storeCreditLedger,
  storeEntitlements,
  storeVotes,
  blueskyActions,
  automodHits,
  evidenceMessages,
  guildBirthdays,
  guildMessageCounts,
  guildStatsUserDaily,
  guildUserTrail,
  memberIdentity,
  modCases,
  modStrikes,
  nameHistory,
  birthdayCelebrations,
  birthdayOptouts,
  birthdayWishes,
  userBirthdays,
  wordlinerPlays,
  altitudePlays,
  minigamePartyStats,
  reminders,
  reviews,
  suggestionBlocks,
  suggestionComments,
  suggestionFollows,
  suggestionVotes,
  ticketAiKnowledge,
  userBadges,
  userProgressionBadgeGrants,
  userProgressionBadgeHidden,
  userMessageCounts,
  usernameSnapshots,
  userProfiles,
  ghostModeAllowlist,
  welcomeJoinMessages,
} from "../db/schema.js";

/** Recursively turns Date instances into ISO strings so the export is plain, human-readable JSON. */
function serializable<T>(rows: T[]): T[] {
  return rows.map((row) => {
    if (row instanceof Date) return row.toISOString() as unknown as T;
    if (Array.isArray(row)) return serializable(row) as unknown as T;
    if (row && typeof row === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        out[key] = value instanceof Date ? value.toISOString() : value;
      }
      return out as T;
    }
    return row;
  });
}

export type UserDataExport = {
  userId: string;
  exportedAt: string;
  sections: Record<string, { label: string; description: string; rows: unknown[] }>;
};

/**
 * Every row across the database that is identifiable as this user, whether or not it's part of
 * the (smaller) set of data `deleteUserPersonalData` actually erases. Moderation history and
 * evidence are included here for transparency even though they're intentionally excluded from
 * the erase flow. This is "everything linked to you", not "everything we'll delete".
 */
export async function exportUserPersonalData(userId: string): Promise<UserDataExport> {
  const db = getDb();

  const sections: UserDataExport["sections"] = {
    profile: {
      label: "Profile",
      description: "Your accent color, bio, and profile visibility preferences.",
      rows: serializable(
        await db.select().from(userProfiles).where(eq(userProfiles.userId, userId)).all(),
      ),
    },
    store_votes: {
      label: "Store votes",
      description: "Your top.gg votes for Dreamliner, and whether their store credits have been paid.",
      rows: serializable(await db.select().from(storeVotes).where(eq(storeVotes.userId, userId)).all()),
    },
    store_credits: {
      label: "Store credits",
      description: "Credits you earned from votes, and what you spent them on.",
      rows: serializable(
        await db.select().from(storeCreditLedger).where(eq(storeCreditLedger.userId, userId)).all(),
      ),
    },
    store_purchases: {
      label: "Store purchases",
      description: "What you bought in the Dreamliner Store, and for which server.",
      rows: serializable(
        await db.select().from(storeEntitlements).where(eq(storeEntitlements.userId, userId)).all(),
      ),
    },
    trading_cards: {
      label: "Trading cards",
      description: "The cards you've collected, when you last claimed one, and your open trade offers.",
      rows: serializable([(await import("../plugins/utility/functions/cards/store.js")).exportUserCards(userId)]),
    },
    wrapped: {
      label: "Dreamliner Wrapped",
      description: "Your emoji counts (per year, no message text), the tracks you requested through Dreamliner's music player, and your per-year command counts.",
      rows: serializable(
        await import("../core/wrapped/store.js").then(({ exportUserWrappedData }) => {
          const data = exportUserWrappedData(userId);
          return [
            ...data.emoji.map((row) => ({ kind: "emoji", ...row })),
            ...data.music.map((row) => ({ kind: "music_play", ...row })),
            ...data.commands.map((row) => ({ kind: "command", ...row })),
          ];
        }),
      ),
    },
    music_history: {
      label: "Server music history",
      description:
        "Songs you requested that are in a server's listening history on the music web player, with the name and avatar you had when they played.",
      rows: serializable((await import("../plugins/music/functions/history.js")).exportUserMusicHistory(userId)),
    },
    site_notifications: {
      label: "Website notifications",
      description: "Which notifications from the navbar bell you saw, read or dismissed, and when.",
      rows: serializable((await import("./siteNotifications.js")).exportUserNotificationState(userId)),
    },
    site_notification_prefs: {
      label: "Notification settings",
      description: "Which kinds of website notifications you muted in your settings.",
      rows: serializable((await import("./siteNotifications.js")).exportUserNotificationPrefs(userId)),
    },
    avia_usage: {
      label: "Avia usage",
      description: "How many messages you sent Avia, the help centre assistant, each day. Conversations aren't stored.",
      rows: serializable((await import("../core/avia/usage.js")).aviaUsageForUser(userId)),
    },
    one_billing: {
      label: "Premium billing",
      description:
        "Premium bought on the website: your Stripe customer reference, your subscriptions (plan, seats, status, renewal dates) and which server each seat is on. Card details are held by Stripe and never reach Dreamliner.",
      rows: serializable((await import("../core/billing/stripeOne.js")).exportStripeBilling(userId)),
    },
    one_gift_redemptions: {
      label: "Premium gifts",
      description: "Premium gift links you redeemed, which server you picked and when.",
      rows: serializable((await import("./oneGifts.js")).exportUserGiftRedemptions(userId)),
    },
    bluesky_account: {
      label: "Bluesky connection",
      description: "Your connected Bluesky account (session tokens are encrypted and not included).",
      rows: serializable(
        await db.select().from(blueskyAccounts).where(eq(blueskyAccounts.discordUserId, userId)).all(),
      ),
    },
    bluesky_actions: {
      label: "Bluesky likes, reposts and follows",
      description: "Records Dreamliner created on Bluesky for you from Discord, kept so they can be undone.",
      rows: serializable(
        await db.select().from(blueskyActions).where(eq(blueskyActions.discordUserId, userId)).all(),
      ),
    },
    guild_message_counts: {
      label: "Per-server message counts",
      description: "Lifetime messages tracked in each server (leaderboards & ranks).",
      rows: serializable(
        await db.select().from(guildMessageCounts).where(eq(guildMessageCounts.userId, userId)).all(),
      ),
    },
    user_message_counts: {
      label: "Global message total",
      description: "Your cross-server lifetime message counter.",
      rows: serializable(
        await db.select().from(userMessageCounts).where(eq(userMessageCounts.userId, userId)).all(),
      ),
    },
    guild_stats_user_daily: {
      label: "Daily message stats",
      description: "Per-day message activity used for charts and trends.",
      rows: serializable(
        await db.select().from(guildStatsUserDaily).where(eq(guildStatsUserDaily.userId, userId)).all(),
      ),
    },
    name_history: {
      label: "Name history",
      description: "Past nicknames / display names Dreamliner recorded.",
      rows: serializable(await db.select().from(nameHistory).where(eq(nameHistory.userId, userId)).all()),
    },
    birthday: {
      label: "Birthday",
      description: "The birthday you set with /birthday, birthdays server staff set for you there, and the servers you asked not to celebrate it in.",
      rows: serializable([
        ...(await db.select().from(userBirthdays).where(eq(userBirthdays.userId, userId)).all()),
        ...(await db.select().from(birthdayOptouts).where(eq(birthdayOptouts.userId, userId)).all()),
        ...(await db.select().from(guildBirthdays).where(eq(guildBirthdays.userId, userId)).all()),
      ]),
    },
    birthday_celebrations: {
      label: "Birthday celebrations",
      description: "Your birthdays Dreamliner celebrated, and the birthday wishes you sent others.",
      rows: serializable([
        ...(await db.select().from(birthdayCelebrations).where(eq(birthdayCelebrations.userId, userId)).all()),
        ...(await db.select().from(birthdayWishes).where(eq(birthdayWishes.userId, userId)).all()),
      ]),
    },
    wordliner: {
      label: "Wordliner",
      description: "Your daily Wordliner games: the words you guessed, whether you solved them, the server you first played from and when you shared your result.",
      rows: serializable(await db.select().from(wordlinerPlays).where(eq(wordlinerPlays.userId, userId)).all()),
    },
    altitude: {
      label: "Altitude",
      description: "Your daily Altitude climbs: the answers you gave, their tiers and score, the server you started from and when you shared, plus your party mode games played and won in each server.",
      rows: serializable([
        ...(await db.select().from(altitudePlays).where(eq(altitudePlays.userId, userId)).all()),
        ...(await db.select().from(minigamePartyStats).where(eq(minigamePartyStats.userId, userId)).all()),
      ]),
    },
    ghost_mode: {
      label: "Ghost Mode",
      description: "Your Ghost Mode switch, when it ends, whether you're hidden from leaderboards, and the people on your allow list.",
      rows: serializable([
        ...(await db
          .select({ ghostMode: userProfiles.ghostMode, ghostUntil: userProfiles.ghostUntil, ghostHideLeaderboards: userProfiles.ghostHideLeaderboards })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .all()),
        ...(await db.select().from(ghostModeAllowlist).where(eq(ghostModeAllowlist.userId, userId)).all()),
      ]),
    },
    username_snapshots: {
      label: "Username snapshots",
      description: "Stored username snapshots for change tracking.",
      rows: serializable(
        await db.select().from(usernameSnapshots).where(eq(usernameSnapshots.userId, userId)).all(),
      ),
    },
    invite_tracker: {
      label: "Invite history",
      description: "Your joins in servers using Invite Tracker, when and how people joined through your invites, your bonus invites and resets, and tracked links you created.",
      rows: serializable(
        await import("../plugins/invite_tracker/functions/store.js").then(({ exportUserInviteData }) => {
          const data = exportUserInviteData(userId);
          return [
            ...data.joins.map((row) => ({ kind: "your_join", ...row })),
            // Joins you invited belong to the other member too, so only how and when, not who.
            ...data.invited.map((row) => ({
              kind: "you_invited",
              guildId: row.guildId,
              code: row.code,
              source: row.source,
              joinedAt: row.joinedAt,
              leftAt: row.leftAt,
              status: row.status,
            })),
            ...data.bonus.map((row) => ({ kind: "bonus", ...row })),
            ...data.resets.map((row) => ({ kind: "reset", ...row })),
            ...data.trackedLinks.map((row) => ({ kind: "tracked_link", ...row })),
          ];
        }),
      ),
    },
    team_control: {
      label: "Staff team records",
      description: "Your staff team memberships, shifts, leave, staff actions taken on you, ratings you gave and received, onboarding progress and daily staff-channel message counts. Managers' private notes aren't included.",
      rows: serializable(
        await import("../plugins/team_control/functions/store.js").then(({ exportUserTeamData }) => {
          const data = exportUserTeamData(userId);
          return [
            ...data.memberships.map((row) => ({ kind: "membership", ...row })),
            ...data.shifts.map((row) => ({ kind: "shift", ...row })),
            ...data.leave.map(({ kind: leaveKind, ...row }) => ({ kind: "leave", leaveKind, ...row })),
            ...data.actions.map((row) => ({ kind: "staff_action", ...row })),
            // Ratings you received stay anonymous: when and how, not who.
            ...data.feedbackReceived.map((row) => ({
              kind: "rating_received",
              guildId: row.guildId,
              rating: row.rating,
              comment: row.comment,
              source: row.source,
              createdAt: row.createdAt,
            })),
            ...data.feedbackGiven.map((row) => ({ kind: "rating_given", ...row })),
            ...data.onboarding.map((row) => ({ kind: "onboarding", ...row })),
            ...data.activity.map((row) => ({ kind: "staff_messages", ...row })),
          ];
        }),
      ),
    },
    message_kits: {
      label: "Message Kits authorship",
      description: "Message Kits you created or edited, versions you saved, copies you sent, schedules you made and files you uploaded (names and dates; the messages belong to the server).",
      rows: serializable(
        await import("../plugins/message_kits/functions/store.js").then(({ exportUserKitData }) => {
          const data = exportUserKitData(userId);
          return [
            ...data.kits.map((row) => ({ kind: "kit", ...row })),
            ...data.versions.map((row) => ({ kind: "version", ...row })),
            ...data.posts.map((row) => ({ kind: "sent_copy", ...row })),
            ...data.schedules.map((row) => ({ kind: "schedule", ...row })),
            ...data.assets.map((row) => ({ kind: "upload", ...row })),
          ];
        }),
      ),
    },
    member_identity: {
      label: "Member identity",
      description: "Saved nickname, roles, and timeout used to restore identity on rejoin.",
      rows: serializable(
        await db.select().from(memberIdentity).where(eq(memberIdentity.userId, userId)).all(),
      ),
    },
    reminders: {
      label: "Reminders",
      description: "Pending and past reminders you created.",
      rows: serializable(await db.select().from(reminders).where(eq(reminders.userId, userId)).all()),
    },
    reviews: {
      label: "Reviews",
      description: "Server reviews you submitted.",
      rows: serializable(await db.select().from(reviews).where(eq(reviews.userId, userId)).all()),
    },
    form_responses: {
      label: "Form responses",
      description:
        "Applications, RSVPs and other form responses you sent, with your answers. Anonymous responses are included: only you can be matched to them.",
      rows: serializable(
        (await import("../plugins/applications/functions/store.js")).responsesByMember(userId).map((r) => ({
          id: r.id,
          guildId: r.guildId,
          form: r.openingName,
          kind: r.formKind,
          anonymous: r.anonymous,
          status: r.status,
          rsvp: r.rsvp,
          waitlisted: r.waitlisted,
          answers: r.answers,
          reason: r.reason,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          decidedAt: r.decidedAt,
        })),
      ),
    },
    suggestion_votes: {
      label: "Suggestion votes",
      description: "Upvotes / downvotes on suggestions.",
      rows: serializable(
        await db.select().from(suggestionVotes).where(eq(suggestionVotes.userId, userId)).all(),
      ),
    },
    suggestion_follows: {
      label: "Suggestion follows",
      description: "Suggestions you follow for updates.",
      rows: serializable(
        await db.select().from(suggestionFollows).where(eq(suggestionFollows.userId, userId)).all(),
      ),
    },
    suggestion_comments: {
      label: "Suggestion comments",
      description: "Comments you left on suggestions.",
      rows: serializable(
        await db.select().from(suggestionComments).where(eq(suggestionComments.authorId, userId)).all(),
      ),
    },
    suggestion_blocks: {
      label: "Suggestion blocks",
      description: "Block records stored against your user id.",
      rows: serializable(
        await db.select().from(suggestionBlocks).where(eq(suggestionBlocks.userId, userId)).all(),
      ),
    },
    automod_hits: {
      label: "Automod hit history",
      description: "Records of automod rule hits attributed to you.",
      rows: serializable(await db.select().from(automodHits).where(eq(automodHits.userId, userId)).all()),
    },
    community_health: {
      label: "Community Health counts",
      description: "Daily counts per server of your messages read as hostile or kind, and of hostile messages aimed at you. Message text isn't stored.",
      rows: serializable(
        await import("../plugins/stats/functions/health/tally.js").then((m) => m.listUserCommunityHealth(userId)),
      ),
    },
    investigations: {
      label: "Investigations",
      description: "Questions you asked Autopilot on a server's Investigations page. Kept 42 days.",
      rows: serializable(await import("../core/investigations/run.js").then((m) => m.listUserInvestigations(userId))),
    },
    welcome_join_messages: {
      label: "Welcomer join records",
      description: "Join welcome / wave tracking messages tied to your account.",
      rows: serializable(
        await db.select().from(welcomeJoinMessages).where(eq(welcomeJoinMessages.memberId, userId)).all(),
      ),
    },
    badges: {
      label: "Legacy badges",
      description: "Platform badges assigned to your account before progression badges replaced them. They are no longer shown anywhere.",
      rows: serializable(await db.select().from(userBadges).where(eq(userBadges.userId, userId)).all()),
    },
    hidden_progression_badges: {
      label: "Hidden progression badges",
      description: "Progression badges you chose not to show on your profile, /rank and leaderboards.",
      rows: serializable(
        await db
          .select()
          .from(userProgressionBadgeHidden)
          .where(eq(userProgressionBadgeHidden.userId, userId))
          .all(),
      ),
    },
    progression_badges: {
      label: "Assigned progression badges",
      description: "Progression badges assigned to your account by the Dreamliner team.",
      rows: serializable(
        await db
          .select()
          .from(userProgressionBadgeGrants)
          .where(eq(userProgressionBadgeGrants.userId, userId))
          .all(),
      ),
    },
    activity_trail: {
      label: "Activity trail",
      description:
        "Per-channel activity snippets used for risk scoring and last-seen lookups. Content clears per each server's own retention setting; the rest (channel, timing) is kept.",
      rows: serializable(
        await db.select().from(guildUserTrail).where(eq(guildUserTrail.userId, userId)).all(),
      ),
    },
    moderation_strikes: {
      label: "Moderation strike counts",
      description: "Per-server escalation strike counters, kept with server moderation history.",
      rows: serializable(await db.select().from(modStrikes).where(eq(modStrikes.userId, userId)).all()),
    },
    moderation_cases: {
      label: "Moderation cases",
      description:
        "Warns, mutes, kicks, bans, and notes where you're the subject or the moderator. Kept with the server regardless of account deletion, since it's the server's own accountability record.",
      rows: serializable(
        await db
          .select()
          .from(modCases)
          .where(or(eq(modCases.userId, userId), eq(modCases.modId, userId)))
          .all(),
      ),
    },
    appeals: {
      label: "Appeals",
      description:
        "Appeals you filed against a punishment, with your answers. Kept with the server's moderation history regardless of account deletion, the same as cases.",
      rows: serializable(await db.select().from(appeals).where(eq(appeals.userId, userId)).all()),
    },
    appeals_reviewed: {
      label: "Appeals you decided",
      description:
        "Your decision on appeals you reviewed as staff. The appellant's own answers belong to them, so they aren't included here.",
      rows: serializable(
        await db
          .select({
            id: appeals.id,
            guildId: appeals.guildId,
            status: appeals.status,
            decisionReason: appeals.decisionReason,
            decidedAt: appeals.decidedAt,
          })
          .from(appeals)
          .where(eq(appeals.reviewerId, userId))
          .all(),
      ),
    },
    appeal_events: {
      label: "Appeal timeline entries",
      description: "Replies, decisions and notes you wrote on appeals.",
      rows: serializable(await db.select().from(appealEvents).where(eq(appealEvents.actorId, userId)).all()),
    },
    quarantines: {
      label: "Quarantines",
      description:
        "Times a server hid itself from you while staff reviewed your account, and how it ended. Kept with the server's moderation history regardless of account deletion, the same as cases.",
      rows: serializable(
        await db
          .select({
            id: quarantines.id,
            guildId: quarantines.guildId,
            status: quarantines.status,
            source: quarantines.source,
            reason: quarantines.reason,
            caseId: quarantines.caseId,
            createdAt: quarantines.createdAt,
            decidedAt: quarantines.decidedAt,
          })
          .from(quarantines)
          .where(eq(quarantines.userId, userId))
          .all(),
      ),
    },
    quarantine_messages: {
      label: "Quarantine messages",
      description: "Messages you wrote in a private quarantine channel. Deleted 42 days after the quarantine is decided.",
      rows: serializable(await db.select().from(quarantineMessages).where(eq(quarantineMessages.authorId, userId)).all()),
    },
    quarantine_events: {
      label: "Quarantine timeline entries",
      description: "Decisions, notes and messages you made while reviewing quarantines as staff.",
      rows: serializable(await db.select().from(quarantineEvents).where(eq(quarantineEvents.actorId, userId)).all()),
    },
    ticket_ai_knowledge: {
      label: "AI Responder knowledge you wrote",
      description: "FAQs and notes you added to a server's Tickets AI Responder knowledge base on the dashboard.",
      rows: serializable(
        await db.select().from(ticketAiKnowledge).where(eq(ticketAiKnowledge.createdBy, userId)).all(),
      ),
    },
    evidence_messages: {
      label: "Evidence mode captures",
      description:
        "Message content snapshots captured when a moderation case was opened against you, or manually via /evidence add. Kept 42 days from capture regardless of account deletion.",
      rows: serializable(
        await db.select().from(evidenceMessages).where(eq(evidenceMessages.userId, userId)).all(),
      ),
    },
  };

  return { userId, exportedAt: new Date().toISOString(), sections };
}
