import {
  Events,
  type Client,
  type GuildTextBasedChannel,
  type Message,
  type MessageReaction,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type User,
  type Webhook,
} from "discord.js";
import { hasPermission } from "../../../core/permissionRoles.js";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { TranslationConfig } from "../../../config/schemas/translation.js";
import {
  DEFAULT_LANGUAGE_CODE,
  flagForLanguage,
  languageForFlag,
  languagesMatch,
  normalizeLanguageCode,
} from "../../../core/languages.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { getTranslationPluginConfig } from "../../../core/guildHelpers.js";
import { isMeaningfulTranslation, prepareForLanguageDetect } from "./detectGuard.js";
import {
  buildAutoTranslatePayload,
  buildAutoTranslateWebhookPayload,
  type AutoTranslateBlock,
} from "./embed.js";
import { takeGuildTranslateSlot, translateText } from "./translate.js";
import { forgetAutoTranslateWebhook, getAutoTranslateWebhook } from "./webhook.js";
import { isDreamlinerOneActive } from "../../../bridge/dreamlinerOne.js";
import { getLogger } from "../../../core/logger.js";
import { translatorFor } from "../../../i18n/index.js";
import { channelInList, channelScopeIds, type ChannelScopeSource } from "../../../core/channelMatch.js";

const log = getLogger("translation");

// ---- Settings -----------------------------------------------------------------------------------

type ActiveSettings = { guildConfig: GuildConfig; config: TranslationConfig };

/** Parsed translation config per GuildConfig object (replaced on every save, so never stale). */
const parsedConfigs = new WeakMap<GuildConfig, TranslationConfig>();

function translationConfigFor(guildConfig: GuildConfig): TranslationConfig {
  let config = parsedConfigs.get(guildConfig);
  if (!config) {
    config = getTranslationPluginConfig(guildConfig);
    parsedConfigs.set(guildConfig, config);
  }
  return config;
}

/** Config for a server whose plugin is on with Auto Translate or flag reactions turned on, before
 *  the Premium check. Cheap (cached parse, no DB), so it runs before any per-message work. */
async function enabledSettings(guildId: string): Promise<ActiveSettings | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (!pluginEnabled(guildConfig, "translation")) return null;
  const config = translationConfigFor(guildConfig);
  if (!config.auto_translate && !config.flag_reactions) return null;
  return { guildConfig, config };
}

// Premium status is checked on every message of a server with Auto Translate on: the full check is
// several SELECTs plus, for servers without Premium, a live Discord entitlements fetch. Remember the
// answer for 5 minutes per guild (bounded, oldest dropped first), as team_control's oneGate does.
const ONE_TTL_MS = 5 * 60_000;
const ONE_CACHE_MAX = 500;
const oneCache = new Map<string, { at: number; active: Promise<boolean> }>();

function isTranslationOneActive(guildId: string): Promise<boolean> {
  const hit = oneCache.get(guildId);
  if (hit && Date.now() - hit.at < ONE_TTL_MS) return hit.active;
  // The promise itself is cached so a burst of messages shares one lookup.
  const active = isDreamlinerOneActive(guildId).catch(() => false);
  oneCache.delete(guildId);
  oneCache.set(guildId, { at: Date.now(), active });
  while (oneCache.size > ONE_CACHE_MAX) oneCache.delete(oneCache.keys().next().value!);
  return active;
}

/** Config for a server where Auto Translate features may run (plugin on, Premium active), or null. */
async function activeSettings(guildId: string): Promise<ActiveSettings | null> {
  const settings = await enabledSettings(guildId);
  if (!settings) return null;
  if (!(await isTranslationOneActive(guildId))) return null;
  return settings;
}

/** The language a channel is expected to be in: its own channel language (or its parent's or
 *  category's), otherwise the server language. */
export function channelLanguage(
  config: Pick<TranslationConfig, "channel_languages">,
  serverLanguage: string,
  channel: ChannelScopeSource,
): string {
  for (const id of channelScopeIds(channel)) {
    const language = config.channel_languages?.[id];
    if (language) return normalizeLanguageCode(language);
  }
  return normalizeLanguageCode(serverLanguage || DEFAULT_LANGUAGE_CODE);
}

/** The languages Auto Translate offers in a channel: the channel's language first, then the extras. */
export function autoTargets(
  config: Pick<TranslationConfig, "channel_languages" | "extra_languages">,
  serverLanguage: string,
  channel: ChannelScopeSource,
): string[] {
  const out: string[] = [];
  for (const code of [channelLanguage(config, serverLanguage, channel), ...(config.extra_languages ?? [])]) {
    const normalized = normalizeLanguageCode(code);
    if (!out.some((existing) => languagesMatch(existing, normalized))) out.push(normalized);
  }
  return out;
}

function hasIgnoredRole(config: TranslationConfig, message: Message): boolean {
  if (!config.ignored_roles?.length) return false;
  const roles = message.member?.roles.cache;
  return Boolean(roles && config.ignored_roles.some((id) => roles.has(id)));
}

function isIgnoredChannel(config: TranslationConfig, channel: ChannelScopeSource): boolean {
  return channelInList(config.ignored_channels, channel);
}

// ---- Posted translations ------------------------------------------------------------------------
// Which translations Dreamliner has posted for which messages, so a flag pressed twice doesn't post
// twice, and an edit or delete of the original reaches its translations. Kept in memory for a day.

type PostedTranslation = {
  messageId: string;
  languages: string[];
  from: string;
  webhook?: Webhook;
  threadId?: string;
  channel: GuildTextBasedChannel;
  /** Whose locale the footer was written in. */
  localeUserId: string;
  /** Whether the footer links back to the original (flag presses do, automatic posts don't). */
  linkOriginal: boolean;
};

const POSTED_TTL_MS = 24 * 60 * 60_000;
const POSTED_MAX = 4000;
const posted = new Map<string, { at: number; items: PostedTranslation[] }>();
/** `messageId:language` pairs being translated right now, so parallel presses only post once. */
const inFlight = new Set<string>();

function postedFor(messageId: string): PostedTranslation[] {
  const entry = posted.get(messageId);
  if (!entry) return [];
  if (Date.now() - entry.at > POSTED_TTL_MS) {
    posted.delete(messageId);
    return [];
  }
  return entry.items;
}

function remember(originalId: string, item: PostedTranslation) {
  const entry = posted.get(originalId) ?? { at: Date.now(), items: [] };
  entry.items.push(item);
  posted.set(originalId, entry);
  while (posted.size > POSTED_MAX) {
    const oldest = posted.keys().next().value;
    if (oldest === undefined) break;
    posted.delete(oldest);
  }
}

function alreadyPosted(messageId: string, language: string): boolean {
  return postedFor(messageId).some((item) => item.languages.some((code) => languagesMatch(code, language)));
}

// ---- Posting ------------------------------------------------------------------------------------

async function memberLook(message: Message) {
  const member = message.member ?? (await message.guild?.members.fetch(message.author.id).catch(() => null));
  return {
    displayName: member?.displayName ?? null,
    avatarUrl: member?.displayAvatarURL({ size: 256, extension: "png" }) ?? null,
  };
}

async function postTranslation(
  message: Message,
  blocks: AutoTranslateBlock[],
  from: string,
  localeUserId: string,
  linkOriginal: boolean,
): Promise<void> {
  const channel = message.channel;
  if (!channel.isTextBased() || channel.isDMBased()) return;
  const guildChannel = channel as GuildTextBasedChannel;
  const { t } = await translatorFor(localeUserId);
  const content = { blocks, from, originalUrl: linkOriginal ? message.url : null };
  const languages = blocks.map((block) => block.to);

  const target = await getAutoTranslateWebhook(guildChannel);
  if (target) {
    const look = await memberLook(message);
    const sent = await target.webhook
      .send(buildAutoTranslateWebhookPayload(t, { ...content, author: message.author, ...look, threadId: target.threadId }))
      .catch(() => null);
    if (sent) {
      remember(message.id, {
        messageId: sent.id,
        languages,
        from,
        webhook: target.webhook,
        threadId: target.threadId,
        channel: guildChannel,
        localeUserId,
        linkOriginal,
      });
      return;
    }
    // The webhook may have been deleted: look it up again next time, and use a plain reply now.
    forgetAutoTranslateWebhook(guildChannel);
  }

  const payload = buildAutoTranslatePayload(t, content);
  const sent = await message
    .reply(payload)
    .catch(() => ("send" in guildChannel ? guildChannel.send(payload).catch(() => null) : null));
  if (sent) {
    remember(message.id, { messageId: sent.id, languages, from, channel: guildChannel, localeUserId, linkOriginal });
  }
}

async function translateBlocks(guildId: string, text: string, languages: string[]) {
  const blocks: AutoTranslateBlock[] = [];
  let from: string | null = null;
  for (const to of languages) {
    await takeGuildTranslateSlot(guildId);
    const result = await translateText(text, to, "auto");
    from ??= result.from;
    if (languagesMatch(result.from, to)) continue;
    if (!isMeaningfulTranslation(text, result.text)) continue;
    blocks.push({ to, text: result.text });
  }
  return { blocks, from };
}

// ---- New messages -------------------------------------------------------------------------------

export async function handleAutoTranslateMessage(message: Message): Promise<void> {
  if (!message.guild || message.author.bot || message.webhookId || message.system) return;

  const content = (message.content ?? "").trim();
  if (!content) return;

  // Cheap gates first (cached config, no DB): most servers don't use Auto Translate at all.
  const enabled = await enabledSettings(message.guild.id);
  if (!enabled?.config.auto_translate) return;
  if (isIgnoredChannel(enabled.config, message.channel) || hasIgnoredRole(enabled.config, message)) return;

  const prepared = prepareForLanguageDetect(content);
  if (!prepared) return;

  const settings = await activeSettings(message.guild.id);
  if (!settings?.config.auto_translate) return;
  const { guildConfig, config } = settings;

  const targets = autoTargets(config, guildConfig.default_language, message.channel);
  const [primary] = targets;
  if (!primary) return;

  try {
    // Spotting a language is background work: on a busy server it's skipped rather than queued.
    if (!(await takeGuildTranslateSlot(message.guild.id, true))) return;
    const probe = await translateText(prepared, primary, "auto");
    const from = probe.from;
    if (!languagesMatch(from, primary) && !isMeaningfulTranslation(prepared, probe.text)) return;

    const wanted = targets.filter((code) => !languagesMatch(code, from));
    if (!wanted.length) return;

    if (config.mode === "automatic") {
      const { blocks } = await translateBlocks(message.guild.id, content, wanted);
      if (!blocks.length) return;
      for (const block of blocks) inFlight.add(`${message.id}:${block.to}`);
      try {
        await postTranslation(message, blocks, from, message.author.id, false);
      } finally {
        for (const block of blocks) inFlight.delete(`${message.id}:${block.to}`);
      }
      return;
    }

    for (const code of wanted) {
      await message.react(flagForLanguage(code));
    }
  } catch (error) {
    log.warn(
      `[translation] auto-translate failed in guild ${message.guild.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

// ---- Flag presses -------------------------------------------------------------------------------

export async function handleAutoTranslateReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
): Promise<void> {
  if (user.bot) return;
  // Cheap check first: most reactions aren't language flags.
  const language = languageForFlag(reaction.emoji.name);
  if (!language) return;

  let fullReaction = reaction;
  if (fullReaction.partial) {
    fullReaction = (await fullReaction.fetch().catch(() => null)) ?? fullReaction;
    if (fullReaction.partial) return;
  }
  let message = fullReaction.message;
  if (message.partial) {
    const fetched = await message.fetch().catch(() => null);
    if (!fetched) return;
    message = fetched;
  }
  const full = message as Message;
  if (!full.guild) return;
  const content = (full.content ?? "").trim();
  if (!content) return;

  const settings = await activeSettings(full.guild.id);
  if (!settings) return;
  const { guildConfig, config } = settings;
  if (isIgnoredChannel(config, full.channel)) return;

  // A flag Auto Translate offers works whenever Auto Translate is on; any other flag needs flag reactions.
  const offered =
    config.auto_translate &&
    autoTargets(config, guildConfig.default_language, full.channel).some((code) => languagesMatch(code, language));
  if (!offered && !config.flag_reactions) return;

  // Pressing a flag is the same as asking for a translation, so it takes the same permission.
  const reactor = await full.guild.members.fetch(user.id).catch(() => null);
  if (!reactor || !(await hasPermission(full.guild.id, "translation", "can_translate", reactor, guildConfig))) return;

  const key = `${full.id}:${language}`;
  if (inFlight.has(key) || alreadyPosted(full.id, language)) return;
  inFlight.add(key);
  try {
    await takeGuildTranslateSlot(full.guild.id);
    const translated = await translateText(content, language, "auto");
    if (languagesMatch(translated.from, language)) return;
    if (!isMeaningfulTranslation(content, translated.text)) return;
    await postTranslation(full, [{ to: language, text: translated.text }], translated.from, user.id, true);
  } catch (error) {
    log.warn(
      `[translation] flag translation failed in guild ${full.guild.id}:`,
      error instanceof Error ? error.message : error,
    );
  } finally {
    inFlight.delete(key);
  }
}

// ---- Edits and deletes of the original ----------------------------------------------------------

async function deletePosted(item: PostedTranslation) {
  if (item.webhook) {
    await item.webhook.deleteMessage(item.messageId, item.threadId).catch(() => null);
    return;
  }
  await item.channel.messages.delete(item.messageId).catch(() => null);
}

export async function handleOriginalDeleted(message: Message | PartialMessage): Promise<void> {
  const items = postedFor(message.id);
  if (!items.length) return;
  posted.delete(message.id);
  for (const item of items) await deletePosted(item);
}

export async function handleOriginalEdited(
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
): Promise<void> {
  const items = postedFor(newMessage.id);
  if (!items.length || !newMessage.guild) return;
  let message = newMessage;
  if (message.partial) {
    const fetched = await message.fetch().catch(() => null);
    if (!fetched) return;
    message = fetched;
  }
  const content = (message.content ?? "").trim();
  if (!oldMessage.partial && (oldMessage.content ?? "").trim() === content) return;

  if (!content) {
    await handleOriginalDeleted(message);
    return;
  }

  const kept: PostedTranslation[] = [];
  for (const item of items) {
    kept.push(item);
    try {
      const { blocks } = await translateBlocks(message.guild!.id, content, item.languages);
      if (!blocks.length) {
        // The edit left nothing to translate (now already in that language, say): remove it.
        await deletePosted(item);
        kept.pop();
        continue;
      }
      const { t } = await translatorFor(item.localeUserId);
      const body = buildAutoTranslatePayload(t, {
        blocks,
        from: item.from,
        originalUrl: item.linkOriginal ? message.url : null,
      }).content;
      if (item.webhook) {
        await item.webhook.editMessage(item.messageId, { content: body, threadId: item.threadId }).catch(() => null);
      } else {
        await item.channel.messages.edit(item.messageId, { content: body }).catch(() => null);
      }
    } catch (error) {
      log.warn(`[translation] could not update a translation after an edit:`, error instanceof Error ? error.message : error);
    }
  }
  if (kept.length) posted.set(message.id, { at: Date.now(), items: kept });
  else posted.delete(message.id);
}

export const autoTranslateEvents = [
  {
    name: Events.MessageCreate,
    execute: async (_client: Client, message: unknown) => {
      await handleAutoTranslateMessage(message as Message);
    },
  },
  {
    name: Events.MessageReactionAdd,
    execute: async (_client: Client, reaction: unknown, user: unknown) => {
      await handleAutoTranslateReaction(
        reaction as MessageReaction | PartialMessageReaction,
        user as User | PartialUser,
      );
    },
  },
  {
    name: Events.MessageUpdate,
    execute: async (_client: Client, oldMessage: unknown, newMessage: unknown) => {
      await handleOriginalEdited(oldMessage as Message | PartialMessage, newMessage as Message | PartialMessage);
    },
  },
  {
    name: Events.MessageDelete,
    execute: async (_client: Client, message: unknown) => {
      await handleOriginalDeleted(message as Message | PartialMessage);
    },
  },
];
