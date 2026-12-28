import { z } from "zod";
import { boolPerm } from "../schemaHelp.js";
import { zPluginSection } from "./pluginSection.js";

/** Each maps to one free, keyless API, see plugins/images/functions/sources.ts. */
export const IMAGE_SOURCES = ["anime", "blahaj", "cat", "dog", "fox", "duck", "capybara", "bird"] as const;
export type ImageSource = (typeof IMAGE_SOURCES)[number];

/** Free-tier cap. Premium servers get ONE_IMAGE_DAILY_SENDS instead (see resolveMaxDailySends). */
export const FREE_IMAGE_DAILY_SENDS = 10;
export const ONE_IMAGE_DAILY_SENDS = 50;

export function resolveMaxDailySends(oneActive: boolean): number {
  return oneActive ? ONE_IMAGE_DAILY_SENDS : FREE_IMAGE_DAILY_SENDS;
}

export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** card: Discord's newer container. embed: a classic embed. none: just the image (and any text), no box. */
export const DAILY_IMAGE_STYLES = ["card", "embed", "none"] as const;
export const DAILY_IMAGE_TITLE_SIZES = ["normal", "medium", "large"] as const;
/** Where the images sit. Embeds always put theirs at the bottom. */
export const DAILY_IMAGE_POSITIONS = ["top", "middle", "bottom"] as const;
const ICON_SOURCES = ["none", "guild", "bot", "url"] as const;

export const MAX_DAILY_IMAGES_PER_POST = 4;
export const MAX_DAILY_IMAGE_FIELDS = 10;
export const MAX_DAILY_IMAGE_BUTTONS = 5;
export const MAX_DAILY_IMAGE_PING_ROLES = 5;
export const MAX_DAILY_IMAGE_REACTIONS = 5;

const iconSource = (what: string) => z.enum(ICON_SOURCES).default("none").describe(`${what} source.`);
const link = (what: string) => z.string().max(512).default("").describe(what);

/** Half-filled rows are fine to save: buttons without a label and an http(s) link aren't posted. */
export const zDailyImageButton = z.strictObject({
  label: z.string().max(80).default("").describe("Button label. Supports placeholders."),
  url: link("Where the button goes. {image_url} and {source_url} work."),
  emoji: z.string().max(128).default("").describe("Optional button emoji."),
});

/** How a daily image looks and what happens around the post. The defaults are the standard post. */
export const zDailyImageMessage = z.strictObject({
  style: z.enum(DAILY_IMAGE_STYLES).default("card").describe("card = container, embed = classic embed, none = no box at all."),
  content: z.string().max(2000).default("").describe("Text above the box, or the only text when there is no box. Supports placeholders."),
  title: z.string().max(256).default("{emoji} Daily {type}").describe("Title inside the box. Supports placeholders."),
  title_url: link("Optional link on the title. {source_url} works."),
  title_size: z.enum(DAILY_IMAGE_TITLE_SIZES).default("normal").describe("Title size in a card."),
  description: z.string().max(2000).default("").describe("Text inside the box. Supports placeholders."),
  color: z
    .number()
    .int()
    .min(0)
    .max(0xffffff)
    .nullable()
    .default(null)
    .describe("Colour of the bar down the side, as a decimal integer. null = no colour."),
  author_name: z.string().max(256).default("").describe("Small line above the title."),
  author_url: link("Optional link on the author line."),
  author_icon: iconSource("Author icon (embeds only)"),
  author_icon_url: link("Author icon link when the source is url."),
  thumbnail: iconSource("Small picture in the corner"),
  thumbnail_url: link("Corner picture link when the source is url."),
  footer_text: z.string().max(1000).default("").describe("Small print at the bottom. Supports placeholders."),
  footer_icon: iconSource("Footer icon (embeds only)"),
  footer_icon_url: link("Footer icon link when the source is url."),
  timestamp: z.boolean().default(false).describe("Show when it was posted."),
  fields: z
    .array(
      z.strictObject({
        name: z.string().max(256).default(""),
        value: z.string().max(1024).default(""),
        inline: z.boolean().default(false),
      }),
    )
    .max(MAX_DAILY_IMAGE_FIELDS)
    .default([])
    .describe("Extra named lines inside the box."),
  image_position: z.enum(DAILY_IMAGE_POSITIONS).default("bottom").describe("Images above the text, between title and text, or below the text."),
  image_count: z.number().int().min(1).max(MAX_DAILY_IMAGES_PER_POST).default(1).describe("Images in each post."),
  spoiler: z.boolean().default(false).describe("Hide the images behind a spoiler (cards and no box only)."),
  show_credit: z.boolean().default(true).describe("Credit the artist or source under the image."),
  divider: z.boolean().default(false).describe("Draw a line above the small print (cards only)."),
  buttons: z.array(zDailyImageButton).max(MAX_DAILY_IMAGE_BUTTONS).default([]).describe("Link buttons under the post."),
  sender: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Post with a custom name and picture (needs Manage Webhooks)."),
      name: z.string().max(80).default("").describe("Name to post as."),
      avatar_url: link("Picture to post with."),
    })
    .default({}),
  ping_roles: z.array(z.string()).max(MAX_DAILY_IMAGE_PING_ROLES).default([]).describe("Roles pinged by each post."),
  silent: z.boolean().default(false).describe("Post without sending notifications."),
  reactions: z.array(z.string().max(128)).max(MAX_DAILY_IMAGE_REACTIONS).default([]).describe("Emojis Dreamliner reacts with."),
  thread: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Open a thread on each post."),
      name: z.string().max(100).default("Daily {type}: {date}").describe("Thread name. Supports placeholders."),
      auto_archive_minutes: z
        .union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)])
        .default(1440)
        .describe("Archive the thread after this long without messages."),
    })
    .default({}),
  replace_previous: z.boolean().default(false).describe("Delete the last post once the new one is up."),
});

export const zImageDailySend = z.strictObject({
  id: z.number().int().positive().describe("Stable daily send ID. Generated by the dashboard, do not edit by hand."),
  enabled: z.boolean().default(true).describe("Turn this daily send on or off without deleting it."),
  channel_id: z
    .string()
    .default("")
    .describe("Text channel the daily image is posted in. Nothing is posted until one is set."),
  source: z.enum(IMAGE_SOURCES).default("anime").describe(
      "Which image API to pull from: anime (nekos.best), blahaj (transgirl.wamellow.com), cat (TheCatAPI), " +
        "dog (Dog CEO), fox (RandomFox), duck (random-d.uk), capybara (capy.lol), or bird (AlexFlipnote).",
    ),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM (24-hour).")
    .default("12:00")
    .describe("Time of day to post, as 24-hour HH:MM in the chosen timezone."),
  timezone: z
    .string()
    .refine(isValidTimeZone, "Unknown timezone.")
    .default("UTC")
    .describe("IANA timezone the time is in, e.g. Europe/London or America/New_York."),
  message: zDailyImageMessage.default({}).describe("How the post looks."),
});

export const zImagesConfig = z.strictObject({
  can_use: boolPerm("use /image"),
  daily: z
    .array(zImageDailySend)
    .max(ONE_IMAGE_DAILY_SENDS)
    .default([])
    .describe(
      `Daily image sends. Each one posts a fresh image into its channel once a day. Free servers run the ` +
        `first ${FREE_IMAGE_DAILY_SENDS}, Premium servers up to ${ONE_IMAGE_DAILY_SENDS}.`,
    ),
});

export const zImagesPluginSection = zPluginSection(zImagesConfig.shape);

export type ImagesConfig = z.infer<typeof zImagesConfig>;
export type ImageDailySend = z.infer<typeof zImageDailySend>;
export type DailyImageMessage = z.infer<typeof zDailyImageMessage>;
