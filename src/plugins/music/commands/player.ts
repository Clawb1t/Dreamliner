import { SlashCommandBuilder } from "discord.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { openPlayer } from "../functions/openPlayer.js";

/** /player: the website's music player, full screen inside Discord. Like the website, any member can
 *  open it; what they can change there still follows their music permissions. */
export const playerCommand: SlashCommandDefinition = {
  plugin: "music",
  data: new SlashCommandBuilder().setName("player").setDescription("Open the full music player right here in Discord"),
  execute: async ({ interaction }) => {
    if (interaction.inCachedGuild()) await openPlayer(interaction);
  },
};
