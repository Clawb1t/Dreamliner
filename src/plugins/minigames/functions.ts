import {
  ButtonStyle,
  ComponentType,
  MessageFlags,
  type ButtonInteraction,
  type Guild,
  type GuildMember,
  type MessageCreateOptions,
} from "discord.js";
import { configManager } from "../../config/manager.js";
import { hasPermission, resolveEffectivePluginConfig } from "../../core/permissionRoles.js";
import { pluginEnabled } from "../../core/pluginCommand.js";
import { getLogger } from "../../core/logger.js";
import { MINIGAMES, enabledGames, isGameMode, isMinigameId, rememberLaunch } from "./games.js";
import { MAX_GUESSES, shareGrid, type LetterScore } from "./wordliner/game.js";
import { TIERS, climbSquares, feetFor, CEILING_FEET } from "./altitude/game.js";
import type { Tier } from "./altitude/data.js";
import type { Player } from "./altitude/party.js";

const log = getLogger("minigames");

/** Buttons that open a minigame from a message: `mg:play:<game>` or `mg:play:<game>:<mode>`. */
export const MINIGAMES_PLAY_PREFIX = "mg:play:";

const ACCENT = 0x5662f5;

/** The "shared my result" post: a container with the squares (never letters) and a Play button. */
export function wordlinerShareMessage(
  member: GuildMember,
  result: { day: number; solved: boolean; guesses: number; scores: LetterScore[][] },
): MessageCreateOptions {
  const score = result.solved ? `${result.guesses}/${MAX_GUESSES}` : `X/${MAX_GUESSES}`;
  const line = result.solved
    ? result.guesses === 1
      ? `**${member.displayName}** got it first try.`
      : `**${member.displayName}** solved it in ${result.guesses}.`
    : `**${member.displayName}** didn't get it this time.`;
  return {
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    components: [
      {
        type: ComponentType.Container,
        accentColor: ACCENT,
        components: [
          {
            type: ComponentType.Section,
            components: [{ type: ComponentType.TextDisplay, content: `### Wordliner ${result.day} · ${score}\n${line}` }],
            accessory: { type: ComponentType.Thumbnail, media: { url: member.displayAvatarURL({ extension: "png", size: 128 }) } },
          },
          { type: ComponentType.TextDisplay, content: shareGrid(result.scores) },
          { type: ComponentType.Separator, divider: true, spacing: 1 },
          { type: ComponentType.TextDisplay, content: "-# A new word every day at midnight UTC. Same word for everyone." },
          playRow("wordliner", "Play Wordliner"),
        ],
      },
    ],
  } as MessageCreateOptions;
}

function playRow(game: string, label: string) {
  return {
    type: ComponentType.ActionRow,
    components: [{ type: ComponentType.Button, style: ButtonStyle.Primary, label, custom_id: `${MINIGAMES_PLAY_PREFIX}${game}` }],
  };
}

const NL = "\n";
const feet = (n: number) => `${n.toLocaleString("en-GB")} ft`;

/** The "shared my climb" post: tiers per prompt (never the answers), altitude and a Play button. */
export function altitudeShareMessage(member: GuildMember, result: { day: number; score: number; tiers: (Tier | null)[] }): MessageCreateOptions {
  const reached = feetFor(result.score);
  const best = result.tiers.filter(Boolean).reduce<Tier | null>((top, t) => (!top || TIERS[t!].points > TIERS[top].points ? t : top), null);
  const line =
    reached >= CEILING_FEET
      ? `**${member.displayName}** hit the ceiling. A perfect climb.`
      : `**${member.displayName}** climbed to ${feet(reached)}.${best ? ` Best answer: ${TIERS[best].name}.` : ""}`;
  return {
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    components: [
      {
        type: ComponentType.Container,
        accentColor: ACCENT,
        components: [
          {
            type: ComponentType.Section,
            components: [{ type: ComponentType.TextDisplay, content: `### Altitude ${result.day} · ${feet(reached)}${NL}${line}` }],
            accessory: { type: ComponentType.Thumbnail, media: { url: member.displayAvatarURL({ extension: "png", size: 128 }) } },
          },
          { type: ComponentType.TextDisplay, content: climbSquares(result.tiers) },
          { type: ComponentType.Separator, divider: true, spacing: 1 },
          { type: ComponentType.TextDisplay, content: "-# Five prompts a day, the same for everyone. Rarer answers climb higher." },
          playRow("altitude:solo", "Play today's climb"),
        ],
      },
    ],
  } as MessageCreateOptions;
}

/** Posted when an Altitude party ends: the winner and how everyone finished. */
export function altitudePartyResultsMessage(guild: Guild, result: { winnerId: string; players: Player[]; rounds: number }): MessageCreateOptions {
  const winner = result.players.find((p) => p.id === result.winnerId);
  const ranked = [...result.players].sort((a, b) => (a.id === result.winnerId ? -1 : b.id === result.winnerId ? 1 : b.seats - a.seats || b.answers - a.answers));
  const lines = ranked.slice(0, 10).map((p, i) => {
    const place = i === 0 ? "🏆" : `${i + 1}.`;
    const detail = `${p.answers} answer${p.answers === 1 ? "" : "s"}${p.rareAnswers ? `, ${p.rareAnswers} rare` : ""}`;
    return `${place} **${p.name}** · ${detail}`;
  });
  const avatar = guild.members.cache.get(result.winnerId)?.displayAvatarURL({ extension: "png", size: 128 });
  const header = { type: ComponentType.TextDisplay, content: `### Altitude party · ${result.rounds} round${result.rounds === 1 ? "" : "s"}${NL}**${winner?.name ?? "Someone"}** made the flight. Everyone else missed the gate.` };
  return {
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    components: [
      {
        type: ComponentType.Container,
        accentColor: ACCENT,
        components: [
          avatar ? { type: ComponentType.Section, components: [header], accessory: { type: ComponentType.Thumbnail, media: { url: avatar } } } : header,
          { type: ComponentType.TextDisplay, content: lines.join(NL) },
          { type: ComponentType.Separator, divider: true, spacing: 1 },
          { type: ComponentType.TextDisplay, content: "-# Take turns naming answers before the gate closes. Rare answers win seats back." },
          playRow("altitude:party", "Start a party"),
        ],
      },
    ],
  } as MessageCreateOptions;
}

/** A Play button on a shared result: same checks as /minigames, then opens the Activity. */
export async function handleMinigamesPlayButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(MINIGAMES_PLAY_PREFIX)) return false;
  const [game, modeRaw] = interaction.customId.slice(MINIGAMES_PLAY_PREFIX.length).split(":");
  const mode = isGameMode(modeRaw) ? modeRaw : null;
  const deny = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral }).then(() => true);
  if (!interaction.inCachedGuild() || !isMinigameId(game)) return deny("This button doesn't work here.");
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  if (!pluginEnabled(guildConfig, "minigames")) return deny("Minigames are turned off in this server.");
  if (!(await hasPermission(interaction.guildId, "minigames", "can_play", interaction.member, guildConfig))) {
    return deny("You don't have permission to play minigames here.");
  }
  const pluginConfig = await resolveEffectivePluginConfig(interaction.guildId, "minigames", interaction.member, guildConfig);
  const info = MINIGAMES.find((g) => g.id === game);
  if (!enabledGames(pluginConfig).includes(game)) return deny(`${info?.name ?? "This game"} is turned off in this server.`);
  rememberLaunch(interaction.user.id, interaction.channelId, game, mode);
  try {
    await interaction.launchActivity();
  } catch (error) {
    log.warn(`launchActivity (button) failed in ${interaction.guildId}: ${error instanceof Error ? error.message : error}`);
    if (!interaction.replied && !interaction.deferred) await deny("Discord didn't open the game here. Try /minigames instead.");
  }
  return true;
}
