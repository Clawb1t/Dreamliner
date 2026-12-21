import type { GuildMember } from "discord.js";
import type { AutomodConfig, AutomodRuleConfig } from "../../../config/schemas/automod.js";
import { channelInList, type ChannelScopeSource } from "../../../core/channelMatch.js";

/** Ignored channels may hold category ids too: a channel in an ignored category is ignored. */
export function isIgnored(
  member: GuildMember | null,
  config: Pick<AutomodConfig, "ignored_channels" | "ignored_roles">,
  channel?: ChannelScopeSource | null,
): boolean {
  if (channel && channelInList(config.ignored_channels, channel)) return true;
  if (!member) return false;
  return config.ignored_roles.some((roleId) => member.roles.cache.has(roleId));
}

export function isRuleIgnored(
  member: GuildMember | null,
  rule: Pick<AutomodRuleConfig, "ignored_channels" | "ignored_roles">,
  channel?: ChannelScopeSource | null,
): boolean {
  if (channel && channelInList(rule.ignored_channels, channel)) return true;
  if (!member) return false;
  return (rule.ignored_roles ?? []).some((roleId) => member.roles.cache.has(roleId));
}
