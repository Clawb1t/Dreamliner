/*
 * The minigames, and which one a member asked for. Discord launches the app's one Activity for every
 * game, with no way to pass along which, so a Play or Join button notes the choice here for a couple of
 * minutes and the Activity asks for it when it opens. Opened another way (the App Launcher), it
 * shows the games to pick from instead.
 */

export const MINIGAMES = [
  {
    id: "wordliner",
    name: "Wordliner",
    blurb: "The daily five-letter word. Six tries, the same word for everyone.",
    configKey: "wordliner_enabled",
  },
  {
    id: "altitude",
    name: "Altitude",
    blurb: "Name something nobody else would. Daily solo climb or a live party with the channel.",
    configKey: "altitude_enabled",
  },
  {
    id: "formation",
    name: "Formation",
    blurb: "Four in a row. Take on Dreamliner, or play someone in the channel live.",
    configKey: "formation_enabled",
  },
  {
    id: "geodaily",
    name: "Geodaily",
    blurb: "Name the country from its outline, flag, capital and more. Five a day, or keep going in endless mode.",
    configKey: "geodaily_enabled",
  },
] as const;

/**
 * The ways to play a game: solo (the daily set, or against Dreamliner in Formation), infinite (an
 * endless run) or party (live with the channel). Not every game has every mode.
 */
export type GameMode = "solo" | "party" | "infinite";
export const isGameMode = (value: unknown): value is GameMode => value === "solo" || value === "party" || value === "infinite";

/** The games with a live channel mode, which can post an invite with a Join button. */
export const PARTY_GAMES = ["altitude", "formation"] as const;
export type PartyGameId = (typeof PARTY_GAMES)[number];
export const isPartyGame = (value: unknown): value is PartyGameId => PARTY_GAMES.includes(value as PartyGameId);

export type LaunchIntent = { game: MinigameId; mode: GameMode | null };

export type MinigameId = (typeof MINIGAMES)[number]["id"];

export function isMinigameId(value: unknown): value is MinigameId {
  return MINIGAMES.some((g) => g.id === value);
}

/** The games a server has turned on (all of them when the setting is missing). */
export function enabledGames(pluginConfig: Record<string, unknown> | null | undefined): MinigameId[] {
  return MINIGAMES.filter((g) => pluginConfig?.[g.configKey] !== false).map((g) => g.id);
}

const INTENT_TTL_MS = 3 * 60_000;
const intents = new Map<string, LaunchIntent & { until: number }>();

function key(userId: string, channelId: string): string {
  return `${userId}:${channelId}`;
}

export function rememberLaunch(userId: string, channelId: string, game: MinigameId, mode: GameMode | null = null): void {
  const now = Date.now();
  if (intents.size > 5000) for (const [k, v] of intents) if (v.until <= now) intents.delete(k);
  intents.set(key(userId, channelId), { game, mode, until: now + INTENT_TTL_MS });
}

/** The game this member asked for in this channel, if it was in the last few minutes. Used once. */
export function takeLaunch(userId: string, channelId: string): LaunchIntent | null {
  const k = key(userId, channelId);
  const hit = intents.get(k);
  intents.delete(k);
  return hit && hit.until > Date.now() ? { game: hit.game, mode: hit.mode } : null;
}
