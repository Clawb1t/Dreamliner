import { z } from "zod";
import { boolPerm, channelId, roleId } from "../schemaHelp.js";
import { zPluginSection } from "./pluginSection.js";
import { zWelcomeRichMessage } from "./welcome.js";

/**
 * Quarantine: cuts a member off from the whole server while staff decide what to do with them.
 * Their roles are taken (and kept safe), every channel is hidden except a private one of their own,
 * and a review post with the decision buttons goes to a channel staff pick. Automod, Impersonation
 * Detection, Incident Response, Scam Protect, Passport, Raid Defense Mesh and escalation can all
 * use it as their action (see plugins/quarantine/functions/service.ts).
 */

/** Dreamliner's own app emojis (see app-emojis.txt): they render in every server and in DMs. */
export const QUARANTINE_EMOJIS = {
  quarantine: "<:icons_locked:1544417721612247171>",
  release: "<:icons_unlock:1544417749617610852>",
  timeout: "<:icons_timeout:1544417449070567455>",
  kick: "<:icons_kick:1544417312172671107>",
  softban: "<:icons_clean:1544417689320034304>",
  ban: "<:icons_ban:1544417486177308742>",
  pending: "<:icons_hoursglass:1544417711864549479>",
  note: "<:icons_pen:1544417369709871224>",
  message: "<:icons_envelope:1544417793007681566>",
  warning: "<:icons_warning:1544418156913885194>",
} as const;

/** How a quarantine can stand. "active" is the only open one. */
export const QUARANTINE_STATUSES = ["active", "released", "timed_out", "kicked", "softbanned", "banned", "left"] as const;
export type QuarantineStatus = (typeof QUARANTINE_STATUSES)[number];

/** What a reviewer can decide. */
export const QUARANTINE_DECISIONS = ["release", "timeout", "kick", "softban", "ban"] as const;
export type QuarantineDecision = (typeof QUARANTINE_DECISIONS)[number];

/** What sent a member to quarantine. */
export const QUARANTINE_SOURCES = [
  "manual",
  "automod",
  "avatar",
  "escalation",
  "impersonation",
  "incident_response",
  "scam_protect",
  "ban_evasion",
  "raid_mesh",
  "new_account",
  "risk_score",
] as const;
export type QuarantineSource = (typeof QUARANTINE_SOURCES)[number];

/** "30m", "24h", "7d", "2w", or "" for none. */
const duration = (description: string, fallback: string) =>
  z
    .string()
    .regex(/^([1-9]\d{0,3}[mhdw])?$/i, 'Use a number and unit like "30m", "24h" or "7d", or leave empty.')
    .default(fallback)
    .describe(description);

const roleIds = (description: string, max = 25) => z.array(z.string()).max(max).default([]).describe(description);

export const zQuarantineConfig = z.strictObject({
  channel: z
    .strictObject({
      enabled: z
        .boolean()
        .default(true)
        .describe("Make a private channel for each quarantined member. Off: they see nothing in the server at all, and are only told by DM."),
      category_id: channelId("Category the private channels are made in. Empty: Dreamliner makes its own Quarantine category."),
      name: z
        .string()
        .max(80)
        .default("under-review-{username}")
        .describe("Name of each private channel. Supports {username}, {id} (the quarantine's number) and {user_id}."),
      can_talk: z.boolean().default(true).describe("Let the member write in their channel, e.g. to explain themselves."),
      can_attach: z.boolean().default(false).describe("Let the member send files and pictures in their channel."),
      slowmode_seconds: z.number().int().min(0).max(21_600).default(5).describe("Slowmode in the private channel, in seconds. 0 turns it off."),
      staff_roles: roleIds(
        "Roles that can see and write in the private channels. Empty: whichever roles are allowed into the review channel.",
      ),
      ping_member: z.boolean().default(true).describe("Mention the member in their channel so they find it."),
      max_open: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(25)
        .describe("Most private channels open at once. Past this (e.g. in a raid) members are still quarantined, but told by DM only."),
      on_close: z
        .enum(["delete", "keep"])
        .default("delete")
        .describe("What happens to the private channel after a decision. The conversation stays on the dashboard either way."),
      delete_delay_minutes: z.number().int().min(0).max(1440).default(0).describe("Minutes to wait before deleting the channel after a decision."),
    })
    .default({}),
  message: zWelcomeRichMessage
    .default({
      content: "",
      embed: {
        enabled: true,
        title: "Your account is under review",
        description:
          "You've been moved out of the rest of **{guild}** while the staff team takes a look.\n\n**Why:** {reason}\n\nYou can't see other channels for now. If you think this is a mistake, explain it here and staff will read it.",
        color: 0xf0b232,
        thumbnail: "guild",
        footer_text: "Quarantine {quarantine_id}",
      },
    })
    .describe(
      "The message posted in the member's private channel. Supports the usual placeholders plus {reason}, {quarantine_id}, {case}, {started} and {auto_action}.",
    ),
  dm: z
    .strictObject({
      on_quarantine: z.boolean().default(true).describe("DM the member when they're quarantined."),
      quarantine_message: z
        .string()
        .max(1500)
        .default("Your account is under review in **{guild}**, so you can't see the rest of the server for now. {channel}")
        .describe("DM on quarantine. Supports {user}, {guild}, {reason}, {channel} (where to go), {quarantine_id} and {case}."),
      on_release: z.boolean().default(true).describe("DM the member when they're released."),
      release_message: z
        .string()
        .max(1500)
        .default("The review of your account in **{guild}** is finished and you have full access again.")
        .describe("DM on release. Supports {user}, {guild}, {reason} (the reviewer's note) and {quarantine_id}."),
    })
    .default({}),
  review: z
    .strictObject({
      channel_id: channelId("Where each quarantine is posted for staff to decide."),
      ping_roles: roleIds("Roles pinged when someone is quarantined.", 10),
      thread: z.boolean().default(true).describe("Start a thread on each review post so staff can discuss it."),
      decisions: z
        .array(z.enum(QUARANTINE_DECISIONS))
        .min(1)
        .default([...QUARANTINE_DECISIONS])
        .describe("Which decisions staff can pick. Everyone still needs the matching Discord permission themselves (e.g. Ban Members to ban)."),
      require_reason: z.boolean().default(false).describe("Staff must give a reason when they kick, softban or ban."),
      recent_messages: z.number().int().min(0).max(10).default(5).describe("How many of the member's latest messages to show on the review post."),
      show_history: z.boolean().default(true).describe("Show the member's past infractions and quarantines on the review post."),
      notify_replies: z.boolean().default(true).describe("Tell staff in the review thread when the member writes in their channel."),
      remind_after: duration("Ping the review roles again when nobody has decided after this long, e.g. 12h. Empty for no reminder.", ""),
    })
    .default({}),
  roles: z
    .strictObject({
      role_id: roleId("Role given to quarantined members. Empty: Dreamliner makes and looks after its own."),
      role_name: z.string().min(1).max(100).default("Quarantined").describe("Name of the role Dreamliner makes when role_id is empty."),
      keep_roles: roleIds("Roles members keep while quarantined. Channels those roles open up are still hidden."),
      restore: z.boolean().default(true).describe("Give members their old roles back when they're released."),
      release_roles: roleIds("Extra roles given on release.", 10),
      visible_channels: z
        .array(z.string())
        .max(10)
        .default([])
        .describe("Channels quarantined members can still read, e.g. the rules. They can't write in them."),
    })
    .default({}),
  deadline: z
    .strictObject({
      after: duration("Decide automatically when staff haven't after this long, e.g. 3d. Empty waits for staff.", ""),
      action: z.enum(["release", "kick", "ban"]).default("kick").describe("What happens when the time runs out."),
    })
    .default({}),
  on_leave: z
    .enum(["keep", "close", "ban"])
    .default("keep")
    .describe("When a quarantined member leaves. keep: they go straight back into quarantine if they rejoin. close: the review ends. ban: ban them."),
  cleanup_minutes: z
    .number()
    .int()
    .min(0)
    .max(1440)
    .default(60)
    .describe("When someone is quarantined automatically, delete the messages they sent in the last this many minutes. 0 leaves them."),
  exempt_staff: z
    .boolean()
    .default(true)
    .describe("Never quarantine staff automatically (anyone who can manage the server, roles, channels or messages, or time out, kick or ban). Incident Response still can, since it watches for hacked staff accounts."),
  exempt_roles: roleIds("Roles that are never quarantined automatically."),
  fallback: z
    .enum(["none", "timeout"])
    .default("timeout")
    .describe("When an automatic quarantine can't go through (e.g. a missing permission): time them out for an hour instead, or do nothing."),
  safety: z
    .strictObject({
      trial: z
        .boolean()
        .default(false)
        .describe("Trial mode: automatic quarantines only post what would have happened in the review channel. Nobody is touched."),
      auto_limit: z
        .number()
        .int()
        .min(0)
        .max(100)
        .default(10)
        .describe("Stop automatic quarantines and tell staff once this many happen within auto_window_minutes. 0 for no limit."),
      auto_window_minutes: z.number().int().min(1).max(1440).default(10).describe("The time auto_limit counts over."),
      staff_limit: z
        .number()
        .int()
        .min(0)
        .max(100)
        .default(10)
        .describe("How many people one staff member can quarantine by hand in an hour, in case their account is hacked. The owner has no limit. 0 for no limit."),
    })
    .default({})
    .describe("Limits that stop a mistake or a hacked account from locking out the server."),
  joins: z
    .strictObject({
      new_accounts: z
        .strictObject({
          enabled: z.boolean().default(false).describe("Quarantine people who join with a brand new Discord account."),
          max_age: duration("Accounts younger than this are quarantined, e.g. 1d.", "1d"),
        })
        .default({}),
      risk_score: z
        .strictObject({
          enabled: z.boolean().default(false).describe("Quarantine people whose Watchdog risk score is high when they join."),
          min_score: z.number().int().min(20).max(100).default(70).describe("Risk score (out of 100) that sends someone to quarantine."),
        })
        .default({}),
    })
    .default({})
    .describe("Checks run on everyone who joins."),
  can_quarantine: boolPerm("quarantine members by hand"),
  can_review: boolPerm("decide quarantines, message the member and add notes"),
  can_view: boolPerm("see quarantines on the dashboard and with /quarantine"),
});

export const zQuarantinePluginSection = zPluginSection(zQuarantineConfig.shape);

export type QuarantineConfig = z.infer<typeof zQuarantineConfig>;
