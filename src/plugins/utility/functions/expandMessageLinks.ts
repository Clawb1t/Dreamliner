import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type Client,
  type Message,
  type MessageCreateOptions,
  type WebhookMessageCreateOptions,
} from "discord.js";
import { extractMessageLinks, type ParsedMessageLink } from "../../../core/messageLink.js";
import { memberCanReadChannel } from "../../../core/channelAccess.js";
import { channelInList } from "../../../core/channelMatch.js";
import { getExpandMessageWebhook } from "./expandWebhook.js";
import { buildExpandDeleteButton } from "./expandDeleteButton.js";
import { translatorFor, type Translator } from "../../../i18n/index.js";

const CONTENT_MAX = 1800;
const MAX_FILES = 10;

function buildExpandContent(source: Message, t: Translator): string {
  const parts: string[] = [];
  const body = source.content?.trim() ?? "";
  if (body) parts.push(body.slice(0, CONTENT_MAX));

  if (source.stickers.size > 0) {
    const stickerNames = [...source.stickers.values()].map((s) => s.name).join(", ");
    parts.push(
      t(
        source.stickers.size === 1 ? "utility.expandMessageLinks.sticker" : "utility.expandMessageLinks.stickers",
        source.stickers.size === 1 ? "_Sticker: {names}_" : "_Stickers: {names}_",
        { names: stickerNames },
      ),
    );
  }

  return parts.join("\n");
}

function buildExpandActionsRow(requesterId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buildExpandDeleteButton(requesterId));
}

function buildExpandFiles(source: Message) {
  return [...source.attachments.values()].slice(0, MAX_FILES).map((attachment) => ({
    attachment: attachment.url,
    name: attachment.name || `file-${attachment.id}`,
  }));
}

function authorName(source: Message): string {
  const display =
    source.member?.displayName || source.author.displayName || source.author.username;
  return display.slice(0, 80);
}

function buildWebhookPayload(source: Message, requesterId: string, t: Translator): WebhookMessageCreateOptions {
  const files = buildExpandFiles(source);
  return {
    username: authorName(source),
    avatarURL: source.author.displayAvatarURL({ size: 256, extension: "png" }),
    content: buildExpandContent(source, t),
    embeds: source.embeds.length ? source.embeds.slice(0, 10).map((e) => e.toJSON()) : undefined,
    files: files.length ? files : undefined,
    components: [buildExpandActionsRow(requesterId)],
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [] },
  };
}

function buildFallbackPayload(source: Message, requesterId: string, t: Translator): MessageCreateOptions {
  const files = buildExpandFiles(source);
  const name = authorName(source);
  return {
    content: `**${name}**\n${buildExpandContent(source, t)}`,
    embeds: source.embeds.length ? source.embeds.slice(0, 10).map((e) => e.toJSON()) : undefined,
    files: files.length ? files : undefined,
    components: [buildExpandActionsRow(requesterId)],
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

async function fetchLinkedMessage(
  client: Client,
  link: ParsedMessageLink,
  posterId: string,
): Promise<Message | null> {
  const guild = client.guilds.cache.get(link.guildId) ?? (await client.guilds.fetch(link.guildId).catch(() => null));
  if (!guild) return null;

  const channel =
    guild.channels.cache.get(link.channelId) ??
    (await guild.channels.fetch(link.channelId).catch(() => null));
  if (!channel || !channel.isTextBased() || !("messages" in channel)) return null;

  // The poster must be able to read the linked channel themselves (see core/channelAccess).
  if (!(await memberCanReadChannel(channel, posterId))) return null;

  return channel.messages.fetch(link.messageId).catch(() => null);
}

export type ExpandOptions = {
  /** Skip a linked message whose text is longer than this (0 = no limit). */
  maxLength: number;
  style: "repost" | "card";
  /** How many links in one message are previewed (1-3). */
  maxLinks: number;
  otherServers: boolean;
  ignoredChannels: string[];
};

/** Reads the link-preview settings from the utility plugin config, with the schema's defaults. */
export function expandOptionsFrom(pluginConfig: Record<string, unknown>): ExpandOptions {
  const num = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  return {
    maxLength: Math.max(0, num(pluginConfig.expand_message_links_max_length, 0)),
    style: pluginConfig.expand_message_links_style === "card" ? "card" : "repost",
    maxLinks: Math.min(3, Math.max(1, Math.round(num(pluginConfig.expand_message_links_max_links, 1)))),
    otherServers: pluginConfig.expand_message_links_other_servers !== false,
    ignoredChannels: Array.isArray(pluginConfig.expand_message_links_ignored_channels)
      ? pluginConfig.expand_message_links_ignored_channels.filter((id): id is string => typeof id === "string")
      : [],
  };
}

const CARD_TEXT_MAX = 1500;
const IMAGE_RE = /\.(png|jpe?g|gif|webp)(\?|$)/i;

/** The quote-card style: a compact card from Dreamliner with the author, text, first image and a
 *  button back to the original. */
function buildCardPayload(source: Message, requesterId: string, here: Message, t: Translator): MessageCreateOptions {
  const text = source.content?.trim() ?? "";
  const card = new EmbedBuilder()
    .setColor(0x5865f2)
    .setAuthor({ name: authorName(source), iconURL: source.author.displayAvatarURL({ size: 128, extension: "png" }) })
    .setTimestamp(source.createdAt);
  if (text) card.setDescription(text.length > CARD_TEXT_MAX ? `${text.slice(0, CARD_TEXT_MAX - 1)}…` : text);

  const image = [...source.attachments.values()].find(
    (attachment) => attachment.contentType?.startsWith("image/") || IMAGE_RE.test(attachment.name ?? attachment.url),
  );
  if (image) card.setImage(image.url);

  const others = source.attachments.size - (image ? 1 : 0);
  const notes: string[] = [];
  if (others > 0) {
    notes.push(
      others === 1
        ? t("utility.expandMessageLinks.moreFile", "+1 file")
        : t("utility.expandMessageLinks.moreFiles", "+{count} files", { count: others }),
    );
  }
  if (source.stickers.size > 0) {
    notes.push([...source.stickers.values()].map((sticker) => sticker.name).join(", "));
  }

  const channelName = "name" in source.channel && source.channel.name ? `#${source.channel.name}` : "";
  const where = source.guildId && source.guildId !== here.guildId && source.guild ? `${source.guild.name} · ${channelName}` : channelName;
  card.setFooter({ text: [where, ...notes].filter(Boolean).join(" · ").slice(0, 2000) || " " });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setURL(source.url)
      .setLabel(t("utility.expandMessageLinks.jump", "Jump to message")),
    buildExpandDeleteButton(requesterId),
  );

  return {
    embeds: [card],
    components: [row],
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** When a member pastes Discord message links, preview the linked messages in the channel. */
export async function handleExpandMessageLinks(
  message: Message,
  options: ExpandOptions = expandOptionsFrom({}),
): Promise<void> {
  if (!message.guild || message.author.bot || message.webhookId) return;
  if (!message.content) return;

  // Trailing --silent lets the poster opt out of the quote for this message.
  if (message.content.trim().toLowerCase().endsWith("--silent")) return;

  const channel = message.channel;
  if (!channel.isTextBased() || channel.isDMBased()) return;
  if (channelInList(options.ignoredChannels, channel)) return;

  const links = extractMessageLinks(message.content)
    .filter((link) => options.otherServers || link.guildId === message.guildId)
    .slice(0, options.maxLinks);
  if (links.length === 0) return;

  const { t } = await translatorFor(message.author.id);
  const webhook = options.style === "repost" ? await getExpandMessageWebhook(channel) : null;

  for (const link of links) {
    const source = await fetchLinkedMessage(message.client, link, message.author.id);
    if (!source) continue;

    // Nothing useful to show.
    if (!source.content?.trim() && source.attachments.size === 0 && source.embeds.length === 0 && source.stickers.size === 0) {
      continue;
    }
    if (options.maxLength > 0 && (source.content?.length ?? 0) > options.maxLength) continue;

    if (options.style === "card") {
      await channel.send(buildCardPayload(source, message.author.id, message, t)).catch(() => null);
      continue;
    }
    if (webhook) {
      await webhook.send(buildWebhookPayload(source, message.author.id, t)).catch(() => null);
      continue;
    }
    await channel.send(buildFallbackPayload(source, message.author.id, t)).catch(() => null);
  }
}
