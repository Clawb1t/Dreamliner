import { z } from "zod";
import { channelId } from "../schemaHelp.js";

export const AUTOMOD_RULE_IDS = [
  "profanity",
  "slurs",
  "excessive_swearing",
  "custom_filter",
  "spam",
  "emoji_spam",
  "duplicate",
  "copypasta",
  "sticker_gif_spam",
  "attachment_spam",
  "newline_spam",
  "wall_of_text",
  "repeated_chars",
  "mass_mentions",
  "everyone_here",
  "invites",
  "links",
  "domain_intel",
  "excessive_caps",
  "zalgo",
  "ai_text",
  "image_scan",
  "image_nudity",
  "image_qr",
  "image_blocked",
  "raid",
] as const;

/** Rules that look at pictures, in the order they run. The shared look is in functions/images/. */
export const IMAGE_RULE_IDS = ["image_blocked", "image_scan", "image_qr", "image_nudity"] as const;

export type AutomodRuleId = (typeof AUTOMOD_RULE_IDS)[number];

export const AUTOMOD_ACTION_TYPES = [
  "delete",
  "warn",
  "mute",
  "kick",
  "quarantine",
  "softban",
  "ban",
  "tempban",
  "note",
  "none",
] as const;

export type AutomodActionType = (typeof AUTOMOD_ACTION_TYPES)[number];

export const AUTOMOD_SENSITIVITIES = ["lenient", "balanced", "strict", "custom"] as const;
export type AutomodSensitivity = (typeof AUTOMOD_SENSITIVITIES)[number];

export const AUTOMOD_PRESETS = ["light", "standard", "strict"] as const;
export type AutomodPresetName = (typeof AUTOMOD_PRESETS)[number];

export const zAutomodLadderAction = z.strictObject({
  type: z.enum(AUTOMOD_ACTION_TYPES).describe("Punishment or log action for this ladder step."),
  duration_ms: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Duration for mute/tempban in milliseconds."),
  reason: z.string().max(400).optional().describe("Optional reason override for the case."),
  notify: z
    .boolean()
    .optional()
    .describe("DM the member about this action when Discord allows."),
  delete_message_days: z
    .number()
    .int()
    .min(0)
    .max(7)
    .optional()
    .describe("How many days of messages to delete on softban/ban (0–7)."),
  points: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe("Infraction points recorded on the case metadata for this action."),
});

export const zAutomodLadderStep = z.strictObject({
  after: z
    .number()
    .int()
    .min(1)
    .describe("Run these actions once the user reaches this many points in the strike window."),
  actions: z
    .array(zAutomodLadderAction)
    .min(1)
    .describe("One or more actions to apply at this point threshold."),
});

export const zAutomodFilterEntry = z.strictObject({
  id: z.string().min(1).describe("Stable entry id."),
  pattern: z.string().min(1).max(200).describe("Word, phrase, or regex pattern."),
  regex: z.boolean().default(false).describe("Treat pattern as a regular expression."),
  enabled: z.boolean().default(true).describe("Whether this entry is active."),
});

export const zAutomodRuleConfig = z.strictObject({
  enabled: z.boolean().default(false).describe("Whether this rule is active."),
  sensitivity: z
    .enum(AUTOMOD_SENSITIVITIES)
    .default("balanced")
    .describe("Quick sensitivity preset for detector thresholds."),
  strike_window_ms: z
    .number()
    .int()
    .min(1000)
    .default(3_600_000)
    .describe("How long hits/points count toward the escalation ladder."),
  delete_message: z
    .boolean()
    .default(true)
    .describe("Delete the offending message when this rule hits (message rules)."),
  points: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(1)
    .describe("Points awarded each time this rule triggers (used for escalation thresholds)."),
  notify: z
    .boolean()
    .default(false)
    .describe("DM the member when this rule issues a case action (warn/mute/kick/ban)."),
  case_reason: z
    .string()
    .max(400)
    .optional()
    .describe("Optional case reason override for infractions created by this rule."),
  log_silent_hits_as_cases: z
    .boolean()
    .default(false)
    .describe("Create a lightweight note case for delete/log-only ladder hits, so they show up in /modlogs and can feed escalation."),
  ignored_channels: z
    .array(z.string())
    .default([])
    .describe("Channels where this specific rule is skipped."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Roles that bypass this specific rule."),
  ladder: z
    .array(zAutomodLadderStep)
    .default([{ after: 1, actions: [{ type: "delete" }] }])
    .describe("Escalation steps based on recent points for this rule."),
  settings: z
    .record(z.unknown())
    .default({})
    .describe("Rule-specific detector settings (thresholds, word packs, filter entries)."),
});

export const zAutomodMigrations = z.strictObject({
  legacy_v1: z.boolean().optional(),
  censor_v1: z.boolean().optional(),
  censor_db_v1: z.boolean().optional(),
});

export const zAutomodNativeConfig = z.strictObject({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      "Mirror supported rules into Discord's own native AutoMod so they also run server-side (blocks the message before it even sends, and keeps working during a bot outage). Also what makes Dreamliner eligible for Discord's 'Uses AutoMod' application badge.",
    ),
  alert_channel_id: channelId("Channel Discord itself posts native AutoMod alert messages to (separate from Dreamliner's own moderation log)."),
  spam_detection: z
    .boolean()
    .default(true)
    .describe("Also create Discord's built-in machine-learned spam-message rule."),
  timeout_seconds: z
    .number()
    .int()
    .min(0)
    .max(2_419_200)
    .default(0)
    .describe("Native timeout applied alongside blocking (0 disables; max 28 days). Not available on the spam rule."),
});

export const DEHOIST_MODES = ["start", "anywhere"] as const;

export const zAutomodDehoistConfig = z.strictObject({
  enabled: z
    .boolean()
    .default(false)
    .describe("Rename members whose name starts with a hoisting character (like ! or .), so nobody can sit at the top of the member list. Turning it on also fixes members already in the server, a few at a time."),
  characters: z
    .string()
    .max(32)
    .default("!.")
    .describe("Characters to remove from names, e.g. !. (each character counts on its own)."),
  mode: z
    .enum(DEHOIST_MODES)
    .default("start")
    .describe("start: only remove them from the beginning of a name, which is what hoisting uses (\"!!Bob\" becomes \"Bob\", \"J.R.\" is left alone). anywhere: remove them from the whole name."),
  fallback_name: z
    .string()
    .max(32)
    .default("Dehoisted")
    .describe("Name to use when nothing is left after removing the characters (and their username doesn't work either)."),
  include_bots: z.boolean().default(false).describe("Also rename bots."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Roles that keep their names as they are (Automod's own ignored roles are skipped too)."),
});

export const zAutomodDezalgoConfig = z.strictObject({
  enabled: z
    .boolean()
    .default(false)
    .describe("Turn names covered in stacked marks (zalgo text) back into the normal letters underneath. Real accents and other languages are left alone. Turning it on also fixes members already in the server, a few at a time."),
  plain_fonts: z
    .boolean()
    .default(false)
    .describe("Also turn fancy letters into plain ones, e.g. 𝓑𝓸𝓫, Ⓑⓞⓑ or ʙᴏʙ become Bob."),
  fallback_name: z
    .string()
    .max(32)
    .default("Member")
    .describe("Name to use when nothing is left of a name (and their username doesn't work either)."),
  include_bots: z.boolean().default(false).describe("Also rename bots."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Roles that keep their names as they are (Automod's own ignored roles are skipped too)."),
});

export const zAutomodImageScanningConfig = z.strictObject({
  scan_stickers: z.boolean().default(true).describe("Also check stickers."),
  scan_links: z.boolean().default(true).describe("Also check the pictures Discord shows for links (GIFs and link previews)."),
  scan_avatars: z.boolean().default(false).describe("Also check the profile picture of everyone who joins."),
  avatar_action: z
    .enum(["alert", "mute", "quarantine", "kick", "ban"])
    .default("alert")
    .describe("What to do when a joining member's profile picture is caught. alert: only log it and alert staff. mute: time them out. quarantine: hide the server from them until staff decide (needs the Quarantine plugin)."),
  avatar_timeout_minutes: z.number().int().min(1).max(40_320).default(60).describe("How long the timeout lasts when avatar_action is mute."),
  alert_channel_id: channelId("Channel for staff alerts when an image check finds something. Leave empty for no alerts (hits still go to the Automod log)."),
  alert_role_id: z.string().optional().describe("Role to ping on a staff alert."),
});

export const zAutomodConfig = z.strictObject({
  presets_applied: z
    .enum(AUTOMOD_PRESETS)
    .nullable()
    .optional()
    .describe("Last one-click preset applied from the dashboard, if any."),
  ignored_channels: z
    .array(z.string())
    .default([])
    .describe("Channels automod should skip."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Roles that bypass automod (mods/admins usually)."),
  log_channel_id: channelId("Optional channel for automod hits. Falls back to moderation logs if empty."),
  dm_users: z
    .boolean()
    .default(true)
    .describe("DM users when automod issues a warn (when Discord allows)."),
  rules: z
    .record(zAutomodRuleConfig)
    .default({})
    .describe("Per-rule configuration keyed by rule id."),
  migrations: zAutomodMigrations.default({}).describe("Internal one-time migration flags."),
  native: zAutomodNativeConfig.default({}).describe("Discord native AutoMod sync settings."),
  dehoist: zAutomodDehoistConfig.default({}).describe("Dehoisting: remove characters like ! and . from the start of names so nobody can hoist."),
  dezalgo: zAutomodDezalgoConfig.default({}).describe("Dezalgo: turn zalgo names back into normal text."),
  image_scanning: zAutomodImageScanningConfig.default({}).describe("Settings shared by every image check: what gets looked at, and where staff are alerted."),
  escalation_bridge: z
    .strictObject({
      feed_real_escalation: z
        .boolean()
        .default(false)
        .describe("Let a real case Automod creates (warn/mute/kick/ban/etc, or a silent-hit note) count toward Infraction's own auto-escalation ladder, same as a manually issued case would."),
      use_infraction_history: z
        .boolean()
        .default(false)
        .describe("Add extra points to a rule's ladder score based on the member's existing real infraction history."),
      points_per_infraction: z
        .number()
        .min(0)
        .max(20)
        .default(0)
        .describe("Extra points added per qualifying real infraction on file. Only applies when use_infraction_history is on."),
      lookback_ms: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Only count real infractions within this window (0 = all-time). Only applies when use_infraction_history is on."),
    })
    .default({})
    .describe("Lets a member's real moderation history make Automod's own ladder more sensitive."),
});

export type AutomodLadderAction = z.infer<typeof zAutomodLadderAction>;
export type AutomodLadderStep = z.infer<typeof zAutomodLadderStep>;
export type AutomodFilterEntry = z.infer<typeof zAutomodFilterEntry>;
export type AutomodRuleConfig = z.infer<typeof zAutomodRuleConfig>;
export type AutomodNativeConfig = z.infer<typeof zAutomodNativeConfig>;
export type AutomodDehoistConfig = z.infer<typeof zAutomodDehoistConfig>;
export type AutomodDezalgoConfig = z.infer<typeof zAutomodDezalgoConfig>;
export type AutomodImageScanningConfig = z.infer<typeof zAutomodImageScanningConfig>;
export type AutomodConfig = z.infer<typeof zAutomodConfig>;
