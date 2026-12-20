import { ChannelType, type GuildMember, type Message, type TextChannel, type ThreadAutoArchiveDuration } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { zAutothreadsConfig } from "../../../config/schemas/plugins.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { renderTemplate } from "../../../core/templates.js";
import { buildPersistPayload } from "../../persist/functions/messageBuilder.js";
import { getAutothreadWebhook } from "../../persist/functions/webhook.js";
import {
  autothreadAsSticky,
  autothreadHasContent,
  autothreadPassesFilters,
  normalizeAutothreadRules,
} from "./rules.js";
import { shouldTriggerAutothreadByCadence } from "./state.js";
import { translatorFor } from "../../../i18n/index.js";
import { channelInList } from "../../../core/channelMatch.js";

type GuildConfigObject = Awaited<ReturnType<typeof configManager.getEffectiveConfig>>;

/** Parsed + normalized rules per GuildConfig object (configManager replaces that object on every
 * save, so this never goes stale). Saves a zod parse per message. Treat as read-only. */
const rulesCache = new WeakMap<GuildConfigObject, ReturnType<typeof normalizeAutothreadRules>>();

function cachedRules(guildConfig: GuildConfigObject): ReturnType<typeof normalizeAutothreadRules> {
  let rules = rulesCache.get(guildConfig);
  if (!rules) {
    rules = normalizeAutothreadRules(zAutothreadsConfig.parse(getPluginSettings(guildConfig, "autothreads")).rules);
    rulesCache.set(guildConfig, rules);
  }
  return rules;
}

const ALL_CHANNELS = "*";
const THREAD_NAME_MAX = 100;

async function threadNameFromRule(message: Message, nameTemplate: string): Promise<string> {
  const rendered = renderTemplate(nameTemplate, {
    guild: message.guild,
    channel: message.channel as TextChannel,
    user: message.author,
    member: message.member as GuildMember | null,
  }).slice(0, THREAD_NAME_MAX);
  if (rendered.length > 0) return rendered;
  const { t } = await translatorFor(message.author.id);
  return t("autothreads.defaultThreadName", "Thread");
}

export async function handleAutothreadMessage(message: Message): Promise<void> {
  if (!message.guild || message.author.bot || message.webhookId) return;
  if (!message.channel.isTextBased() || message.channel.isDMBased() || message.channel.isThread()) return;
  if (
    message.channel.type !== ChannelType.GuildText &&
    message.channel.type !== ChannelType.GuildAnnouncement
  ) {
    return;
  }
  if (message.hasThread) return;

  const guildConfig = await configManager.getEffectiveConfig(message.guild.id);
  if (!pluginEnabled(guildConfig, "autothreads")) return;

  const rules = cachedRules(guildConfig).filter(
    // A category rule covers every channel in it. Messages inside threads never match a channel or
    // category rule (a thread can't start threads).
    (rule) =>
      rule.channel_id === ALL_CHANNELS || (!message.channel.isThread() && channelInList([rule.channel_id], message.channel)),
  );

  const channel = message.channel as TextChannel;

  for (const rule of rules) {
    if (message.hasThread) return;
    if (!autothreadPassesFilters(message, rule)) continue;
    // A rule with nothing to post still starts the thread; it just stays quiet inside it.
    const hasContent = autothreadHasContent(rule);

    if (rule.every_n || rule.cooldown_seconds) {
      const allowed = await shouldTriggerAutothreadByCadence({
        guildId: message.guild.id,
        ruleId: rule.id,
        channelId: message.channel.id,
        everyN: rule.every_n,
        cooldownSeconds: rule.cooldown_seconds,
      });
      if (!allowed) continue;
    }

    const sticky = autothreadAsSticky(rule);
    const built = hasContent
      ? buildPersistPayload(sticky, {
          client: message.client,
          guild: message.guild,
          channel,
          user: message.author,
          member: message.member as GuildMember | null,
        })
      : null;

    const thread = await message
      .startThread({
        name: await threadNameFromRule(message, rule.thread_name),
        autoArchiveDuration: rule.auto_archive_minutes as ThreadAutoArchiveDuration,
        ...(rule.thread_slowmode_seconds ? { rateLimitPerUser: rule.thread_slowmode_seconds } : {}),
      })
      .catch(() => null);
    if (!thread) continue;
    if (!built || built.empty) return;

    if (rule.webhook) {
      const hook = await getAutothreadWebhook(channel);
      if (hook) {
        const sent = await hook
          .send({ ...built.webhookPayload, threadId: thread.id })
          .catch(() => null);
        if (sent) return;
      }
    }

    await thread.send(built.payload).catch(() => null);
    return;
  }
}
