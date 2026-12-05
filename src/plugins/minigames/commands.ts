import { SlashCommandBuilder } from "discord.js";
import type { SlashCommandDefinition } from "../../core/types.js";
import { requirePluginPermission } from "../../core/pluginCommand.js";
import { resultReply, slashResultOptions } from "../../core/responses.js";
import { getLogger } from "../../core/logger.js";
import { enabledGames } from "./games.js";

const log = getLogger("minigames");

/** /minigames: opens the Activity, which shows the games this server has turned on. */
export const minigamesCommand: SlashCommandDefinition = {
  plugin: "minigames",
  data: new SlashCommandBuilder().setName("minigames").setDescription("Open Dreamliner's minigames right here in Discord"),
  execute: async (ctx) => {
    const auth = await requirePluginPermission(ctx, "minigames", "can_play");
    if (!auth) return;
    const { interaction } = ctx;

    if (!enabledGames(auth.pluginConfig).length) {
      await interaction.reply(
        resultReply(
          ctx.t("minigames.noGames.title", "No games here yet"),
          ctx.t("minigames.noGames.description", "This server hasn't turned any minigames on."),
          true,
          slashResultOptions(ctx, { tone: "error" }),
        ),
      );
      return;
    }

    try {
      await interaction.launchActivity();
    } catch (error) {
      // Usually the app's Activity isn't set up in the Developer Portal yet, or Discord can't open
      // one in this kind of channel.
      log.warn(`launchActivity failed in ${interaction.guildId}: ${error instanceof Error ? error.message : error}`);
      if (interaction.replied || interaction.deferred) return;
      await interaction.reply(
        resultReply(
          ctx.t("minigames.launchFailed.title", "Couldn't open the games"),
          ctx.t("minigames.launchFailed.description", "Discord didn't open the Activity here. Try again in a text or voice channel, or from the App Launcher."),
          true,
          slashResultOptions(ctx, { tone: "error" }),
        ),
      );
    }
  },
};

export const minigamesCommands: SlashCommandDefinition[] = [minigamesCommand];
