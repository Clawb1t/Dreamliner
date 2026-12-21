import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, real, blob, primaryKey, uniqueIndex, index } from "drizzle-orm/sqlite-core";

export const guildConfigs = sqliteTable("guild_configs", {
  guildId: text("guild_id").primaryKey(),
  // JSON-serialized GuildConfig (not YAML — see drizzle/migrations for the rename+backfill).
  configJson: text("config_json").notNull(),
  userConfigJson: text("user_config_json"),
  defaultsSnapshotJson: text("defaults_snapshot_json"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  updatedBy: text("updated_by"),
});

/**
 * Point-in-time backups of a guild's full config, for the dashboard's Snapshots page (a
 * config-management feature, not a bot plugin — see src/config/snapshots.ts). Captured verbatim
 * from `guildConfigs`: the merged `configJson` for display/inspection, plus the raw
 * `userConfigJson` overrides diff (what rollback actually restores, through the normal
 * validate/repair/merge save path). Since this stores the whole config blob rather than
 * per-plugin fields, every plugin's settings are captured automatically — nothing here needs to
 * change when a new plugin is added.
 */
export const guildSnapshots = sqliteTable(
  "guild_snapshots",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    label: text("label"),
    // "manual" | "pre_rollback" | "auto" | "server_autopilot"
    reason: text("reason").notNull().default("manual"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    configJson: text("config_json").notNull(),
    userConfigJson: text("user_config_json"),
  },
  (table) => [index("guild_snapshots_guild_created").on(table.guildId, table.createdAt)],
);

/** Per-guild automatic-snapshot schedule, configured from the dashboard's Snapshots page — a
 *  periodic sweep (see src/config/snapshotSchedule.ts) takes a snapshot for every guild whose
 *  interval has elapsed since `lastRunAt`. */
export const guildSnapshotSchedules = sqliteTable("guild_snapshot_schedules", {
  guildId: text("guild_id").primaryKey(),
  intervalMinutes: integer("interval_minutes", { mode: "number" }).notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  lastRunAt: integer("last_run_at", { mode: "timestamp" }),
  updatedBy: text("updated_by"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// --- Permission roles ----------------------------------------------------------
// Replaces the old level+override permission model: named, Discord-role-style
// permission groups. A member's effective grants are the OR of every role they
// belong to — either targeted directly, or via one of their Discord roles. Kept
// as structured tables (not folded into guild_configs' YAML blob) so a role has a
// stable id to "click into", and so a permission check / toggle-grid write is an
// indexed row lookup instead of parse-then-scan JSON on every gated command.

export const guildPermissionRoles = sqliteTable(
  "guild_permission_roles",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    color: integer("color", { mode: "number" }),
    // "member" | "moderator" | "admin" for the three built-in roles, null for a custom role.
    builtIn: text("built_in"),
    position: integer("position", { mode: "number" }).notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("guild_permission_roles_guild").on(table.guildId)],
);

/** Discord roles/users assigned into a permission role — its "members", same idea as Discord's own role membership. */
export const guildPermissionRoleTargets = sqliteTable(
  "guild_permission_role_targets",
  {
    roleId: integer("role_id", { mode: "number" }).notNull(),
    targetType: text("target_type").notNull(), // "role" | "user"
    targetId: text("target_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.roleId, table.targetType, table.targetId] }),
    index("guild_permission_role_targets_role").on(table.roleId),
  ],
);

/** One row per granted `<plugin>.<permission>` flag on a role. */
export const guildPermissionRoleGrants = sqliteTable(
  "guild_permission_role_grants",
  {
    roleId: integer("role_id", { mode: "number" }).notNull(),
    grantKey: text("grant_key").notNull(), // "<plugin>.<permission>", e.g. "infractions.can_ban"
  },
  (table) => [primaryKey({ columns: [table.roleId, table.grantKey] })],
);

export const messageArchives = sqliteTable(
  "message_archives",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    payload: text("payload").notNull(),
  },
  (table) => [index("message_archives_guild").on(table.guildId)],
);

export const modCases = sqliteTable(
  "mod_cases",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    modId: text("mod_id").notNull(),
    type: text("type").notNull(),
    reason: text("reason"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    /** Whether this case has a public, shareable document page at /case/:shareToken. */
    public: integer("public", { mode: "boolean" }).notNull().default(false),
    shareToken: text("share_token").unique(),
    /** Editable public-facing summary shown on the shared page, separate from the internal `reason`. */
    publicNote: text("public_note"),
    publishedAt: integer("published_at", { mode: "timestamp" }),
  },
  (table) => [
    index("mod_cases_guild").on(table.guildId),
    index("mod_cases_guild_user").on(table.guildId, table.userId),
    // Team Control counts each staff member's actions per period.
    index("mod_cases_guild_mod_created").on(table.guildId, table.modId, table.createdAt),
  ],
);

/** One capture batch of a member's recent message content, taken either automatically when a
 * moderation case is created against them, or manually via `/evidence add`. Kept 42 days
 * regardless of the server's `content_retention_days` config setting. */
export const evidenceMessages = sqliteTable(
  "evidence_messages",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** Groups every row captured in one /warn, /ban, or /evidence add into a single card. */
    captureId: text("capture_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
    authorName: text("author_name").notNull(),
    content: text("content").notNull().default(""),
    sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
    capturedAt: integer("captured_at", { mode: "timestamp" }).notNull(),
    capturedBy: text("captured_by"),
    /** "case" = auto-captured when a moderation case was created; "manual" = /evidence add. */
    source: text("source").notNull(),
    caseId: integer("case_id", { mode: "number" }),
  },
  (table) => [
    index("evidence_messages_guild_user").on(table.guildId, table.userId),
    index("evidence_messages_case").on(table.caseId),
    index("evidence_messages_capture").on(table.captureId),
  ],
);

/** Screenshots and other files a mod attaches to a case from the dashboard. Stored on disk under
 * data/guild-assets/<guildId>/cases/<caseId>/, this row holds the metadata. */
export const caseEvidenceFiles = sqliteTable(
  "case_evidence_files",
  {
    id: text("id").primaryKey(),
    caseId: integer("case_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size", { mode: "number" }).notNull(),
    caption: text("caption"),
    uploadedBy: text("uploaded_by").notNull(),
    uploadedAt: integer("uploaded_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("case_evidence_files_case").on(table.caseId)],
);

/** One exported voice clip (metadata only — the mp4 itself lives on disk under
 * data/guild-assets/<guildId>/clips/<id>.mp4, same convention as caseEvidenceFiles). The clip's
 * own id doubles as its unguessable share link, so no separate share-token column is needed. */
export const voiceClips = sqliteTable(
  "voice_clips",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull().default(""),
    durationMs: integer("duration_ms", { mode: "number" }).notNull(),
    fileName: text("file_name").notNull(),
    byteSize: integer("byte_size", { mode: "number" }).notNull(),
    /** "public" | "password" | "private" — see resolveClipAccess() in the clipping plugin. */
    privacy: text("privacy").notNull().default("public"),
    passwordHash: text("password_hash"),
    keepForever: integer("keep_forever", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    editedAt: integer("edited_at", { mode: "timestamp" }),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    /** JSON array of {startMs, endMs, text} segments from a local Whisper model, or null if
     * transcription is still running or failed — generated in the background after export so it
     * never blocks /clip's reply. */
    transcript: text("transcript"),
    /** Clips v2 edit settings: JSON `{trimStartMs, trimEndMs, mutedUserIds}` on the original
     * window's timeline, or null for the original. Every edit re-renders from the stems. */
    editJson: text("edit_json"),
    /** "ready" | "rendering" | "failed". While rendering, media still serves the previous file. */
    renderState: text("render_state").notNull().default("ready"),
    /** Bumped on every finished render; the website uses it to cache-bust media. */
    renderVersion: integer("render_version", { mode: "number" }).notNull().default(1),
    captionsRendered: integer("captions_rendered", { mode: "boolean" }).notNull().default(false),
    /** Length of the captured window. Null on clips made before stems existed (v1). */
    originalDurationMs: integer("original_duration_ms", { mode: "number" }),
    viewCount: integer("view_count", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("voice_clips_owner").on(table.ownerId),
    index("voice_clips_expires").on(table.expiresAt),
    index("voice_clips_render_state").on(table.renderState),
  ],
);

/** A participant captured in a voice clip, snapshotted at export time (avatar/name/username can
 * change or the user can leave the guild later — the clip page must still show who they were). */
export const voiceClipParticipants = sqliteTable(
  "voice_clip_participants",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    clipId: text("clip_id").notNull(),
    userId: text("user_id").notNull(),
    displayName: text("display_name").notNull(),
    username: text("username").notNull(),
    avatarUrl: text("avatar_url"),
    /** Set when the participant took their voice out of the clip ("Remove me"). Removed
     * participants never appear in participants, speakers, avatars or search. */
    removedAt: integer("removed_at", { mode: "timestamp" }),
    /** True when this participant's own audio is saved as a stem in the clip's folder. */
    hasStem: integer("has_stem", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("voice_clip_participants_clip").on(table.clipId),
    index("voice_clip_participants_user").on(table.userId),
  ],
);

/** A viewer's starred clips (Clips v2). Any viewer who can see a clip can star it. */
export const voiceClipFavourites = sqliteTable(
  "voice_clip_favourites",
  {
    userId: text("user_id").notNull(),
    clipId: text("clip_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("voice_clip_favourites_user_clip").on(table.userId, table.clipId),
    index("voice_clip_favourites_clip").on(table.clipId),
  ],
);

/** A user's private, named collection of clips they can see. */
export const voiceClipCollections = sqliteTable(
  "voice_clip_collections",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("voice_clip_collections_user").on(table.userId)],
);

export const voiceClipCollectionItems = sqliteTable(
  "voice_clip_collection_items",
  {
    collectionId: text("collection_id").notNull(),
    clipId: text("clip_id").notNull(),
    addedAt: integer("added_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("voice_clip_collection_items_unique").on(table.collectionId, table.clipId),
    index("voice_clip_collection_items_clip").on(table.clipId),
  ],
);

/** One emoji reaction (from a fixed set) per user per emoji per clip. */
export const voiceClipReactions = sqliteTable(
  "voice_clip_reactions",
  {
    clipId: text("clip_id").notNull(),
    userId: text("user_id").notNull(),
    emoji: text("emoji").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("voice_clip_reactions_unique").on(table.clipId, table.userId, table.emoji)],
);

/** Recent views, only for the 12 hour dedupe; rows older than that are pruned. The running total
 * lives on voice_clips.view_count. `viewerKey` is a hash, never a raw user id. */
export const voiceClipViews = sqliteTable(
  "voice_clip_views",
  {
    clipId: text("clip_id").notNull(),
    viewerKey: text("viewer_key").notNull(),
    viewedAt: integer("viewed_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("voice_clip_views_clip_viewer").on(table.clipId, table.viewerKey),
    index("voice_clip_views_viewed").on(table.viewedAt),
  ],
);

/** Members who turned off being recorded everywhere. Their audio is dropped at receive time. */
export const clipRecordingOptouts = sqliteTable("clip_recording_optouts", {
  userId: text("user_id").primaryKey(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const guildMessageCounts = sqliteTable(
  "guild_message_counts",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    index("guild_message_counts_user").on(table.userId),
    // Top senders and a member's rank in a server read in count order.
    index("guild_message_counts_guild_count").on(table.guildId, table.count),
  ],
);

export const userMessageCounts = sqliteTable(
  "user_message_counts",
  {
    userId: text("user_id").primaryKey(),
    count: integer("count").notNull().default(0),
    /** When this user last sent a tracked message, for public-profile "last seen". */
    lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
    /** Ghost Mode / cross-server privacy: `count` and `lastMessageAt` as they were at 00:00 UTC on
     *  `dayStartDate`. Kept by SQLite triggers (migration 0152), never written by app code. Other
     *  people see these instead of the live values. */
    dayStartCount: integer("day_start_count"),
    dayStartLastAt: integer("day_start_last_at", { mode: "timestamp" }),
    dayStartDate: text("day_start_date"),
  },
  // Global rank and the global top list order by count; without this they scan every user.
  (table) => [index("user_message_counts_count").on(table.count)],
);

export const starboardPosts = sqliteTable(
  "starboard_posts",
  {
    guildId: text("guild_id").notNull(),
    boardName: text("board_name").notNull(),
    sourceMessageId: text("source_message_id").notNull(),
    sourceChannelId: text("source_channel_id").notNull(),
    starboardMessageId: text("starboard_message_id").notNull(),
    starCount: integer("star_count").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    /** Source message author, for Activity Rewards' starboard-post milestones. Null on posts made
     *  before this column existed, filled in the next time the post's star count changes. */
    authorId: text("author_id"),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.boardName, table.sourceMessageId] }),
    index("starboard_posts_guild_author").on(table.guildId, table.authorId),
  ],
);

/** Starboard economy bonuses already paid. Kept when the starboard post is removed, so dropping
 *  below the threshold and climbing back can't pay the same message again. */
export const starboardBonusPaid = sqliteTable(
  "starboard_bonus_paid",
  {
    guildId: text("guild_id").notNull(),
    boardName: text("board_name").notNull(),
    sourceMessageId: text("source_message_id").notNull(),
    paidAt: integer("paid_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.boardName, table.sourceMessageId] })],
);

export const logMessages = sqliteTable(
  "log_messages",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
    authorId: text("author_id").notNull(),
    authorName: text("author_name").notNull(),
    channelName: text("channel_name"),
    content: text("content").notNull().default(""),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId, table.messageId] })],
);

/** Collapsed per-user channel hops, used for risk scoring (Watchdog) and last-seen lookups. */
export const guildUserTrail = sqliteTable("guild_user_trail", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  channelId: text("channel_id").notNull(),
  startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  endedAt: integer("ended_at", { mode: "timestamp" }).notNull(),
  messageCount: integer("message_count").notNull().default(1),
  snippet: text("snippet").notNull().default(""),
});

export const censorRules = sqliteTable("censor_rules", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  guildId: text("guild_id").notNull(),
  pattern: text("pattern").notNull(),
  regex: integer("regex", { mode: "boolean" }).notNull().default(false),
  action: text("action").notNull().default("delete"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const modStrikes = sqliteTable(
  "mod_strikes",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const reactionRoleMappings = sqliteTable(
  "reaction_role_mappings",
  {
    guildId: text("guild_id").notNull(),
    messageId: text("message_id").notNull(),
    emoji: text("emoji").notNull(),
    roleId: text("role_id").notNull(),
    removeOnUnreact: integer("remove_on_unreact", { mode: "boolean" }).notNull().default(true),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.messageId, table.emoji] })],
);

export const roleButtonPanels = sqliteTable(
  "role_button_panels",
  {
    guildId: text("guild_id").notNull(),
    messageId: text("message_id").notNull(),
    roleId: text("role_id").notNull(),
    label: text("label").notNull(),
    style: text("style").notNull().default("secondary"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.messageId, table.roleId] })],
);

// Retired: the Tags plugin was removed (Custom Commands replaces it). The table and its rows are
// kept on purpose so no data is lost; it can be dropped in a later migration.
export const tags = sqliteTable(
  "tags",
  {
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    content: text("content").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.name] })],
);

export const reminders = sqliteTable(
  "reminders",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    channelId: text("channel_id").notNull(),
    message: text("message").notNull(),
    remindAt: integer("remind_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("reminders_guild").on(table.guildId),
    index("reminders_user").on(table.userId),
  ],
);

/** Tracks the live Discord message ID for a dashboard-configured sticky. */
export const persistedMessages = sqliteTable(
  "persisted_messages",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId] })],
);

/**
 * Tracks the live Discord message for a dashboard-configured role panel, for both post modes.
 * `fingerprint` diffs bot-posted content; `appliedRoleIds` (JSON array) diffs which
 * reactions/button rows this panel has actually applied on an "existing" mode message, so sync
 * only touches its own contribution and never a message's other content.
 */
export const rolePanelMessages = sqliteTable(
  "role_panel_messages",
  {
    guildId: text("guild_id").notNull(),
    panelId: text("panel_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
    postMode: text("post_mode").notNull(),
    fingerprint: text("fingerprint").notNull().default(""),
    appliedRoleIds: text("applied_role_ids").notNull().default("[]"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.panelId] })],
);

export const countingChannels = sqliteTable(
  "counting_channels",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    currentCount: integer("current_count").notNull().default(0),
    lastUserId: text("last_user_id"),
    lastMessageId: text("last_message_id"),
    highestCount: integer("highest_count").notNull().default(0),
    totalResets: integer("total_resets").notNull().default(0),
    lastCountAt: integer("last_count_at", { mode: "timestamp" }),
    recordAnnounced: integer("record_announced", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId] })],
);

export const channelAutodelete = sqliteTable(
  "channel_autodelete",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    delaySeconds: integer("delay_seconds").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId] })],
);

export const nameHistory = sqliteTable("name_history", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  oldName: text("old_name").notNull(),
  newName: text("new_name").notNull(),
  changeType: text("change_type").notNull(),
  /** Who made the change, from the audit log for nicknames; the user themself for usernames. Null if unresolved. */
  changedBy: text("changed_by"),
  changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
});

export const usernameSnapshots = sqliteTable("username_snapshots", {
  userId: text("user_id").primaryKey(),
  username: text("username").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Last known guild nickname, roles, and timeout for Member Identity restore. */
export const memberIdentity = sqliteTable(
  "member_identity",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    nickname: text("nickname").notNull().default(""),
    roleIds: text("role_ids").notNull().default("[]"),
    timeoutUntil: integer("timeout_until", { mode: "number" }),
    username: text("username").notNull().default(""),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const guildStatsDaily = sqliteTable(
  "guild_stats_daily",
  {
    guildId: text("guild_id").notNull(),
    statDate: text("stat_date").notNull(),
    messages: integer("messages").notNull().default(0),
    joins: integer("joins").notNull().default(0),
    leaves: integer("leaves").notNull().default(0),
    edits: integer("edits").notNull().default(0),
    deletes: integer("deletes").notNull().default(0),
    reactions: integer("reactions").notNull().default(0),
    attachments: integer("attachments").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.statDate] })],
);

export const guildStatsUserDaily = sqliteTable(
  "guild_stats_user_daily",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    statDate: text("stat_date").notNull(),
    messages: integer("messages").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId, table.statDate] }),
    // Cross-user aggregation within a date window (engagement concentration, top movers) needs to
    // narrow by (guildId, statDate) first — the PK above is ordered by userId, not statDate.
    index("guild_stats_user_daily_guild_date").on(table.guildId, table.statDate),
    // A user's activity across every server (profiles, global top users) filters by user and date, not
    // guild. Includes `messages` so those sums are answered from the index alone.
    index("guild_stats_user_daily_user_date").on(table.userId, table.statDate, table.messages),
    // Per-day distinct-user counts and other date-first scans across every server, index-only.
    index("guild_stats_user_daily_date_user").on(table.statDate, table.userId, table.messages),
  ],
);

export const guildStatsChannelDaily = sqliteTable(
  "guild_stats_channel_daily",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    statDate: text("stat_date").notNull(),
    messages: integer("messages").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.channelId, table.statDate] }),
    // Same reasoning as guild_stats_user_daily_guild_date, for cross-channel aggregation
    // (channel growth/decline, emerging channels) within a date window.
    index("guild_stats_channel_daily_guild_date").on(table.guildId, table.statDate),
  ],
);

/** Lifetime message count per guild for each UTC weekday x hour-of-day cell, backing the stats
 *  panel's hour x weekday activity heatmap (168 cells max per guild). */
export const guildStatsHourly = sqliteTable(
  "guild_stats_hourly",
  {
    guildId: text("guild_id").notNull(),
    weekdayUtc: integer("weekday_utc", { mode: "number" }).notNull(),
    hourUtc: integer("hour_utc", { mode: "number" }).notNull(),
    messages: integer("messages").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.weekdayUtc, table.hourUtc] })],
);

/** Rolling-hour message/membership/engagement counts, UTC-bucketed (`bucketHour` = `YYYY-MM-DDTHH`).
 *  Unlike guildStatsDaily (calendar-date bucketed) or guildStatsHourly (lifetime, no date at all),
 *  this is the only table that can answer "the last 24 hours" as an actual trailing window rather
 *  than "today since 00:00 UTC" or "this hour-of-day historically". Pruned to a short rolling
 *  retention (see pruneOldHourlyBuckets) since only the last ~24-48h is ever queried from it. */
export const guildStatsHourlyBucket = sqliteTable(
  "guild_stats_hourly_bucket",
  {
    guildId: text("guild_id").notNull(),
    bucketHour: text("bucket_hour").notNull(),
    messages: integer("messages").notNull().default(0),
    joins: integer("joins").notNull().default(0),
    leaves: integer("leaves").notNull().default(0),
    edits: integer("edits").notNull().default(0),
    deletes: integer("deletes").notNull().default(0),
    reactions: integer("reactions").notNull().default(0),
    attachments: integer("attachments").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.bucketHour] })],
);

/** Per-guild daily voice-channel activity, mirrors guildStatsDaily for the stats panel's voice
 *  analytics section. Populated by src/plugins/stats/functions/voice.ts on session flush.
 *  `minutes` is kept (rounded per session, legacy) alongside the exact `seconds` total so nothing
 *  that already reads `minutes` breaks; all current aggregate queries read `seconds` instead,
 *  since summing per-session-rounded minutes drifts low as sessions accumulate. `sessions` counts
 *  completed joins (not just channel switches) and `peakConcurrent` is the most people tracked in
 *  voice across the guild at once that day. */
export const guildStatsVoiceDaily = sqliteTable(
  "guild_stats_voice_daily",
  {
    guildId: text("guild_id").notNull(),
    statDate: text("stat_date").notNull(),
    minutes: integer("minutes").notNull().default(0),
    seconds: integer("seconds").notNull().default(0),
    sessions: integer("sessions").notNull().default(0),
    peakConcurrent: integer("peak_concurrent").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.statDate] }),
    // Voice totals and daily voice charts (migration 0157).
    index("guild_stats_voice_daily_date_secs").on(table.statDate, table.seconds, table.minutes),
  ],
);

/** Per-user daily voice-channel activity, mirrors guildStatsUserDaily. `mutedSeconds`/
 *  `deafenedSeconds`/`streamingSeconds` are segment-tracked within each session (self-mute,
 *  self-deafen, camera or screen-share), not just a snapshot at join time. */
export const guildStatsUserVoiceDaily = sqliteTable(
  "guild_stats_user_voice_daily",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    statDate: text("stat_date").notNull(),
    minutes: integer("minutes").notNull().default(0),
    seconds: integer("seconds").notNull().default(0),
    sessions: integer("sessions").notNull().default(0),
    mutedSeconds: integer("muted_seconds").notNull().default(0),
    deafenedSeconds: integer("deafened_seconds").notNull().default(0),
    streamingSeconds: integer("streaming_seconds").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId, table.statDate] }),
    index("guild_stats_user_voice_daily_user").on(table.userId),
    // Covering indexes for the global and per-server Voice boards (migration 0157).
    index("guild_stats_user_voice_daily_user_date_secs").on(table.userId, table.statDate, table.seconds, table.minutes),
    index("guild_stats_user_voice_daily_guild_user_secs").on(table.guildId, table.userId, table.statDate, table.seconds, table.minutes),
  ],
);

/** Per-channel daily voice-channel activity, mirrors guildStatsChannelDaily. */
export const guildStatsChannelVoiceDaily = sqliteTable(
  "guild_stats_channel_voice_daily",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    statDate: text("stat_date").notNull(),
    minutes: integer("minutes").notNull().default(0),
    seconds: integer("seconds").notNull().default(0),
    sessions: integer("sessions").notNull().default(0),
    peakConcurrent: integer("peak_concurrent").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId, table.statDate] })],
);

/** Zero-filled 7 (weekday, UTC) x 24 (hour, UTC) voice-activity grid, mirrors guildStatsHourly's
 *  message heatmap. Fed by a periodic sampler (see startVoiceHourlySampler in
 *  src/plugins/stats/functions/voice.ts) rather than session flush, since a single voice session
 *  can span many hour buckets — polling active sessions every few minutes and crediting the
 *  current bucket is simple and correct for that, where session-flush accounting is not. */
export const guildStatsVoiceHourly = sqliteTable(
  "guild_stats_voice_hourly",
  {
    guildId: text("guild_id").notNull(),
    weekdayUtc: integer("weekday_utc", { mode: "number" }).notNull(),
    hourUtc: integer("hour_utc", { mode: "number" }).notNull(),
    minutes: integer("minutes").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.weekdayUtc, table.hourUtc] })],
);

/**
 * Durable mirror of the in-memory active-voice-session map (src/plugins/stats/functions/voice.ts).
 * Without this, a bot restart mid-session had no way to know when someone actually joined, so it
 * just restarted the clock from the moment the process came back up — silently dropping whatever
 * time they'd already spent in voice before the restart. Written on join/channel-switch, deleted
 * on flush; on boot, anyone still connected to the same channel their row remembers gets their
 * real `joinedAt` back instead of a reset one.
 */
export const voiceActiveSessions = sqliteTable(
  "voice_active_sessions",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    channelId: text("channel_id").notNull(),
    joinedAt: integer("joined_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const autoreactionState = sqliteTable(
  "autoreaction_state",
  {
    guildId: text("guild_id").notNull(),
    ruleId: integer("rule_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageCount: integer("message_count").notNull().default(0),
    lastTriggeredAt: integer("last_triggered_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.ruleId, table.channelId] })],
);

export const autoreplyState = sqliteTable(
  "autoreply_state",
  {
    guildId: text("guild_id").notNull(),
    ruleId: integer("rule_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageCount: integer("message_count").notNull().default(0),
    lastTriggeredAt: integer("last_triggered_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.ruleId, table.channelId] })],
);

export const autothreadState = sqliteTable(
  "autothread_state",
  {
    guildId: text("guild_id").notNull(),
    ruleId: integer("rule_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageCount: integer("message_count").notNull().default(0),
    lastTriggeredAt: integer("last_triggered_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.ruleId, table.channelId] })],
);

export const counters = sqliteTable(
  "counters",
  {
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    value: integer("value").notNull().default(0),
    // Unused since counters moved to dashboard config (each entry carries its
    // own `metric` there); kept to avoid a destructive column drop.
    counterType: text("counter_type").notNull().default("custom"),
    // Last time a channel_name/voice_name counter actually renamed its
    // channel, so the refresh sweep can respect Discord's rename rate limit.
    lastRenamedAt: integer("last_renamed_at"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.name] })],
);

export const companionRooms = sqliteTable(
  "companion_rooms",
  {
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    ownerId: text("owner_id").notNull().default(""),
    setupId: text("setup_id").notNull().default(""),
    textChannelId: text("text_channel_id").notNull().default(""),
    interfaceMessageId: text("interface_message_id").notNull().default(""),
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
    ghosted: integer("ghosted", { mode: "boolean" }).notNull().default(false),
    seq: integer("seq", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.channelId] })],
);

export const dreamCommands = sqliteTable(
  "dream_commands",
  {
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    /** JSON-serialized CommandProgram (a reply, text or embed) built on the website. */
    program: text("program").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** Who first built the command. */
    ownerId: text("owner_id"),
    /** Whose Discord permissions the command runs with (re-checked on every run). */
    lastEditorId: text("last_editor_id"),
    /** Set when a run was refused because the builder lost a permission; cleared on save. */
    healthJson: text("health_json"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.name] }), index("dream_commands_created_by").on(table.createdBy)],
);

/** Recent runs of each custom command (pruned to the last 50 per command). */
export const dreamCommandRuns = sqliteTable(
  "dream_command_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    userId: text("user_id").notNull(),
    channelId: text("channel_id"),
    trigger: text("trigger").notNull(),
    status: text("status").notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    durationMs: integer("duration_ms").notNull().default(0),
    steps: integer("steps").notNull().default(0),
    failedStepId: text("failed_step_id"),
    error: text("error"),
  },
  (table) => [
    index("dream_command_runs_cmd").on(table.guildId, table.commandName, table.id),
    index("dream_command_runs_started").on(table.guildId, table.startedAt),
  ],
);

/** Buttons, menus and forms a custom command posted, with their saved run state. */
export const dreamCommandFollowups = sqliteTable(
  "dream_command_followups",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    kind: text("kind").notNull(),
    messageId: text("message_id"),
    state: text("state").notNull(),
    uses: integer("uses").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("dream_command_followups_guild").on(table.guildId, table.createdAt),
    index("dream_command_followups_expiry").on(table.expiresAt),
  ],
);

/** Custom command runs paused by a long Wait step. */
export const dreamCommandJobs = sqliteTable(
  "dream_command_jobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    resumeAt: integer("resume_at", { mode: "timestamp_ms" }).notNull(),
    state: text("state").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("dream_command_jobs_due").on(table.resumeAt)],
);

/** Daily use counters for custom command usage limits (user_id "" = the whole server). */
export const dreamCommandDailyUses = sqliteTable(
  "dream_command_daily_uses",
  {
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    userId: text("user_id").notNull(),
    day: text("day").notNull(),
    uses: integer("uses").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.commandName, table.userId, table.day] })],
);

/** Channels and roles custom commands created, for the per-server hourly cap. */
export const dreamCommandCreations = sqliteTable(
  "dream_command_creations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    kind: text("kind").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("dream_command_creations_guild").on(table.guildId, table.createdAt)],
);

/** Persisted audit log events for Discord channel + dashboard Logs. */
export const guildLogEvents = sqliteTable(
  "guild_log_events",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    category: text("category").notNull(),
    eventType: text("event_type").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    actorId: text("actor_id"),
    targetId: text("target_id"),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    caseId: integer("case_id", { mode: "number" }),
    payload: text("payload").notNull().default("{}"),
    discordMessageId: text("discord_message_id"),
  },
  (table) => [index("guild_log_events_guild_created").on(table.guildId, table.createdAt)],
);

/** Pending/resolved guild bot avatar/banner changes awaiting staff approval. */
export const botAvatarRequests = sqliteTable(
  "bot_avatar_requests",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    requesterId: text("requester_id").notNull(),
    /** Discord channel id, or `dashboard` when submitted from the website. */
    requestChannelId: text("request_channel_id").notNull(),
    requestMessageId: text("request_message_id"),
    reviewMessageId: text("review_message_id"),
    /** Base64-encoded normalized PNG (avatar 512×512, banner 680×240). */
    avatarPng: text("avatar_png").notNull(),
    /** avatar | banner */
    kind: text("kind").notNull().default("avatar"),
    /** pending | approved | denied | failed | cancelled | superseded */
    status: text("status").notNull().default("pending"),
    reviewerId: text("reviewer_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (table) => [index("bot_avatar_requests_guild").on(table.guildId)],
);

/**
 * Last-known guild bot nickname, bio, and applied brand images — the "draft" the dashboard
 * edits. Independent of what's actually live on Discord right now: bot_customisation's enabled
 * toggle decides whether the live per-guild bot profile mirrors this draft or sits at Discord's
 * default, so these columns stay put across an enable/disable flip either way.
 */
export const botGuildProfiles = sqliteTable("bot_guild_profiles", {
  guildId: text("guild_id").primaryKey(),
  /** Empty string if cleared, null if never stored. */
  nick: text("nick"),
  bio: text("bio"),
  /** Base64 PNG, empty string if cleared, null if never stored. */
  avatarPng: text("avatar_png"),
  /** Base64 PNG, empty string if cleared, null if never stored. */
  bannerPng: text("banner_png"),
  /** JSON display name style, null when cleared or never set. */
  nameStyle: text("name_style"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  updatedBy: text("updated_by"),
});

/** Server reviews submitted via /review. */
export const reviews = sqliteTable(
  "reviews",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    rating: integer("rating", { mode: "number" }).notNull(),
    content: text("content").notNull().default(""),
    anonymous: integer("anonymous", { mode: "boolean" }).notNull().default(false),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    /** Staff reply, shown under the review on its Discord post. */
    reply: text("reply"),
    replyBy: text("reply_by"),
    replyAt: integer("reply_at", { mode: "timestamp" }),
    /** Hidden by staff: kept (and still the member's review), but off Discord and out of the average. */
    hiddenAt: integer("hidden_at", { mode: "timestamp" }),
    hiddenBy: text("hidden_by"),
    /** Featured by staff: listed first and pinned in the reviews channel when the bot can. */
    featuredAt: integer("featured_at", { mode: "timestamp" }),
    featuredBy: text("featured_by"),
  },
  (table) => [index("reviews_guild").on(table.guildId), index("reviews_user").on(table.userId)],
);

/** Community suggestions with staff review and voting. */
export const suggestions = sqliteTable(
  "suggestions",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    suggestionNumber: integer("suggestion_number", { mode: "number" }).notNull(),
    authorId: text("author_id").notNull(),
    content: text("content").notNull(),
    attachmentUrl: text("attachment_url"),
    anonymous: integer("anonymous", { mode: "boolean" }).notNull().default(false),
    /** awaiting_review | approved | denied */
    status: text("status").notNull().default("awaiting_review"),
    /** none | considered | progress | implemented | no */
    displayStatus: text("display_status").notNull().default("none"),
    reviewChannelId: text("review_channel_id"),
    reviewMessageId: text("review_message_id"),
    feedChannelId: text("feed_channel_id"),
    feedMessageId: text("feed_message_id"),
    deniedChannelId: text("denied_channel_id"),
    deniedMessageId: text("denied_message_id"),
    archiveChannelId: text("archive_channel_id"),
    archiveMessageId: text("archive_message_id"),
    staffActorId: text("staff_actor_id"),
    denialReason: text("denial_reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    implementedAt: integer("implemented_at", { mode: "timestamp" }),
  },
  (table) => [
    index("suggestions_guild_number").on(table.guildId, table.suggestionNumber),
    index("suggestions_author").on(table.authorId),
  ],
);

export const suggestionVotes = sqliteTable(
  "suggestion_votes",
  {
    suggestionId: integer("suggestion_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    /** up | mid | down */
    value: text("value").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.suggestionId, table.userId] })],
);

export const suggestionComments = sqliteTable("suggestion_comments", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  suggestionId: integer("suggestion_id", { mode: "number" }).notNull(),
  authorId: text("author_id").notNull(),
  content: text("content").notNull(),
  anonymous: integer("anonymous", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const suggestionBlocks = sqliteTable(
  "suggestion_blocks",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    reason: text("reason"),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const suggestionFollows = sqliteTable(
  "suggestion_follows",
  {
    suggestionId: integer("suggestion_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.suggestionId, table.userId] })],
);

/** Dashboard custom charts saved per guild (stats page). */
export const guildCustomCharts = sqliteTable(
  "guild_custom_charts",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    title: text("title").notNull(),
    chartType: text("chart_type").notNull(),
    definitionJson: text("definition_json").notNull(),
    sortOrder: integer("sort_order", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("guild_custom_charts_guild").on(table.guildId)],
);

/** Rolling automod rule hits used for escalation ladders. */
export const automodHits = sqliteTable(
  "automod_hits",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    ruleId: text("rule_id").notNull(),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("automod_hits_guild_user").on(table.guildId, table.userId),
    index("automod_hits_guild_rule_created").on(table.guildId, table.ruleId, table.createdAt),
  ],
);

/** Per-guild daily slash/custom command uses. */
export const commandUsageDaily = sqliteTable(
  "command_usage_daily",
  {
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    statDate: text("stat_date").notNull(),
    uses: integer("uses").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.commandName, table.statDate] })],
);

/** Per-guild lifetime command uses. */
export const commandUsageTotals = sqliteTable(
  "command_usage_totals",
  {
    guildId: text("guild_id").notNull(),
    commandName: text("command_name").notNull(),
    uses: integer("uses").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.commandName] })],
);

/** Website/Discord user preferences (accent color, public profile bio/visibility, etc.). */
export const userProfiles = sqliteTable("user_profiles", {
  userId: text("user_id").primaryKey(),
  accentColor: text("accent_color"),
  bio: text("bio"),
  profileVisible: integer("profile_visible", { mode: "boolean" }).notNull().default(true),
  /** Show the plane/airline trading card collection on the public profile page. Off by default. */
  showTradingCards: integer("show_trading_cards", { mode: "boolean" }).notNull().default(false),
  /** Hide the "As seen in these servers" section on the public profile page. Off by default. */
  hideServersSection: integer("hide_servers_section", { mode: "boolean" }).notNull().default(false),
  /** Show the user's own Discord avatar decoration over their avatar (profile page and /profile
   *  card). On by default (migration 0160). */
  showAvatarDecoration: integer("show_avatar_decoration", { mode: "boolean" }).notNull().default(true),
  /** Show Avia, the help assistant, on dashboard pages. On by default; turned off in account settings. */
  aviaDashboard: integer("avia_dashboard", { mode: "boolean" }).notNull().default(true),
  /** Ghost Mode: hide this user's cross-server activity from other people. Display only: nothing
   *  stops being tracked. Expires on its own once `ghostUntil` passes (null = until turned off). */
  ghostMode: integer("ghost_mode", { mode: "boolean" }).notNull().default(false),
  ghostUntil: integer("ghost_until", { mode: "timestamp" }),
  /** Leave this user off every leaderboard (global and per-server), with or without Ghost Mode. */
  ghostHideLeaderboards: integer("ghost_hide_leaderboards", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** People who still see a Ghost Mode user's live data (capped per user, see core/privacy). */
export const ghostModeAllowlist = sqliteTable(
  "ghost_mode_allowlist",
  {
    userId: text("user_id").notNull(),
    viewerId: text("viewer_id").notNull(),
    addedAt: integer("added_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.viewerId] }), index("ghost_mode_allowlist_viewer").on(table.viewerId)],
);

/** The last complete build of each public leaderboard, served after a restart (bridge/leaderboardCache.ts). */
export const leaderboardCache = sqliteTable("leaderboard_cache", {
  key: text("key").primaryKey(),
  payload: text("payload").notNull(),
  builtAt: integer("built_at", { mode: "number" }).notNull(),
});

/** Durable Discord identity cache for leaderboard rows (bridge/identityStore.ts). */
export const userIdentityCache = sqliteTable("user_identity_cache", {
  userId: text("user_id").primaryKey(),
  username: text("username"),
  globalName: text("global_name"),
  avatar: text("avatar"),
  banner: text("banner"),
  /** Deleted or unknown account: never shown. */
  gone: integer("gone", { mode: "boolean" }).notNull().default(false),
  /** Last full Discord API fetch (ms); 0 = only seen in the gateway cache, banner not known yet. */
  fetchedAt: integer("fetched_at", { mode: "number" }).notNull().default(0),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/** Platform-wide badge definitions (Developer, Dreamliner One Supporter, etc.), superuser-managed. */
export const badgeDefinitions = sqliteTable("badge_definitions", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  icon: text("icon").notNull().default(""),
  /** Base64-encoded PNG, uploaded by a superuser. Falls back to `icon` (emoji/glyph) when unset. */
  iconImage: text("icon_image"),
  colorHex: text("color_hex"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Lifetime count of messages a user has sent per UTC hour-of-day (0-23), for "active hours". */
export const userHourlyActivity = sqliteTable(
  "user_hourly_activity",
  {
    userId: text("user_id").notNull(),
    hourUtc: integer("hour_utc", { mode: "number" }).notNull(),
    count: integer("count", { mode: "number" }).notNull().default(0),
    /** `count` at 00:00 UTC on `dayStartDate` (trigger-maintained, migration 0152). */
    dayStartCount: integer("day_start_count", { mode: "number" }),
    dayStartDate: text("day_start_date"),
  },
  (table) => [primaryKey({ columns: [table.userId, table.hourUtc] })],
);

/** Badges assigned to a user, and whether/where they show on the user's public profile. */
export const userBadges = sqliteTable(
  "user_badges",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    badgeId: integer("badge_id", { mode: "number" }).notNull(),
    assignedAt: integer("assigned_at", { mode: "timestamp" }).notNull(),
    assignedBy: text("assigned_by").notNull(),
    displayed: integer("displayed", { mode: "boolean" }).notNull().default(true),
    displayOrder: integer("display_order", { mode: "number" }).notNull().default(0),
  },
  (table) => [uniqueIndex("user_badges_user_badge_idx").on(table.userId, table.badgeId)],
);

/** Periodic Discord gateway ping / uptime samples for the public status page. */
export const botStatusSamples = sqliteTable("bot_status_samples", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  sampledAt: integer("sampled_at", { mode: "number" }).notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull().default(true),
  wsPingMs: integer("ws_ping_ms", { mode: "number" }),
  /** Cached guild count at sample time — backs the public status page's "Servers" chart,
   *  nullable so old rows recorded before this column existed don't need backfilling. */
  guildCount: integer("guild_count", { mode: "number" }),
  /** Process RSS at sample time, in MB — backs the public status page's "RAM usage" spark.
   *  Nullable for the same backfill reason as guildCount above. */
  ramUsageMb: integer("ram_usage_mb", { mode: "number" }),
  /** Lavalink node snapshot at sample time — backs the public status page's Lavalink panel.
   *  Null whenever music isn't configured or the node wasn't connected at sample time, same
   *  backfill/unavailable reasoning as the other nullable columns here. */
  lavalinkPlayers: integer("lavalink_players", { mode: "number" }),
  lavalinkPlayingPlayers: integer("lavalink_playing_players", { mode: "number" }),
  lavalinkMemoryUsedMb: integer("lavalink_memory_used_mb", { mode: "number" }),
  lavalinkCpuLoadPct: real("lavalink_cpu_load_pct"),
  /** Process health over the minute before the sample (migration 0132): CPU as % of one core,
   *  event-loop delay p99 in ms, V8 heap in use, and commands run. Null on older rows. */
  cpuPct: real("cpu_pct"),
  eventLoopMs: real("event_loop_ms"),
  heapUsedMb: integer("heap_used_mb", { mode: "number" }),
  commands: integer("commands", { mode: "number" }),
});

/** Daily rollup of bot status samples (uptime % + avg ping). */
export const botStatusDaily = sqliteTable("bot_status_daily", {
  statDate: text("stat_date").primaryKey(),
  upSamples: integer("up_samples", { mode: "number" }).notNull().default(0),
  downSamples: integer("down_samples", { mode: "number" }).notNull().default(0),
  pingSum: integer("ping_sum", { mode: "number" }).notNull().default(0),
  pingCount: integer("ping_count", { mode: "number" }).notNull().default(0),
  pingMax: integer("ping_max", { mode: "number" }).notNull().default(0),
});

/** Per-guild Dreamliner One subscription (platform-managed). */
export const guildOneSubscriptions = sqliteTable("guild_one_subscriptions", {
  guildId: text("guild_id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  note: text("note"),
  grantedBy: text("granted_by").notNull(),
  grantedAt: integer("granted_at", { mode: "timestamp" }).notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

/** Discord guild-SKU entitlements for Dreamliner One. */
export const guildOneEntitlements = sqliteTable("guild_one_entitlements", {
  entitlementId: text("entitlement_id").primaryKey(),
  guildId: text("guild_id").notNull(),
  skuId: text("sku_id").notNull(),
  userId: text("user_id"),
  startsAt: integer("starts_at", { mode: "timestamp" }),
  endsAt: integer("ends_at", { mode: "timestamp" }),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Per-guild free-tier usage for AI features (shared across every AI feature, not per-feature).
 * Dreamliner One servers bypass this entirely — see isDreamlinerOneActive(). */
export const guildAiUsage = sqliteTable("guild_ai_usage", {
  guildId: text("guild_id").primaryKey(),
  freeUsesConsumed: integer("free_uses_consumed").notNull().default(0),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
});

/** Complimentary Dreamliner One codes created from the superuser dashboard. */
export const oneDiscountCodes = sqliteTable("one_discount_codes", {
  code: text("code").primaryKey(),
  label: text("label"),
  days: integer("days", { mode: "number" }),
  maxRedemptions: integer("max_redemptions", { mode: "number" }),
  redemptionCount: integer("redemption_count", { mode: "number" }).notNull().default(0),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

export const oneDiscountRedemptions = sqliteTable("one_discount_redemptions", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  code: text("code").notNull(),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  redeemedAt: integer("redeemed_at", { mode: "timestamp" }).notNull(),
});

/**
 * Dreamliner One gift links (migration 0170, docs/one-gifts.md). Only a SHA-256 hash of the code
 * is stored. `days` null means forever. Redemptions grant through `guild_one_subscriptions`.
 */
export const oneGiftLinks = sqliteTable(
  "one_gift_links",
  {
    id: text("id").primaryKey(),
    codeHash: text("code_hash").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    days: integer("days"),
    maxUses: integer("max_uses").notNull().default(1),
    uses: integer("uses").notNull().default(0),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    note: text("note"),
  },
  (table) => [
    uniqueIndex("one_gift_links_code_hash").on(table.codeHash),
    index("one_gift_links_created").on(table.createdAt),
  ],
);

/** One row per redemption. `user_id` is cleared on erase (the link's use stays counted). */
export const oneGiftRedemptions = sqliteTable(
  "one_gift_redemptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    linkId: text("link_id").notNull(),
    userId: text("user_id"),
    guildId: text("guild_id").notNull(),
    redeemedAt: integer("redeemed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("one_gift_redemptions_link_user").on(table.linkId, table.userId),
    index("one_gift_redemptions_user").on(table.userId),
  ],
);

/**
 * Dreamliner One bought on the website through Stripe (migration 0167). Stripe is the authority:
 * the website verifies each webhook, re-reads the subscription from Stripe and forwards a snapshot
 * here (src/core/billing/stripeOne.ts). The bot never holds a Stripe key.
 */

/** One Stripe Customer per Discord user, reused on later purchases. `user_id` is cleared (and
 *  `anonymised_at` set) when the user erases their data and has nothing live left. */
export const stripeCustomers = sqliteTable(
  "stripe_customers",
  {
    customerId: text("customer_id").primaryKey(),
    userId: text("user_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    anonymisedAt: integer("anonymised_at", { mode: "timestamp_ms" }),
  },
  (table) => [uniqueIndex("stripe_customers_user").on(table.userId)],
);

/** The latest known state of each Stripe subscription (quantity = One seats). */
export const stripeSubscriptions = sqliteTable(
  "stripe_subscriptions",
  {
    subscriptionId: text("subscription_id").primaryKey(),
    customerId: text("customer_id").notNull(),
    userId: text("user_id"),
    /** Stripe's status: active | trialing | past_due | unpaid | canceled | incomplete | ... */
    status: text("status").notNull(),
    priceId: text("price_id"),
    /** month | year */
    interval: text("interval"),
    quantity: integer("quantity").notNull().default(1),
    currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
    cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
    canceledAt: integer("canceled_at", { mode: "timestamp_ms" }),
    /** When the subscription first went past_due/unpaid (the grace period counts from here). */
    pastDueSince: integer("past_due_since", { mode: "timestamp_ms" }),
    /** When the snapshot stored here was read from Stripe, so an older read never overwrites a newer one. */
    syncedAt: integer("synced_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("stripe_subscriptions_user").on(table.userId),
    index("stripe_subscriptions_customer").on(table.customerId),
  ],
);

/** One row per seat of a subscription (rows = quantity). A seat gives one server Dreamliner One. */
export const stripeOneSeats = sqliteTable(
  "stripe_one_seats",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    subscriptionId: text("subscription_id").notNull(),
    guildId: text("guild_id"),
    /** The server the seat had most recently (kept after unassigning, for the move cooldown). */
    lastGuildId: text("last_guild_id"),
    assignedBy: text("assigned_by"),
    assignedAt: integer("assigned_at", { mode: "timestamp_ms" }),
    /** Last time the seat moved to a different server (at most once per cooldown). */
    movedAt: integer("moved_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("stripe_one_seats_subscription").on(table.subscriptionId),
    index("stripe_one_seats_guild").on(table.guildId),
  ],
);

/** Stripe webhook events already applied, so a redelivery never runs twice. */
export const stripeEvents = sqliteTable("stripe_events", {
  eventId: text("event_id").primaryKey(),
  type: text("type").notNull(),
  processedAt: integer("processed_at", { mode: "timestamp_ms" }).notNull(),
});

/** Join welcome messages tracked for early-leave delete + wave tallies. */
export const welcomeJoinMessages = sqliteTable("welcome_join_messages", {
  messageId: text("message_id").primaryKey(),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  memberId: text("member_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  waveEnabled: integer("wave_enabled", { mode: "boolean" }).notNull().default(false),
  waveCount: integer("wave_count", { mode: "number" }).notNull().default(0),
  waverIds: text("waver_ids").notNull().default("[]"),
});

/** Members waiting to complete Passport verification. */
export const passportPending = sqliteTable(
  "passport_pending",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    joinedAt: integer("joined_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    pingMessageId: text("ping_message_id"),
    pingChannelId: text("ping_channel_id"),
    status: text("status").notNull().default("pending"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** Completed Passport verifications. */
export const passportVerifications = sqliteTable(
  "passport_verifications",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    verifiedAt: integer("verified_at", { mode: "timestamp" }).notNull(),
    method: text("method").notNull().default("web"),
    accountCreatedAt: integer("account_created_at", { mode: "timestamp" }),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/**
 * Network signal captured at the moment of a web Passport verification, used to
 * cluster likely alt accounts within a guild (see `functions/altMatching.ts`).
 * Raw IP/geo fields are bot-internal only — never returned by the bridge.
 */
export const passportNetworkSignals = sqliteTable(
  "passport_network_signals",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    ipAddress: text("ip_address").notNull(),
    country: text("country"),
    region: text("region"),
    city: text("city"),
    verifiedAt: integer("verified_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    index("passport_network_signals_guild").on(table.guildId),
  ],
);

/** A guild owner's "these two aren't alts" call, excluded from future alt clusters. */
export const passportAltDismissals = sqliteTable(
  "passport_alt_dismissals",
  {
    guildId: text("guild_id").notNull(),
    userIdA: text("user_id_a").notNull(),
    userIdB: text("user_id_b").notNull(),
    dismissedAt: integer("dismissed_at", { mode: "timestamp" }).notNull(),
    dismissedBy: text("dismissed_by").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userIdA, table.userIdB] })],
);

// --- Economy -----------------------------------------------------------------
// Two independent ledgers: a bot-wide global economy ("coins") and a per-guild
// server economy whose name/symbol/rates are configured per guild.

export const economyGlobalAccounts = sqliteTable("economy_global_accounts", {
  userId: text("user_id").primaryKey(),
  balance: real("balance").notNull().default(0),
  lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
  lastDailyAt: integer("last_daily_at", { mode: "timestamp" }),
  dailyStreak: integer("daily_streak", { mode: "number" }).notNull().default(0),
  /** Balance/streak as of 00:00 UTC on `dayStartDate`, shown to other people (trigger-maintained,
   *  migration 0152). */
  dayStartBalance: real("day_start_balance"),
  dayStartStreak: integer("day_start_streak", { mode: "number" }),
  dayStartLastDailyAt: integer("day_start_last_daily_at", { mode: "timestamp" }),
  dayStartDate: text("day_start_date"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  // Streaks board (migration 0157).
  index("economy_global_accounts_streak").on(table.dailyStreak, table.lastDailyAt),
]);

export const economyServerAccounts = sqliteTable(
  "economy_server_accounts",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    balance: real("balance").notNull().default(0),
    lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
    lastDailyAt: integer("last_daily_at", { mode: "timestamp" }),
    dailyStreak: integer("daily_streak", { mode: "number" }).notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    // Per-server Streaks board (migration 0157).
    index("economy_server_accounts_guild_streak").on(table.guildId, table.dailyStreak, table.lastDailyAt),
  ],
);

export const tickets = sqliteTable(
  "tickets",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    panelId: text("panel_id").notNull(),
    categoryId: text("category_id").notNull(),
    number: integer("number", { mode: "number" }).notNull(),
    channelId: text("channel_id").notNull(),
    threadId: text("thread_id"),
    mode: text("mode").notNull().default("channel"),
    openerId: text("opener_id").notNull(),
    claimedBy: text("claimed_by"),
    status: text("status").notNull().default("open"),
    priority: text("priority").notNull().default("medium"),
    formResponses: text("form_responses").notNull().default("[]"),
    memberIds: text("member_ids").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    closedAt: integer("closed_at", { mode: "timestamp" }),
    closedBy: text("closed_by"),
    closeReason: text("close_reason"),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp" }).notNull(),
    ratingScore: integer("rating_score", { mode: "number" }),
    ratingComment: text("rating_comment"),
    lastStaffReplyAt: integer("last_staff_reply_at", { mode: "timestamp" }),
    escalationStep: integer("escalation_step", { mode: "number" }).notNull().default(-1),
    /** Work-in-progress status shown alongside open/closed (e.g. "awaiting_response"). Null = no special status. */
    subStatus: text("sub_status"),
    /** First time any staff member replied — set once, never overwritten. Powers the response-time stat. */
    firstStaffReplyAt: integer("first_staff_reply_at", { mode: "timestamp" }),
    /** Who sent that first staff reply — the response-time stat is attributed to them specifically. */
    firstResponderId: text("first_responder_id"),
  },
  (table) => [index("tickets_guild").on(table.guildId)],
);

export const ticketTranscripts = sqliteTable(
  "ticket_transcripts",
  {
    id: text("id").primaryKey(),
    ticketId: integer("ticket_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    payload: text("payload").notNull(),
  },
  (table) => [index("ticket_transcripts_guild").on(table.guildId)],
);

/**
 * Notifications (`social` plugin) feeds engine. One `feed_sources` row per unique upstream (a
 * YouTube channel, a Twitch streamer, an RSS URL, a Steam app, a catalogue newswire...), polled
 * once and fanned out to every server subscribed to it.
 */
export const feedSources = sqliteTable(
  "feed_sources",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    /** youtube | twitch | rss | steam | github | statuspage | newswire */
    type: text("type").notNull(),
    /** Unique: type plus the normalised URL, app id, channel id or catalogue key. */
    key: text("key").notNull(),
    /** JSON, adapter-specific (url, appId, channelId, catalogue key...). */
    config: text("config").notNull().default("{}"),
    title: text("title").notNull().default(""),
    iconUrl: text("icon_url"),
    siteUrl: text("site_url"),
    /** JSON, adapter-owned bookkeeping (Twitch live session, first-fetch baseline watermark). */
    state: text("state").notNull().default("{}"),
    etag: text("etag"),
    lastModified: text("last_modified"),
    contentHash: text("content_hash"),
    nextCheckAt: integer("next_check_at", { mode: "timestamp" }).notNull(),
    intervalS: integer("interval_s", { mode: "number" }).notNull().default(900),
    failCount: integer("fail_count", { mode: "number" }).notNull().default(0),
    lastError: text("last_error"),
    /** Set when the source auto-disabled after repeated failures; the dashboard shows it. */
    disabledReason: text("disabled_reason"),
    lastOkAt: integer("last_ok_at", { mode: "timestamp" }),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("feed_sources_key").on(table.key), index("feed_sources_due").on(table.nextCheckAt)],
);

/** One per server feed (replaces social_youtube_watchers / social_twitch_watchers). */
export const feedSubscriptions = sqliteTable(
  "feed_subscriptions",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    sourceId: integer("source_id", { mode: "number" }).notNull(),
    channelId: text("channel_id").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** JSON FeedMessage (text with tokens, optional card, link buttons). */
    message: text("message").notNull().default("{}"),
    /** JSON string[] of role IDs to ping. */
    mentionRoleIds: text("mention_role_ids").notNull().default("[]"),
    /** JSON FeedFilters. */
    filters: text("filters").notNull().default("{}"),
    /** JSON FeedOptions (quiet hours, cooldown, Twitch end action, milestones...). */
    options: text("options").notNull().default("{}"),
    /** Items with an id at or below this were already there when the server subscribed. */
    cursorItemId: integer("cursor_item_id", { mode: "number" }).notNull().default(0),
    /** All-time notifications sent (deliveries themselves are pruned after 180 days). */
    deliveredCount: integer("delivered_count", { mode: "number" }).notNull().default(0),
    /** "youtube:<id>" / "twitch:<id>" for rows converted from the old watcher tables. */
    legacyRef: text("legacy_ref"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("feed_subscriptions_guild").on(table.guildId), index("feed_subscriptions_source").on(table.sourceId)],
);

/** Every item a source has produced (deduped per source on `item_key`). */
export const feedItems = sqliteTable(
  "feed_items",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    sourceId: integer("source_id", { mode: "number" }).notNull(),
    itemKey: text("item_key").notNull(),
    title: text("title").notNull().default(""),
    url: text("url").notNull().default(""),
    imageUrl: text("image_url"),
    summary: text("summary").notNull().default(""),
    author: text("author"),
    /** JSON string[] (categories / tags). */
    tags: text("tags").notNull().default("[]"),
    publishedAt: integer("published_at", { mode: "timestamp" }),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    /** Already there on the source's first fetch: stored for dedupe, never posted. */
    baseline: integer("baseline", { mode: "boolean" }).notNull().default(false),
    /** JSON, type-specific extras (YouTube kind, Twitch game/viewers...). */
    payload: text("payload").notNull().default("{}"),
  },
  (table) => [uniqueIndex("feed_items_source_key").on(table.sourceId, table.itemKey), index("feed_items_source_id").on(table.sourceId, table.id)],
);

/** One row per (subscription, item): the unique key is the dedupe, so a send can never repeat. */
export const feedDeliveries = sqliteTable(
  "feed_deliveries",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    subscriptionId: integer("subscription_id", { mode: "number" }).notNull(),
    itemId: integer("item_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    /** pending | sent | failed | filtered | continued */
    status: text("status").notNull(),
    attempts: integer("attempts", { mode: "number" }).notNull().default(0),
    error: text("error"),
    /** JSON extras (Twitch peakViewers / gameName / startedAt / endedAt in ms, filter reason). */
    payload: text("payload").notNull().default("{}"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("feed_deliveries_sub_item").on(table.subscriptionId, table.itemId),
    index("feed_deliveries_guild_created").on(table.guildId, table.createdAt),
    index("feed_deliveries_sub_created").on(table.subscriptionId, table.createdAt),
    index("feed_deliveries_created").on(table.createdAt),
  ],
);

/** Dashboard-configured Bluesky accounts to post into a Discord channel (the Bluesky plugin). */
export const blueskyFeeds = sqliteTable(
  "bluesky_feeds",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    discordChannelId: text("discord_channel_id").notNull(),
    did: text("did").notNull(),
    handle: text("handle").notNull(),
    displayName: text("display_name").notNull().default(""),
    avatarUrl: text("avatar_url"),
    messageContent: text("message_content").notNull().default(""),
    /** JSON string[] of role IDs to ping. */
    mentionRoleIds: text("mention_role_ids").notNull().default("[]"),
    /** JSON-serialized BlueskyFeedOptions (filters + card look). */
    options: text("options").notNull(),
    lastPostAt: integer("last_post_at", { mode: "timestamp" }),
    /** All-time posts delivered (deliveries themselves are pruned after 180 days). */
    deliveredCount: integer("delivered_count", { mode: "number" }).notNull().default(0),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("bluesky_feeds_guild").on(table.guildId), index("bluesky_feeds_did").on(table.did)],
);

/** Every Bluesky post card the bot sent (feed notifications and pasted-link cards). Dedupes
 *  deliveries and maps a Discord message or button back to the Bluesky post it shows. */
export const blueskyDeliveries = sqliteTable(
  "bluesky_deliveries",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    /** Null for pasted-link cards, which don't belong to a feed. */
    feedId: integer("feed_id", { mode: "number" }),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
    postUri: text("post_uri").notNull(),
    postCid: text("post_cid").notNull(),
    /** Net Like / Repost presses from Discord (buttons and 💙 reactions) on this card. */
    likeCount: integer("like_count", { mode: "number" }).notNull().default(0),
    repostCount: integer("repost_count", { mode: "number" }).notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("bluesky_deliveries_feed_post").on(table.feedId, table.postUri),
    index("bluesky_deliveries_message").on(table.messageId),
    index("bluesky_deliveries_created").on(table.createdAt),
    index("bluesky_deliveries_guild_created").on(table.guildId, table.createdAt),
  ],
);

/** Global per-account Bluesky connection (not per-guild), made through AT Protocol OAuth from the
 *  website account page. Lets the member like, repost and follow from Discord. */
export const blueskyAccounts = sqliteTable("bluesky_accounts", {
  discordUserId: text("discord_user_id").primaryKey(),
  did: text("did").notNull(),
  handle: text("handle").notNull(),
  displayName: text("display_name").notNull().default(""),
  avatarUrl: text("avatar_url"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Backing store for the AT Protocol OAuth client (`kind` = "session" keyed by DID, or "state"
 *  keyed by the pending authorization's state). Values are encrypted with core/secretBox.ts. */
export const blueskyOauthStore = sqliteTable(
  "bluesky_oauth_store",
  {
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.key] })],
);

/** Likes, reposts and follows a member made from Discord, so pressing the button again (or
 *  removing the reaction) can delete the exact record it created. */
export const blueskyActions = sqliteTable(
  "bluesky_actions",
  {
    discordUserId: text("discord_user_id").notNull(),
    subjectUri: text("subject_uri").notNull(),
    kind: text("kind").notNull(),
    recordUri: text("record_uri").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.discordUserId, table.subjectUri, table.kind] })],
);

/** Single-row Jetstream resume point, so a restart picks up posts made while the bot was down. */
export const blueskyStreamState = sqliteTable("bluesky_stream_state", {
  id: text("id").primaryKey().default("global"),
  cursor: integer("cursor", { mode: "number" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const ticketBlacklist = sqliteTable(
  "ticket_blacklist",
  {
    guildId: text("guild_id").notNull(),
    targetId: text("target_id").notNull(),
    targetType: text("target_type").notNull(),
    reason: text("reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.targetId] })],
);

/// --- Plane cards ("The Hangar") -----------------------------------------------
// A global catalog of plane and airline "card types", added by superusers on the dashboard.
// Every owned card is a numbered copy (serial, livery, First Edition flag, level). Coins only
// ever leave the system (packs, the market fee, repaints, hangar slots) or move between players
// (market sales, coins in trades): nothing here creates coins. Parts are a card-only currency.
// See src/plugins/economy/hangar/ and docs/hangar-bridge.md.

export const planeCardTypes = sqliteTable("plane_card_types", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  /** plane | airline: which stat fields apply, see catalog.ts CARD_TYPES. */
  cardType: text("card_type").notNull().default("plane"),
  /** Free-text subtitle shown in card footers: manufacturer for planes, e.g. hub/founded for airlines. */
  subtitle: text("subtitle").notNull().default(""),
  /** common | uncommon | rare | epic | legendary | mythic (see hangar/constants.ts). */
  rarity: text("rarity").notNull().default("common"),
  // Plane-only stats.
  speed: integer("speed", { mode: "number" }).notNull().default(50),
  agility: integer("agility", { mode: "number" }).notNull().default(50),
  passengerCount: integer("passenger_count", { mode: "number" }).notNull().default(0),
  // Airline-only stats.
  reputation: integer("reputation", { mode: "number" }).notNull().default(50),
  fleetSize: integer("fleet_size", { mode: "number" }).notNull().default(0),
  destinations: integer("destinations", { mode: "number" }).notNull().default(0),
  // Shared by both card types.
  safety: integer("safety", { mode: "number" }).notNull().default(50),
  /** File name of the card art in assets/planes/, e.g. "a350.png". */
  imageKey: text("image_key").notNull().default(""),
  /** Disabled cards stay viewable and tradeable but never drop from packs. */
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** Optional cap on how many copies can ever be minted; null means unlimited. */
  printRun: integer("print_run", { mode: "number" }),
  /** Set when the print run runs out (or by hand): retired cards are never minted again. */
  retiredAt: integer("retired_at", { mode: "timestamp" }),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** One numbered card. Serials are per card type and never reused (see planeCardMintCounters). */
export const planeCardCopies = sqliteTable(
  "plane_card_copies",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    cardTypeId: integer("card_type_id", { mode: "number" }).notNull(),
    ownerId: text("owner_id").notNull(),
    serial: integer("serial", { mode: "number" }).notNull(),
    /** standard | gold | prototype */
    livery: text("livery").notNull().default("standard"),
    firstEdition: integer("first_edition", { mode: "boolean" }).notNull().default(false),
    level: integer("level", { mode: "number" }).notNull().default(1),
    xp: integer("xp", { mode: "number" }).notNull().default(0),
    flights: integer("flights", { mode: "number" }).notNull().default(0),
    /** pack | boarding_pass | craft | trade | market | gift | flight | migration */
    obtainedVia: text("obtained_via").notNull(),
    /** listing | trade | flight, null when free. A locked copy can't be salvaged, given, listed or traded. */
    lockedReason: text("locked_reason"),
    /** The listing/trade/flight id holding the lock. */
    lockedRef: integer("locked_ref", { mode: "number" }),
    /** When this copy last started a flight (each copy flies once per UTC day). */
    lastFlightAt: integer("last_flight_at", { mode: "timestamp" }),
    mintedAt: integer("minted_at", { mode: "timestamp" }).notNull(),
    acquiredAt: integer("acquired_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("plane_card_copies_type_serial").on(table.cardTypeId, table.serial),
    index("plane_card_copies_owner").on(table.ownerId, table.cardTypeId),
  ],
);

/** Per card type, the next serial to mint (so minted count = nextSerial - 1). */
export const planeCardMintCounters = sqliteTable("plane_card_mint_counters", {
  cardTypeId: integer("card_type_id", { mode: "number" }).primaryKey(),
  nextSerial: integer("next_serial", { mode: "number" }).notNull().default(1),
});

/** A copy's history: mint, transfers, repaints, levels, flights, listings, salvage. */
export const planeCardCopyEvents = sqliteTable(
  "plane_card_copy_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    copyId: integer("copy_id", { mode: "number" }).notNull(),
    kind: text("kind").notNull(),
    fromUserId: text("from_user_id"),
    toUserId: text("to_user_id"),
    /** Small JSON blob with event details (price, livery change, level, route...). */
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("plane_card_copy_events_copy").on(table.copyId, table.id)],
);

/** Superuser-defined collections ("Fleets"). Completing one pays bonusParts once per user. */
export const planeCardSets = sqliteTable("plane_card_sets", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  bonusParts: integer("bonus_parts", { mode: "number" }).notNull().default(0),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const planeCardSetMembers = sqliteTable(
  "plane_card_set_members",
  {
    setId: integer("set_id", { mode: "number" }).notNull(),
    cardTypeId: integer("card_type_id", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.setId, table.cardTypeId] }), index("plane_card_set_members_card").on(table.cardTypeId)],
);

/** First time a user completed a set (the one-off Parts bonus is paid when this row is written). */
export const planeCardSetCompletions = sqliteTable(
  "plane_card_set_completions",
  {
    userId: text("user_id").notNull(),
    setId: integer("set_id", { mode: "number" }).notNull(),
    completedAt: integer("completed_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.setId] })],
);

/** Pack tiers. Odds are JSON maps of weights (any scale, normalised when drawn). */
export const planeCardPacks = sqliteTable("plane_card_packs", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  /** Global coins. Packs are never sold for Credits. */
  price: real("price").notNull(),
  size: integer("size", { mode: "number" }).notNull(),
  /** JSON { common, uncommon, rare, epic, legendary, mythic } weights. */
  rarityOdds: text("rarity_odds").notNull(),
  /** JSON { standard, gold, prototype } weights. */
  liveryOdds: text("livery_odds").notNull(),
  /** At least one card per pack is this rarity or better (null for none). */
  guaranteeRarity: text("guarantee_rarity"),
  /** Pity: a pityRarity-or-better card is guaranteed within pityAfter cards from this pack. */
  pityRarity: text("pity_rarity"),
  pityAfter: integer("pity_after", { mode: "number" }),
  /** Limited packs only draw cards from this set. */
  featuredSetId: integer("featured_set_id", { mode: "number" }),
  startsAt: integer("starts_at", { mode: "timestamp" }),
  endsAt: integer("ends_at", { mode: "timestamp" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  sortOrder: integer("sort_order", { mode: "number" }).notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Log of every pack opening and boarding pass pull: the "recent pulls" feed and odds checks. */
export const planeCardPackOpenings = sqliteTable(
  "plane_card_pack_openings",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    guildId: text("guild_id").notNull(),
    cost: real("cost").notNull(),
    /** JSON array of plane_card_types ids drawn, in order. */
    planeTypeIds: text("plane_type_ids").notNull().default("[]"),
    /** pack | boarding_pass */
    source: text("source").notNull().default("pack"),
    packKey: text("pack_key"),
    /** JSON [{ copyId, cardTypeId, rarity, livery, forced }] (empty for pre-Hangar openings). */
    pulls: text("pulls").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("plane_card_pack_openings_user_time").on(table.userId, table.createdAt),
    index("plane_card_pack_openings_time").on(table.createdAt),
  ],
);

/** Parts movements. A balance is the sum of a user's deltas (same pattern as store_credit_ledger). */
export const planePartsLedger = sqliteTable(
  "plane_parts_ledger",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    delta: integer("delta", { mode: "number" }).notNull(),
    /** salvage | flight | set_bonus | boarding_streak | craft | upgrade | grant */
    kind: text("kind").notNull(),
    copyId: integer("copy_id", { mode: "number" }),
    ref: text("ref"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("plane_parts_ledger_user").on(table.userId, table.id), index("plane_parts_ledger_kind").on(table.kind)],
);

/** Every global-coin movement made by the card system. Burns (pack, market_fee, repaint,
 *  hangar_slot) have no counterparty; transfers (market_buy/market_sale, trade_out/trade_in)
 *  come in pairs that sum to zero. The ledger's total can never be positive. */
export const planeCoinLedger = sqliteTable(
  "plane_coin_ledger",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    delta: real("delta").notNull(),
    kind: text("kind").notNull(),
    counterpartyId: text("counterparty_id"),
    ref: text("ref"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("plane_coin_ledger_user").on(table.userId, table.id), index("plane_coin_ledger_kind").on(table.kind)],
);

/** Flights: a plane copy (plus an optional airline operator) out on a route. Settled on claim. */
export const planeCardFlights = sqliteTable(
  "plane_card_flights",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    copyId: integer("copy_id", { mode: "number" }).notNull(),
    operatorCopyId: integer("operator_copy_id", { mode: "number" }),
    route: text("route").notNull(),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp" }).notNull(),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    /** JSON { parts, xp, levelsGained, bonusCopyId } once claimed. */
    reward: text("reward"),
  },
  (table) => [index("plane_card_flights_user").on(table.userId, table.claimedAt), index("plane_card_flights_claimed").on(table.claimedAt)],
);

/** Two-sided offers of copies plus coins. 48h expiry; settled atomically on accept. */
export const planeCardTrades = sqliteTable(
  "plane_card_trades",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    fromUserId: text("from_user_id").notNull(),
    toUserId: text("to_user_id").notNull(),
    fromCoins: real("from_coins").notNull().default(0),
    toCoins: real("to_coins").notNull().default(0),
    /** pending | accepted | declined | cancelled | countered | expired | failed */
    status: text("status").notNull().default("pending"),
    parentTradeId: integer("parent_trade_id", { mode: "number" }),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (table) => [
    index("plane_card_trades_from").on(table.fromUserId, table.status),
    index("plane_card_trades_to").on(table.toUserId, table.status),
    index("plane_card_trades_status").on(table.status, table.expiresAt),
  ],
);

export const planeCardTradeItems = sqliteTable(
  "plane_card_trade_items",
  {
    tradeId: integer("trade_id", { mode: "number" }).notNull(),
    copyId: integer("copy_id", { mode: "number" }).notNull(),
    /** from: offered by fromUserId; to: asked of toUserId. */
    side: text("side").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tradeId, table.copyId] })],
);

/** Market listings: one copy for a coin price, 7-day expiry, 5% burned fee on sale. */
export const planeCardListings = sqliteTable(
  "plane_card_listings",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    sellerId: text("seller_id").notNull(),
    copyId: integer("copy_id", { mode: "number" }).notNull(),
    price: real("price").notNull(),
    /** active | sold | cancelled | expired */
    status: text("status").notNull().default("active"),
    buyerId: text("buyer_id"),
    fee: real("fee"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (table) => [
    index("plane_card_listings_status").on(table.status, table.createdAt),
    index("plane_card_listings_seller").on(table.sellerId, table.status),
    index("plane_card_listings_copy").on(table.copyId, table.status),
  ],
);

/** Per-user Hangar state plus cached score columns (recomputed on every collection change,
 *  read by leaderboards and progression badges). */
export const planeCardUserState = sqliteTable(
  "plane_card_user_state",
  {
    userId: text("user_id").primaryKey(),
    boardingLastAt: integer("boarding_last_at", { mode: "timestamp" }),
    boardingStreak: integer("boarding_streak", { mode: "number" }).notNull().default(0),
    /** JSON { [packKey]: cardsSinceLastPityRarity } */
    pity: text("pity").notNull().default("{}"),
    /** JSON array of up to 3 copy ids. */
    showcase: text("showcase").notNull().default("[]"),
    hangarSlots: integer("hangar_slots", { mode: "number" }).notNull().default(100),
    fleetValue: integer("fleet_value", { mode: "number" }).notNull().default(0),
    setsCompleted: integer("sets_completed", { mode: "number" }).notNull().default(0),
    distinctCards: integer("distinct_cards", { mode: "number" }).notNull().default(0),
    copiesCount: integer("copies_count", { mode: "number" }).notNull().default(0),
    mythicsOwned: integer("mythics_owned", { mode: "number" }).notNull().default(0),
    rarestPoints: integer("rarest_points", { mode: "number" }).notNull().default(0),
    rarestCopyId: integer("rarest_copy_id", { mode: "number" }),
    /** Bumped when the score formula changes, so stale rows get recomputed on boot. */
    scoreVersion: integer("score_version", { mode: "number" }).notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("plane_card_user_state_fleet").on(table.fleetValue),
    index("plane_card_user_state_sets").on(table.setsCompleted),
    index("plane_card_user_state_rarest").on(table.rarestPoints),
  ],
);

/** Global per-account voice preference (not per-guild) — set via /tts voice or the website account page. */
export const ttsUserVoices = sqliteTable("tts_user_voices", {
  userId: text("user_id").primaryKey(),
  voice: text("voice").notNull(),
});

/** Global per-account language preference (not per-guild) — set via /language or the website
 *  account page. Every reply Dreamliner sends that member is translated into this locale;
 *  unset means English. See src/i18n/. */
export const userLocales = sqliteTable("user_locales", {
  userId: text("user_id").primaryKey(),
  locale: text("locale").notNull(),
});

/** Languages Dreamliner can reply in. "en" is a built-in row (English text lives inline in code
 *  as every t() call's fallback, so it has no dictionary of its own); ja/es/tr are seeded
 *  built-ins with a starter dictionary; anything else is a language a platform superuser created
 *  from the dashboard. See src/i18n/registry.ts. */
export const botLanguages = sqliteTable("bot_languages", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  flag: text("flag").notNull().default(""),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  builtIn: integer("built_in", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/** The dictionary: one row per (locale, key) -> translated string. Superuser-editable from the
 *  dashboard (Platform > Languages). A key missing here just falls back to the English text
 *  supplied inline at its t() call site — see src/i18n/catalog.ts. */
export const botTranslations = sqliteTable(
  "bot_translations",
  {
    locale: text("locale").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.locale, table.key] })],
);

/** Per-guild block list — a blacklisted user's messages are never spoken and /tts voice is denied. */
export const ttsBlacklist = sqliteTable(
  "tts_blacklist",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    reason: text("reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** Global (not per-guild) perceptual-hash blocklist for the Image Scanning automod rule.
 *  Platform superuser-managed only (dashboard's /dashboard/scam-images page) — every guild
 *  with the rule enabled matches against this same shared list. `phash` is a 64-bit dHash
 *  as 16 hex chars; see src/plugins/automod/functions/imageHash.ts. */
export const scamImageHashes = sqliteTable("scam_image_hashes", {
  id: text("id").primaryKey(),
  phash: text("phash").notNull(),
  /** Sturdier second fingerprint (imagePrint). Null for entries from before 0192 or added by hash. */
  print: text("print"),
  label: text("label").notNull().default(""),
  addedBy: text("added_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/** Each server's own image lists (Automod image scanning): blocked pictures, and ones marked as fine. Fingerprints only. */
export const guildImageHashes = sqliteTable(
  "guild_image_hashes",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    phash: text("phash").notNull(),
    kind: text("kind").notNull(),
    label: text("label").notNull().default(""),
    addedBy: text("added_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("guild_image_hashes_guild_idx").on(table.guildId)],
);

// --- Global Watchdog ---------------------------------------------------------------
// Platform-wide, superuser-curated watchlist of confirmed bad actors (raid operators,
// scammers, etc.) — same "small superuser-curated platform table" shape as
// scamImageHashes/badgeDefinitions above. Never populated automatically; each server
// opts in independently via its own `global_watchdog_action` config field and decides
// what happens (alert/kick/ban) when a listed user joins. See src/bridge/globalWatchdog.ts.
export const globalWatchdogEntries = sqliteTable("global_watchdog_entries", {
  userId: text("user_id").primaryKey(),
  reason: text("reason").notNull(),
  evidenceUrl: text("evidence_url"),
  addedBy: text("added_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * Site-wide announcement banners shown across the top of the website's home page, superuser-
 * managed from the dashboard (src/bridge/bannerAnnouncements.ts). `kind` picks the banner's
 * visual style on the website (info/success/warning/critical/promo/maintenance) — purely
 * presentational, not validated bot-side beyond being a non-empty string. `startsAt`/`endsAt`
 * schedule when a banner is live in addition to the manual `enabled` switch; both are optional.
 */
export const siteBannerAnnouncements = sqliteTable("site_banner_announcements", {
  id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull().default("info"),
  title: text("title").notNull(),
  body: text("body"),
  ctaLabel: text("cta_label"),
  ctaUrl: text("cta_url"),
  dismissible: integer("dismissible", { mode: "boolean" }).notNull().default(true),
  priority: integer("priority", { mode: "number" }).notNull().default(0),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  startsAt: integer("starts_at", { mode: "timestamp" }),
  endsAt: integer("ends_at", { mode: "timestamp" }),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// --- Frontpage takeovers ----------------------------------------------------------
// Superuser-built replacements for the website's home page hero. The live one is the
// highest-priority enabled row inside its (optional) window. `config` is JSON validated by
// src/bridge/frontpageTakeovers.ts. Migration 0148.
/** Blog posts written by platform superusers on the website (src/core/blog/). The post's cover,
 *  layout and blocks live in docJson; the other columns are what lists and lookups need. */
export const blogPosts = sqliteTable(
  "blog_posts",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    category: text("category").notNull(),
    /** "draft" or "published". A published post with a future publishedAt is scheduled. */
    status: text("status").notNull(),
    featured: integer("featured", { mode: "boolean" }).notNull().default(false),
    readMinutes: integer("read_minutes", { mode: "number" }).notNull().default(1),
    docJson: text("doc_json").notNull(),
    authorId: text("author_id").notNull(),
    authorName: text("author_name"),
    authorAvatar: text("author_avatar"),
    publishedAt: integer("published_at", { mode: "timestamp" }),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("blog_posts_slug").on(table.slug), index("blog_posts_status_published").on(table.status, table.publishedAt)],
);

/** Site analytics (migration 0185): read and written with raw SQL in src/core/siteAnalytics/. */
export const siteAnalyticsSessions = sqliteTable(
  "site_analytics_sessions",
  {
    id: text("id").primaryKey(),
    visitor: text("visitor").notNull(),
    startedAt: integer("started_at", { mode: "number" }).notNull(),
    lastAt: integer("last_at", { mode: "number" }).notNull(),
    pageviews: integer("pageviews", { mode: "number" }).notNull().default(0),
    events: integer("events", { mode: "number" }).notNull().default(0),
    entryPath: text("entry_path"),
    exitPath: text("exit_path"),
    source: text("source").notNull(),
    referrer: text("referrer"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    refLinkId: integer("ref_link_id", { mode: "number" }),
    country: text("country"),
    device: text("device").notNull(),
    browser: text("browser").notNull(),
    os: text("os").notNull(),
    signedIn: integer("signed_in", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("site_analytics_sessions_started").on(table.startedAt),
    index("site_analytics_sessions_visitor").on(table.visitor, table.lastAt),
    index("site_analytics_sessions_ref").on(table.refLinkId, table.startedAt),
  ],
);

export const siteAnalyticsEvents = sqliteTable(
  "site_analytics_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    sessionId: text("session_id").notNull(),
    visitor: text("visitor").notNull(),
    ts: integer("ts", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    props: text("props"),
  },
  (table) => [
    index("site_analytics_events_ts").on(table.ts, table.name),
    index("site_analytics_events_name").on(table.name, table.ts),
    index("site_analytics_events_session").on(table.sessionId),
  ],
);

export const siteRefLinks = sqliteTable(
  "site_ref_links",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    slug: text("slug").notNull(),
    label: text("label").notNull(),
    partner: text("partner"),
    destination: text("destination").notNull(),
    notes: text("notes"),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [uniqueIndex("site_ref_links_slug").on(table.slug)],
);

export const siteAnalyticsSalts = sqliteTable("site_analytics_salts", {
  day: text("day").primaryKey(),
  salt: text("salt").notNull(),
});

export const frontpageTakeovers = sqliteTable(
  "frontpage_takeovers",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    startsAt: integer("starts_at", { mode: "timestamp" }),
    endsAt: integer("ends_at", { mode: "timestamp" }),
    priority: integer("priority", { mode: "number" }).notNull().default(0),
    config: text("config").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("frontpage_takeovers_enabled_idx").on(table.enabled, table.priority)],
);

// --- Sidebar tags -----------------------------------------------------------------
// Superuser-managed pills ("New", "Beta", custom) next to items in the website's server dashboard
// sidebar. `target` is the sidebar item key (plugin key, built-in section, or "plugin/page").
// Validated by src/bridge/sidebarTagRules.ts. Migration 0149.
export const sidebarTags = sqliteTable(
  "sidebar_tags",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    target: text("target").notNull(),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    color: text("color").notNull(),
    textColor: text("text_color"),
    icon: text("icon"),
    style: text("style").notNull().default("solid"),
    startsAt: integer("starts_at", { mode: "timestamp" }),
    endsAt: integer("ends_at", { mode: "timestamp" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    sort: integer("sort", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("sidebar_tags_enabled_idx").on(table.enabled, table.target)],
);

// --- Raid Defense Mesh -------------------------------------------------------------
// Opt-in pairing between servers: when one side's existing raid-burst detector trips,
// the other gets an alert naming the accounts involved. Only ever reacts to an already
// -detected raid; never ambient tracking. See src/plugins/raid_mesh/.
export const raidMeshLinks = sqliteTable(
  "raid_mesh_links",
  {
    guildId: text("guild_id").notNull(),
    linkedGuildId: text("linked_guild_id").notNull(),
    linkedAt: integer("linked_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.linkedGuildId] })],
);

/** Single-use, short-lived invite codes used to establish a raid_mesh_links pair. */
export const raidMeshInvites = sqliteTable("raid_mesh_invites", {
  code: text("code").primaryKey(),
  guildId: text("guild_id").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
});

/** Short-TTL watchlist: accounts named in a Raid Mesh alert this guild received from a linked
 *  server, flagged if they join here before `expires_at`. Pruned hourly and on read. */
export const raidMeshWatchlist = sqliteTable(
  "raid_mesh_watchlist",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    sourceGuildId: text("source_guild_id").notNull(),
    sourceGuildName: text("source_guild_name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    index("raid_mesh_watchlist_expires_idx").on(table.expiresAt),
  ],
);

// --- Impersonation Detection ------------------------------------------------------
// Lives in the Automod hub. Tracks identity changes (username/display name/nickname/
// avatar) per member and flags anyone whose identity closely matches a protected role
// holder or a manually pinned watchlist entry. See src/plugins/impersonation/.

/** Append-only identity change log — also powers the "has this person changed their name
 *  or avatar before, and to what" history view, independent of any impersonation match. */
export const impersonationHistory = sqliteTable(
  "impersonation_history",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    field: text("field").notNull(), // "username" | "display_name" | "nickname" | "avatar" | "joined"
    oldValue: text("old_value"),
    newValue: text("new_value"),
    /** For field "avatar": dHash (16 hex chars) of old/new, stored in old_value/new_value instead of a URL. */
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("impersonation_history_guild_user").on(table.guildId, table.userId, table.changedAt)],
);

/** Manually pinned identities staff want protected beyond whatever roles are configured
 *  (e.g. the server owner's personal alt, a well-known partner/streamer with no server role). */
export const impersonationWatchlist = sqliteTable("impersonation_watchlist", {
  id: text("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  label: text("label").notNull(),
  /** Optional: keep this entry's name/avatar live-synced to a real member instead of a frozen snapshot. */
  targetUserId: text("target_user_id"),
  name: text("name").notNull().default(""),
  avatarHash: text("avatar_hash"),
  addedBy: text("added_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/** One row per detected likely-impersonation event, surfaced on the dashboard's alerts feed. */
export const impersonationAlerts = sqliteTable(
  "impersonation_alerts",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    subjectUserId: text("subject_user_id").notNull(),
    subjectUsername: text("subject_username").notNull(),
    subjectAvatarUrl: text("subject_avatar_url"),
    /** What was matched: a live member (matchedUserId) or a watchlist entry (matchedWatchlistId), never both. */
    matchedUserId: text("matched_user_id"),
    matchedWatchlistId: text("matched_watchlist_id"),
    matchedLabel: text("matched_label").notNull(),
    matchedAvatarUrl: text("matched_avatar_url"),
    trigger: text("trigger").notNull(), // "join" | "username" | "display_name" | "nickname" | "avatar"
    nameSimilarity: integer("name_similarity", { mode: "number" }),
    avatarDistance: integer("avatar_distance", { mode: "number" }),
    autoAction: text("auto_action"), // "timeout" | "kick" | "ban" | null
    status: text("status").notNull().default("open"), // "open" | "resolved" | "dismissed"
    resolvedBy: text("resolved_by"),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("impersonation_alerts_guild_status_created").on(table.guildId, table.status, table.createdAt),
  ],
);

// --- Incident Response --------------------------------------------------------
// Correlates signals reported by other security plugins (Automod, Impersonation, Scam
// Protect, Automod's own raid rule) plus this plugin's own audit-log "nuke" detectors into a
// persisted Incident per (guild, entity), scored and escalated by src/plugins/incident_response.

/** One correlated incident per (guild, entity) within the configured correlation window. */
export const incidents = sqliteTable(
  "incidents",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    entityType: text("entity_type").notNull(), // "user" | "channel" | "guild"
    entityId: text("entity_id").notNull(),
    severity: text("severity").notNull().default("low"), // "low" | "medium" | "high" | "critical"
    riskScore: integer("risk_score", { mode: "number" }).notNull().default(0),
    status: text("status").notNull().default("open"), // "open" | "acknowledged" | "resolved" | "dismissed"
    title: text("title").notNull(),
    signalCount: integer("signal_count", { mode: "number" }).notNull().default(0),
    sourceCount: integer("source_count", { mode: "number" }).notNull().default(0),
    /** Highest severity the Response Policy Engine has already acted on, so re-computing the
     * same severity after another signal never re-fires its actions. */
    respondedSeverity: text("responded_severity"),
    actionsTaken: text("actions_taken").notNull().default("[]"),
    firstSignalAt: integer("first_signal_at", { mode: "timestamp" }).notNull(),
    lastSignalAt: integer("last_signal_at", { mode: "timestamp" }).notNull(),
    resolvedBy: text("resolved_by"),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("incidents_guild_status").on(table.guildId, table.status),
    index("incidents_guild_entity").on(table.guildId, table.entityType, table.entityId),
  ],
);

/** Individual signal that fed into an incident — the "entity graph" edges on the dashboard. */
export const incidentSignals = sqliteTable(
  "incident_signals",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    incidentId: integer("incident_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    source: text("source").notNull(), // "automod" | "raid" | "impersonation" | "scam_protect" | "nuke_detection"
    signalType: text("signal_type").notNull(),
    weight: integer("weight", { mode: "number" }).notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    secondaryEntityType: text("secondary_entity_type"),
    secondaryEntityId: text("secondary_entity_id"),
    reason: text("reason").notNull(),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("incident_signals_incident").on(table.incidentId),
    index("incident_signals_guild_created").on(table.guildId, table.createdAt),
  ],
);

/** A channel lock the Response Policy Engine (or a manager via `/incident unlock`) applied,
 * recording the @everyone SendMessages state from just before locking so unlock restores it
 * exactly instead of guessing. */
export const incidentLockdowns = sqliteTable(
  "incident_lockdowns",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    incidentId: integer("incident_id", { mode: "number" }),
    previousOverwrite: text("previous_overwrite").notNull(), // "allow" | "deny" | "inherit"
    lockedAt: integer("locked_at", { mode: "timestamp" }).notNull(),
    lockedBy: text("locked_by").notNull(),
    unlockAt: integer("unlock_at", { mode: "timestamp" }),
    unlockedAt: integer("unlocked_at", { mode: "timestamp" }),
    unlockedBy: text("unlocked_by"),
  },
  (table) => [
    index("incident_lockdowns_guild").on(table.guildId),
    index("incident_lockdowns_unlock_at").on(table.unlockAt),
  ],
);

/** One incident's activity log (migration 0143): staff notes, status changes, the Response
 * Policy Engine's automatic actions and manual unlocks. The dashboard's incident timeline. */
export const incidentEvents = sqliteTable(
  "incident_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    incidentId: integer("incident_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    kind: text("kind").notNull(), // "note" | "status" | "response" | "unlock"
    /** Who did it; null for Dreamliner itself (automatic responses). */
    actorId: text("actor_id"),
    /** The new status ("status"), the severity reached ("response"), or the channel id ("unlock"). */
    value: text("value"),
    /** The note text, a status change's optional note, or the actions taken ("response"). */
    content: text("content"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("incident_events_incident").on(table.incidentId),
    index("incident_events_guild_created").on(table.guildId, table.createdAt),
  ],
);

// --- Music: user-curated saved playlists (per-user, usable in any server) ---------------------

export const musicPlaylists = sqliteTable(
  "music_playlists",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("music_playlists_owner_name").on(table.ownerId, table.name),
    index("music_playlists_owner").on(table.ownerId),
  ],
);

export const musicPlaylistTracks = sqliteTable(
  "music_playlist_tracks",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    playlistId: integer("playlist_id", { mode: "number" }).notNull(),
    position: integer("position", { mode: "number" }).notNull(),
    // Lavalink "encoded" track string - re-resolved via a title/author search fallback if stale.
    encoded: text("encoded"),
    title: text("title").notNull(),
    artist: text("artist"),
    uri: text("uri"),
    artworkUrl: text("artwork_url"),
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    addedAt: integer("added_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("music_playlist_tracks_playlist").on(table.playlistId, table.position)],
);

// --- Music: resume-on-restart session state ------------------------------------------------

/** One row per guild with an active/paused player, so it can rejoin and resume after a bot
 *  process restart. Written throttled by sessionPersistence.ts; deleted when the queue naturally
 *  empties and disconnects (unless stay_connected_247) or on explicit /stop or /leave. */
export const musicSessions = sqliteTable("music_sessions", {
  guildId: text("guild_id").primaryKey(),
  voiceChannelId: text("voice_channel_id").notNull(),
  textChannelId: text("text_channel_id").notNull(),
  // Full metadata (not just "encoded") so a track can be reconstructed synthetically on resume
  // without a re-resolve/decode round trip - encoded alone isn't enough to rebuild a Track object.
  currentTrackEncoded: text("current_track_encoded"),
  currentTrackTitle: text("current_track_title"),
  currentTrackAuthor: text("current_track_author"),
  currentTrackUri: text("current_track_uri"),
  currentTrackArtworkUrl: text("current_track_artwork_url"),
  currentTrackDurationMs: integer("current_track_duration_ms", { mode: "number" }),
  currentTrackSourceName: text("current_track_source_name"),
  currentTrackRequestedBy: text("current_track_requested_by"),
  positionMs: integer("position_ms", { mode: "number" }).notNull().default(0),
  volume: integer("volume", { mode: "number" }).notNull().default(80),
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  loopMode: text("loop_mode").notNull().default("off"), // "off" | "track" | "queue"
  /** Set while a Dreamliner Radio station is on air here; resume re-tunes to the station's live clock. */
  radioStationId: text("radio_station_id"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Queued-but-not-playing tracks for a guild's session, in order. Child of musicSessions. */
export const musicQueueItems = sqliteTable(
  "music_queue_items",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    position: integer("position", { mode: "number" }).notNull(),
    encoded: text("encoded").notNull(),
    title: text("title").notNull(),
    author: text("author"),
    uri: text("uri"),
    artworkUrl: text("artwork_url"),
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    sourceName: text("source_name"),
    requestedBy: text("requested_by").notNull(),
  },
  (table) => [index("music_queue_items_guild").on(table.guildId, table.position)],
);

// --- Dreamliner Radio: operator-run stations the bot can tune into -----------------------------

/** A station Dreamliner operators (dashboard superusers) run. Platform content, not per guild. */
export const radioStations = sqliteTable("radio_stations", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  genre: text("genre"),
  accentColor: text("accent_color"),
  /** Global page asset id (data/guild-assets/global/radio/<id>.png). */
  iconAssetId: text("icon_asset_id"),
  shuffle: integer("shuffle", { mode: "boolean" }).notNull().default(false),
  /** "draft" | "live" - only live stations can be tuned into. */
  visibility: text("visibility").notNull().default("draft"),
  sortOrder: integer("sort_order", { mode: "number" }).notNull().default(0),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** One song in a station: a YouTube video resolved through Lavalink (older rows: an uploaded MP3). */
export const radioTracks = sqliteTable(
  "radio_tracks",
  {
    id: text("id").primaryKey(),
    stationId: text("station_id").notNull(),
    position: integer("position", { mode: "number" }).notNull(),
    title: text("title").notNull(),
    artist: text("artist"),
    durationMs: integer("duration_ms", { mode: "number" }).notNull(),
    sizeBytes: integer("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    artworkAssetId: text("artwork_asset_id"),
    /** The YouTube watch URL the song came from (null for legacy MP3 uploads). */
    sourceUrl: text("source_url"),
    /** Lavalink's encoded track, replayed directly so playback needs no search. */
    encoded: text("encoded"),
    /** Remote artwork (the YouTube thumbnail). */
    artworkUrl: text("artwork_url"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("radio_tracks_station").on(table.stationId, table.position)],
);

/** Each station's global clock, saved every few seconds so a restart picks up where it left off. */
export const radioStationState = sqliteTable("radio_station_state", {
  stationId: text("station_id").primaryKey(),
  currentTrackId: text("current_track_id"),
  offsetMs: integer("offset_ms", { mode: "number" }).notNull().default(0),
  /** Seeds the shuffle order so it stays stable across restarts until the track list changes. */
  orderSeed: integer("order_seed", { mode: "number" }).notNull().default(0),
  savedAt: integer("saved_at", { mode: "timestamp" }).notNull(),
});

/** An MP3 being uploaded in chunks from the dashboard (Vercel caps each request at 4.5MB). */
export const radioUploads = sqliteTable("radio_uploads", {
  id: text("id").primaryKey(),
  stationId: text("station_id").notNull(),
  filename: text("filename").notNull(),
  expectedBytes: integer("expected_bytes", { mode: "number" }).notNull(),
  receivedBytes: integer("received_bytes", { mode: "number" }).notNull().default(0),
  nextIndex: integer("next_index", { mode: "number" }).notNull().default(0),
  createdBy: text("created_by").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
});

/** One-time maintenance jobs that have already run (see core/oneTimeTasks.ts). */
export const oneTimeTasks = sqliteTable("one_time_tasks", {
  id: text("id").primaryKey(),
  doneAt: integer("done_at", { mode: "timestamp" }).notNull(),
});

export const giveaways = sqliteTable(
  "giveaways",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    title: text("title").notNull(),
    prize: text("prize").notNull(),
    /** scheduled | active | ending | ended | cancelled | paused */
    status: text("status").notNull().default("scheduled"),
    /** button | reaction, resolved from the guild default at create time. */
    entryMethod: text("entry_method").notNull().default("button"),
    reactionEmoji: text("reaction_emoji").notNull().default("<:icons_gift:1544417552627802212>"),
    buttonLabel: text("button_label").notNull().default("Enter"),
    buttonEmoji: text("button_emoji").notNull().default("<:icons_gift:1544417552627802212>"),
    buttonStyle: text("button_style").notNull().default("primary"),
    /** JSON: PersistEmbedConfig */
    embedConfig: text("embed_config").notNull().default("{}"),
    winnerCount: integer("winner_count", { mode: "number" }).notNull().default(1),
    /** JSON: string[] role ids */
    requireRoleIds: text("require_role_ids").notNull().default("[]"),
    /** any | all */
    requireRoleMode: text("require_role_mode").notNull().default("any"),
    blacklistRoleIds: text("blacklist_role_ids").notNull().default("[]"),
    bypassRoleIds: text("bypass_role_ids").notNull().default("[]"),
    minAccountAgeDays: integer("min_account_age_days", { mode: "number" }).notNull().default(0),
    minJoinAgeDays: integer("min_join_age_days", { mode: "number" }).notNull().default(0),
    /** Verified members only: entrants must have passed Passport (ignored while Passport is off). */
    requirePassport: integer("require_passport", { mode: "boolean" }).notNull().default(false),
    /** JSON: [{roleId, weight}] */
    bonusRoleWeights: text("bonus_role_weights").notNull().default("[]"),
    boosterBonusWeight: real("booster_bonus_weight").notNull().default(0),
    entryCost: real("entry_cost").notNull().default(0),
    winBonus: real("win_bonus").notNull().default(0),
    pingRoleId: text("ping_role_id"),
    dmWinner: integer("dm_winner", { mode: "boolean" }).notNull().default(true),
    dmNonWinners: integer("dm_non_winners", { mode: "boolean" }).notNull().default(false),
    claimWindowMinutes: integer("claim_window_minutes", { mode: "number" }).notNull().default(0),
    startsAt: integer("starts_at", { mode: "timestamp" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp" }).notNull(),
    /** Non-null only while status = "paused". */
    pausedAt: integer("paused_at", { mode: "timestamp" }),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp" }),
    /** Entrants need at least this many messages in the server (0 = off). */
    minMessages: integer("min_messages", { mode: "number" }).notNull().default(0),
    /** Entrants must send this many messages while the giveaway runs (0 = off). See giveaway_message_progress. */
    messageRequirement: integer("message_requirement", { mode: "number" }).notNull().default(0),
    /** Shown as "Hosted by" on the post. */
    hostId: text("host_id"),
    /** Optional sponsor line ("Sponsored by ..."). */
    sponsor: text("sponsor").notNull().default(""),
    /** none | daily | weekly: a fresh copy is scheduled when this one ends. */
    recurrence: text("recurrence").notNull().default("none"),
    recurrenceParentId: integer("recurrence_parent_id", { mode: "number" }),
    /** Set once the next occurrence exists, so it's never scheduled twice. */
    recurrenceNextId: integer("recurrence_next_id", { mode: "number" }),
    /** embed (posted before 0150) | v2 (Components V2). Decides how the post is edited. */
    messageFormat: text("message_format").notNull().default("embed"),
    /** The winners announcement posted under the giveaway when it ends. */
    announceMessageId: text("announce_message_id"),
    /** Last problem posting or editing in Discord (channel gone, missing permissions). */
    lastError: text("last_error"),
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  },
  (table) => [
    index("giveaways_guild").on(table.guildId),
    index("giveaways_status_end").on(table.status, table.endsAt),
  ],
);

export const giveawayEntries = sqliteTable(
  "giveaway_entries",
  {
    giveawayId: integer("giveaway_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    /** Resolved role-weight * booster bonus at entry time; not recalculated retroactively. */
    weight: real("weight").notNull().default(1),
    enteredAt: integer("entered_at", { mode: "timestamp" }).notNull(),
    /** Server currency paid to enter, refunded if they leave before it ends. */
    paid: real("paid").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.giveawayId, table.userId] }),
    index("giveaway_entries_giveaway").on(table.giveawayId),
  ],
);

/** Superuser-set pauses on activity tracking for one server (see core/trackingPause.ts). */
export const guildTrackingPauses = sqliteTable("guild_tracking_pauses", {
  guildId: text("guild_id").primaryKey(),
  until: integer("until", { mode: "timestamp_ms" }).notNull(),
  reason: text("reason").notNull().default(""),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** Messages a member has sent while a giveaway with a message requirement was active. */
export const giveawayMessageProgress = sqliteTable(
  "giveaway_message_progress",
  {
    giveawayId: integer("giveaway_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    count: integer("count", { mode: "number" }).notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.giveawayId, table.userId] })],
);

export const giveawayWinners = sqliteTable(
  "giveaway_winners",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    giveawayId: integer("giveaway_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    /** won | claimed | expired_unclaimed | rerolled */
    status: text("status").notNull().default("won"),
    selectedAt: integer("selected_at", { mode: "timestamp" }).notNull(),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    rerolledAt: integer("rerolled_at", { mode: "timestamp" }),
    /** Set when this row exists because it replaced a rerolled/expired winner. */
    replacesWinnerId: integer("replaces_winner_id", { mode: "number" }),
    /** The draw (giveaway_draws row) that picked this winner. */
    drawId: integer("draw_id", { mode: "number" }),
  },
  (table) => [index("giveaway_winners_giveaway").on(table.giveawayId)],
);

/**
 * Every draw, reroll and claim-window auto-reroll, with what's needed to check it: the random
 * seed, a hash of the exact pool (entrants and weights, sorted) and who was picked. At most one
 * "draw" row per giveaway (partial unique index in 0150), which is what makes ending idempotent.
 */
export const giveawayDraws = sqliteTable(
  "giveaway_draws",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    giveawayId: integer("giveaway_id", { mode: "number" }).notNull(),
    /** draw | reroll | auto_reroll */
    kind: text("kind").notNull(),
    /** Hex seed; null for draws made before 0150. */
    seed: text("seed"),
    poolHash: text("pool_hash"),
    poolSize: integer("pool_size", { mode: "number" }).notNull().default(0),
    totalWeight: real("total_weight").notNull().default(0),
    /** JSON string[] */
    pickedUserIds: text("picked_user_ids").notNull().default("[]"),
    /** JSON string[]: winners this draw replaced (rerolls). */
    replacedUserIds: text("replaced_user_ids").notNull().default("[]"),
    actorId: text("actor_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("giveaway_draws_giveaway").on(table.giveawayId)],
);

/** What happened to a giveaway and who did it, for the dashboard timeline. */
export const giveawayEvents = sqliteTable(
  "giveaway_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    giveawayId: integer("giveaway_id", { mode: "number" }).notNull(),
    /** created | started | paused | resumed | extended | edited | ended | rerolled | claimed | cancelled | entrant_removed | error */
    kind: text("kind").notNull(),
    actorId: text("actor_id"),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("giveaway_events_giveaway").on(table.giveawayId)],
);

/** Members staff have blocked from entering any giveaway in the server. */
export const giveawayBlacklist = sqliteTable(
  "giveaway_blacklist",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    reason: text("reason"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const giveawayTemplates = sqliteTable(
  "giveaway_templates",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    /** JSON snapshot of every reusable giveaway field (excludes channel/schedule/message id). */
    settings: text("settings").notNull().default("{}"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("giveaway_templates_guild").on(table.guildId)],
);

/** Last day each `images` daily send posted, so a restart never double-posts or skips a day. */
export const imageDailySends = sqliteTable(
  "image_daily_sends",
  {
    guildId: text("guild_id").notNull(),
    /** `plugins.images.config.daily[].id` */
    sendId: integer("send_id", { mode: "number" }).notNull(),
    /** Local calendar date (YYYY-MM-DD, in the send's own timezone) of the last post. */
    lastSentDate: text("last_sent_date").notNull(),
    lastSentAt: integer("last_sent_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.sendId] })],
);

/** Activity Rewards progress: what each member has earned towards message/voice milestones.
 *  Tracked separately from the stats tables so it's unaffected by the Stats plugin being off,
 *  and so staff can adjust/reset a member without touching server analytics. */
export const activityRewardsProgress = sqliteTable(
  "activity_rewards_progress",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    messages: integer("messages").notNull().default(0),
    voiceSeconds: integer("voice_seconds").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    index("activity_rewards_progress_guild_messages").on(table.guildId, table.messages),
    index("activity_rewards_progress_guild_voice").on(table.guildId, table.voiceSeconds),
  ],
);

/** Milestones a member has already been awarded, so each one's announcement fires exactly once. */
export const activityRewardsAwarded = sqliteTable(
  "activity_rewards_awarded",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** `plugins.activity_rewards.config.milestones[].id` */
    milestoneId: integer("milestone_id", { mode: "number" }).notNull(),
    awardedAt: integer("awarded_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId, table.milestoneId] })],
);

/**
 * Invite Tracker: one row per member join, the source of truth for every invite count (counts are
 * always summed from these rows, never kept as running totals). Rows older than the guild's
 * `retention_days` are folded into `invite_daily_stats` and deleted.
 */
export const inviteJoins = sqliteTable(
  "invite_joins",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    memberId: text("member_id").notNull(),
    /** Who gets credit. Null for vanity, bot, tracked-link and unknown joins. */
    inviterId: text("inviter_id"),
    code: text("code"),
    /** invite | vanity | oauth | tracked | unknown */
    source: text("source").notNull(),
    trackedLinkId: integer("tracked_link_id", { mode: "number" }),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
    leftAt: integer("left_at", { mode: "timestamp_ms" }),
    /** pending (waiting on Passport) | valid | fake */
    status: text("status").notNull(),
    /** self | blacklist | bot | account_age | rejoin | quick_leave | unverified */
    fakeReason: text("fake_reason"),
    /** 0 for a rejoin under `rejoin_policy: ignore`: kept for history, never counted. */
    counted: integer("counted", { mode: "boolean" }).notNull().default(true),
    accountCreatedAt: integer("account_created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("invite_joins_guild_inviter_status").on(table.guildId, table.inviterId, table.status),
    index("invite_joins_guild_member_joined").on(table.guildId, table.memberId, table.joinedAt),
    index("invite_joins_guild_joined").on(table.guildId, table.joinedAt),
    index("invite_joins_guild_link").on(table.guildId, table.trackedLinkId),
  ],
);

/** Net manual invite adjustment per member (`/invites bonus`, the dashboard). */
export const inviteBonus = sqliteTable(
  "invite_bonus",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    amount: integer("amount", { mode: "number" }).notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** Soft resets: joins before `reset_at` stop counting for that inviter (`*` = the whole server). */
export const inviteResets = sqliteTable(
  "invite_resets",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    resetAt: integer("reset_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** Bot-created invites that record where members came from (and can give roles). Soft-deleted so
 *  a removed link's stats survive. */
export const inviteTrackedLinks = sqliteTable(
  "invite_tracked_links",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    channelId: text("channel_id").notNull(),
    /** JSON string[] */
    roleIds: text("role_ids").notNull().default("[]"),
    maxUses: integer("max_uses", { mode: "number" }).notNull().default(0),
    /** Seconds, 0 = never expires. */
    maxAge: integer("max_age", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (table) => [uniqueIndex("invite_tracked_links_code").on(table.code), index("invite_tracked_links_guild").on(table.guildId)],
);

/** Joins/leaves/fakes per day, folded from `invite_joins` rows past retention. `tracked_link_id`
 *  is 0 for joins that didn't come through a tracked link. */
export const inviteDailyStats = sqliteTable(
  "invite_daily_stats",
  {
    guildId: text("guild_id").notNull(),
    /** YYYY-MM-DD (UTC) */
    day: text("day").notNull(),
    source: text("source").notNull(),
    trackedLinkId: integer("tracked_link_id", { mode: "number" }).notNull().default(0),
    joins: integer("joins", { mode: "number" }).notNull().default(0),
    leaves: integer("leaves", { mode: "number" }).notNull().default(0),
    fakes: integer("fakes", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.day, table.source, table.trackedLinkId] })],
);

/**
 * Team Control: one row per member who has ever held a rank role. Discord roles are the source of
 * truth for who is on the team and at which rank; this keeps what roles can't: when they joined,
 * suspensions (with the rank roles to give back) and trials.
 */
export const teamMembers = sqliteTable(
  "team_members",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
    /** Set when they stop holding any rank role (cleared if they come back). */
    leftTeamAt: integer("left_team_at", { mode: "timestamp_ms" }),
    /** active | suspended | terminated */
    status: text("status").notNull().default("active"),
    /** Last rank id seen, so suspended and former staff still show a rank. */
    rankId: text("rank_id"),
    suspendedUntil: integer("suspended_until", { mode: "timestamp_ms" }),
    /** JSON string[]: rank roles removed by a suspension, given back when it ends. */
    suspendedRoleIds: text("suspended_role_ids").notNull().default("[]"),
    trialEndsAt: integer("trial_ends_at", { mode: "timestamp_ms" }),
    /** When the trial review was posted (cleared again by "Extend"). */
    trialReviewedAt: integer("trial_reviewed_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] }), index("team_members_guild_status").on(table.guildId, table.status)],
);

/** Team Control shifts. Break time is excluded from every duration. */
export const teamShifts = sqliteTable(
  "team_shifts",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    typeId: text("type_id"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    breakSeconds: integer("break_seconds", { mode: "number" }).notNull().default(0),
    breakStartedAt: integer("break_started_at", { mode: "timestamp_ms" }),
    /** active | ended | voided */
    status: text("status").notNull().default("active"),
    /** self | admin | auto */
    endedBy: text("ended_by"),
    editedBy: text("edited_by"),
    note: text("note"),
    /** The nickname before the on-duty prefix was added (null = none). */
    prevNickname: text("prev_nickname"),
    nickApplied: integer("nick_applied", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("team_shifts_guild_user_started").on(table.guildId, table.userId, table.startedAt),
    index("team_shifts_guild_status").on(table.guildId, table.status),
  ],
);

/** Leave of absence (loa) and reduced activity (ra) requests. */
export const teamLeave = sqliteTable(
  "team_leave",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    reason: text("reason").notNull().default(""),
    startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
    /** pending | approved | denied | active | ended | cancelled */
    status: text("status").notNull(),
    reviewerId: text("reviewer_id"),
    reviewReason: text("review_reason"),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    reviewChannelId: text("review_channel_id"),
    reviewMessageId: text("review_message_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    roleApplied: integer("role_applied", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [index("team_leave_guild_status").on(table.guildId, table.status), index("team_leave_guild_user").on(table.guildId, table.userId)],
);

/** Promotions, demotions, warnings, strikes, suspensions and terminations. Voided rows are kept. */
export const teamActions = sqliteTable(
  "team_actions",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** Null when Dreamliner took the action itself (a strike threshold or a failed trial). */
    actorId: text("actor_id"),
    type: text("type").notNull(),
    fromRankId: text("from_rank_id"),
    toRankId: text("to_rank_id"),
    reason: text("reason").notNull().default(""),
    /** Strikes: when it stops counting. Suspensions: when it ends. */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    voidedAt: integer("voided_at", { mode: "timestamp_ms" }),
    voidedBy: text("voided_by"),
    voidReason: text("void_reason"),
    auto: integer("auto", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("team_actions_guild_user_created").on(table.guildId, table.userId, table.createdAt),
    index("team_actions_guild_created").on(table.guildId, table.createdAt),
  ],
);

/** Manager-only notes on a staff member. */
export const teamNotes = sqliteTable(
  "team_notes",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    authorId: text("author_id").notNull(),
    body: text("body").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("team_notes_guild_user").on(table.guildId, table.userId)],
);

/** Member ratings of staff: after a ticket (one per ticket) or directly with /team rate. */
export const teamFeedback = sqliteTable(
  "team_feedback",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    staffId: text("staff_id").notNull(),
    raterId: text("rater_id").notNull(),
    rating: integer("rating", { mode: "number" }).notNull(),
    comment: text("comment"),
    /** ticket | direct */
    source: text("source").notNull(),
    ticketId: integer("ticket_id", { mode: "number" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("team_feedback_guild_staff_created").on(table.guildId, table.staffId, table.createdAt),
    index("team_feedback_guild_rater").on(table.guildId, table.raterId, table.staffId),
    uniqueIndex("team_feedback_ticket").on(table.guildId, table.source, table.ticketId).where(sql`source = 'ticket'`),
  ],
);

/** Onboarding checklist items ticked off per member. */
export const teamOnboarding = sqliteTable(
  "team_onboarding",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    itemId: text("item_id").notNull(),
    doneBy: text("done_by"),
    doneAt: integer("done_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId, table.itemId] })],
);

/** Messages per staff member per day in the configured staff channels. */
export const teamActivityDaily = sqliteTable(
  "team_activity_daily",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** YYYY-MM-DD (UTC) */
    day: text("day").notNull(),
    staffMessages: integer("staff_messages", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId, table.day] }), index("team_activity_daily_guild_day").on(table.guildId, table.day)],
);

/** The live roster message per guild, with a fingerprint of what it shows so unchanged boards aren't re-edited. */
export const teamRosterMessages = sqliteTable("team_roster_messages", {
  guildId: text("guild_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  messageId: text("message_id").notNull(),
  fingerprint: text("fingerprint").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Scheduled activity reports already posted, one per period. */
export const teamReports = sqliteTable(
  "team_reports",
  {
    guildId: text("guild_id").notNull(),
    /** YYYY-MM-DD (UTC) the period starts on. */
    periodStart: text("period_start").notNull(),
    postedAt: integer("posted_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.periodStart] })],
);

/** Inactivity alerts already posted: one per inactive streak, cleared when the member is active again. */
export const teamInactivityAlerts = sqliteTable(
  "team_inactivity_alerts",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    alertedAt: integer("alerted_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** Member-count milestones the welcomer has already celebrated, so dipping below and crossing a
 *  count again never re-announces it. */
export const welcomeMemberMilestones = sqliteTable(
  "welcome_member_milestones",
  {
    guildId: text("guild_id").notNull(),
    memberCount: integer("member_count", { mode: "number" }).notNull(),
    reachedAt: integer("reached_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.memberCount] })],
);

/** Where each message's rotation of image card backgrounds has got to (one row per message). */
export const welcomeCardRotation = sqliteTable(
  "welcome_card_rotation",
  {
    guildId: text("guild_id").notNull(),
    /** The message: "join", "leave", "dm", "birthdays", ... */
    slot: text("slot").notNull(),
    /** Index of the image used last. */
    last: integer("last", { mode: "number" }).notNull(),
    /** JSON indexes a shuffle still has to show this round. */
    remaining: text("remaining").notNull().default("[]"),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.slot] })],
);

/** Submitted applications (Applications plugin). Answers are snapshotted with their question
 *  labels so edits to an opening's form never rewrite what an applicant actually answered. */
export const applications = sqliteTable(
  "applications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** `plugins.applications.config.openings[].id` */
    openingId: text("opening_id").notNull(),
    /** The opening's name when submitted, kept if the opening is later renamed or deleted. */
    openingName: text("opening_name").notNull(),
    userId: text("user_id").notNull(),
    /** "pending" | "accepted" | "denied" */
    status: text("status").notNull().default("pending"),
    /** JSON: FormAnswer[] */
    answersJson: text("answers_json").notNull(),
    reviewChannelId: text("review_channel_id"),
    reviewMessageId: text("review_message_id"),
    threadId: text("thread_id"),
    reviewerId: text("reviewer_id"),
    reason: text("reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    /** Forms (0164): the form's kind when submitted ("application" for everything older). */
    formKind: text("form_kind").notNull().default("application"),
    /** Anonymous responses store a keyed hash in `user_id` instead of the member's id. */
    anonymous: integer("anonymous", { mode: "boolean" }).notNull().default(false),
    /** RSVP forms: "going" | "maybe" | "not_going". */
    rsvp: text("rsvp"),
    /** RSVP forms: going, but waiting for a free spot. */
    waitlisted: integer("waitlisted", { mode: "boolean" }).notNull().default(false),
    /** When the member last edited their answers or changed their RSVP. */
    updatedAt: integer("updated_at", { mode: "timestamp" }),
  },
  (table) => [
    index("applications_guild_status").on(table.guildId, table.status),
    index("applications_guild_user").on(table.guildId, table.userId, table.openingId),
    index("applications_guild_opening").on(table.guildId, table.openingId, table.createdAt),
    index("applications_user_status").on(table.userId, table.status),
  ],
);

/** Forms: RSVP reminders already sent (one per event start). */
export const formReminders = sqliteTable(
  "form_reminders",
  {
    guildId: text("guild_id").notNull(),
    openingId: text("opening_id").notNull(),
    startsAt: text("starts_at").notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.openingId, table.startsAt] })],
);

/** Applications activity log: staff notes on one application (the dashboard's timeline). */
export const applicationEvents = sqliteTable(
  "application_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    applicationId: integer("application_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    kind: text("kind").notNull(), // "note"
    actorId: text("actor_id"),
    content: text("content"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("application_events_application").on(table.applicationId)],
);

/** Boosts each member has given, counted from Discord's boost announcements (the API doesn't
 *  expose a per-member boost count). Reset when the member stops boosting. Used by Booster Roles'
 *  boost-count tiers. */
export const boosterBoostCounts = sqliteTable(
  "booster_boost_counts",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    boosts: integer("boosts").notNull().default(0),
    /** Newest boost announcement counted, so a backfill never counts one twice. */
    lastMessageId: text("last_message_id"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** The last "count past boosts" scan of a guild's boost announcements. */
export const boosterBoostBackfills = sqliteTable("booster_boost_backfills", {
  guildId: text("guild_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  scannedMessages: integer("scanned_messages").notNull().default(0),
  boostMessages: integer("boost_messages").notNull().default(0),
  oldestMessageAt: integer("oldest_message_at", { mode: "timestamp" }),
  finishedAt: integer("finished_at", { mode: "timestamp" }).notNull(),
});

/** Every top.gg vote Dreamliner knows about, from the vote webhook or the vote history sync.
 *  `credited_at` is set once the vote's store credits are paid (live votes at once, history
 *  votes when the member claims them on the account page). One vote per user per moment. */
export const storeVotes = sqliteTable(
  "store_votes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    votedAt: integer("voted_at", { mode: "timestamp_ms" }).notNull(),
    topggVoteId: text("topgg_vote_id"),
    weight: integer("weight").notNull().default(1),
    /** webhook | history */
    source: text("source").notNull(),
    creditedAt: integer("credited_at", { mode: "timestamp_ms" }),
    /** When the "you can vote again" DM for this vote went out (or was skipped). */
    reminderSentAt: integer("reminder_sent_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("store_votes_user_time").on(table.userId, table.votedAt),
    index("store_votes_user_credited").on(table.userId, table.creditedAt),
  ],
);

/** Store credit movements. A member's balance is the sum of their `delta`s. */
export const storeCreditLedger = sqliteTable(
  "store_credit_ledger",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    delta: integer("delta").notNull(),
    /** vote | purchase | grant | refund (a retired item paid back) */
    kind: text("kind").notNull(),
    /** The credited vote, so no vote can ever pay out twice. */
    voteId: integer("vote_id"),
    /** Purchases: the server that got Premium, and for how many days. */
    guildId: text("guild_id"),
    days: integer("days"),
    /** Purchases: the store product bought (store_products.id). */
    productId: text("product_id"),
    /** Purchases: the website's id for the purchase attempt, so a resubmit can't charge twice. */
    requestId: text("request_id"),
    /** Always "credits" (Miles, the old second currency, were removed in migration 0189). */
    currency: text("currency").notNull().default("credits"),
    /** Unused since Miles were removed (it held the paid-out Discord entitlement). */
    entitlementId: text("entitlement_id"),
    /** grant: the superuser's note. refund: why. */
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("store_credit_ledger_user").on(table.userId, table.createdAt),
    uniqueIndex("store_credit_ledger_vote").on(table.voteId),
    uniqueIndex("store_credit_ledger_request").on(table.userId, table.requestId),
    uniqueIndex("store_credit_ledger_entitlement").on(table.entitlementId),
    index("store_credit_ledger_user_currency").on(table.userId, table.currency),
  ],
);

/** The Dreamliner Store catalog, managed by platform superusers from the dashboard. */
export const storeProducts = sqliteTable("store_products", {
  /** A slug, e.g. "dreamliner-one". */
  id: text("id").primaryKey(),
  /** one_days (days of Premium for a server). */
  type: text("type").notNull(),
  name: text("name").notNull(),
  tagline: text("tagline").notNull().default(""),
  /** Markdown. */
  description: text("description").notNull().default(""),
  /** Credits per day. */
  priceCredits: integer("price_credits").notNull(),
  imageAssetId: text("image_asset_id"),
  heroAssetId: text("hero_asset_id"),
  accentColor: integer("accent_color"),
  badge: text("badge"),
  section: text("section").notNull().default(""),
  featured: integer("featured", { mode: "boolean" }).notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  startsAt: integer("starts_at", { mode: "timestamp_ms" }),
  endsAt: integer("ends_at", { mode: "timestamp_ms" }),
  /** Type-specific settings, e.g. { dayStep, maxDays } for one_days. */
  configJson: text("config_json").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  updatedBy: text("updated_by"),
});

/** Names of store products that no longer exist (retired cosmetics, in 0127 and 0189), so purchase
 *  and refund history can still name them. */
export const storeRetiredProducts = sqliteTable("store_retired_products", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
});

/** What members bought from the store, one row per purchase (its ledger row). */
export const storeEntitlements = sqliteTable(
  "store_entitlements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    productId: text("product_id").notNull(),
    guildId: text("guild_id"),
    quantity: integer("quantity").notNull().default(1),
    days: integer("days"),
    /** The server's Premium expiry right after this purchase. */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    ledgerId: integer("ledger_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("store_entitlements_user").on(table.userId, table.productId),
    index("store_entitlements_ledger").on(table.ledgerId),
  ],
);

/** Progress of the top.gg vote history sync (a single row, id 1). */
export const storeVoteSync = sqliteTable("store_vote_sync", {
  id: integer("id").primaryKey(),
  lastVoteAt: integer("last_vote_at", { mode: "timestamp_ms" }),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
});

/** Whether a member gets the "you can vote again" DM. No row means on (the default). */
export const voteReminderPrefs = sqliteTable("vote_reminder_prefs", {
  userId: text("user_id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Members' birthdays, set once with /birthday set and used by every server with Birthdays on. */
export const userBirthdays = sqliteTable(
  "user_birthdays",
  {
    userId: text("user_id").primaryKey(),
    month: integer("month").notNull(),
    day: integer("day").notNull(),
    /** Optional: only used to show ages. */
    year: integer("year"),
    /** Optional: the member's own timezone, for servers that celebrate in members' timezones. */
    timezone: text("timezone"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("user_birthdays_date").on(table.month, table.day)],
);

/** Birthdays staff set for a member with /birthday manage. Only used in that server: staff can't
 *  change the member's own birthday, which other servers see. */
export const guildBirthdays = sqliteTable(
  "guild_birthdays",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    month: integer("month").notNull(),
    day: integer("day").notNull(),
    year: integer("year"),
    setBy: text("set_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] }), index("guild_birthdays_date").on(table.month, table.day)],
);

/** Global coins each user got from /exchange per UTC day, across every server (the bot-wide cap). */
export const economyExchangeDaily = sqliteTable(
  "economy_exchange_daily",
  {
    userId: text("user_id").notNull(),
    statDate: text("stat_date").notNull(),
    globalAmount: real("global_amount").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.statDate] })],
);

/** Servers a member asked not to be celebrated in (/birthday privacy). */
export const birthdayOptouts = sqliteTable(
  "birthday_optouts",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** One row per member per server per year: makes each birthday celebrate once, and tracks the
 *  birthday role and announcement so they can be cleaned up on time. */
export const birthdayCelebrations = sqliteTable(
  "birthday_celebrations",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    year: integer("year").notNull(),
    celebratedAt: integer("celebrated_at", { mode: "timestamp_ms" }).notNull(),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    roleId: text("role_id"),
    roleExpiresAt: integer("role_expires_at", { mode: "timestamp_ms" }),
    roleRemovedAt: integer("role_removed_at", { mode: "timestamp_ms" }),
    deleteAt: integer("delete_at", { mode: "timestamp_ms" }),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId, table.year] }),
    index("birthday_celebrations_message").on(table.messageId),
  ],
);

/** Who pressed "Wish happy birthday" on which announcement. */
export const birthdayWishes = sqliteTable(
  "birthday_wishes",
  {
    messageId: text("message_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.userId] })],
);

/** Progression badges built on the superuser dashboard: small icons next to a user's name, earned
 *  automatically from a tracked stat (`metric`) and/or assigned by a superuser. */
export const progressionBadges = sqliteTable(
  "progression_badges",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** A metric id from core/progressionBadges/metrics.ts ("manual" = assigned only). */
    metric: text("metric").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    displayOrder: integer("display_order", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("progression_badges_key").on(table.key)],
);

/** The looks a progression badge evolves through. A badge with one look has one tier. */
export const progressionBadgeTiers = sqliteTable(
  "progression_badge_tiers",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    badgeId: integer("badge_id", { mode: "number" }).notNull(),
    /** 1-based, in threshold order. */
    position: integer("position", { mode: "number" }).notNull(),
    /** Stat value needed to reach this tier. */
    threshold: integer("threshold", { mode: "number" }).notNull().default(0),
    name: text("name").notNull().default(""),
    image: blob("image", { mode: "buffer" }).notNull(),
    contentType: text("content_type").notNull(),
    /** Changes whenever the image does, for cache busting. */
    imageVersion: text("image_version").notNull(),
  },
  (table) => [uniqueIndex("progression_badge_tiers_badge_position").on(table.badgeId, table.position)],
);

/** Progression badges a superuser assigned by hand. `badgeKey` also covers built-ins
 *  (e.g. "dreamliner_one"). The shown tier is the higher of this and the earned one. */
export const userProgressionBadgeGrants = sqliteTable(
  "user_progression_badge_grants",
  {
    userId: text("user_id").notNull(),
    badgeKey: text("badge_key").notNull(),
    /** Tier to show at least (1-based), null for badges with one look. */
    tier: integer("tier", { mode: "number" }),
    grantedBy: text("granted_by").notNull(),
    grantedAt: integer("granted_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.badgeKey] }),
    index("user_progression_badge_grants_badge").on(table.badgeKey),
  ],
);

/** Progression badges a user chose to hide (profile, /rank, leaderboards). They still hold them. */
export const userProgressionBadgeHidden = sqliteTable(
  "user_progression_badge_hidden",
  {
    userId: text("user_id").notNull(),
    badgeKey: text("badge_key").notNull(),
    hiddenAt: integer("hidden_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.badgeKey] })],
);

/** When a user first reached each progression badge tier (migration 0166). Null for tiers they
 *  already held when tracking began. */
export const userProgressionBadgeUnlocks = sqliteTable(
  "user_progression_badge_unlocks",
  {
    userId: text("user_id").notNull(),
    badgeKey: text("badge_key").notNull(),
    tier: integer("tier", { mode: "number" }).notNull(),
    unlockedAt: integer("unlocked_at", { mode: "timestamp_ms" }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.badgeKey, table.tier] })],
);

/** Appeals against infractions (plugins/appeals), submitted from the website. */
export const appeals = sqliteTable(
  "appeals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    /** The mod_cases id appealed, null for a manual appeal. */
    caseId: integer("case_id"),
    /** "case" | "manual" */
    kind: text("kind").notNull(),
    /** The appealed infraction's type ("ban", "mute", ...), or "ban" for a manual appeal by a banned user. */
    infractionType: text("infraction_type"),
    /** JSON: the infraction as it was when appealed (type, reason, dates), so later edits don't rewrite it. */
    caseSnapshotJson: text("case_snapshot_json"),
    /** A manual appeal sent through one of the server's own options (`custom_options`): its id, and its
     *  label at the time, so renaming or deleting the option doesn't blank old appeals. Null otherwise. */
    optionId: text("option_id"),
    optionLabel: text("option_label"),
    formId: text("form_id").notNull().default(""),
    formName: text("form_name").notNull().default(""),
    /** JSON: FormAnswer[] */
    answersJson: text("answers_json").notNull(),
    /** "pending" | "needs_info" | "approved" | "denied" | "withdrawn" */
    status: text("status").notNull().default("pending"),
    reviewerId: text("reviewer_id"),
    decisionReason: text("decision_reason"),
    /** Whether approving lifted the punishment, and what happened ("Unbanned", "Couldn't unban: ..."). */
    reversed: integer("reversed", { mode: "boolean" }).notNull().default(false),
    reversalNote: text("reversal_note"),
    reviewChannelId: text("review_channel_id"),
    reviewMessageId: text("review_message_id"),
    threadId: text("thread_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("appeals_guild_status").on(table.guildId, table.status),
    index("appeals_guild_user").on(table.guildId, table.userId),
    index("appeals_case").on(table.caseId),
  ],
);

/** Everything that happened to an appeal, oldest first: its timeline and audit trail. */
export const appealEvents = sqliteTable(
  "appeal_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appealId: integer("appeal_id").notNull(),
    /** "submitted" | "info_requested" | "info_replied" | "note" (staff only) | "approved" | "denied" | "withdrawn" | "reversed" */
    kind: text("kind").notNull(),
    actorId: text("actor_id"),
    body: text("body"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("appeal_events_appeal").on(table.appealId)],
);

// ---------------------------------------------------------------------------------------------
// Tickets AI Responder (migration 0117)
// ---------------------------------------------------------------------------------------------

/** What the AI Responder knows about a server, beyond what it reads live. */
export const ticketAiKnowledge = sqliteTable(
  "ticket_ai_knowledge",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** "faq" | "note" (written on the dashboard) | "autotrain" (read from channels) | "learned" (from staff replies) */
    kind: text("kind").notNull(),
    /** "active" (used) | "pending" (awaiting approval) | "rejected" */
    status: text("status").notNull().default("active"),
    /** A question (faq), a topic (note/autotrain) or what the member asked (learned). */
    title: text("title").notNull(),
    content: text("content").notNull(),
    /** Where it came from: a channel id (autotrain) or "ticket:<id>" (learned). */
    source: text("source"),
    createdBy: text("created_by"),
    uses: integer("uses").notNull().default(0),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("ticket_ai_knowledge_guild_status").on(table.guildId, table.status),
    index("ticket_ai_knowledge_guild_kind").on(table.guildId, table.kind),
  ],
);

/** Who is handling a ticket the AI Responder took: the AI, staff (stopped or taken over), or escalated. */
export const ticketAiState = sqliteTable(
  "ticket_ai_state",
  {
    ticketId: integer("ticket_id").primaryKey(),
    guildId: text("guild_id").notNull(),
    /** "ai" | "staff" (stopped, or a staff member replied) | "escalated" (handed over by the AI) */
    mode: text("mode").notNull().default("ai"),
    aiReplies: integer("ai_replies").notNull().default(0),
    /** Why it left AI mode (escalation reason, "Stopped by staff", ...). */
    reason: text("reason"),
    changedBy: text("changed_by"),
    escalatedAt: integer("escalated_at", { mode: "timestamp_ms" }),
    /** Set once lessons were extracted from the closed ticket, so it's only learned from once. */
    learnedAt: integer("learned_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("ticket_ai_state_guild").on(table.guildId, table.mode)],
);

/** Per server, per UTC day: AI replies (the 20/1000 limit), background calls and outcomes. */
export const ticketAiUsageDaily = sqliteTable(
  "ticket_ai_usage_daily",
  {
    guildId: text("guild_id").notNull(),
    statDate: text("stat_date").notNull(),
    replies: integer("replies").notNull().default(0),
    background: integer("background").notNull().default(0),
    escalations: integer("escalations").notNull().default(0),
    resolved: integer("resolved").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.statDate] })],
);

export const ticketAiGuildState = sqliteTable("ticket_ai_guild_state", {
  guildId: text("guild_id").primaryKey(),
  autotrainLastRunAt: integer("autotrain_last_run_at", { mode: "timestamp_ms" }),
  /** JSON: { ok, channels, messagesRead, factsAdded, factsUpdated, error? } */
  autotrainLastResult: text("autotrain_last_result"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// --- Characters (AI roleplay characters, see src/plugins/characters) --------------------------

export const characters = sqliteTable(
  "characters",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    /** An uploaded avatar (data/guild-assets/<guild>/characters/<id>.png), or... */
    avatarAssetId: text("avatar_asset_id"),
    /** ...a pasted https URL. Neither means the default avatar. */
    avatarUrl: text("avatar_url"),
    tagline: text("tagline").notNull().default(""),
    personality: text("personality").notNull().default(""),
    scenario: text("scenario").notNull().default(""),
    greeting: text("greeting").notNull().default(""),
    /** `{{user}}:` / `{{char}}:` lines showing how the character talks. */
    exampleDialogue: text("example_dialogue").notNull().default(""),
    /** "short" | "medium" | "long" */
    replyStyle: text("reply_style").notNull().default("medium"),
    temperature: real("temperature").notNull().default(0.9),
    /** Tone preset (see CHARACTER_TONES), "" = none. Migration 0124. */
    tone: text("tone").notNull().default(""),
    /** "none" | "some" | "lots" */
    emojiUse: text("emoji_use").notNull().default("some"),
    /** "casual" | "balanced" | "formal" */
    formality: text("formality").notNull().default("balanced"),
    /** Whether it may use *actions in asterisks*. */
    roleplayActions: integer("roleplay_actions", { mode: "boolean" }).notNull().default(true),
    /** JSON string[] (max 5): phrases it works in now and then. */
    catchphrases: text("catchphrases").notNull().default("[]"),
    /** The mentionable role the bot made for this character (nobody is ever given it). */
    roleId: text("role_id"),
    roleColor: integer("role_color"),
    /** JSON string[]: channels where the character answers every message. */
    dedicatedChannelIds: text("dedicated_channel_ids").notNull().default("[]"),
    /** JSON string[]: overrides the plugin-wide allowed channels for this character. */
    allowedChannelIds: text("allowed_channel_ids").notNull().default("[]"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** "approved" | "rejected" */
    reviewStatus: text("review_status").notNull().default("approved"),
    reviewReason: text("review_reason"),
    /** When the AI review last passed/failed this definition; null = only the local check ran. */
    reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("characters_guild").on(table.guildId), index("characters_guild_role").on(table.guildId, table.roleId)],
);

/** "Reset conversation": a character ignores channel history before `resetAt`. */
export const characterMemoryResets = sqliteTable(
  "character_memory_resets",
  {
    characterId: integer("character_id").notNull(),
    channelId: text("channel_id").notNull(),
    resetAt: integer("reset_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.characterId, table.channelId] })],
);

export const charactersUsageDaily = sqliteTable(
  "characters_usage_daily",
  {
    guildId: text("guild_id").notNull(),
    day: text("day").notNull(),
    replies: integer("replies").notNull().default(0),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.day] })],
);

// ── Message Kits ─────────────────────────────────────────────────────────────

/** A saved message (KitDocument JSON, see plugins/message_kits/functions/document.ts). */
export const messageKits = sqliteTable(
  "message_kits",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    folder: text("folder").notNull().default(""),
    description: text("description").notNull().default(""),
    document: text("document").notNull(),
    version: integer("version", { mode: "number" }).notNull().default(1),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("message_kits_guild_folder").on(table.guildId, table.folder),
    index("message_kits_guild_updated").on(table.guildId, table.updatedAt),
  ],
);

/** Earlier documents of a kit (the newest 25 are kept). */
export const messageKitVersions = sqliteTable(
  "message_kit_versions",
  {
    kitId: integer("kit_id", { mode: "number" }).notNull(),
    version: integer("version", { mode: "number" }).notNull(),
    document: text("document").notNull(),
    savedBy: text("saved_by"),
    savedAt: integer("saved_at", { mode: "timestamp_ms" }).notNull(),
    note: text("note").notNull().default(""),
  },
  (table) => [primaryKey({ columns: [table.kitId, table.version] })],
);

/** A message a kit was sent as, so it can be edited in place later. kit_id null = detached. */
export const messageKitPosts = sqliteTable(
  "message_kit_posts",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    kitId: integer("kit_id", { mode: "number" }),
    channelId: text("channel_id").notNull(),
    threadId: text("thread_id"),
    messageId: text("message_id").notNull(),
    /** bot | webhook */
    via: text("via").notNull(),
    webhookId: text("webhook_id"),
    /** classic | v2: what the message currently is (an edit can't turn V2 back into classic). */
    format: text("format").notNull().default("classic"),
    kitVersion: integer("kit_version", { mode: "number" }).notNull(),
    postedBy: text("posted_by"),
    postedAt: integer("posted_at", { mode: "timestamp_ms" }).notNull(),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("message_kit_posts_message").on(table.messageId),
    index("message_kit_posts_guild_kit").on(table.guildId, table.kitId),
  ],
);

/** One-off and recurring sends. next_run_at null = nothing left to run. */
export const messageKitSchedules = sqliteTable(
  "message_kit_schedules",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    kitId: integer("kit_id", { mode: "number" }).notNull(),
    channelId: text("channel_id").notNull(),
    threadId: text("thread_id"),
    nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
    /** none | daily | weekly | monthly */
    repeat: text("repeat").notNull().default("none"),
    /** HH:MM in `timezone` */
    timeOfDay: text("time_of_day").notNull(),
    timezone: text("timezone").notNull(),
    weekday: integer("weekday", { mode: "number" }),
    monthDay: integer("month_day", { mode: "number" }),
    replacePrevious: integer("replace_previous", { mode: "boolean" }).notNull().default(false),
    lastPostId: integer("last_post_id", { mode: "number" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    failCount: integer("fail_count", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("message_kit_schedules_guild").on(table.guildId), index("message_kit_schedules_due").on(table.enabled, table.nextRunAt)],
);

/** Uploaded images and files (bytes in data/guild-assets/<guildId>/message-kits/<id>). */
export const messageKitAssets = sqliteTable(
  "message_kit_assets",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("message_kit_assets_guild").on(table.guildId)],
);

// ── Server Autopilot (AI server builder, src/core/serverAutopilot/) ────────────

/** One Autopilot generation: the walkthrough answers and the 3 templates it produced (newest 15 kept). */
export const serverAutopilotGenerations = sqliteTable(
  "server_autopilot_generations",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    answers: text("answers").notNull(),
    /** JSON SATemplate[], filled in as each template finishes. */
    templates: text("templates").notNull().default("[]"),
    /** running | done | failed */
    status: text("status").notNull().default("running"),
    error: text("error"),
    /** Templates finished so far, successful or not (out of 3). */
    progress: integer("progress", { mode: "number" }).notNull().default(0),
    /** A free Autopilot use was consumed (refunded if every template fails). */
    charged: integer("charged", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("server_autopilot_generations_guild").on(table.guildId, table.createdAt)],
);

/** Builds and restores (jobs). Steps, errors and created ids are written as the job runs. */
export const serverAutopilotBuilds = sqliteTable(
  "server_autopilot_builds",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** build | restore */
    kind: text("kind").notNull(),
    /** queued | running | done | failed | cancelled */
    status: text("status").notNull().default("queued"),
    mode: text("mode"),
    templateName: text("template_name"),
    generationId: integer("generation_id", { mode: "number" }),
    template: text("template"),
    naming: text("naming"),
    keep: text("keep"),
    /** Restore options: { backupId, removeAdded, restoreConfig }. */
    options: text("options"),
    plan: text("plan"),
    steps: text("steps").notNull().default("[]"),
    errors: text("errors").notNull().default("[]"),
    result: text("result"),
    idMap: text("id_map").notNull().default("{}"),
    backupId: integer("backup_id", { mode: "number" }),
    cancelRequested: integer("cancel_requested", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("server_autopilot_builds_guild").on(table.guildId, table.createdAt), index("server_autopilot_builds_status").on(table.status)],
);

/** Structure backups (roles, channels, overwrites) taken before every build, or by hand. Newest 10 kept. */
export const serverAutopilotBackups = sqliteTable(
  "server_autopilot_backups",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** auto | manual */
    reason: text("reason").notNull(),
    structure: text("structure").notNull(),
    roleCount: integer("role_count", { mode: "number" }).notNull().default(0),
    channelCount: integer("channel_count", { mode: "number" }).notNull().default(0),
    configSnapshotId: integer("config_snapshot_id", { mode: "number" }),
    buildId: integer("build_id", { mode: "number" }),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("server_autopilot_backups_guild").on(table.guildId, table.createdAt)],
);

/**
 * Avia (the help centre's AI assistant): messages and tokens per subject per UTC day, for daily
 * limits. `subject` is `user:<discordId>`, `ip:<salted hash>` (never a raw IP) or `*` for the global
 * total. Rows older than a few days are pruned.
 */
export const aviaUsage = sqliteTable(
  "avia_usage",
  {
    subject: text("subject").notNull(),
    day: text("day").notNull(),
    messages: integer("messages", { mode: "number" }).notNull().default(0),
    tokens: integer("tokens", { mode: "number" }).notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.subject, table.day] }), index("avia_usage_day").on(table.day)],
);

// -- Quizzes (0151) ------------------------------------------------------------------------------

/** A dashboard-built quiz. Questions are their own rows so per-question analytics stay queryable. */
export const quizzes = sqliteTable(
  "quizzes",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** graded | personality */
    kind: text("kind").notNull().default("graded"),
    /** draft | published | closed | archived */
    status: text("status").notNull().default("draft"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    coverImageUrl: text("cover_image_url").notNull().default(""),
    color: integer("color", { mode: "number" }),
    category: text("category").notNull().default(""),
    /** JSON: string[] */
    tags: text("tags").notNull().default("[]"),
    /** JSON: QuizSettings */
    settings: text("settings").notNull().default("{}"),
    /** JSON: QuizOutcome[] (personality) */
    outcomes: text("outcomes").notNull().default("[]"),
    opensAt: integer("opens_at", { mode: "timestamp_ms" }),
    closesAt: integer("closes_at", { mode: "timestamp_ms" }),
    panelChannelId: text("panel_channel_id"),
    panelMessageId: text("panel_message_id"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
  },
  (table) => [index("quizzes_guild").on(table.guildId, table.status), index("quizzes_schedule").on(table.status, table.opensAt, table.closesAt)],
);

export const quizQuestions = sqliteTable(
  "quiz_questions",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    quizId: integer("quiz_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    position: integer("position", { mode: "number" }).notNull().default(0),
    /** single | multi | truefalse | text | number */
    type: text("type").notNull().default("single"),
    prompt: text("prompt").notNull(),
    imageUrl: text("image_url").notNull().default(""),
    explanation: text("explanation").notNull().default(""),
    points: integer("points", { mode: "number" }).notNull().default(1),
    timeLimitSec: integer("time_limit_sec", { mode: "number" }).notNull().default(0),
    /** JSON: QuizOption[] */
    options: text("options").notNull().default("[]"),
    /** JSON: string[] */
    accepted: text("accepted").notNull().default("[]"),
    numberAnswer: real("number_answer"),
    numberTolerance: real("number_tolerance").notNull().default(0),
    partialCredit: integer("partial_credit", { mode: "boolean" }).notNull().default(false),
    typoTolerance: integer("typo_tolerance", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("quiz_questions_quiz").on(table.quizId, table.position)],
);

/** One member's run through a quiz. A partial unique index keeps one in_progress per member per quiz. */
export const quizAttempts = sqliteTable(
  "quiz_attempts",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    quizId: integer("quiz_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    /** in_progress | completed | expired */
    status: text("status").notNull().default("in_progress"),
    seed: text("seed").notNull(),
    /** JSON: number[] question ids in the order this attempt asks them. */
    questionOrder: text("question_order").notNull().default("[]"),
    currentIndex: integer("current_index", { mode: "number" }).notNull().default(0),
    questionStartedAt: integer("question_started_at", { mode: "timestamp_ms" }),
    awaitingNext: integer("awaiting_next", { mode: "boolean" }).notNull().default(false),
    score: real("score").notNull().default(0),
    maxScore: real("max_score").notNull().default(0),
    percent: real("percent").notNull().default(0),
    passed: integer("passed", { mode: "boolean" }),
    outcomeId: text("outcome_id"),
    correctCount: integer("correct_count", { mode: "number" }).notNull().default(0),
    streak: integer("streak", { mode: "number" }).notNull().default(0),
    bestStreak: integer("best_streak", { mode: "number" }).notNull().default(0),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    deadlineAt: integer("deadline_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    durationMs: integer("duration_ms", { mode: "number" }),
    rewardRoleId: text("reward_role_id"),
  },
  (table) => [
    index("quiz_attempts_leaderboard").on(table.quizId, table.status, table.score, table.durationMs),
    index("quiz_attempts_member").on(table.guildId, table.userId, table.quizId),
    index("quiz_attempts_guild_time").on(table.guildId, table.startedAt),
  ],
);

/** One answer per question per attempt (the primary key is what makes answering idempotent). */
export const quizAttemptAnswers = sqliteTable(
  "quiz_attempt_answers",
  {
    attemptId: integer("attempt_id", { mode: "number" }).notNull(),
    questionId: integer("question_id", { mode: "number" }).notNull(),
    quizId: integer("quiz_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    position: integer("position", { mode: "number" }).notNull(),
    /** JSON: AnswerValue */
    answer: text("answer").notNull().default("{}"),
    correct: integer("correct", { mode: "boolean" }),
    credit: real("credit").notNull().default(0),
    points: real("points").notNull().default(0),
    timeMs: integer("time_ms", { mode: "number" }).notNull().default(0),
    late: integer("late", { mode: "boolean" }).notNull().default(false),
    timedOut: integer("timed_out", { mode: "boolean" }).notNull().default(false),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.attemptId, table.questionId] }), index("quiz_attempt_answers_question").on(table.quizId, table.questionId)],
);

/** A live trivia game in one channel (partial unique index: one running game per channel). */
export const quizLiveGames = sqliteTable(
  "quiz_live_games",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    quizId: integer("quiz_id", { mode: "number" }).notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    hostId: text("host_id").notNull(),
    /** lobby | question | reveal | finished | cancelled */
    status: text("status").notNull().default("lobby"),
    questionOrder: text("question_order").notNull().default("[]"),
    /** JSON: { [questionId]: optionId[] } the shuffled option order every player sees. */
    optionOrders: text("option_orders").notNull().default("{}"),
    currentIndex: integer("current_index", { mode: "number" }).notNull().default(-1),
    questionStartedAt: integer("question_started_at", { mode: "timestamp_ms" }),
    phaseEndsAt: integer("phase_ends_at", { mode: "timestamp_ms" }),
    questionSeconds: integer("question_seconds", { mode: "number" }).notNull().default(20),
    revealSeconds: integer("reveal_seconds", { mode: "number" }).notNull().default(6),
    speedBonus: integer("speed_bonus", { mode: "boolean" }).notNull().default(true),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    endReason: text("end_reason"),
  },
  (table) => [index("quiz_live_games_guild").on(table.guildId, table.startedAt)],
);

export const quizLivePlayers = sqliteTable(
  "quiz_live_players",
  {
    gameId: integer("game_id", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    score: integer("score", { mode: "number" }).notNull().default(0),
    correctCount: integer("correct_count", { mode: "number" }).notNull().default(0),
    answeredCount: integer("answered_count", { mode: "number" }).notNull().default(0),
    streak: integer("streak", { mode: "number" }).notNull().default(0),
    bestStreak: integer("best_streak", { mode: "number" }).notNull().default(0),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.gameId, table.userId] })],
);

export const quizLiveAnswers = sqliteTable(
  "quiz_live_answers",
  {
    gameId: integer("game_id", { mode: "number" }).notNull(),
    questionIndex: integer("question_index", { mode: "number" }).notNull(),
    userId: text("user_id").notNull(),
    optionId: text("option_id").notNull(),
    correct: integer("correct", { mode: "boolean" }).notNull().default(false),
    points: integer("points", { mode: "number" }).notNull().default(0),
    timeMs: integer("time_ms", { mode: "number" }).notNull().default(0),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.gameId, table.questionIndex, table.userId] })],
);

/** Quiz timeline for the dashboard (created, published, posted, live games, resets...). */
export const quizEvents = sqliteTable(
  "quiz_events",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    quizId: integer("quiz_id", { mode: "number" }).notNull(),
    guildId: text("guild_id").notNull(),
    kind: text("kind").notNull(),
    actorId: text("actor_id"),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("quiz_events_quiz").on(table.quizId, table.createdAt)],
);

// ── Server Files (one image library per server, src/core/serverFiles/) ─────────

/**
 * One image in a server's file library. Bytes are on disk under data/guild-assets/<guildId>/<storage>;
 * files from older per-feature stores (Message Kits, Welcomer, page backgrounds, character avatars) are
 * indexed in place (`source` + `legacyRef`), so their old links keep working. Usage is computed on demand.
 */
export const serverFiles = sqliteTable(
  "server_files",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    displayName: text("display_name").notNull(),
    originalName: text("original_name").notNull(),
    contentType: text("content_type").notNull(),
    extension: text("extension").notNull(),
    size: integer("size", { mode: "number" }).notNull(),
    width: integer("width", { mode: "number" }).notNull(),
    height: integer("height", { mode: "number" }).notNull(),
    frames: integer("frames", { mode: "number" }).notNull().default(1),
    sha256: text("sha256").notNull(),
    folder: text("folder"),
    storage: text("storage").notNull(),
    source: text("source").notNull().default("upload"),
    legacyRef: text("legacy_ref"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("server_files_guild").on(table.guildId, table.createdAt),
    uniqueIndex("server_files_storage").on(table.guildId, table.storage),
    index("server_files_hash").on(table.guildId, table.sha256),
  ],
);

/** Dashboard sidebar favourites: the pages a user pinned to the top of one server's sidebar, in
 *  their order (a JSON array of section ids, capped in bridge/webDashboardPins.ts). */
export const dashboardPins = sqliteTable(
  "dashboard_pins",
  {
    userId: text("user_id").notNull(),
    guildId: text("guild_id").notNull(),
    pins: text("pins").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.guildId] })],
);

/** First-run dashboard setup ("onboarding", bridge/webOnboarding.ts): one row per server once
 *  anyone has opened, skipped or finished it, plus the one-time welcome message marker. A server
 *  with no row is new unless its stored config is already customised. */
export const guildOnboarding = sqliteTable("guild_onboarding", {
  guildId: text("guild_id").primaryKey(),
  /** pending | in_progress | skipped | completed */
  status: text("status").notNull(),
  step: text("step"),
  answersJson: text("answers_json"),
  startedBy: text("started_by"),
  updatedBy: text("updated_by"),
  completedBy: text("completed_by"),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  welcomeSentAt: integer("welcome_sent_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Public changelog: one row per release window of bot commits, rewritten by Autopilot (core/changelog/). */
export const changelogUpdates = sqliteTable(
  "changelog_updates",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    slug: text("slug").notNull(),
    windowStart: integer("window_start", { mode: "number" }).notNull(),
    windowEnd: integer("window_end", { mode: "number" }).notNull(),
    /** JSON array of commit SHAs. */
    commitShas: text("commit_shas").notNull(),
    /** JSON ChangelogCommit[] (messages, dates, areas). Operators only, never public. */
    commitsJson: text("commits_json").notNull(),
    commitCount: integer("commit_count", { mode: "number" }).notNull().default(0),
    /** JSON ChangelogContent; null until generated. */
    contentJson: text("content_json"),
    /** published | draft | hidden */
    status: text("status").notNull().default("draft"),
    model: text("model"),
    /** Commit-set key the content was generated from (idempotency guard). */
    generatedFor: text("generated_for"),
    generatedAt: integer("generated_at", { mode: "number" }),
    generationError: text("generation_error"),
    editedBy: text("edited_by"),
    editedAt: integer("edited_at", { mode: "number" }),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("changelog_updates_slug_idx").on(table.slug),
    index("changelog_updates_status_end_idx").on(table.status, table.windowEnd),
  ],
);

/** Dreamliner Wrapped: emoji a user used in messages (unicode and custom) and reactions they added,
 *  counted per user per UTC calendar year. Aggregate counts only, never message text. `emojiKey` is
 *  the unicode emoji itself, or "c:<id>" for a custom emoji. Written in batches by core/wrapped/emoji.ts. */
export const wrappedEmojiUsage = sqliteTable(
  "wrapped_emoji_usage",
  {
    userId: text("user_id").notNull(),
    year: integer("year", { mode: "number" }).notNull(),
    emojiKey: text("emoji_key").notNull(),
    emojiId: text("emoji_id"),
    name: text("name").notNull(),
    animated: integer("animated", { mode: "boolean" }).notNull().default(false),
    messageCount: integer("message_count", { mode: "number" }).notNull().default(0),
    reactionCount: integer("reaction_count", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.year, table.emojiKey] })],
);

/** Every track a user requested through the Music plugin, logged once per real play start (not per
 *  queue add; autoplay picks and radio are left out). Feeds Wrapped's music slides. */
export const musicPlayLog = sqliteTable(
  "music_play_log",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    guildId: text("guild_id").notNull(),
    title: text("title").notNull(),
    author: text("author"),
    uri: text("uri"),
    artworkUrl: text("artwork_url"),
    sourceName: text("source_name"),
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    /** Unix ms. */
    playedAt: integer("played_at", { mode: "number" }).notNull(),
  },
  (table) => [index("music_play_log_user_time").on(table.userId, table.playedAt)],
);

/** Server listening history for the music web player (newest 100 per guild, pruned on insert).
 *  Requester fields are exported with the user's data and set to NULL on erase. */
export const musicHistory = sqliteTable(
  "music_history",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    /** Lavalink encoded track: what the web player's queue route takes for "play again". */
    encoded: text("encoded").notNull(),
    title: text("title").notNull(),
    author: text("author"),
    uri: text("uri"),
    artworkUrl: text("artwork_url"),
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    sourceName: text("source_name").notNull(),
    requesterId: text("requester_id"),
    requesterUsername: text("requester_username"),
    requesterDisplayName: text("requester_display_name"),
    requesterAvatarUrl: text("requester_avatar_url"),
    /** Unix ms. */
    playedAt: integer("played_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("music_history_guild_time").on(table.guildId, table.playedAt),
    index("music_history_requester").on(table.requesterId),
  ],
);

/** Dreamliner commands a user ran, per user per UTC year (command_usage_* are per server only). */
export const wrappedCommandUsage = sqliteTable(
  "wrapped_command_usage",
  {
    userId: text("user_id").notNull(),
    year: integer("year", { mode: "number" }).notNull(),
    commandName: text("command_name").notNull(),
    uses: integer("uses", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.year, table.commandName] })],
);

/** Dreamliner Wrapped: which editions a user has opened (their own deck, not a superuser preview).
 *  Drives the Wrapped progression badge metrics. Recorded from views on; there's no earlier history.
 *  Migration 0175. */
export const wrappedViews = sqliteTable(
  "wrapped_views",
  {
    userId: text("user_id").notNull(),
    year: integer("year", { mode: "number" }).notNull(),
    firstViewedAt: integer("first_viewed_at", { mode: "number" }).notNull(),
    lastViewedAt: integer("last_viewed_at", { mode: "number" }).notNull(),
    views: integer("views", { mode: "number" }).notNull().default(1),
  },
  (table) => [primaryKey({ columns: [table.userId, table.year] }), index("wrapped_views_year").on(table.year)],
);

// --- Website notifications (the bell in the site navbar) ------------------------------
// Superuser-written notifications. The audience is JSON (bridge/siteNotificationsModel.ts) and is
// matched when a user reads their notifications, so there are no per-user delivery rows: the only
// per-user rows are the user's own seen/read/dismissed state. Migration 0163.
export const siteNotifications = sqliteTable(
  "site_notifications",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull().default("announcement"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    linkUrl: text("link_url"),
    linkLabel: text("link_label"),
    icon: text("icon"),
    audience: text("audience").notNull(),
    status: text("status").notNull().default("draft"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    /** Unix ms. Set when first published (kept across unpublish/republish edits). */
    publishedAt: integer("published_at", { mode: "number" }),
    /** Unix ms; null never expires. */
    expiresAt: integer("expires_at", { mode: "number" }),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [index("site_notifications_status").on(table.status, table.publishedAt)],
);

/** One user's state for one notification: first shown in their list, read, dismissed (unix ms). */
export const siteNotificationState = sqliteTable(
  "site_notification_state",
  {
    userId: text("user_id").notNull(),
    notificationId: integer("notification_id", { mode: "number" }).notNull(),
    seenAt: integer("seen_at", { mode: "number" }),
    readAt: integer("read_at", { mode: "number" }),
    dismissedAt: integer("dismissed_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.notificationId] }),
    index("site_notification_state_notification").on(table.notificationId),
  ],
);

/** One user's website notification settings: the kinds they muted (JSON array). No row = none. */
export const siteNotificationPrefs = sqliteTable("site_notification_prefs", {
  userId: text("user_id").primaryKey(),
  mutedKinds: text("muted_kinds").notNull().default("[]"),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/**
 * Minigames > Wordliner: one row per member per daily puzzle (the word is the same for everyone).
 * Guesses are kept so the game can be resumed and scored again; the answer itself is never stored.
 */
export const wordlinerPlays = sqliteTable(
  "wordliner_plays",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    /** Puzzle number (1 = the first day). */
    day: integer("day", { mode: "number" }).notNull(),
    /** JSON: string[] of lower-case five-letter guesses, oldest first. */
    guesses: text("guesses").notNull().default("[]"),
    solved: integer("solved", { mode: "boolean" }).notNull().default(false),
    /** Set once solved or out of guesses. */
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /** The server the member first played this puzzle in (for "today in this server"). */
    guildId: text("guild_id"),
    sharedAt: integer("shared_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("wordliner_plays_user_day").on(table.userId, table.day), index("wordliner_plays_guild_day").on(table.guildId, table.day)],
);

/** Minigames > Altitude: one row per member per daily climb (docs/minigames.md). */
export const altitudePlays = sqliteTable(
  "altitude_plays",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    /** Climb number (1 = the first day). */
    day: integer("day", { mode: "number" }).notNull(),
    /** JSON: AltitudeRound[] — per prompt: when it opened, the answer given, its tier and points. */
    rounds: text("rounds").notNull().default("[]"),
    score: integer("score", { mode: "number" }).notNull().default(0),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /** The server the member first climbed in today (for "today in this server"). */
    guildId: text("guild_id"),
    sharedAt: integer("shared_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("altitude_plays_user_day").on(table.userId, table.day), index("altitude_plays_guild_day").on(table.guildId, table.day)],
);

/** How often each answer has been given to each Altitude prompt, across every mode. Drives rarity
 * once a prompt has enough answers. No user ids: just counts. */
export const altitudeAnswerCounts = sqliteTable(
  "altitude_answer_counts",
  {
    promptId: text("prompt_id").notNull(),
    answerKey: text("answer_key").notNull(),
    count: integer("count", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.promptId, table.answerKey] })],
);

/** Cached verdicts on answers that aren't in a prompt's list (checked once by the AI judge). */
export const altitudeJudgements = sqliteTable(
  "altitude_judgements",
  {
    promptId: text("prompt_id").notNull(),
    answerKey: text("answer_key").notNull(),
    valid: integer("valid", { mode: "boolean" }).notNull(),
    /** How the answer is shown, e.g. its proper capitalisation. */
    display: text("display"),
    /** Estimated share of people who'd give this answer, in hundredths of a percent (0-10000). */
    sharePercent: integer("share_percent", { mode: "number" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.promptId, table.answerKey] })],
);

/** Minigames > Geodaily: one row per member per daily set of five country prompts (docs/minigames.md). */
export const geodailyPlays = sqliteTable(
  "geodaily_plays",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    /** Geodaily number (1 = the first day). */
    day: integer("day", { mode: "number" }).notNull(),
    /** JSON: GeoRound[] — per prompt: when it opened, the guesses made, whether solved and points. */
    rounds: text("rounds").notNull().default("[]"),
    score: integer("score", { mode: "number" }).notNull().default(0),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /** The server the member first played in today (for "today in this server"). */
    guildId: text("guild_id"),
    sharedAt: integer("shared_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("geodaily_plays_user_day").on(table.userId, table.day), index("geodaily_plays_guild_day").on(table.guildId, table.day)],
);

/** Each member's best endless run per minigame mode (Altitude infinite, Geodaily infinite). */
export const minigameBests = sqliteTable(
  "minigame_bests",
  {
    userId: text("user_id").notNull(),
    game: text("game").notNull(),
    best: integer("best", { mode: "number" }).notNull().default(0),
    /** The server the best run was played in (for the server board). */
    bestGuildId: text("best_guild_id"),
    runs: integer("runs", { mode: "number" }).notNull().default(0),
    bestAt: integer("best_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.game] }), index("minigame_bests_game_best").on(table.game, table.best), index("minigame_bests_guild_game").on(table.bestGuildId, table.game, table.best)],
);

/** Multiplayer minigame results per member per server (Altitude party and Formation wins, games played). */
export const minigamePartyStats = sqliteTable(
  "minigame_party_stats",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    game: text("game").notNull(),
    played: integer("played", { mode: "number" }).notNull().default(0),
    wins: integer("wins", { mode: "number" }).notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId, table.game] }), index("minigame_party_stats_guild_game").on(table.guildId, table.game, table.wins)],
);

/** "Erase my data" grace period: the erasure waits until `purgeAfter` (ms). Signing back in on the
 *  website before then cancels it; the hourly sweep (core/dataDeletion/accountErasure.ts) erases
 *  everything after. While pending the account is hidden from everyone else. Migration 0176. */
export const pendingAccountErasures = sqliteTable(
  "pending_account_erasures",
  {
    userId: text("user_id").primaryKey(),
    requestedAt: integer("requested_at", { mode: "number" }).notNull(),
    purgeAfter: integer("purge_after", { mode: "number" }).notNull(),
  },
  (table) => [index("pending_account_erasures_due").on(table.purgeAfter)],
);

/** Server data deletion requests from owners/managers, plus the audit trail of every deletion a
 *  superuser carried out (kind "guild" or "user"). Kept after the deletion: ids, names and counts
 *  only, no deleted content. Migration 0176. */
export const dataDeletionRequests = sqliteTable(
  "data_deletion_requests",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    targetId: text("target_id").notNull(),
    targetName: text("target_name"),
    requesterId: text("requester_id").notNull(),
    requesterIsOwner: integer("requester_is_owner", { mode: "boolean" }).notNull().default(false),
    requesterCanManage: integer("requester_can_manage", { mode: "boolean" }).notNull().default(false),
    reason: text("reason"),
    /** pending | completed | declined | withdrawn */
    status: text("status").notNull().default("pending"),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    reviewedBy: text("reviewed_by"),
    reviewedAt: integer("reviewed_at", { mode: "number" }),
    reviewNote: text("review_note"),
    deletedRows: integer("deleted_rows", { mode: "number" }),
  },
  (table) => [
    index("data_deletion_requests_status").on(table.status, table.createdAt),
    index("data_deletion_requests_requester").on(table.requesterId),
    index("data_deletion_requests_target").on(table.kind, table.targetId),
  ],
);

/** Server Ghost Mode (migration 0177): hides a server from the public website. See core/privacy/guildGhostMode.ts. */
export const guildGhostMode = sqliteTable("guild_ghost_mode", {
  guildId: text("guild_id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  /** Signed-in members of the server can still open its server page and see it on profiles. */
  membersCanView: integer("members_can_view", { mode: "boolean" }).notNull().default(true),
  updatedBy: text("updated_by"),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/** A user's chosen date order and clock (migration 0178). Null columns = automatic. See core/dates. */
export const userDateFormats = sqliteTable("user_date_formats", {
  userId: text("user_id").primaryKey(),
  dateOrder: text("date_order"),
  clock: text("clock"),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/** Community Health Index (migration 0179): daily counts of hostile and kind messages, per server,
 * channel and member. Counts only, never message text. See plugins/stats/functions/health. */
export const communityHealthDaily = sqliteTable(
  "community_health_daily",
  {
    guildId: text("guild_id").notNull(),
    statDate: text("stat_date").notNull(),
    entityType: text("entity_type").notNull(), // "guild" | "channel" | "user"
    entityId: text("entity_id").notNull(),
    /** Messages read. Not kept on "user" rows, which only exist for members with something to count. */
    scanned: integer("scanned", { mode: "number" }).notNull().default(0),
    /** Hostile messages, each counted once under its most serious kind. */
    insults: integer("insults", { mode: "number" }).notNull().default(0),
    slurs: integer("slurs", { mode: "number" }).notNull().default(0),
    threats: integer("threats", { mode: "number" }).notNull().default(0),
    /** The hostile messages above that were aimed at another person. */
    harassment: integer("harassment", { mode: "number" }).notNull().default(0),
    /** "user" rows: hostile messages aimed at this member. */
    targeted: integer("targeted", { mode: "number" }).notNull().default(0),
    /** Thanks, praise and encouragement. */
    kind: integer("kind", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.statDate, table.entityType, table.entityId] }),
    index("community_health_daily_entity").on(table.entityType, table.entityId),
  ],
);

/** One row once Community Health has counted the messages stored before it existed (migration 0180). */
export const communityHealthBackfill = sqliteTable("community_health_backfill", {
  id: integer("id", { mode: "number" }).primaryKey(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }).notNull(),
  messages: integer("messages", { mode: "number" }).notNull(),
});

/** A title and staff note on one evidence event (migration 0181): a capture id, or "file-<id>". */
export const evidenceDetails = sqliteTable(
  "evidence_details",
  {
    guildId: text("guild_id").notNull(),
    eventId: text("event_id").notNull(),
    title: text("title"),
    note: text("note"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.eventId] })],
);

/** Investigations (migration 0181): a moderator's question and Autopilot's report on it. Reports
 * quote messages, so rows are deleted 42 days after they're made. See core/investigations. */
export const investigations = sqliteTable(
  "investigations",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    guildId: text("guild_id").notNull(),
    createdBy: text("created_by").notNull(),
    question: text("question").notNull(),
    /** The member the question is about, when one was picked. */
    subjectId: text("subject_id"),
    /** The channel or category it's limited to, when one was picked (migration 0182). */
    channelId: text("channel_id"),
    status: text("status").notNull(), // "running" | "done" | "failed"
    step: text("step"), // "planning" | "searching" | "writing"
    reportJson: text("report_json"),
    error: text("error"),
    /** A free Autopilot use was spent, so a failure gives it back. */
    charged: integer("charged", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("investigations_guild_created").on(table.guildId, table.createdAt)],
);
