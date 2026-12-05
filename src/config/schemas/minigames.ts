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
    .describe("Wordliner: the daily five-letter word, the same for everyone."),
  altitude_enabled: z
    .boolean()
    .default(true)
    .describe(
      "Altitude: name something nobody else would. Solo is five prompts a day, the same for everyone everywhere, with leaderboards; Party is a live game for everyone in the channel's Activity.",
    ),
  formation_enabled: z
    .boolean()
    .default(true)
    .describe("Formation: four in a row. Play Dreamliner on three difficulties, or a live two-player game in the channel's Activity."),
  geodaily_enabled: z
    .boolean()
    .default(true)
    .describe(
      "Geodaily: name the country from its outline, flag, capital, dialling code and more. Five prompts a day, the same for everyone everywhere, with leaderboards, plus an endless mode.",
    ),
  share_results: z
    .boolean()
    .default(true)
    .describe("Members can share finished results to the channel the game is open in (Wordliner squares, Altitude tiers and Geodaily squares only, never the answers), and Altitude parties and Formation games post who won."),
  party_invites: z
    .boolean()
    .default(true)
    .describe("Members can post an invite to the channel from an Altitude party or Formation lobby, with a Join button that opens the game for whoever clicks it."),
  can_play: boolPerm("open and play minigames"),
});

export type MinigamesConfig = z.infer<typeof zMinigamesConfig>;

export const zMinigamesPluginSection = zPluginSection(zMinigamesConfig.shape, false);

export type MinigamesPluginSection = z.infer<typeof zMinigamesPluginSection>;
