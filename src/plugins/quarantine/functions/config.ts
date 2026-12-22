import type { GuildConfig } from "../../../config/schemas/guild.js";
import { zQuarantineConfig, type QuarantineConfig, type QuarantineSource, type QuarantineStatus } from "../../../config/schemas/quarantine.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";
import { parseDuration } from "../../infraction/functions/duration.js";

export const PLUGIN = "quarantine";

/** Opt-in: a server that never turned it on has no review channel or role to work with. */
export function isQuarantineEnabled(guildConfig: GuildConfig): boolean {
  return guildConfig.plugins.quarantine?.enabled === true;
}

// One parsed copy per guild config object (the config manager hands back the same cached object
// until the config changes), so gateway events don't re-run zod every time.
const parsed = new WeakMap<object, QuarantineConfig>();

export function loadQuarantineConfig(guildConfig: GuildConfig): QuarantineConfig {
  let config = parsed.get(guildConfig);
  if (!config) {
    config = parsePluginConfig(zQuarantineConfig, getPluginSettings(guildConfig, PLUGIN));
    parsed.set(guildConfig, config);
  }
  return config;
}

/** "24h" style durations in ms; empty or invalid means none (0). */
export function durationMs(value: string): number {
  return value.trim() ? (parseDuration(value) ?? 0) : 0;
}

/** What put someone in quarantine, as staff see it. */
export const SOURCE_LABELS: Record<QuarantineSource, string> = {
  manual: "By hand",
  automod: "Automod",
  avatar: "Profile picture check",
  escalation: "Repeat offences",
  impersonation: "Impersonation Detection",
  incident_response: "Incident Response",
  scam_protect: "Scam Protect",
  ban_evasion: "Ban evasion",
  raid_mesh: "Raid Defense Mesh",
  new_account: "New account",
  risk_score: "Watchdog risk score",
};

export const STATUS_LABELS: Record<QuarantineStatus, string> = {
  active: "Waiting for review",
  released: "Released",
  timed_out: "Released with a timeout",
  kicked: "Kicked",
  softbanned: "Softbanned",
  banned: "Banned",
  left: "Left the server",
};
