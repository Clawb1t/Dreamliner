import type { GameModule } from "../lib";
import { wordlinerGame } from "./wordliner";
import { altitudeGame } from "./altitude";
import { formationGame } from "./formation";
import { geodailyGame } from "./geodaily";

/** Every game the Activity knows. Mirrors MINIGAMES in the bot (src/plugins/minigames/games.ts). */
export const GAMES: GameModule[] = [wordlinerGame, altitudeGame, formationGame, geodailyGame];

export const gameById = (id: string | null | undefined): GameModule | undefined => GAMES.find((g) => g.id === id);
