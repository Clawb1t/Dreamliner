import { z } from "zod";
import { boolPerm } from "../schemaHelp.js";
import { zPluginSection } from "./pluginSection.js";

/**
 * Minigames: small games that open as a Discord Activity inside Discord itself (never on the
 * website). Each game can be turned off on its own. Game progress is stored per member in the DB.
 */
export const zMinigamesConfig = z.strictObject({
  wordliner_enabled: z
    .boolean()
    .default(true)
    .describe("Wordliner: the daily five-letter word, the same for everyone. Open it with /minigames wordliner."),
  share_results: z
    .boolean()
    .default(true)
    .describe("Members can share their finished result (coloured squares only, never the letters) to the channel the game is open in."),
  can_play: boolPerm("open and play minigames"),
});

export type MinigamesConfig = z.infer<typeof zMinigamesConfig>;

export const zMinigamesPluginSection = zPluginSection(zMinigamesConfig.shape, false);

export type MinigamesPluginSection = z.infer<typeof zMinigamesPluginSection>;
