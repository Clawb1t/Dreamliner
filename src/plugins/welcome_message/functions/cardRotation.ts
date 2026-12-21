/**
 * Image cards with more than one background: which image the next card gets.
 *
 * "cycle" goes through the images in order. "shuffle" deals them like a deck, so every image shows
 * once before any comes round again and the same one never shows twice in a row. Each message
 * (join, leave, DM, ...) keeps its own place, saved so a restart doesn't start over from the first.
 */
import { and, eq } from "drizzle-orm";
import type { WelcomeCardConfig } from "../../../config/schemas/welcome.js";
import { getLogger } from "../../../core/logger.js";
import { getDb } from "../../../db/client.js";
import { welcomeCardRotation } from "../../../db/schema.js";

const log = getLogger("welcome-card-rotation");

export type RotationMode = WelcomeCardConfig["background_rotation"];
export type RotationState = { last: number; remaining: number[] };

/** A card's background images in order, blanks left out. */
export function cardImages(card: Pick<WelcomeCardConfig, "background_url" | "background_extra_urls">): string[] {
  return [card.background_url, ...card.background_extra_urls].map((url) => url.trim()).filter(Boolean);
}

/** The next image out of `count`, and the state to keep for the one after. */
export function nextInRotation(
  count: number,
  mode: RotationMode,
  state: RotationState | null,
  random: () => number = Math.random,
): RotationState {
  if (count <= 1) return { last: 0, remaining: [] };
  if (mode === "cycle") return { last: state ? (state.last + 1) % count : 0, remaining: [] };

  // Images removed since the last card drop out of the deck.
  let deck = (state?.remaining ?? []).filter((i) => i >= 0 && i < count);
  if (deck.length === 0) deck = Array.from({ length: count }, (_, i) => i);
  const fresh = deck.filter((i) => i !== state?.last);
  const choices = fresh.length ? fresh : deck;
  const last = choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]!;
  return { last, remaining: deck.filter((i) => i !== last) };
}

function parseRemaining(raw: string): number[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((i): i is number => Number.isInteger(i)) : [];
  } catch {
    return [];
  }
}

/** Picks the image for a card about to be sent, and moves that message's rotation on. */
export function takeNextImage(guildId: string, slot: string, count: number, mode: RotationMode): number {
  if (count <= 1) return 0;
  try {
    const db = getDb();
    const row = db
      .select()
      .from(welcomeCardRotation)
      .where(and(eq(welcomeCardRotation.guildId, guildId), eq(welcomeCardRotation.slot, slot)))
      .get();
    const next = nextInRotation(count, mode, row ? { last: row.last, remaining: parseRemaining(row.remaining) } : null);
    const values = { last: next.last, remaining: JSON.stringify(next.remaining) };
    db.insert(welcomeCardRotation)
      .values({ guildId, slot, ...values })
      .onConflictDoUpdate({ target: [welcomeCardRotation.guildId, welcomeCardRotation.slot], set: values })
      .run();
    return next.last;
  } catch (error) {
    // A welcome still goes out if its place can't be read or saved.
    log.warn(`Could not move the image rotation on in ${guildId}: ${error instanceof Error ? error.message : error}`);
    return Math.floor(Math.random() * count);
  }
}
