import type { AutocompleteInteraction, GuildMember } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { REASON_PRESET_MAX_LENGTH, type InfractionConfig, type ReasonPresetType } from "../../../config/schemas/infraction.js";
import { getPluginSettings, hasPermission } from "../../../core/permissionRoles.js";

/**
 * Saved reasons: each server's own list, offered while someone types the reason of a moderation
 * command. They're suggestions only, so whatever is typed always works too.
 */

type Preset = InfractionConfig["reason_presets"][number];
const MAX_CHOICES = 25;

/** Which command (or `command subcommand`) offers reasons for what, and who may see them. */
const SOURCES: Record<string, { type: ReasonPresetType | null; plugin?: string; permission: string }> = {
  warn: { type: "warn", permission: "can_warn" },
  mute: { type: "mute", permission: "can_mute" },
  kick: { type: "kick", permission: "can_kick" },
  ban: { type: "ban", permission: "can_ban" },
  tempban: { type: "tempban", permission: "can_ban" },
  softban: { type: "softban", permission: "can_softban" },
  "multi kick": { type: "kick", permission: "can_multi" },
  "multi ban": { type: "ban", permission: "can_multi" },
  "multi mute": { type: "mute", permission: "can_multi" },
  "multi quarantine": { type: "quarantine", permission: "can_multi" },
  "quarantine add": { type: "quarantine", plugin: "quarantine", permission: "can_quarantine" },
  // Changing an existing case's reason: it could be for anything, so all of them are offered.
  "infraction reason": { type: null, permission: "can_edit_reason" },
  "infraction similar": { type: null, permission: "can_view" },
};

export const REASON_COMMANDS: ReadonlySet<string> = new Set(Object.keys(SOURCES).map((key) => key.split(" ")[0]!));

/**
 * The choices to show: saved reasons for this punishment that contain every word typed (ones that
 * start with it first), then what was typed as it is, so it can be picked over a similar saved one.
 */
export function reasonChoices(presets: readonly Preset[], type: ReasonPresetType | null, typed: string): string[] {
  const query = typed.trim();
  // Too long to be a choice: with none shown, Discord just uses the text.
  if (query.length > REASON_PRESET_MAX_LENGTH) return [];
  const lower = query.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const texts = [...new Set(presets.filter((preset) => !type || preset.types.length === 0 || preset.types.includes(type)).map((preset) => preset.text))];
  const matches = texts.filter((text) => words.every((word) => text.toLowerCase().includes(word)));
  const first = matches.filter((text) => text.toLowerCase().startsWith(lower));
  const ordered = [...first, ...matches.filter((text) => !first.includes(text))];
  if (!query || ordered.some((text) => text.toLowerCase() === lower)) return ordered.slice(0, MAX_CHOICES);
  return [...ordered.slice(0, MAX_CHOICES - 1), query];
}

export async function handleReasonAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const subcommand = interaction.options.getSubcommand(false);
  const source = SOURCES[subcommand ? `${interaction.commandName} ${subcommand}` : interaction.commandName];
  if (!source || focused.name !== "reason" || !interaction.inCachedGuild()) return void (await interaction.respond([]));
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  if (!(await hasPermission(interaction.guildId, source.plugin ?? "infractions", source.permission, interaction.member as GuildMember, guildConfig))) {
    return void (await interaction.respond([]));
  }
  const { reason_presets: presets } = getPluginSettings(guildConfig, "infractions") as InfractionConfig;
  // /multi ban with a duration filled in is a temporary ban.
  const type = source.type === "ban" && subcommand === "ban" && interaction.options.getString("duration") ? "tempban" : source.type;
  await interaction.respond(reasonChoices(presets ?? [], type, focused.value).map((text) => ({ name: text, value: text })));
}
