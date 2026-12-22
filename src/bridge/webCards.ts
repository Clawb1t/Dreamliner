import { isCardImage, listCardImages, saveCardImage } from "../plugins/utility/functions/cards/images.js";
import {
  cardNameTaken,
  claimWeeklyCard,
  countCopies,
  createCard,
  getCard,
  isRarity,
  listCards,
  listCollection,
  nextClaimAt,
  updateCard,
  type Card,
  type CardInput,
} from "../plugins/utility/functions/cards/store.js";

/** Trading cards for the website: a person's own collection and weekly claim, the public list of
 *  cards, and the catalogue platform superusers manage. Trades happen in Discord only. */

type Result = { status: number; body: Record<string, unknown> };

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const fail = (status: number, error: string): Result => ({ status, body: { error } });

const cardView = (card: Card) => ({ id: card.id, name: card.name, rarity: card.rarity, imageKey: card.imageKey });

export function publicCards(limit = 100) {
  return listCards()
    .filter((card) => card.enabled)
    .slice(0, limit)
    .map(cardView);
}

export function userCards(userId: string) {
  return {
    cards: listCollection(userId).map((card) => ({ ...cardView(card), owned: card.owned })),
    nextClaimAt: nextClaimAt(userId)?.toISOString() ?? null,
  };
}

export function claimUserCard(userId: string): Result {
  const result = claimWeeklyCard(userId);
  if (result.ok) return { status: 200, body: { ok: true, card: { ...cardView(result.card), owned: result.owned }, nextClaimAt: result.nextAt.toISOString() } };
  return result.reason === "wait" ? fail(409, "You've already had this week's card.") : fail(409, "There are no cards to collect yet.");
}

// --- Superusers -----------------------------------------------------------------------------------

const adminView = (card: Card, copies: number) => ({ ...cardView(card), enabled: card.enabled, copies });

export function adminCards() {
  const copies = countCopies();
  return { cards: listCards().map((card) => adminView(card, copies.get(card.id) ?? 0)), images: listCardImages().sort() };
}

/** Checks only the fields that were sent, so the same rules cover a new card and an edit. */
function readCard(body: Record<string, unknown>, id?: number): Partial<CardInput> | string {
  const card: Partial<CardInput> = {};
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > 60) return "Give the card a name of up to 60 characters.";
    if (cardNameTaken(name, id)) return "There's already a card with that name.";
    card.name = name;
  }
  if (body.rarity !== undefined) {
    if (!isRarity(body.rarity)) return "Pick a rarity.";
    card.rarity = body.rarity;
  }
  if (body.imageKey !== undefined) {
    if (!isCardImage(body.imageKey)) return "Pick a picture for the card.";
    card.imageKey = body.imageKey;
  }
  if (body.enabled !== undefined) card.enabled = body.enabled === true;
  return card;
}

export function createAdminCard(body: Record<string, unknown>, actorId: string): Result {
  const card = readCard({ ...body, name: body.name ?? "", rarity: body.rarity ?? "", imageKey: body.imageKey ?? "" });
  if (typeof card === "string") return fail(400, card);
  return { status: 200, body: { ok: true, card: adminView(createCard({ enabled: true, ...card } as CardInput, actorId), 0) } };
}

export function updateAdminCard(id: number, body: Record<string, unknown>): Result {
  if (!getCard(id)) return fail(404, "Card not found.");
  const patch = readCard(body, id);
  if (typeof patch === "string") return fail(400, patch);
  return { status: 200, body: { ok: true, card: adminView(updateCard(id, patch)!, countCopies().get(id) ?? 0) } };
}

export async function uploadAdminCardImage(imageBase64: unknown): Promise<Result> {
  if (typeof imageBase64 !== "string") return fail(400, "Choose a picture to upload.");
  const image = Buffer.from(imageBase64.replace(/^data:image\/[\w.+-]+;base64,/, ""), "base64");
  if (!image.length) return fail(400, "Choose a picture to upload.");
  if (image.length > MAX_UPLOAD_BYTES) return fail(400, "The picture must be 4 MB or smaller.");
  try {
    return { status: 200, body: { ok: true, imageKey: await saveCardImage(image) } };
  } catch {
    return fail(400, "That file isn't a picture we can read. Use PNG, JPEG, WebP or GIF.");
  }
}
