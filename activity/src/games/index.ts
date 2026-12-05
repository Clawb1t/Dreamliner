import type { GameModule } from "../lib";
import { wordlinerGame } from "./wordliner";
import { altitudeGame } from "./altitude";

/** Every game the Activity knows. Mirrors MINIGAMES in the bot (src/plugins/minigames/games.ts). */
export const GAMES: GameModule[] = [wordlinerGame, altitudeGame];

export const gameById = (id: string | null | undefined): GameModule | undefined => GAMES.find((g) => g.id === id);
