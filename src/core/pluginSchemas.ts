import { z, ZodObject, type ZodType, type ZodTypeAny } from "zod";
import { zInfractionConfig } from "../config/schemas/infraction.js";
import { zAutoroleConfig } from "../config/schemas/autorole.js";
import { zTranslationConfig } from "../config/schemas/translation.js";
import { zStarboardConfig } from "../config/schemas/starboard.js";
import { zReviewsConfig } from "../config/schemas/reviews.js";
import { zSuggestionsConfig } from "../config/schemas/suggestions.js";
import { zTicketsConfig } from "../config/schemas/tickets.js";
import { zGiveawaysConfig } from "../config/schemas/giveaways.js";
import { zQuizzesConfig } from "../config/schemas/quizzes.js";
import { zScamProtectConfig } from "../config/schemas/scamProtect.js";
import { zPassportConfig } from "../config/schemas/passport.js";
import { zMusicConfig } from "../config/schemas/music.js";
import { zUtilityConfig } from "../config/schemas/utility.js";
import { zImpersonationConfig } from "../config/schemas/impersonation.js";
import { zIncidentResponseConfig } from "../config/schemas/incidentResponse.js";
import { zImagesConfig } from "../config/schemas/images.js";
import { zActivityRewardsConfig } from "../config/schemas/activityRewards.js";
import { zInviteTrackerConfig } from "../config/schemas/inviteTracker.js";
import { zTeamControlConfig } from "../config/schemas/teamControl.js";
import { zMessageKitsConfig } from "../config/schemas/messageKits.js";
import { zApplicationsConfig } from "../config/schemas/applications.js";
import { zSocialConfig } from "../config/schemas/social.js";
import { zBlueskyConfig } from "../config/schemas/bluesky.js";
import { zCharactersConfig } from "../config/schemas/characters.js";
import { zConnectionsConfig } from "../config/schemas/connections.js";
import { zConsistencyConfig } from "../config/schemas/consistency.js";
import { zQuarantineConfig } from "../config/schemas/quarantine.js";
import {
  zAutomodConfig,
  zDreamCommandsConfig,
  zLocateUserConfig,
  zMemberIdentityConfig,
  zNameHistoryConfig,
  zPersistConfig,
  zReactionRolesConfig,
  zRoleButtonsConfig,
  zRolePanelsConfig,
  zRolesConfig,
  zSlowmodeConfig,
  zStatsConfig,
  zUsernameSaverConfig,
  zAutodeleteConfig,
  zBoosterRolesConfig,
  zAutoreactionsConfig,
  zAutorepliesConfig,
  zAutothreadsConfig,
  zBotCustomisationConfig,
  zCompanionChannelsConfig,
  zCountersConfig,
  zCountingConfig,
  zRemindersConfig,
  zTtsConfig,
  zClippingConfig,
  zWelcomeMessageConfig,
} from "../config/schemas/plugins.js";
import { getLogger } from "./logger.js";
const log = getLogger("core");

export const pluginConfigSchemas: Record<string, ZodType> = {
  utility: zUtilityConfig,
  infractions: zInfractionConfig,
  autorole: zAutoroleConfig,
  member_identity: zMemberIdentityConfig,
  translation: zTranslationConfig,
  starboard: zStarboardConfig,
  automod: zAutomodConfig,
  impersonation: zImpersonationConfig,
  incident_response: zIncidentResponseConfig,
  scam_protect: zScamProtectConfig,
  passport: zPassportConfig,
  persist: zPersistConfig,
  slowmode: zSlowmodeConfig,
  name_history: zNameHistoryConfig,
  username_saver: zUsernameSaverConfig,
  locate_user: zLocateUserConfig,
  stats: zStatsConfig,
  dream_commands: zDreamCommandsConfig,
  roles: zRolesConfig,
  reaction_roles: zReactionRolesConfig,
  role_buttons: zRoleButtonsConfig,
  role_panels: zRolePanelsConfig,
  welcome_message: zWelcomeMessageConfig,
  autodelete: zAutodeleteConfig,
  booster_roles: zBoosterRolesConfig,
  autoreactions: zAutoreactionsConfig,
  autoreplies: zAutorepliesConfig,
  autothreads: zAutothreadsConfig,
  reminders: zRemindersConfig,
  counters: zCountersConfig,
  counting: zCountingConfig,
  companion_channels: zCompanionChannelsConfig,
  bot_customisation: zBotCustomisationConfig,
  reviews: zReviewsConfig,
  suggestions: zSuggestionsConfig,
  tickets: zTicketsConfig,
  giveaways: zGiveawaysConfig,
  quizzes: zQuizzesConfig,
  tts: zTtsConfig,
  clipping: zClippingConfig,
  music: zMusicConfig,
  images: zImagesConfig,
  activity_rewards: zActivityRewardsConfig,
  invite_tracker: zInviteTrackerConfig,
  team_control: zTeamControlConfig,
  message_kits: zMessageKitsConfig,
  applications: zApplicationsConfig,
  social: zSocialConfig,
  bluesky: zBlueskyConfig,
  characters: zCharactersConfig,
  quarantine: zQuarantineConfig,
  consistency: zConsistencyConfig,
  connections: zConnectionsConfig,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const keySets = new WeakMap<ZodType, Set<string> | null>();
function pluginConfigKeySet(schema: ZodType): Set<string> | null {
  if (keySets.has(schema)) return keySets.get(schema)!;
  const keys = schema instanceof ZodObject ? new Set(Object.keys(schema.shape as Record<string, unknown>)) : null;
  keySets.set(schema, keys);
  return keys;
}

/** Drop leftover keys (old can_* flags, renamed fields) from a merged plugin config. */
export function stripUnknownPluginKeys(pluginName: string, config: Record<string, unknown>): Record<string, unknown> {
  const schema = pluginConfigSchemas[pluginName];
  if (!schema) return config;
  const allowed = pluginConfigKeySet(schema);
  if (!allowed) return config;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (allowed.has(key)) next[key] = value;
  }
  return next;
}

/**
 * Parse a resolved plugin config without throwing.
 * Unknown keys should already be stripped by resolveEffectivePluginConfig.
 * If remaining values are invalid, fall back to schema defaults.
 */
export function parsePluginConfig<S extends ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value ?? {});
  if (parsed.success) return parsed.data as z.output<S>;
  const fallback = schema.safeParse({});
  if (fallback.success) {
    log.warn(
      `[config] Plugin config was invalid and was reset to defaults: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
    return fallback.data as z.output<S>;
  }
  try {
    return schema.parse({}) as z.output<S>;
  } catch {
    return {} as z.output<S>;
  }
}

/**
 * Remove obsolete keys from plugin `config` and `overrides[].config`.
 * Override records are untyped, so leftover permissions survive guild-schema repair.
 */
export function scrubUnknownPluginConfigKeys(root: Record<string, unknown>): string[] {
  const repairs: string[] = [];
  const plugins = root.plugins;
  if (!isPlainObject(plugins)) return repairs;

  for (const [name, section] of Object.entries(plugins)) {
    if (!isPlainObject(section)) continue;
    const schema = pluginConfigSchemas[name];
    if (!schema) continue;
    const allowed = pluginConfigKeySet(schema);
    if (!allowed) continue;

    if (isPlainObject(section.config)) {
      for (const key of Object.keys(section.config)) {
        if (allowed.has(key)) continue;
        delete section.config[key];
        repairs.push(`plugins.${name}.config.${key}`);
      }
    }

    if (!Array.isArray(section.overrides)) continue;
    const kept: unknown[] = [];
    for (let index = 0; index < section.overrides.length; index += 1) {
      const override = section.overrides[index];
      if (!isPlainObject(override) || !isPlainObject(override.config)) {
        kept.push(override);
        continue;
      }
      for (const key of Object.keys(override.config)) {
        if (allowed.has(key)) continue;
        delete override.config[key];
        repairs.push(`plugins.${name}.overrides.${index}.config.${key}`);
      }
      if (Object.keys(override.config).length === 0) {
        repairs.push(`plugins.${name}.overrides.${index} (removed empty override)`);
        continue;
      }
      kept.push(override);
    }
    section.overrides = kept;
  }

  return repairs;
}

// A plugin's defaults never change while the bot runs, so they're parsed once (a full zod parse
// on every call, several per message, was a real cost) and each caller gets its own copy.
const baseConfigs = new Map<string, Record<string, unknown>>();
export function getPluginBaseConfig(pluginName: string): Record<string, unknown> {
  const schema = pluginConfigSchemas[pluginName];
  if (!schema) return {};
  let base = baseConfigs.get(pluginName);
  if (!base) {
    base = parsePluginConfig(schema, {}) as Record<string, unknown>;
    baseConfigs.set(pluginName, base);
  }
  return structuredClone(base);
}
