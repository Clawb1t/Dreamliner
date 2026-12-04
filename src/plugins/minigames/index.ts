import { definePlugin } from "../../core/plugin.js";
import { zMinigamesConfig } from "../../config/schemas/minigames.js";
import { minigamesCommands } from "./commands.js";

/** Minigames: games that open as a Discord Activity (served by src/activity/, never the website). */
export const minigamesPlugin = definePlugin({
  name: "minigames",
  configSchema: zMinigamesConfig,
  slashCommands: minigamesCommands,
});
