import {
  zAutodeleteConfig,
  type AutodeleteConfig,
  type AutodeleteRule,
} from "../../../config/schemas/autodelete.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import type { ChannelScopeSource } from "../../../core/channelMatch.js";

/** Parsed per GuildConfig object: configManager replaces that object on every save, so a WeakMap
 * entry never goes stale. Saves a zod parse per message. Treat the result as read-only. */
const parsedConfigs = new WeakMap<GuildConfig, AutodeleteConfig>();

export function loadAutodeleteConfig(guildConfig: GuildConfig): AutodeleteConfig {
  let config = parsedConfigs.get(guildConfig);
  if (!config) {
    config = parsePluginConfig(zAutodeleteConfig, getPluginSettings(guildConfig, "autodelete"));
    parsedConfigs.set(guildConfig, config);
  }
  return config;
}

/** The rule map per parsed config object, so it's built once rather than on every message. */
const ruleMaps = new WeakMap<AutodeleteConfig, Map<string, AutodeleteRule>>();

function cachedRuleByChannel(config: AutodeleteConfig): Map<string, AutodeleteRule> {
  let map = ruleMaps.get(config);
  if (!map) {
    map = autodeleteRuleByChannel(config);
    ruleMaps.set(config, map);
  }
  return map;
}

/** Last matching enabled rule wins when two rules share a channel. */
export function autodeleteRuleByChannel(config: AutodeleteConfig): Map<string, AutodeleteRule> {
  const map = new Map<string, AutodeleteRule>();
  for (const rule of config.rules) {
    const channelId = rule.channel_id.trim();
    if (!channelId || rule.enabled === false) continue;
    map.set(channelId, { ...rule, channel_id: channelId });
  }
  return map;
}

/**
 * The rule for a message's channel. A rule's channel may also be a category, covering every
 * channel in it (including ones made later); a rule set on the channel itself wins over its
 * category's. Thread messages only match a rule set on that exact thread, as before.
 */
export function autodeleteRuleFor(
  config: AutodeleteConfig,
  channel: ChannelScopeSource & { isThread?: () => boolean },
): AutodeleteRule | undefined {
  const rules = cachedRuleByChannel(config);
  const exact = rules.get(channel.id);
  if (exact || channel.isThread?.() || !channel.parentId) return exact;
  return rules.get(channel.parentId);
}
