import { zCountersConfig, type CounterEntry, type CountersConfig } from "../../../config/schemas/counters.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { normalizeCounterName } from "./store.js";

export function loadCountersConfig(guildConfig: GuildConfig): CountersConfig {
  return parsePluginConfig(zCountersConfig, getPluginSettings(guildConfig, "counters"));
}

/** Enabled counters with a channel set, keyed by normalized name. Last enabled entry
 * wins when two share a name (mirrors persist's channel dedupe). */
export function countersByName(config: CountersConfig): Map<string, CounterEntry> {
  const map = new Map<string, CounterEntry>();
  for (const entry of config.counters) {
    const name = normalizeCounterName(entry.name);
    if (!name || entry.enabled === false || !entry.channel_id.trim()) continue;
    map.set(name, { ...entry, name, channel_id: entry.channel_id.trim() });
  }
  return map;
}

/** countersByName(loadCountersConfig(guildConfig)), memoized per GuildConfig object (configManager
 * replaces that object on every save, so this never goes stale). For hot paths such as
 * MessageCreate; treat the returned map and entries as read-only. */
const countersCache = new WeakMap<GuildConfig, ReadonlyMap<string, CounterEntry>>();

export function cachedCountersByName(guildConfig: GuildConfig): ReadonlyMap<string, CounterEntry> {
  let map = countersCache.get(guildConfig);
  if (!map) {
    map = countersByName(loadCountersConfig(guildConfig));
    countersCache.set(guildConfig, map);
  }
  return map;
}
