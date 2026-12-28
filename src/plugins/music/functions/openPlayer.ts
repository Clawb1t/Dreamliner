import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type InteractionReplyOptions } from "discord.js";
import { activityEnabled } from "../../../activity/auth.js";
import { configManager } from "../../../config/manager.js";
import { baseEmbed } from "../../../core/embeds.js";
import { getGuildMusicPlayerUrl, siteLinkRow } from "../../../core/docsUrl.js";
import { getLogger } from "../../../core/logger.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { embedReply } from "../../../core/responses.js";
import { MUSIC_EMOJI } from "./emojis.js";

const log = getLogger("music");

/** The "Open player" button under now playing messages (buildWebPlayerAnnounceContainer). */
export const OPEN_PLAYER_BUTTON = "music:open-player";

function websiteInstead(guildId: string, line: string): InteractionReplyOptions {
  return embedReply(baseEmbed().setDescription(line), true, [siteLinkRow({ label: "Open on the website", url: getGuildMusicPlayerUrl(guildId) })]);
}

/** Opens the full-screen player as Discord's Activity, or points to the website where that isn't possible. */
export async function openPlayer(interaction: ChatInputCommandInteraction<"cached"> | ButtonInteraction<"cached">): Promise<void> {
  const { guildId } = interaction;
  if (!activityEnabled()) {
    await interaction.reply(websiteInstead(guildId, `${MUSIC_EMOJI.music} The music player is on the website.`));
    return;
  }
  try {
    await interaction.launchActivity();
  } catch (error) {
    // Usually Activities aren't turned on for the app, or Discord can't open one in this channel.
    log.warn(`Couldn't launch the music player in ${guildId}: ${error instanceof Error ? error.message : error}`);
    if (interaction.replied || interaction.deferred) return;
    await interaction.reply(websiteInstead(guildId, `${MUSIC_EMOJI.error} Discord didn't open the player here. You can use it on the website instead.`));
  }
}

export async function handleOpenPlayerButton(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.inCachedGuild()) return;
  if (!pluginEnabled(await configManager.getEffectiveConfig(interaction.guildId), "music")) {
    await interaction.reply({ content: "Music is turned off in this server.", flags: MessageFlags.Ephemeral });
    return;
  }
  await openPlayer(interaction);
}
