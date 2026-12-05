import { SlashCommandBuilder } from "discord.js";
import type { SlashCommandDefinition } from "../../core/types.js";
import { requirePluginPermission } from "../../core/pluginCommand.js";
import { resultReply, slashResultOptions } from "../../core/responses.js";
import { getLogger } from "../../core/logger.js";
import { MINIGAMES, enabledGames, isGameMode, rememberLaunch, type MinigameId } from "./games.js";

const log = getLogger("minigames");

export const minigamesCommand: SlashCommandDefinition = {
  plugin: "minigames",
  data: (() => {
    const builder = new SlashCommandBuilder().setName("minigames").setDescription("Play a minigame right here in Discord");
    for (const game of MINIGAMES) {
      builder.addSubcommand((s) => {
        s.setName(game.id).setDescription(game.blurb);
        if (game.id === "altitude") {
          s.addStringOption((o) =>
            o
              .setName("mode")
              .setDescription("Today's solo climb, or a live party with everyone in the channel")
              .addChoices({ name: "Solo: today's climb", value: "solo" }, { name: "Party: play with the channel", value: "party" }),
          );
        }
        return s;
      });
    }
    return builder;
  })(),
  execute: async (ctx) => {
    const auth = await requirePluginPermission(ctx, "minigames", "can_play");
    if (!auth) return;
    const { interaction } = ctx;
    const game = interaction.options.getSubcommand(true) as MinigameId;
    const info = MINIGAMES.find((g) => g.id === game);

    if (!info || !enabledGames(auth.pluginConfig).includes(game)) {
      await interaction.reply(
        resultReply(
          ctx.t("minigames.gameOff.title", "Not available here"),
          ctx.t("minigames.gameOff.description", "**{game}** is turned off in this server.", { game: info?.name ?? game }),
          true,
          slashResultOptions(ctx, { tone: "error" }),
        ),
      );
      return;
    }

    const modeRaw = game === "altitude" ? interaction.options.getString("mode") : null;
    rememberLaunch(interaction.user.id, interaction.channelId, game, isGameMode(modeRaw) ? modeRaw : null);
    try {
      await interaction.launchActivity();
    } catch (error) {
      // Usually the app's Activity isn't set up in the Developer Portal yet, or Discord can't open
      // one in this kind of channel.
      log.warn(`launchActivity failed in ${interaction.guildId}: ${error instanceof Error ? error.message : error}`);
      if (interaction.replied || interaction.deferred) return;
      await interaction.reply(
        resultReply(
          ctx.t("minigames.launchFailed.title", "Couldn't open the game"),
          ctx.t("minigames.launchFailed.description", "Discord didn't open the Activity here. Try again in a text or voice channel, or from the App Launcher."),
          true,
          slashResultOptions(ctx, { tone: "error" }),
        ),
      );
    }
  },
};

export const minigamesCommands: SlashCommandDefinition[] = [minigamesCommand];
