import { and, asc, count, eq, gt, lte, or, sql } from "drizzle-orm";
import { getDb } from "../../../../db/client.js";
import { tradingCardClaims, tradingCardCopies, tradingCards, tradingCardTrades } from "../../../../db/schema.js";

/**
 * Trading cards: a bot-wide set of cards, each a picture, a name and a rarity. Everyone can claim one
 * random card a week and swap cards one for one. There's nothing else to them: no currency, no levels,
 * no variants. Cards are added on the website by platform superusers (bridge/webCards.ts).
 */

export const RARITIES = ["common", "uncommon", "rare", "epic", "legendary", "mythic"] as const;
export type Rarity = (typeof RARITIES)[number];

/** `weight` is how often the weekly card has this rarity, relative to the others. */
export const RARITY_META: Record<Rarity, { label: string; color: number; weight: number }> = {
  common: { label: "Common", color: 0x9aa4b2, weight: 30 },
  uncommon: { label: "Uncommon", color: 0x3ba55d, weight: 25 },
  rare: { label: "Rare", color: 0x3b82f6, weight: 20 },
  epic: { label: "Epic", color: 0x9b59b6, weight: 14 },
  legendary: { label: "Legendary", color: 0xf1c40f, weight: 8 },
  mythic: { label: "Mythic", color: 0xe5484d, weight: 3 },
};

export const CLAIM_EVERY_MS = 7 * 86_400_000;
export const TRADE_EXPIRES_MS = 24 * 3_600_000;
/** Open offers one person can have waiting at a time. */
export const MAX_OPEN_TRADES = 5;

export type Card = Omit<typeof tradingCards.$inferSelect, "rarity"> & { rarity: Rarity };
export type OwnedCard = Card & { owned: number };
export type Trade = typeof tradingCardTrades.$inferSelect;

export function isRarity(value: unknown): value is Rarity {
  return typeof value === "string" && (RARITIES as readonly string[]).includes(value);
}

function toCard(row: typeof tradingCards.$inferSelect): Card {
  return { ...row, rarity: isRarity(row.rarity) ? row.rarity : "common" };
}

/** Rarest first, then by name. */
function byRarity(a: Card, b: Card): number {
  return RARITIES.indexOf(b.rarity) - RARITIES.indexOf(a.rarity) || a.name.localeCompare(b.name);
}

export function listCards(): Card[] {
  return getDb().select().from(tradingCards).all().map(toCard).sort(byRarity);
}

export function getCard(id: number): Card | null {
  const row = getDb().select().from(tradingCards).where(eq(tradingCards.id, id)).get();
  return row ? toCard(row) : null;
}

/** Card id to how many copies there are, for one person or (without a user) for everyone. */
export function countCopies(userId?: string): Map<number, number> {
  const rows = getDb()
    .select({ cardId: tradingCardCopies.cardId, total: count() })
    .from(tradingCardCopies)
    .where(userId ? eq(tradingCardCopies.userId, userId) : undefined)
    .groupBy(tradingCardCopies.cardId)
    .all();
  return new Map(rows.map((row) => [row.cardId, row.total]));
}

/** Every card that can be claimed, plus retired ones this person has, with how many they own. */
export function listCollection(userId: string): OwnedCard[] {
  const owned = countCopies(userId);
  return listCards()
    .map((card) => ({ ...card, owned: owned.get(card.id) ?? 0 }))
    .filter((card) => card.enabled || card.owned > 0);
}

// --- The weekly card -----------------------------------------------------------------------------

/** When this person can next claim, or null if they can right now. */
export function nextClaimAt(userId: string, now = new Date()): Date | null {
  const row = getDb().select().from(tradingCardClaims).where(eq(tradingCardClaims.userId, userId)).get();
  if (!row) return null;
  const next = new Date(row.claimedAt.getTime() + CLAIM_EVERY_MS);
  return next > now ? next : null;
}

/** Picks a rarity by weight (only ones that have a card), then any card of that rarity. */
export function pickCard(cards: Card[], random: () => number = Math.random): Card | null {
  const rarities = RARITIES.filter((rarity) => cards.some((card) => card.rarity === rarity));
  let roll = random() * rarities.reduce((sum, rarity) => sum + RARITY_META[rarity].weight, 0);
  const rarity = rarities.find((value) => (roll -= RARITY_META[value].weight) < 0) ?? rarities.at(-1);
  const pool = cards.filter((card) => card.rarity === rarity);
  return pool[Math.floor(random() * pool.length)] ?? null;
}

export type ClaimResult = { ok: true; card: Card; owned: number; nextAt: Date } | { ok: false; reason: "wait"; nextAt: Date } | { ok: false; reason: "no_cards" };

export function claimWeeklyCard(userId: string, now = new Date(), random?: () => number): ClaimResult {
  return getDb().transaction((tx): ClaimResult => {
    const waitUntil = nextClaimAt(userId, now);
    if (waitUntil) return { ok: false, reason: "wait", nextAt: waitUntil };
    const card = pickCard(listCards().filter((entry) => entry.enabled), random);
    if (!card) return { ok: false, reason: "no_cards" };
    tx.insert(tradingCardCopies).values({ userId, cardId: card.id, obtainedAt: now }).run();
    tx.insert(tradingCardClaims)
      .values({ userId, claimedAt: now })
      .onConflictDoUpdate({ target: tradingCardClaims.userId, set: { claimedAt: now } })
      .run();
    return { ok: true, card, owned: countCopies(userId).get(card.id) ?? 1, nextAt: new Date(now.getTime() + CLAIM_EVERY_MS) };
  });
}

// --- Trades --------------------------------------------------------------------------------------
// One card for one card. A row only exists while the offer is open: accepting, declining or
// cancelling removes it, and expired ones are cleared the next time anyone makes an offer.

export type CreateTradeResult = { ok: true; trade: Trade } | { ok: false; reason: "same_card" | "not_yours" | "not_theirs" | "too_many" };

export function createTrade(input: { fromUserId: string; toUserId: string; giveCardId: number; wantCardId: number }, now = new Date()): CreateTradeResult {
  return getDb().transaction((tx): CreateTradeResult => {
    if (input.giveCardId === input.wantCardId) return { ok: false, reason: "same_card" };
    if (!countCopies(input.fromUserId).has(input.giveCardId)) return { ok: false, reason: "not_yours" };
    if (!countCopies(input.toUserId).has(input.wantCardId)) return { ok: false, reason: "not_theirs" };
    tx.delete(tradingCardTrades).where(lte(tradingCardTrades.expiresAt, now)).run();
    const open = tx.select({ total: count() }).from(tradingCardTrades).where(eq(tradingCardTrades.fromUserId, input.fromUserId)).get();
    if ((open?.total ?? 0) >= MAX_OPEN_TRADES) return { ok: false, reason: "too_many" };
    const trade = tx.insert(tradingCardTrades).values({ ...input, expiresAt: new Date(now.getTime() + TRADE_EXPIRES_MS) }).returning().get();
    return { ok: true, trade };
  });
}

export function getOpenTrade(id: number, now = new Date()): Trade | null {
  return (
    getDb()
      .select()
      .from(tradingCardTrades)
      .where(and(eq(tradingCardTrades.id, id), gt(tradingCardTrades.expiresAt, now)))
      .get() ?? null
  );
}

export function closeTrade(id: number): void {
  getDb().delete(tradingCardTrades).where(eq(tradingCardTrades.id, id)).run();
}

/** Swaps the two cards and closes the offer. False when either side no longer has their card. */
export function completeTrade(trade: Trade, now = new Date()): boolean {
  return getDb().transaction((tx) => {
    // Closing it first also makes sure the same offer can never be accepted twice.
    if (tx.delete(tradingCardTrades).where(eq(tradingCardTrades.id, trade.id)).run().changes === 0) return false;
    const copyOf = (userId: string, cardId: number) =>
      tx
        .select({ id: tradingCardCopies.id })
        .from(tradingCardCopies)
        .where(and(eq(tradingCardCopies.userId, userId), eq(tradingCardCopies.cardId, cardId)))
        .orderBy(asc(tradingCardCopies.id))
        .get();
    const give = copyOf(trade.fromUserId, trade.giveCardId);
    const want = copyOf(trade.toUserId, trade.wantCardId);
    if (!give || !want) return false;
    tx.update(tradingCardCopies).set({ userId: trade.toUserId, obtainedAt: now }).where(eq(tradingCardCopies.id, give.id)).run();
    tx.update(tradingCardCopies).set({ userId: trade.fromUserId, obtainedAt: now }).where(eq(tradingCardCopies.id, want.id)).run();
    return true;
  });
}

// --- The catalogue (superusers, on the website) ---------------------------------------------------

export type CardInput = { name: string; rarity: Rarity; imageKey: string; enabled: boolean };

export function createCard(input: CardInput, createdBy: string): Card {
  const now = new Date();
  return toCard(getDb().insert(tradingCards).values({ ...input, createdBy, createdAt: now, updatedAt: now }).returning().get());
}

export function updateCard(id: number, patch: Partial<CardInput>): Card | null {
  const row = getDb().update(tradingCards).set({ ...patch, updatedAt: new Date() }).where(eq(tradingCards.id, id)).returning().get();
  return row ? toCard(row) : null;
}

export function cardNameTaken(name: string, exceptId?: number): boolean {
  const row = getDb().select({ id: tradingCards.id }).from(tradingCards).where(sql`lower(${tradingCards.name}) = ${name.toLowerCase()}`).get();
  return Boolean(row && row.id !== exceptId);
}

// --- Personal data --------------------------------------------------------------------------------

const involves = (userId: string) => or(eq(tradingCardTrades.fromUserId, userId), eq(tradingCardTrades.toUserId, userId));

export function exportUserCards(userId: string) {
  const db = getDb();
  return {
    cards: db
      .select({ name: tradingCards.name, rarity: tradingCards.rarity, obtainedAt: tradingCardCopies.obtainedAt })
      .from(tradingCardCopies)
      .innerJoin(tradingCards, eq(tradingCards.id, tradingCardCopies.cardId))
      .where(eq(tradingCardCopies.userId, userId))
      .all(),
    lastClaim: db.select().from(tradingCardClaims).where(eq(tradingCardClaims.userId, userId)).get()?.claimedAt ?? null,
    openTrades: db.select().from(tradingCardTrades).where(involves(userId)).all(),
  };
}

export function deleteUserCards(userId: string): number {
  return getDb().transaction(
    (tx) =>
      tx.delete(tradingCardTrades).where(involves(userId)).run().changes +
      tx.delete(tradingCardCopies).where(eq(tradingCardCopies.userId, userId)).run().changes +
      tx.delete(tradingCardClaims).where(eq(tradingCardClaims.userId, userId)).run().changes,
  );
}
