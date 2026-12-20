import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Client,
  type GuildTextBasedChannel,
  type Message,
  type MessageReaction,
  type User,
} from "discord.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import {
  resolveEffectiveStarboardBoard,
  type EffectiveStarboardBoard,
  type StarboardBoard,
  type StarboardConfig,
} from "../../../config/schemas/starboard.js";
import { configManager } from "../../../config/manager.js";
import { getStarboardPluginConfig } from "../../../core/guildHelpers.js";
import {
  createStarboardPost,
  deleteStarboardPost,
  deleteStarboardPostsForSourceMessage,
  getStarboardPost,
  updateStarboardPostStarCount,
} from "./store.js";
import { defaultTranslator, type Translator } from "../../../i18n/index.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { channelInList } from "../../../core/channelMatch.js";

const processingLocks = new Map<string, Promise<void>>();

function lockKey(guildId: string, boardName: string, messageId: string): string {
  return `${guildId}:${boardName}:${messageId}`;
}

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = processingLocks.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(fn)
    .finally(() => {
      if (processingLocks.get(key) === next) {
        processingLocks.delete(key);
      }
    }) as Promise<T>;
  processingLocks.set(key, next as Promise<void>);
  return next;
}

function emojiMatches(reactionEmoji: MessageReaction["emoji"], configured: string[]): boolean {
  const id = reactionEmoji.id;
  const name = reactionEmoji.name ?? "";
  const reactionString = reactionEmoji.toString();

  for (const configuredEmoji of configured) {
    if (configuredEmoji === reactionString) return true;
    if (!id && configuredEmoji === name) return true;

    const customMatch = configuredEmoji.match(/^<a?:([^:]+):(\d+)>$/);
    if (customMatch && id === customMatch[2]) return true;
  }

  return false;
}

function shouldCountStarFromUser(message: Message, user: User, board: StarboardBoard): boolean {
  if (user.bot) return false;
  if (!board.count_self_stars && message.author && user.id === message.author.id) return false;
  return true;
}

function isNsfwSourceChannel(message: Message): boolean {
  const channel = message.channel;
  if (!channel) return false;
  if ("nsfw" in channel && channel.nsfw) return true;
  // Threads don't carry their own nsfw flag — they inherit it from their parent
  // channel — so check that too, otherwise NSFW messages posted in a thread
  // under an NSFW channel would slip past allow_nsfw: false.
  if (channel.isThread() && channel.parent && "nsfw" in channel.parent) {
    return Boolean(channel.parent.nsfw);
  }
  return false;
}

/** The message's channel id, plus its parent channel id when it's a thread —
 * so `ignored_channels` and the starboard-channel self-reference check both
 * work for messages posted inside threads under a normal/forum channel. */
function sourceChannelIds(message: Message): string[] {
  const channel = message.channel;
  const ids = [channel.id];
  if (channel.isThread() && channel.parentId) ids.push(channel.parentId);
  return ids;
}

async function authorHasIgnoredRole(
  message: Message,
  ignoredRoles: string[],
): Promise<boolean> {
  if (ignoredRoles.length === 0 || !message.guild || !message.author) return false;
  const member =
    message.member ??
    (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!member) return false;
  return ignoredRoles.some((roleId) => member.roles.cache.has(roleId));
}

export async function countStarReactions(
  message: Message,
  board: StarboardBoard,
  reactionEvent?: { user: User; emoji: MessageReaction["emoji"]; type: "add" | "remove" },
): Promise<number> {
  if (!message.guild) return 0;

  if (!message.author) {
    // Author unknown means this is an uncached/partial message — fetching is
    // required to get anything usable, so bail if it fails.
    try {
      await message.fetch();
    } catch {
      return 0;
    }
  } else {
    // Already have the message; still refresh it so reaction counts aren't stale,
    // but tolerate failure and fall back to whatever's cached.
    try {
      await message.fetch();
    } catch {
      // continue with cached reactions
    }
  }

  const voters = new Set<string>();
  for (const reaction of message.reactions.cache.values()) {
    if (!emojiMatches(reaction.emoji, board.star_emoji)) continue;

    let users;
    try {
      users = await reaction.users.fetch();
    } catch {
      continue;
    }

    for (const user of users.values()) {
      if (!shouldCountStarFromUser(message, user, board)) continue;
      voters.add(user.id);
    }
  }

  if (reactionEvent && emojiMatches(reactionEvent.emoji, board.star_emoji)) {
    const { user, type } = reactionEvent;
    if (shouldCountStarFromUser(message, user, board)) {
      if (type === "add") voters.add(user.id);
      else voters.delete(user.id);
    }
  }

  return voters.size;
}

function starDisplayEmoji(board: StarboardBoard): string {
  const first = board.star_emoji[0] ?? "⭐";
  return first;
}

function parseCustomEmoji(configured: string): { id: string; name: string; animated?: boolean } | null {
  const match = configured.match(/^<(a)?:(\w+):(\d+)>$/);
  if (!match) return null;
  return { animated: Boolean(match[1]), name: match[2], id: match[3] };
}

function channelFooterName(message: Message, t: Translator): string {
  if (message.channel.isTextBased() && "name" in message.channel && message.channel.name) {
    return message.channel.name;
  }
  return t("starboard.unknownChannel", "unknown channel");
}

function buildStarboardEmbed(message: Message, board: EffectiveStarboardBoard, t: Translator): EmbedBuilder {
  const embed = new EmbedBuilder();
  if (board.color !== undefined) embed.setColor(board.color);

  const author = message.author;
  if (author) {
    embed.setAuthor({ name: author.displayName, iconURL: author.displayAvatarURL({ size: 128 }) });
  }

  const content = message.content?.trim();
  if (content) {
    embed.setDescription(content.slice(0, 4096));
  }

  const imageAttachment = message.attachments.find((attachment) => {
    const type = attachment.contentType ?? "";
    return type.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(attachment.name ?? "");
  });
  if (imageAttachment) {
    embed.setImage(imageAttachment.url);
  }

  if (board.copy_full_embed) {
    const sourceEmbed = message.embeds[0];
    if (sourceEmbed) {
      if (!embed.data.description && sourceEmbed.description) {
        embed.setDescription(sourceEmbed.description.slice(0, 4096));
      }
      if (sourceEmbed.title) embed.setTitle(sourceEmbed.title.slice(0, 256));
      if (!embed.data.image?.url && sourceEmbed.image?.url) embed.setImage(sourceEmbed.image.url);
      if (sourceEmbed.thumbnail?.url) embed.setThumbnail(sourceEmbed.thumbnail.url);
      if (sourceEmbed.url) embed.setURL(sourceEmbed.url);
      for (const field of sourceEmbed.fields.slice(0, 25)) {
        embed.addFields({ name: field.name.slice(0, 256), value: field.value.slice(0, 1024), inline: field.inline });
      }
    }
  }

  embed.setFooter({ text: channelFooterName(message, t) });
  embed.setTimestamp(message.createdAt);

  if (!embed.data.description && !embed.data.image?.url && !embed.data.title) {
    embed.setDescription(t("starboard.noTextContent", "(no text content)"));
  }

  return embed;
}

function buildStarboardComponents(
  starCount: number,
  board: StarboardBoard,
  messageUrl: string,
  t: Translator,
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();

  if (board.show_star_count) {
    const starButton = new ButtonBuilder()
      .setCustomId("dl:starboard:count")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const customEmoji = parseCustomEmoji(starDisplayEmoji(board));
    if (customEmoji) {
      starButton.setEmoji({ id: customEmoji.id, name: customEmoji.name, animated: customEmoji.animated });
      starButton.setLabel(String(starCount));
    } else {
      starButton.setLabel(`${starDisplayEmoji(board)} ${starCount}`);
    }

    row.addComponents(starButton);
  }

  row.addComponents(
    new ButtonBuilder().setLabel(t("starboard.jumpToMessage", "Jump to message")).setStyle(ButtonStyle.Link).setURL(messageUrl),
  );

  return row;
}

function buildStarboardPayload(
  message: Message,
  starCount: number,
  board: EffectiveStarboardBoard,
  t: Translator = defaultTranslator,
) {
  return {
    embeds: [buildStarboardEmbed(message, board, t)],
    components: [buildStarboardComponents(starCount, board, message.url, t)],
  };
}

/** A board's channel, only when it's in this server (config ids are never trusted across servers). */
async function fetchTextChannel(client: Client, guildId: string, channelId: string): Promise<GuildTextBasedChannel | null> {
  const channel = await fetchGuildChannel(client, guildId, channelId);
  if (!channel?.isTextBased() || channel.isDMBased()) return null;
  return channel as GuildTextBasedChannel;
}

async function processBoard(
  client: Client,
  message: Message,
  boardName: string,
  board: EffectiveStarboardBoard,
  starboardChannelIds: Set<string>,
  reactionEvent?: { user: User; emoji: MessageReaction["emoji"]; type: "add" | "remove" },
): Promise<void> {
  if (!message.guild || !board.enabled || !board.channel_id) return;
  const channelIds = sourceChannelIds(message);
  if (channelIds.some((id) => starboardChannelIds.has(id))) return;
  // May hold category ids: a message in an ignored category (or a thread under one) is skipped.
  if (channelInList(board.ignored_channels, message.channel)) return;
  if (!board.allow_nsfw && isNsfwSourceChannel(message)) return;
  if (message.author?.bot && !board.allow_bot_messages) return;
  if (await authorHasIgnoredRole(message, board.ignored_roles)) return;

  const key = lockKey(message.guild.id, boardName, message.id);
  await withLock(key, async () => {
    const starCount = await countStarReactions(message, board, reactionEvent);
    const existing = await getStarboardPost(message.guild!.id, boardName, message.id);
    const meetsThreshold = starCount >= board.stars_required;

    if (!meetsThreshold) {
      if (!existing) return;
      const starboardChannel = await fetchTextChannel(client, message.guild!.id, board.channel_id);
      if (starboardChannel) {
        const starboardMessage = await starboardChannel.messages.fetch(existing.starboardMessageId).catch(() => null);
        await starboardMessage?.delete().catch(() => null);
      }
      await deleteStarboardPost(message.guild!.id, boardName, message.id);
      return;
    }

    const payload = buildStarboardPayload(message, starCount, board);
    const starboardChannel = await fetchTextChannel(client, message.guild!.id, board.channel_id);
    if (!starboardChannel) return;

    if (existing) {
      const starboardMessage = await starboardChannel.messages.fetch(existing.starboardMessageId).catch(() => null);
      const edited = starboardMessage ? await starboardMessage.edit(payload).catch(() => null) : null;
      if (edited) {
        await updateStarboardPostStarCount(message.guild!.id, boardName, message.id, starCount, message.author?.id);
        return;
      }
      // The starboard message is gone or couldn't be edited (deleted manually,
      // permissions changed, etc) — drop the stale row and fall through to
      // repost fresh below, rather than leaving this post missing until the
      // next reaction event happens to touch it again.
      await deleteStarboardPost(message.guild!.id, boardName, message.id);
    }

    const posted = await starboardChannel.send(payload).catch(() => null);
    if (!posted) return;

    await createStarboardPost({
      guildId: message.guild!.id,
      boardName,
      sourceMessageId: message.id,
      sourceChannelId: message.channel.id,
      starboardMessageId: posted.id,
      starCount,
      authorId: message.author?.id ?? null,
    });

    // Activity Rewards' starboard-post milestones (roles only). Guarded: never blocks the post.
    if (!existing && message.author && !message.author.bot) {
      const authorId = message.author.id;
      void import("../../activity_rewards/functions/contributions.js")
        .then(({ onContributionChanged }) => onContributionChanged(message.guild!, authorId))
        .catch(() => null);
    }

    if (!existing && board.economy_bonus > 0 && message.author && !message.author.bot) {
      try {
        // No reward while Economy is off (checked before claiming, so it can still pay out later).
        const guildConfig = await configManager.getEffectiveConfig(message.guild!.id);
        if (!pluginEnabled(guildConfig, "economy")) return;
        // Once per message, ever: the claim row survives the post being removed and re-added.
        const { getDb } = await import("../../../db/client.js");
        const { starboardBonusPaid } = await import("../../../db/schema.js");
        const claimed = getDb()
          .insert(starboardBonusPaid)
          .values({ guildId: message.guild!.id, boardName, sourceMessageId: message.id, paidAt: new Date() })
          .onConflictDoNothing()
          .run().changes;
        if (claimed === 0) return;
        const { creditServer } = await import("../../economy/functions/money.js");
        creditServer(message.guild!.id, message.author.id, board.economy_bonus);
      } catch {
        // Economy unavailable, disabled, or errored - never block the starboard post on it.
      }
    }
  });
}

export async function processMessageForStarboard(
  client: Client,
  message: Message,
  guildConfig: GuildConfig,
  reactionEvent?: { user: User; emoji: MessageReaction["emoji"]; type: "add" | "remove" },
): Promise<void> {
  const section = guildConfig.plugins.starboard;
  if (section?.enabled === false) return;

  const config = cachedStarboardConfig(guildConfig);
  const boards = Object.entries(config.boards ?? {});
  if (boards.length === 0) return;

  if (!message.guild) return;

  const starboardChannelIds = new Set(
    boards.map(([, board]) => board.channel_id).filter((channelId): channelId is string => Boolean(channelId)),
  );

  for (const [boardName, board] of boards) {
    const effective = resolveEffectiveStarboardBoard(config, board);
    await processBoard(client, message, boardName, effective, starboardChannelIds, reactionEvent);
  }
}

// Parsing the starboard section runs zod over every board, so keep one parsed copy
// per guild config object (the config manager hands back the same cached object
// until the config changes, at which point the old key is simply dropped).
const parsedStarboardConfigs = new WeakMap<GuildConfig, StarboardConfig>();

function cachedStarboardConfig(guildConfig: GuildConfig): StarboardConfig {
  let parsed = parsedStarboardConfigs.get(guildConfig);
  if (!parsed) {
    parsed = getStarboardPluginConfig(guildConfig) as StarboardConfig;
    parsedStarboardConfigs.set(guildConfig, parsed);
  }
  return parsed;
}

/** Cheap pre-check before any fetch: the plugin is on and at least one active
 * board counts this emoji. Reactions with any other emoji can't change a star
 * count, so there is nothing to fetch or recount for them. */
function starboardWantsReaction(guildConfig: GuildConfig, emoji: MessageReaction["emoji"]): boolean {
  if (guildConfig.plugins.starboard?.enabled === false) return false;
  const config = cachedStarboardConfig(guildConfig);
  for (const board of Object.values(config.boards ?? {})) {
    if (!board.enabled || !board.channel_id) continue;
    if (emojiMatches(emoji, board.star_emoji)) return true;
  }
  return false;
}

export async function handleStarboardReaction(
  client: Client,
  reaction: MessageReaction,
  user: User,
  type: "add" | "remove",
): Promise<void> {
  // Partial reactions still carry the emoji and the message's guild id, so the
  // config check runs before any REST fetch.
  const guildId = reaction.message.guildId;
  if (!guildId) return;
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (!starboardWantsReaction(guildConfig, reaction.emoji)) return;

  if (reaction.partial) {
    try {
      await reaction.fetch();
    } catch {
      return;
    }
  }

  let message = reaction.message;
  if (message.partial) {
    try {
      message = await message.fetch();
    } catch {
      return;
    }
  }

  if (message.channel.isTextBased() && message.channel.partial) {
    try {
      await message.channel.fetch();
    } catch {
      return;
    }
  }

  if (!message.guild) return;

  await processMessageForStarboard(client, message, guildConfig, { user, emoji: reaction.emoji, type });
}

async function cleanupStarboardPostsForMessage(client: Client, guildId: string, messageId: string): Promise<void> {
  const rows = await deleteStarboardPostsForSourceMessage(guildId, messageId);
  if (rows.length === 0) return;

  const guildConfig = await configManager.getEffectiveConfig(guildId);
  const config = getStarboardPluginConfig(guildConfig) as StarboardConfig;

  for (const row of rows) {
    const board = config.boards?.[row.boardName];
    if (!board?.channel_id) continue;

    const starboardChannel = await fetchTextChannel(client, guildId, board.channel_id);
    const posted = await starboardChannel?.messages.fetch(row.starboardMessageId).catch(() => null);
    await posted?.delete().catch(() => null);
  }
}

export async function handleStarboardMessageDelete(client: Client, message: Message): Promise<void> {
  if (!message.guild) return;
  await cleanupStarboardPostsForMessage(client, message.guild.id, message.id);
}

/** Bulk/purge deletes don't fire individual MessageDelete events, so without this
 * a starred message removed via a mod-tool purge would leave its starboard post
 * (and a now-dead "Jump to message" link) behind forever. */
export async function handleStarboardMessageBulkDelete(
  client: Client,
  messages: ReadonlyMap<string, Message | { id: string }>,
  channel: unknown,
): Promise<void> {
  const guildId =
    channel && typeof channel === "object" && "guild" in channel
      ? (channel as { guild?: { id: string } | null }).guild?.id
      : undefined;
  if (!guildId) return;

  for (const message of messages.values()) {
    await cleanupStarboardPostsForMessage(client, guildId, message.id);
  }
}
