import type { Guild } from "discord.js";
import { actionsFor } from "./press.js";
import type { Connection, ConnectionMessage, ConnectionRule } from "../../../config/schemas/connections.js";
import { formatDuration } from "../../../core/datetime.js";
import { APP_EMOJI } from "../../../core/appEmojis.js";
import { httpUrl, plainText, type DailyPost } from "../../images/functions/dailyMessage.js";
import { basicsOf, flatten, type Data } from "./payload.js";
import { asText, fill, type Values } from "./template.js";

/**
 * Builds a connection's message. The result has the same shape as a daily image's post, so both are
 * turned into a Discord message by the same code, and the dashboard draws both the same way.
 */

/** Discord allows 4,000 characters in a components message and 6,000 in an embed, pings included. */
const TEXT_BUDGET = 3_700;

export type RenderContext = {
  guild: Guild;
  connection: Pick<Connection, "id" | "name" | "channel_id"> & Partial<Pick<Connection, "actions">>;
  now: Date;
  data: Data;
  event?: string;
  /** How many have arrived, this one included. */
  count?: number;
  /** Where to find the picture that came with it, when there is one. */
  pictureUrl?: string | null;
  /** The dashboard also draws buttons that aren't set up yet. */
  preview?: boolean;
};

const unix = (at: Date | number) => Math.floor(Number(at) / 1000);

export function valuesFor(ctx: RenderContext, extra: Record<string, unknown> = {}): Values {
  return {
    data: ctx.data,
    known: {
      ...basicsOf(ctx.data),
      name: ctx.connection.name,
      event: ctx.event ?? "",
      count: ctx.count ?? 1,
      now: `<t:${unix(ctx.now)}:f>`,
      now_ago: `<t:${unix(ctx.now)}:R>`,
      channel: ctx.connection.channel_id ? `<#${ctx.connection.channel_id}>` : "",
      guild: ctx.guild.name,
      server: ctx.guild.name,
      member_count: ctx.guild.memberCount,
      ...extra,
    },
  };
}

/** A rule's changes on top of the connection's own message. */
export function withRule(message: ConnectionMessage, rule: ConnectionRule | null): ConnectionMessage {
  if (!rule) return message;
  return {
    ...message,
    color: rule.color ?? message.color,
    content: rule.content || message.content,
    title: rule.title || message.title,
    description: rule.description || message.description,
    ping_roles: [...new Set([...message.ping_roles, ...rule.ping_roles])],
  };
}

export function renderMessage(message: ConnectionMessage, ctx: RenderContext, values = valuesFor(ctx)): DailyPost {
  const boxed = message.style !== "none";
  const isEmbed = message.style === "embed";
  const say = (template: string) => fill(template, values).trim();
  const url = (template: string) => {
    const link = httpUrl(say(template));
    return link && link.length <= 2_000 ? link : null;
  };

  let left = TEXT_BUDGET;
  const take = (text: string, max: number): string => {
    const room = Math.max(0, Math.min(max, left));
    const cut = text.length > room ? (room > 1 ? `${text.slice(0, room - 1).trimEnd()}…` : "") : text;
    left -= cut.length;
    return cut;
  };
  const icon = (source: ConnectionMessage["author_icon"], link: string): string | null => {
    if (source === "guild") return ctx.guild.iconURL({ size: 256, extension: "png" });
    if (source === "bot") return ctx.guild.client.user?.displayAvatarURL({ size: 256, extension: "png" }) ?? null;
    return source === "url" ? url(link) : null;
  };

  const content = take(say(message.content), 1_900);
  const title = boxed ? take(isEmbed ? say(message.title) : say(message.title).split("\n").map((line) => line.trim()).filter(Boolean).join(" "), 256) : "";
  const authorName = boxed ? take(isEmbed ? plainText(say(message.author_name)) : say(message.author_name), 256) : "";
  const footerText = boxed ? take(isEmbed ? plainText(say(message.footer_text)) : say(message.footer_text), 1_000) : "";
  let description = boxed ? take(say(message.description), 3_000) : "";
  const fields = boxed
    ? message.fields.map((field) => ({ name: take(say(field.name), 256), value: take(say(field.value), 1_024), inline: field.inline })).filter((field) => field.name && field.value)
    : [];

  const picture = message.image === "received" ? (ctx.pictureUrl ?? httpUrl(asText(values.known.image))) : message.image === "url" ? url(message.image_url) : null;
  const post: DailyPost = {
    style: message.style,
    content,
    title,
    titleUrl: boxed && title ? url(message.title_url) : null,
    titleSize: message.title_size,
    description,
    color: boxed ? message.color : null,
    author: authorName ? { name: authorName, url: url(message.author_url), iconUrl: icon(message.author_icon, message.author_icon_url) } : null,
    thumbnailUrl: boxed ? icon(message.thumbnail, message.thumbnail_url) : null,
    fields,
    footer: footerText ? { text: footerText, iconUrl: icon(message.footer_icon, message.footer_icon_url) } : null,
    timestamp: boxed && message.timestamp ? ctx.now.toISOString() : null,
    images: picture ? [{ url: picture, alt: plainText(title).slice(0, 200) || ctx.connection.name }] : [],
    imagePosition: isEmbed ? "bottom" : message.image_position,
    spoiler: !isEmbed && message.spoiler,
    credit: "",
    divider: message.style === "card" && message.divider,
    buttons: message.buttons
      .map((button) => ({ label: plainText(say(button.label)).slice(0, 80), url: url(button.url) ?? "", emoji: button.emoji.trim() }))
      .filter((button) => button.label && button.url && button.url.length <= 512),
    actions: actionsFor(ctx.guild.id, ctx.connection, "message", ctx.preview),
    galleryUrl: "https://dreamliner.site",
  };

  // Nothing in it matched the message, so say what did arrive rather than posting an empty box.
  if (!post.content && !post.title && !post.description && !post.fields.length && !post.images.length) {
    const lines = flatten(ctx.data, 25).filter((item) => item.value).map((item) => `**${item.path}** ${item.value.slice(0, 200)}`);
    description = take(lines.join("\n"), 2_000) || "Something arrived, with nothing in it.";
    if (boxed) return { ...post, title: ctx.connection.name, description };
    return { ...post, content: `**${ctx.connection.name}**\n${description}`.slice(0, 1_900) };
  }
  return post;
}

export type Alert = "down" | "back";

/** The message with only the buttons on it. */
export function renderPanel(connection: Connection, guild: Guild, preview = false): DailyPost {
  const { panel } = connection;
  return plainPost(connection, { guild, connection, now: new Date(), data: {}, preview }, { title: panel.title, text: panel.text, color: panel.color }, "panel");
}

/** The message for going quiet or coming back. It borrows the box style from the connection's message. */
export function renderAlert(kind: Alert, connection: Connection, guild: Guild, at: { now: Date; lastSeen: number }, preview = false): DailyPost {
  const ctx: RenderContext = { guild, connection, now: at.now, data: {}, preview };
  const values = valuesFor(ctx, {
    emoji: kind === "down" ? APP_EMOJI.offline : APP_EMOJI.online,
    last_seen: `<t:${unix(at.lastSeen)}:R>`,
    last_seen_at: `<t:${unix(at.lastSeen)}:f>`,
    down_for: formatDuration(Math.max(1_000, Number(at.now) - at.lastSeen)),
  });
  return plainPost(connection, ctx, connection.checkin[kind], kind, values);
}

function plainPost(connection: Connection, ctx: RenderContext, say: { title: string; text: string; color: number | null }, where: "down" | "back" | "panel", values = valuesFor(ctx)): DailyPost {
  const { style } = connection.message;
  const post = renderMessage(
    {
      ...connection.message,
      style: style === "embed" ? "embed" : "card",
      content: "", title: say.title, title_url: "", title_size: "medium", description: say.text, color: say.color,
      author_name: "", thumbnail: "none", footer_text: "", timestamp: false, fields: [], image: "none", divider: false, buttons: [],
    },
    ctx,
    values,
  );
  return { ...post, actions: actionsFor(ctx.guild.id, connection, where, ctx.preview) };
}
