import { z } from "zod";
import { isValidTimeZone } from "./images.js";
import { zPluginSection } from "./pluginSection.js";

/**
 * Connections: private web addresses other systems can send to (a server, Home Assistant, a camera, a
 * monitoring tool). What arrives is shown in a channel, either as a new message or as one message that
 * keeps updating, and Dreamliner can say when a connection goes quiet.
 *
 * The secret address and everything that changes while it runs live in the `connections` table
 * (plugins/connections/functions/store.ts), never here: settings are copied into snapshots and backups.
 */

export const FREE_CONNECTIONS = 10;
export const ONE_CONNECTIONS = 50;
export const maxConnections = (premium: boolean): number => (premium ? ONE_CONNECTIONS : FREE_CONNECTIONS);

export const FREE_AUTOMATIONS = 5;
export const ONE_AUTOMATIONS = 50;
export const maxAutomations = (premium: boolean): number => (premium ? ONE_AUTOMATIONS : FREE_AUTOMATIONS);

export const CONNECTION_LIMITS = { fields: 15, buttons: 5, pingRoles: 5, reactions: 5, rules: 15, conditions: 5, actions: 5, actionRoles: 10, sample: 4_000, steps: 5, guideSteps: 8 } as const;

const ICON_SOURCES = ["none", "guild", "bot", "url"] as const;
export const CONNECTION_OPS = ["is", "is_not", "contains", "not_contains", "starts_with", "more_than", "less_than", "exists", "missing", "changed"] as const;
export type ConnectionOp = (typeof CONNECTION_OPS)[number];

const text = (max: number, help: string, fallback = "") => z.string().max(max).default(fallback).describe(help);
const link = (help: string, fallback = "") => z.string().max(1024).default(fallback).describe(`${help} Placeholders work.`);
const icon = (what: string) => z.enum(ICON_SOURCES).default("none").describe(`${what} source.`);
const color = (help: string) => z.number().int().min(0).max(0xffffff).nullable().default(null).describe(`${help} A decimal integer, or null.`);
const pingRoles = (help: string) => z.array(z.string().max(25)).max(CONNECTION_LIMITS.pingRoles).default([]).describe(help);
const channel = (help: string) => z.string().max(25).default("").describe(help);

/** Half-filled fields and buttons are fine to save: they aren't posted until they have both parts. */
export const zConnectionMessage = z.strictObject({
  style: z.enum(["card", "embed", "none"]).default("card").describe("card = container, embed = classic embed, none = no box at all."),
  content: text(2000, "Text above the box, or the only text when there is no box."),
  title: text(256, "Title inside the box.", "{title}"),
  title_url: link("Optional link on the title.", "{url}"),
  title_size: z.enum(["normal", "medium", "large"]).default("medium").describe("Title size in a card."),
  description: text(3000, "Text inside the box.", "{message}"),
  color: color("Colour of the bar down the side."),
  author_name: text(256, "Small line above the title."),
  author_url: link("Optional link on the author line."),
  author_icon: icon("Author icon (embeds only)"),
  author_icon_url: link("Author icon link when the source is url."),
  thumbnail: icon("Small picture in the corner"),
  thumbnail_url: link("Corner picture link when the source is url."),
  footer_text: text(1000, "Small print at the bottom."),
  footer_icon: icon("Footer icon (embeds only)"),
  footer_icon_url: link("Footer icon link when the source is url."),
  timestamp: z.boolean().default(true).describe("Show when it arrived."),
  fields: z
    .array(z.strictObject({ name: z.string().max(256).default(""), value: z.string().max(1024).default(""), inline: z.boolean().default(false) }))
    .max(CONNECTION_LIMITS.fields)
    .default([])
    .describe("Extra named lines. One whose value turns out empty is left out."),
  image: z.enum(["none", "received", "url"]).default("received").describe("received = a picture that was sent, url = a link, none = no picture."),
  image_url: link("Picture link when image is url."),
  image_position: z.enum(["top", "middle", "bottom"]).default("bottom").describe("Picture above the text, between title and text, or below the text."),
  spoiler: z.boolean().default(false).describe("Hide the picture behind a spoiler (cards and no box only)."),
  divider: z.boolean().default(false).describe("Draw a line above the small print (cards only)."),
  buttons: z
    .array(z.strictObject({ label: z.string().max(80).default(""), url: link("Where the button goes."), emoji: z.string().max(128).default("") }))
    .max(CONNECTION_LIMITS.buttons)
    .default([])
    .describe("Link buttons under the message."),
  sender: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Post with a custom name and picture (needs Manage Webhooks)."),
      name: text(80, "Name to post as."),
      avatar_url: link("Picture to post with."),
    })
    .default({}),
  ping_roles: pingRoles("Roles pinged by each new message. Edits never ping."),
  silent: z.boolean().default(false).describe("Post without sending notifications."),
  reactions: z.array(z.string().max(128)).max(CONNECTION_LIMITS.reactions).default([]).describe("Emojis Dreamliner reacts with."),
  thread: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Open a thread on each new message."),
      name: text(100, "Thread name.", "{title|default:Discussion}"),
      auto_archive_minutes: z.union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)]).default(1440).describe("Archive the thread after this long without messages."),
    })
    .default({}),
});
export type ConnectionMessage = z.infer<typeof zConnectionMessage>;

const zCondition = z.strictObject({
  field: z.string().max(200).default("").describe("What to look at, such as status or data.monitor.name."),
  op: z.enum(CONNECTION_OPS).default("is").describe("How to compare it. changed: different from the last time something arrived."),
  value: z.string().max(200).default("").describe("What to compare it with. Capital letters don't matter."),
});
export type ConnectionCondition = z.infer<typeof zCondition>;

const zRule = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{4,16}$/),
  name: text(60, "What staff call it."),
  enabled: z.boolean().default(true),
  match: z.enum(["all", "any"]).default("all").describe("Whether every condition has to be true, or just one."),
  conditions: z.array(zCondition).max(CONNECTION_LIMITS.conditions).default([]),
  action: z.enum(["post", "ignore"]).default("post").describe("post = show it, with the changes below. ignore = show nothing."),
  channel_id: channel("Send it to this channel instead. Empty keeps the connection's own."),
  color: color("Use this colour instead. Null keeps the message's own."),
  content: text(2000, "Use this text above the box instead. Empty keeps the message's own."),
  title: text(256, "Use this title instead. Empty keeps the message's own."),
  description: text(3000, "Use this text instead. Empty keeps the message's own."),
  ping_roles: pingRoles("Also ping these roles."),
});
export type ConnectionRule = z.infer<typeof zRule>;

/**
 * A button that sends a request out, such as "Restart server". Only how it looks and who can press it
 * is here. Where it sends to can hold a key, so it's encrypted in the `connection_actions` table.
 */
const zAction = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{4,16}$/),
  enabled: z.boolean().default(true),
  label: text(80, "What the button says."),
  emoji: text(128, "Emoji on the button."),
  style: z.enum(["primary", "secondary", "success", "danger"]).default("secondary").describe("Button colour: blurple, grey, green or red."),
  roles: z.array(z.string().max(25)).max(CONNECTION_LIMITS.actionRoles).default([]).describe("Roles that can press it. Anyone with Manage Server always can."),
  confirm: z.boolean().default(true).describe("Ask before sending."),
  confirm_text: text(300, "What it asks."),
  cooldown_seconds: z.number().int().min(10).max(86_400).default(60).describe("How long until it can be pressed again, by anyone."),
  announce: z.boolean().default(false).describe("Say in the channel who pressed it and how it went."),
  show: z
    .strictObject({
      message: z.boolean().default(true).describe("On messages about what arrived."),
      down: z.boolean().default(true).describe("On the alert when it goes quiet."),
      back: z.boolean().default(false).describe("On the message when it's back."),
      panel: z.boolean().default(true).describe("On the button panel."),
    })
    .default({}),
});
export type ConnectionAction = z.infer<typeof zAction>;

const zAlert = (title: string, body: string) => ({
  title: text(256, "Title of the message.", title),
  text: text(2000, "Text of the message.", body),
  color: color("Colour of the bar down the side."),
});

export const zConnection = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{6,16}$/).describe("Stable ID. Generated by the dashboard, do not edit by hand."),
  name: z.string().trim().min(1).max(50).default("New connection").describe("What it is. {name} in messages."),
  preset: z.string().regex(/^[a-z0-9_]{1,32}$/).default("custom").describe("What it was made from. Only picks its icon and instructions."),
  enabled: z.boolean().default(true).describe("Off: anything sent to it is turned away."),
  channel_id: channel("Where messages go. Nothing is posted until one is set."),
  mode: z.enum(["post", "update"]).default("post").describe("post = a new message each time. update = one message that keeps updating."),
  group_by: text(200, "With update: keep a separate message for each value of this, such as {data.monitor.name}."),
  move_to_bottom: z.boolean().default(false).describe("With update: post it again at the bottom of the channel instead of editing it."),
  guide: z
    .strictObject({
      steps: z.array(z.string().max(400)).max(CONNECTION_LIMITS.guideSteps).default([]),
      code: text(3_000, "An example to copy. YOUR_ADDRESS in it stands for the connection's address."),
    })
    .default({})
    .describe("How to finish setting it up, written by Autopilot. Only shown on the dashboard."),
  sample: text(CONNECTION_LIMITS.sample, "Example data for the preview, used until something real arrives."),
  message: zConnectionMessage.default({}).describe("How it looks."),
  rules: z.array(zRule).max(CONNECTION_LIMITS.rules).default([]).describe("Checked from the top. The first that fits decides."),
  actions: z
    .array(zAction)
    .max(CONNECTION_LIMITS.actions)
    .default([])
    .refine((list) => new Set(list.map((item) => item.id)).size === list.length, "Two buttons can't share an ID.")
    .describe("Buttons that send a request to another system when pressed."),
  panel: z
    .strictObject({ channel_id: channel("Where the button panel goes. Empty uses the connection's channel."), title: text(256, "Title of the button panel.", "{name}"), text: text(2000, "Text of the button panel."), color: color("Colour of the bar down the side.") })
    .default({})
    .describe("A message with only the buttons on it, posted from the dashboard."),
  otherwise: z.enum(["post", "ignore"]).default("post").describe("What happens when no rule fits."),
  limits: z
    .strictObject({
      min_gap_seconds: z.number().int().min(0).max(86_400).default(0).describe("With post: leave at least this long between messages. Anything sooner is left out."),
      skip_repeats: z.boolean().default(false).describe("Leave out a message that says exactly the same as the last one."),
    })
    .default({}),
  checkin: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Say when nothing has arrived for a while."),
      after_seconds: z.number().int().min(60).max(604_800).default(300).describe("How long it has to be quiet first."),
      channel_id: channel("Where alerts go. Empty uses the connection's channel."),
      ping_roles: pingRoles("Roles pinged when it goes quiet."),
      remind_hours: z.number().int().min(0).max(168).default(0).describe("Say it again every so many hours while it's still quiet. 0 = once."),
      down: z.strictObject(zAlert("{emoji} {name} has gone quiet", "Nothing has arrived since {last_seen}.")).default({}),
      back: z
        .strictObject({ mode: z.enum(["post", "edit", "none"]).default("post").describe("post = a new message, edit = change the alert, none = say nothing."), ...zAlert("{emoji} {name} is back", "It was quiet for {down_for}.") })
        .default({}),
    })
    .default({}),
});
/** Named, because the whole server config's type is too long to write out with this one spelled out in it. */
export interface Connection extends z.infer<typeof zConnection> {}
const zConnectionList: z.ZodType<Connection[], z.ZodTypeDef, unknown> = z
  .array(zConnection)
  .max(ONE_CONNECTIONS)
  .refine((list) => new Set(list.map((item) => item.id)).size === list.length, "Two connections can't share an ID.");

/** What an automation can start on. The first four are about connections; the rest happen in Dreamliner. */
export const AUTOMATION_TRIGGERS = [
  "arrived", "quiet", "back", "pressed", "schedule",
  "member_join", "member_leave", "member_ban", "boost", "passport",
  "giveaway_start", "giveaway_end", "giveaway_claim",
  "ticket_open", "ticket_close", "suggestion", "suggestion_approved", "suggestion_denied",
  "case", "automod", "raid", "incident", "appeal", "appeal_approved", "appeal_denied",
] as const;
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number];
/** Triggers that aren't Dreamliner's own events. Restarting something twice does harm, so these never try again. */
export const NOT_EVENTS: readonly AutomationTrigger[] = ["arrived", "quiet", "back", "pressed", "schedule"];
export const AUTOMATION_STEPS = ["press", "message", "rename", "counter", "giveaway", "ticket", "suggestion", "role"] as const;
/** What the last four can do. */
export const AUTOMATION_DOES = {
  giveaway: ["claim", "end", "reroll"],
  ticket: ["reply", "close"],
  suggestion: ["approve", "deny", "implemented", "progress", "considered", "comment"],
  role: ["give", "remove"],
} as const;

const oneId = (help: string) => z.string().regex(/^[a-z0-9]{0,16}$/).default("").describe(help);

const zAutomationStep = z.strictObject({
  type: z.enum(AUTOMATION_STEPS).default("message").describe("press = send to where a connection's button sends, message = post something, rename = change a channel's name, counter = set a custom counter, giveaway/ticket/suggestion = act on the one in target, role = give or take roles."),
  connection_id: oneId("press: the connection the button is on."),
  action_id: oneId("press: the button."),
  note: text(500, "press: sent along as {note}. Placeholders work."),
  channel_id: channel("message and rename: which channel."),
  title: text(256, "message: title. Placeholders work."),
  text: text(2000, "message: text. Placeholders work."),
  color: color("message: colour of the bar down the side."),
  ping_roles: pingRoles("message: roles to ping."),
  name: text(200, "rename: the channel's new name. Placeholders work."),
  counter: text(80, "counter: the name of a custom counter."),
  value: text(200, "counter: its new value, such as {data.players}."),
  do: z.enum(["", "claim", "end", "reroll", "reply", "close", "approve", "deny", "implemented", "progress", "considered", "comment", "give", "remove"]).default("").describe("giveaway: claim, end or reroll. ticket: reply or close. suggestion: approve, deny, implemented, progress, considered or comment. role: give or remove."),
  target: text(200, "giveaway, ticket and suggestion: which one, such as {data.giveaway_id}."),
  member: text(200, "giveaway and role: whose, such as {data.user_id}."),
  role_ids: z.array(z.string().regex(/^\d{15,25}$/)).max(5).default([]).describe("role: which roles. Never ones with staff permissions."),
});
export type AutomationStep = z.infer<typeof zAutomationStep>;

/** "When this happens, do that." Nothing that arrives can pick what's done, only whether it is. */
export const zAutomation = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{6,16}$/).describe("Stable ID. Generated by the dashboard, do not edit by hand."),
  name: text(60, "What staff call it."),
  enabled: z.boolean().default(true),
  when: z
    .strictObject({
      on: z.enum(AUTOMATION_TRIGGERS).default("arrived"),
      connection_id: oneId("arrived, quiet, back and pressed: only this connection. Empty = any of them."),
      schedule: z
        .strictObject({
          every: z.enum(["hours", "days"]).default("days").describe("hours = every so many hours, days = at a time of day."),
          hours: z.number().int().min(1).max(168).default(24),
          days: z.array(z.number().int().min(0).max(6)).max(7).default([]).describe("0 = Sunday. Empty = every day."),
          time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("04:00"),
          timezone: z.string().min(1).max(64).default("UTC").refine(isValidTimeZone, "Unknown timezone."),
        })
        .default({}),
    })
    .default({}),
  match: z.enum(["all", "any"]).default("all"),
  conditions: z.array(zCondition).max(CONNECTION_LIMITS.conditions).default([]).describe("Only when these are true. None = always."),
  steps: z.array(zAutomationStep).max(CONNECTION_LIMITS.steps).default([]).describe("What to do, in order."),
  cooldown_seconds: z.number().int().min(0).max(86_400).default(0).describe("Leave out anything that happens within this long of the last time. 0 = never. Names and counters always get the newest value."),
});
export interface Automation extends z.infer<typeof zAutomation> {}
const zAutomationList: z.ZodType<Automation[], z.ZodTypeDef, unknown> = z
  .array(zAutomation)
  .max(ONE_AUTOMATIONS)
  .refine((list) => new Set(list.map((item) => item.id)).size === list.length, "Two automations can't share an ID.");

export const zConnectionsConfig = z.strictObject({
  automations: zAutomationList.default([]).describe(`When something happens, do something. Free servers run the first ${FREE_AUTOMATIONS}, Premium servers up to ${ONE_AUTOMATIONS}.`),
  connections: zConnectionList
    .default([])
    .describe(`Addresses other systems can send to. Free servers run the first ${FREE_CONNECTIONS}, Premium servers up to ${ONE_CONNECTIONS}.`),
});
export type ConnectionsConfig = z.infer<typeof zConnectionsConfig>;
export const zConnectionsPluginSection = zPluginSection(zConnectionsConfig.shape);
