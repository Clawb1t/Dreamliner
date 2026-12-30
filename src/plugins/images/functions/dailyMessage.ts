import {
  ComponentType,
  ButtonStyle,
  MessageFlags,
  SeparatorSpacingSize,
  type APIEmbed,
  type ComponentInContainerData,
  type Guild,
  type MessageCreateOptions,
  type TopLevelComponentData,
} from "discord.js";
import type { DailyImageMessage, ImageDailySend } from "../../../config/schemas/images.js";
import { DEFAULT_DATE_PREFS, formatDateFor } from "../../../core/dates/format.js";
import { parseComponentEmoji } from "../../../core/emoji.js";
import { renderTemplate } from "../../../core/templates.js";
import { IMAGE_PROVIDERS, IMAGE_SOURCE_EMOJIS, IMAGE_SOURCE_LABELS, type ImageResult } from "./sources.js";

/**
 * A daily image's post, built in two steps: `renderDailyPost` fills in the placeholders and settles
 * what is actually shown, and `dailyPostPayload` turns that into a Discord message. The dashboard
 * preview draws the first step's result, so it can't drift from what gets posted.
 */

/** Discord allows 4,000 characters of text in a components message and 6,000 in an embed. This leaves
 *  room for role pings and the markdown added around each part. */
const TEXT_BUDGET = 3_700;

export type DailyPostButton = { label: string; url: string; emoji: string };

/** A button that does something in Discord, rather than opening a link. */
export type DailyPostAction = { customId: string; label: string; emoji: string; style: "primary" | "secondary" | "success" | "danger" };

export type DailyPost = {
  style: DailyImageMessage["style"];
  content: string;
  title: string;
  titleUrl: string | null;
  titleSize: DailyImageMessage["title_size"];
  description: string;
  color: number | null;
  author: { name: string; url: string | null; iconUrl: string | null } | null;
  thumbnailUrl: string | null;
  fields: Array<{ name: string; value: string; inline: boolean }>;
  footer: { text: string; iconUrl: string | null } | null;
  /** ISO time, when the post shows one. */
  timestamp: string | null;
  images: Array<{ url: string; alt: string }>;
  imagePosition: DailyImageMessage["image_position"];
  spoiler: boolean;
  /** Credit lines, already without the ones placed by hand with {credit}. */
  credit: string;
  divider: boolean;
  buttons: DailyPostButton[];
  /** In a row of their own, above the links. */
  actions?: DailyPostAction[];
  /** Where several images in one embed link to (Discord groups them by a shared link). */
  galleryUrl: string;
};

export type DailyPostContext = {
  guild: Guild;
  /** The channel it goes to, for {channel}. */
  channelId?: string;
  /** Which post this is, for {count}. */
  count: number;
  now: Date;
};

export function httpUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** For places that show no markdown or custom emoji: thread names, button labels, embed author and footer. */
export function plainText(text: string): string {
  return text
    .replace(/<a?:\w+:\d+>/g, "")
    .replace(/\[([^\]]+)\]\(<?[^)\s>]+>?\)/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}

function creditLines(images: ImageResult[]): string {
  return [...new Set(images.map((image) => image.credit))].join("\n");
}

/** Fills placeholders for one post. */
export function dailyTemplate(
  send: Pick<ImageDailySend, "source" | "timezone">,
  images: ImageResult[],
  ctx: DailyPostContext,
): (template: string) => string {
  const provider = IMAGE_PROVIDERS[send.source];
  const first = images[0];
  const on = (options: Intl.DateTimeFormatOptions) => formatDateFor(ctx.now, { ...options, timeZone: send.timezone }, DEFAULT_DATE_PREFS);
  const extra: Record<string, string> = {
    type: IMAGE_SOURCE_LABELS[send.source],
    emoji: IMAGE_SOURCE_EMOJIS[send.source],
    count: String(ctx.count),
    date: on({ day: "numeric", month: "long", year: "numeric" }),
    weekday: on({ weekday: "long" }),
    credit: creditLines(images),
    artist: first?.artist ?? provider.name,
    breed: first?.breed ?? "",
    source: provider.name,
    source_url: first?.pageUrl ?? provider.url,
    image_url: first?.url ?? "",
    channel: ctx.channelId ? `<#${ctx.channelId}>` : "",
  };
  return (template) => renderTemplate(template, { guild: ctx.guild, extra }).trim();
}

export function renderDailyPost(
  send: Pick<ImageDailySend, "source" | "timezone" | "message">,
  images: ImageResult[],
  ctx: DailyPostContext,
): DailyPost {
  const { message } = send;
  const fill = dailyTemplate(send, images, ctx);
  const provider = IMAGE_PROVIDERS[send.source];
  const boxed = message.style !== "none";
  const isEmbed = message.style === "embed";

  let left = TEXT_BUDGET;
  const take = (text: string, max: number): string => {
    const room = Math.max(0, Math.min(max, left));
    const cut = text.length > room ? (room > 1 ? `${text.slice(0, room - 1).trimEnd()}…` : "") : text;
    left -= cut.length;
    return cut;
  };
  const icon = (source: DailyImageMessage["author_icon"], url: string): string | null => {
    if (source === "guild") return ctx.guild.iconURL({ size: 256, extension: "png" });
    if (source === "bot") return ctx.guild.client.user?.displayAvatarURL({ size: 256, extension: "png" }) ?? null;
    return source === "url" ? httpUrl(fill(url)) : null;
  };

  // The credit goes first in line for space: it's the one part that has to stay whole.
  const written = boxed
    ? [message.content, message.title, message.description, message.footer_text, ...message.fields.map((f) => f.value)]
    : [message.content];
  const credit = message.show_credit && !written.some((text) => text.includes("{credit}")) ? take(creditLines(images), 1_200) : "";

  const content = take(fill(message.content), 2_000);
  const title = boxed ? take(fill(message.title), 256) : "";
  const description = boxed ? take(fill(message.description), 2_000) : "";
  const authorName = boxed ? take(isEmbed ? plainText(fill(message.author_name)) : fill(message.author_name), 256) : "";
  const footerText = boxed ? take(isEmbed ? plainText(fill(message.footer_text)) : fill(message.footer_text), 1_000) : "";
  const fields = boxed
    ? message.fields
        .map((field) => ({ name: take(fill(field.name), 256), value: take(fill(field.value), 1_024), inline: field.inline }))
        .filter((field) => field.name && field.value)
    : [];

  const alt = `Random ${IMAGE_SOURCE_LABELS[send.source].toLowerCase()} image`;
  const titleUrl = boxed ? httpUrl(fill(message.title_url)) : null;
  return {
    style: message.style,
    content,
    title,
    titleUrl,
    titleSize: message.title_size,
    description,
    color: boxed ? message.color : null,
    author: authorName ? { name: authorName, url: httpUrl(fill(message.author_url)), iconUrl: icon(message.author_icon, message.author_icon_url) } : null,
    thumbnailUrl: boxed ? icon(message.thumbnail, message.thumbnail_url) : null,
    fields,
    footer: footerText ? { text: footerText, iconUrl: icon(message.footer_icon, message.footer_icon_url) } : null,
    timestamp: boxed && message.timestamp ? ctx.now.toISOString() : null,
    images: images.map((image) => ({ url: image.url, alt: image.breed ? `${alt} (${image.breed})` : alt })),
    imagePosition: isEmbed ? "bottom" : message.image_position,
    spoiler: !isEmbed && message.spoiler,
    credit,
    divider: message.style === "card" && message.divider,
    buttons: message.buttons
      .map((button) => ({ label: plainText(fill(button.label)).slice(0, 80), url: httpUrl(fill(button.url)) ?? "", emoji: button.emoji.trim() }))
      .filter((button) => button.label && button.url && button.url.length <= 512),
    galleryUrl: titleUrl ?? provider.url,
  };
}

function subtext(text: string): string {
  return text
    .split("\n")
    .map((line) => `-# ${line}`)
    .join("\n");
}

function buttonRow(buttons: DailyPostButton[]) {
  return {
    type: ComponentType.ActionRow as const,
    components: buttons.map((button) => {
      const emoji = button.emoji ? parseComponentEmoji(button.emoji) : undefined;
      return {
        type: ComponentType.Button as const,
        style: ButtonStyle.Link as const,
        label: button.label,
        url: button.url,
        ...(emoji ? { emoji: typeof emoji === "string" ? { name: emoji } : emoji } : {}),
      };
    }),
  };
}

function titleLine(post: DailyPost): string {
  if (!post.title) return "";
  const text = post.titleUrl ? `[${post.title}](<${post.titleUrl}>)` : post.title;
  if (post.titleSize === "large") return `# ${text}`;
  if (post.titleSize === "medium") return `### ${text}`;
  return `**${text}**`;
}

const ACTION_STYLES = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger } as const;

function buttonRows(post: DailyPost) {
  const actions = (post.actions ?? []).slice(0, 5).map(({ customId, label, style, emoji: raw }) => {
    const emoji = raw ? parseComponentEmoji(raw) : undefined;
    return { type: ComponentType.Button as const, style: ACTION_STYLES[style], customId, label, ...(emoji ? { emoji: typeof emoji === "string" ? { name: emoji } : emoji } : {}) };
  });
  return [...(actions.length ? [{ type: ComponentType.ActionRow as const, components: actions }] : []), ...(post.buttons.length ? [buttonRow(post.buttons)] : [])];
}

function gallery(post: DailyPost): ComponentInContainerData {
  return {
    type: ComponentType.MediaGallery,
    items: post.images.map((image) => ({
      media: { url: image.url },
      description: image.alt,
      ...(post.spoiler ? { spoiler: true } : {}),
    })),
  };
}

const text = (content: string) => ({ type: ComponentType.TextDisplay as const, content });

/** What goes inside the card, top to bottom. */
function cardChildren(post: DailyPost): ComponentInContainerData[] {
  const head = [
    post.author ? `-# ${post.author.url ? `[${post.author.name}](<${post.author.url}>)` : post.author.name}` : "",
    titleLine(post),
  ].filter(Boolean);
  const body = [post.description, ...post.fields.map((f) => (f.inline ? `**${f.name}** ${f.value}` : `**${f.name}**\n${f.value}`))].filter(Boolean);
  const children: ComponentInContainerData[] = [];

  // The corner picture sits beside text, so it needs some to sit beside.
  const withThumbnail = (parts: string[]): ComponentInContainerData[] => {
    if (!parts.length) return [];
    const components = parts.slice(0, 3).map((part, index) => text(index === 2 ? parts.slice(2).join("\n") : part));
    return [{ type: ComponentType.Section, components, accessory: { type: ComponentType.Thumbnail, media: { url: post.thumbnailUrl! } } }];
  };
  const lines = (parts: string[]): ComponentInContainerData[] => parts.map(text);

  const images = post.images.length ? [gallery(post)] : [];
  if (post.imagePosition === "top") children.push(...images);
  if (post.imagePosition === "middle") {
    children.push(...(post.thumbnailUrl && head.length ? withThumbnail(head) : lines(head)), ...images);
    children.push(...(post.thumbnailUrl && !head.length ? withThumbnail(body) : lines(body)));
  } else {
    const all = [...head, ...body];
    children.push(...(post.thumbnailUrl ? withThumbnail(all) : lines(all)));
  }
  if (post.imagePosition === "bottom") children.push(...images);

  const when = post.timestamp ? `<t:${Math.floor(Date.parse(post.timestamp) / 1000)}:f>` : "";
  const footer = [post.footer?.text ?? "", when].filter(Boolean).join(" · ");
  const small = [post.credit, footer].filter(Boolean).join("\n");
  if (small) {
    children.push({ type: ComponentType.Separator, divider: post.divider, spacing: SeparatorSpacingSize.Small }, text(subtext(small)));
  }
  children.push(...buttonRows(post));
  return children;
}

function embeds(post: DailyPost): APIEmbed[] {
  const description = [post.description, post.credit ? subtext(post.credit) : ""].filter(Boolean).join("\n\n");
  const [first, ...rest] = post.images;
  const grouped = rest.length > 0;
  const url = post.titleUrl ?? (grouped ? post.galleryUrl : undefined);
  return [
    {
      ...(post.title ? { title: post.title } : {}),
      ...(url ? { url } : {}),
      ...(description ? { description } : {}),
      ...(post.color !== null ? { color: post.color } : {}),
      ...(post.author
        ? {
            author: {
              name: post.author.name,
              ...(post.author.url ? { url: post.author.url } : {}),
              ...(post.author.iconUrl ? { icon_url: post.author.iconUrl } : {}),
            },
          }
        : {}),
      ...(post.thumbnailUrl ? { thumbnail: { url: post.thumbnailUrl } } : {}),
      ...(post.fields.length ? { fields: post.fields } : {}),
      ...(post.footer ? { footer: { text: post.footer.text, ...(post.footer.iconUrl ? { icon_url: post.footer.iconUrl } : {}) } } : {}),
      ...(post.timestamp ? { timestamp: post.timestamp } : {}),
      ...(first ? { image: { url: first.url } } : {}),
    },
    ...rest.map((image) => ({ url: url!, image: { url: image.url } })),
  ];
}

export type DailyPostSendOptions = { pingRoles: string[]; silent: boolean };

/** The Discord message for a rendered post. Only the chosen roles are ever pinged. */
export function dailyPostPayload(
  post: DailyPost,
  { pingRoles, silent }: DailyPostSendOptions,
): Pick<MessageCreateOptions, "content" | "embeds" | "allowedMentions"> & { components: TopLevelComponentData[]; flags: number } {
  const pings = pingRoles.map((id) => `<@&${id}>`).join(" ");
  const top = [pings, post.content].filter(Boolean).join(pings && post.content.includes("\n") ? "\n" : " ");
  const allowedMentions = { parse: [], roles: pingRoles };
  const quiet = silent ? MessageFlags.SuppressNotifications : 0;

  if (post.style === "embed") {
    return {
      ...(top ? { content: top.slice(0, 2_000) } : {}),
      embeds: embeds(post),
      components: buttonRows(post),
      allowedMentions,
      flags: quiet,
    };
  }

  const components: TopLevelComponentData[] = [];
  if (post.style === "card") {
    if (top) components.push(text(top));
    components.push({
      type: ComponentType.Container,
      components: cardChildren(post),
      ...(post.color !== null ? { accentColor: post.color } : {}),
    });
  } else {
    const images = post.images.length ? [gallery(post) as TopLevelComponentData] : [];
    const words = top ? [text(top)] : [];
    components.push(...(post.imagePosition === "top" ? [...images, ...words] : [...words, ...images]));
    if (post.credit) components.push(text(subtext(post.credit)));
    components.push(...buttonRows(post));
  }
  return { components, allowedMentions, flags: MessageFlags.IsComponentsV2 | quiet };
}
