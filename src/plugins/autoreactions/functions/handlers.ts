import type { Message } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { zAutoreactionsConfig } from "../../../config/schemas/plugins.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { messagePassesFilters, normalizeAutoreactionRules, AUTOREACTION_ALL_CHANNELS } from "./rules.js";
import { shouldTriggerByCadence } from "./state.js";
import { channelInList } from "../../../core/channelMatch.js";

type GuildConfigObject = Awaited<ReturnType<typeof configManager.getEffectiveConfig>>;

/** Parsed + normalized rules per GuildConfig object (configManager replaces that object on every
 * save, so this never goes stale). Saves a zod parse per message. Treat as read-only. */
const rulesCache = new WeakMap<GuildConfigObject, ReturnType<typeof normalizeAutoreactionRules>>();

function cachedRules(guildConfig: GuildConfigObject): ReturnType<typeof normalizeAutoreactionRules> {
  let rules = rulesCache.get(guildConfig);
  if (!rules) {
    rules = normalizeAutoreactionRules(zAutoreactionsConfig.parse(getPluginSettings(guildConfig, "autoreactions")).rules);
    rulesCache.set(guildConfig, rules);
  }
  return rules;
}

export async function handleAutoreactionMessage(message: Message): Promise<void> {
  if (!message.guild || message.author.bot) return;

  const guildConfig = await configManager.getEffectiveConfig(message.guild.id);
  if (!pluginEnabled(guildConfig, "autoreactions")) return;

  const rules = cachedRules(guildConfig).filter(
    (rule) =>
      rule.channel_id === AUTOREACTION_ALL_CHANNELS ||
      // A channel rule also covers that channel's threads; a category rule covers its channels.
      channelInList([rule.channel_id], message.channel),
  );

  for (const rule of rules) {
    if (!messagePassesFilters(message, rule)) continue;

    if (rule.every_n || rule.cooldown_seconds) {
      const allowed = await shouldTriggerByCadence({
        guildId: message.guild.id,
        ruleId: rule.id,
        channelId: message.channel.id,
        everyN: rule.every_n,
        cooldownSeconds: rule.cooldown_seconds,
      });
      if (!allowed) continue;
    }

    await message.react(rule.emoji).catch(() => null);
  }
}
