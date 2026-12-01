/**
 * Clips v2 social data: reactions, views, favourites and collections. Plain DB helpers with no
 * access checks of their own; webClips.ts checks that the viewer can see a clip before calling
 * anything here that touches it.
 */

import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import {
  voiceClipCollectionItems,
  voiceClipCollections,
  voiceClipFavourites,
  voiceClipReactions,
  voiceClips,
  voiceClipViews,
} from "../../../db/schema.js";

export const CLIP_REACTION_EMOJI = ["👍", "😂", "🔥", "😮", "❤️", "💀"] as const;
export type ClipReactionEmoji = (typeof CLIP_REACTION_EMOJI)[number];

export const VIEW_DEDUPE_MS = 12 * 60 * 60 * 1000;
export const MAX_COLLECTIONS_PER_USER = 50;
export const MAX_ITEMS_PER_COLLECTION = 500;
export const COLLECTION_NAME_MAX = 60;

/** The emoji as stored, or null if it isn't one of the fixed set (a bare heart counts as ❤️). */
export function normaliseReactionEmoji(raw: unknown): ClipReactionEmoji | null {
  if (typeof raw !== "string") return null;
  const value = raw === "❤" ? "❤️" : raw;
  return (CLIP_REACTION_EMOJI as readonly string[]).includes(value) ? (value as ClipReactionEmoji) : null;
}

export function reactionCountsFor(clipIds: string[]): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>();
  if (clipIds.length === 0) return out;
  const rows = getDb()
    .select({ clipId: voiceClipReactions.clipId, emoji: voiceClipReactions.emoji, count: sql<number>`count(*)` })
    .from(voiceClipReactions)
    .where(inArray(voiceClipReactions.clipId, clipIds))
    .groupBy(voiceClipReactions.clipId, voiceClipReactions.emoji)
    .all();
  for (const row of rows) {
    const counts = out.get(row.clipId) ?? {};
    counts[row.emoji] = Number(row.count);
    out.set(row.clipId, counts);
  }
  return out;
}

export function myReactionsFor(clipId: string, userId: string): string[] {
  const rows = getDb()
    .select({ emoji: voiceClipReactions.emoji })
    .from(voiceClipReactions)
    .where(and(eq(voiceClipReactions.clipId, clipId), eq(voiceClipReactions.userId, userId)))
    .all();
  const mine = new Set(rows.map((r) => r.emoji));
  return CLIP_REACTION_EMOJI.filter((e) => mine.has(e));
}

/** Adds the reaction if the user hasn't made it, removes it if they have. */
export function toggleClipReaction(
  clipId: string,
  userId: string,
  emoji: ClipReactionEmoji,
): { reactionCounts: Record<string, number>; myReactions: string[] } {
  const db = getDb();
  const where = and(eq(voiceClipReactions.clipId, clipId), eq(voiceClipReactions.userId, userId), eq(voiceClipReactions.emoji, emoji));
  const existing = db.select({ emoji: voiceClipReactions.emoji }).from(voiceClipReactions).where(where).limit(1).all();
  if (existing.length > 0) db.delete(voiceClipReactions).where(where).run();
  else db.insert(voiceClipReactions).values({ clipId, userId, emoji, createdAt: new Date() }).onConflictDoNothing().run();
  return { reactionCounts: reactionCountsFor([clipId]).get(clipId) ?? {}, myReactions: myReactionsFor(clipId, userId) };
}

/** What's stored for a viewer: a hash, so raw user ids and visitor hashes never sit in the table. */
export function hashViewerKey(raw: string): string {
  return createHash("sha256").update(`clip-view:${raw}`).digest("hex").slice(0, 32);
}

/** Counts a view unless this viewer already viewed the clip in the last 12 hours. */
export function recordClipView(clipId: string, viewerKey: string, now = Date.now()): { counted: boolean; viewCount: number } {
  const db = getDb();
  const key = hashViewerKey(viewerKey);
  const since = new Date(now - VIEW_DEDUPE_MS);
  const recent = db
    .select({ clipId: voiceClipViews.clipId })
    .from(voiceClipViews)
    .where(and(eq(voiceClipViews.clipId, clipId), eq(voiceClipViews.viewerKey, key), gt(voiceClipViews.viewedAt, since)))
    .limit(1)
    .all();
  let counted = false;
  if (recent.length === 0) {
    db.insert(voiceClipViews).values({ clipId, viewerKey: key, viewedAt: new Date(now) }).run();
    db.update(voiceClips).set({ viewCount: sql`${voiceClips.viewCount} + 1` }).where(eq(voiceClips.id, clipId)).run();
    counted = true;
  }
  const row = db.select({ viewCount: voiceClips.viewCount }).from(voiceClips).where(eq(voiceClips.id, clipId)).limit(1).all()[0];
  return { counted, viewCount: row?.viewCount ?? 0 };
}

export function pruneOldViews(now = Date.now()): void {
  getDb().delete(voiceClipViews).where(lt(voiceClipViews.viewedAt, new Date(now - VIEW_DEDUPE_MS))).run();
}

export function setClipFavourite(userId: string, clipId: string, favourite: boolean): void {
  const db = getDb();
  if (favourite) db.insert(voiceClipFavourites).values({ userId, clipId, createdAt: new Date() }).onConflictDoNothing().run();
  else db.delete(voiceClipFavourites).where(and(eq(voiceClipFavourites.userId, userId), eq(voiceClipFavourites.clipId, clipId))).run();
}

export function favouritedSet(userId: string | null, clipIds: string[]): Set<string> {
  if (!userId || clipIds.length === 0) return new Set();
  const rows = getDb()
    .select({ clipId: voiceClipFavourites.clipId })
    .from(voiceClipFavourites)
    .where(and(eq(voiceClipFavourites.userId, userId), inArray(voiceClipFavourites.clipId, clipIds)))
    .all();
  return new Set(rows.map((r) => r.clipId));
}

/** The user's starred clip ids, most recently starred first (deleted clips left out). */
export function favouriteClipIds(userId: string, limit = 500): string[] {
  return getDb()
    .select({ clipId: voiceClipFavourites.clipId })
    .from(voiceClipFavourites)
    .innerJoin(voiceClips, eq(voiceClips.id, voiceClipFavourites.clipId))
    .where(and(eq(voiceClipFavourites.userId, userId), isNull(voiceClips.deletedAt)))
    .orderBy(desc(voiceClipFavourites.createdAt))
    .limit(limit)
    .all()
    .map((r) => r.clipId);
}

export type CollectionRow = typeof voiceClipCollections.$inferSelect;

export function cleanCollectionName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim();
  if (name.length < 1 || name.length > COLLECTION_NAME_MAX) return null;
  return name;
}

export function listCollections(userId: string): CollectionRow[] {
  return getDb().select().from(voiceClipCollections).where(eq(voiceClipCollections.userId, userId)).orderBy(desc(voiceClipCollections.updatedAt)).all();
}

export function getCollection(userId: string, collectionId: string): CollectionRow | null {
  return (
    getDb()
      .select()
      .from(voiceClipCollections)
      .where(and(eq(voiceClipCollections.id, collectionId), eq(voiceClipCollections.userId, userId)))
      .limit(1)
      .all()[0] ?? null
  );
}

export type CollectionResult = { ok: true; collection: CollectionRow } | { ok: false; status: number; error: string };

export function createCollection(userId: string, rawName: unknown): CollectionResult {
  const name = cleanCollectionName(rawName);
  if (!name) return { ok: false, status: 400, error: `A collection name needs 1 to ${COLLECTION_NAME_MAX} characters.` };
  const db = getDb();
  const count = db.select({ n: sql<number>`count(*)` }).from(voiceClipCollections).where(eq(voiceClipCollections.userId, userId)).all()[0]?.n ?? 0;
  if (Number(count) >= MAX_COLLECTIONS_PER_USER) {
    return { ok: false, status: 400, error: `You can have up to ${MAX_COLLECTIONS_PER_USER} collections.` };
  }
  const now = new Date();
  const collection = { id: randomUUID(), userId, name, createdAt: now, updatedAt: now };
  db.insert(voiceClipCollections).values(collection).run();
  return { ok: true, collection };
}

export function renameCollection(userId: string, collectionId: string, rawName: unknown): CollectionResult {
  const name = cleanCollectionName(rawName);
  if (!name) return { ok: false, status: 400, error: `A collection name needs 1 to ${COLLECTION_NAME_MAX} characters.` };
  const existing = getCollection(userId, collectionId);
  if (!existing) return { ok: false, status: 404, error: "Collection not found." };
  const updatedAt = new Date();
  getDb().update(voiceClipCollections).set({ name, updatedAt }).where(eq(voiceClipCollections.id, collectionId)).run();
  return { ok: true, collection: { ...existing, name, updatedAt } };
}

export function deleteCollection(userId: string, collectionId: string): boolean {
  if (!getCollection(userId, collectionId)) return false;
  const db = getDb();
  db.delete(voiceClipCollectionItems).where(eq(voiceClipCollectionItems.collectionId, collectionId)).run();
  db.delete(voiceClipCollections).where(eq(voiceClipCollections.id, collectionId)).run();
  return true;
}

/** Clip ids in a collection, most recently added first (deleted clips left out). */
export function collectionClipIds(collectionId: string, limit = MAX_ITEMS_PER_COLLECTION): string[] {
  return getDb()
    .select({ clipId: voiceClipCollectionItems.clipId })
    .from(voiceClipCollectionItems)
    .innerJoin(voiceClips, eq(voiceClips.id, voiceClipCollectionItems.clipId))
    .where(and(eq(voiceClipCollectionItems.collectionId, collectionId), isNull(voiceClips.deletedAt)))
    .orderBy(desc(voiceClipCollectionItems.addedAt))
    .limit(limit)
    .all()
    .map((r) => r.clipId);
}

export function setCollectionItem(
  userId: string,
  collectionId: string,
  clipId: string,
  add: boolean,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!getCollection(userId, collectionId)) return { ok: false, status: 404, error: "Collection not found." };
  const db = getDb();
  if (add) {
    const already = db
      .select({ clipId: voiceClipCollectionItems.clipId })
      .from(voiceClipCollectionItems)
      .where(and(eq(voiceClipCollectionItems.collectionId, collectionId), eq(voiceClipCollectionItems.clipId, clipId)))
      .limit(1)
      .all();
    if (already.length === 0) {
      const count = db.select({ n: sql<number>`count(*)` }).from(voiceClipCollectionItems).where(eq(voiceClipCollectionItems.collectionId, collectionId)).all()[0]?.n ?? 0;
      if (Number(count) >= MAX_ITEMS_PER_COLLECTION) {
        return { ok: false, status: 400, error: `A collection can hold up to ${MAX_ITEMS_PER_COLLECTION} clips.` };
      }
      db.insert(voiceClipCollectionItems).values({ collectionId, clipId, addedAt: new Date() }).onConflictDoNothing().run();
    }
  } else {
    db.delete(voiceClipCollectionItems).where(and(eq(voiceClipCollectionItems.collectionId, collectionId), eq(voiceClipCollectionItems.clipId, clipId))).run();
  }
  db.update(voiceClipCollections).set({ updatedAt: new Date() }).where(eq(voiceClipCollections.id, collectionId)).run();
  return { ok: true };
}

/** Everything social that points at a clip, for when the clip itself is deleted. */
export function deleteClipSocialRows(clipId: string): void {
  const db = getDb();
  db.delete(voiceClipFavourites).where(eq(voiceClipFavourites.clipId, clipId)).run();
  db.delete(voiceClipCollectionItems).where(eq(voiceClipCollectionItems.clipId, clipId)).run();
  db.delete(voiceClipReactions).where(eq(voiceClipReactions.clipId, clipId)).run();
  db.delete(voiceClipViews).where(eq(voiceClipViews.clipId, clipId)).run();
}
