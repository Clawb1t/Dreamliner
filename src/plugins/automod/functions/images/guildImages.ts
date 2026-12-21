import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../../../../db/client.js";
import { guildImageHashes } from "../../../../db/schema.js";
import { hammingDistance, isValidPhash } from "../imageHash.js";

/**
 * A server's own image lists: pictures its staff blocked, and pictures they marked as fine after a
 * wrong flag. Only fingerprints are kept, never the images.
 */

export type GuildImageKind = "block" | "allow";
export type GuildImage = { id: string; phash: string; kind: GuildImageKind; label: string; addedBy: string; createdAt: number };

export const MAX_GUILD_IMAGES = 200;
export const MAX_LABEL = 80;
/** An allowed image has to be the same picture (resized or recompressed copies included), not just a similar one. */
const ALLOW_DISTANCE = 4;

export class GuildImageError extends Error {}

const cache = new Map<string, GuildImage[]>();

export function listGuildImages(guildId: string): GuildImage[] {
  let rows = cache.get(guildId);
  if (!rows) {
    rows = getDb()
      .select()
      .from(guildImageHashes)
      .where(eq(guildImageHashes.guildId, guildId))
      .orderBy(desc(guildImageHashes.createdAt))
      .all()
      .map((row) => ({
        id: row.id,
        phash: row.phash,
        kind: row.kind as GuildImageKind,
        label: row.label,
        addedBy: row.addedBy,
        createdAt: row.createdAt.getTime(),
      }));
    if (cache.size >= 2000) cache.clear();
    cache.set(guildId, rows);
  }
  return rows;
}

/** After an erase or restore writes the table directly. */
export function forgetGuildImages(guildId: string): void {
  cache.delete(guildId);
}

export function closestGuildImage(guildId: string, phash: string, kind: GuildImageKind): { image: GuildImage; distance: number } | null {
  let best: { image: GuildImage; distance: number } | null = null;
  for (const image of listGuildImages(guildId)) {
    if (image.kind !== kind) continue;
    const distance = hammingDistance(phash, image.phash);
    if (!best || distance < best.distance) best = { image, distance };
  }
  return best;
}

/** Whether staff have said this exact picture is fine. */
export function isAllowedImage(guildId: string, phash: string | null): boolean {
  if (!phash) return false;
  const closest = closestGuildImage(guildId, phash, "allow");
  return closest !== null && closest.distance <= ALLOW_DISTANCE;
}

/** Adds a picture to a list. Already on the other list: it moves, since the newest decision wins. */
export function addGuildImage(guildId: string, input: { phash: string | null; kind: GuildImageKind; label: string; addedBy: string }): GuildImage {
  const phash = input.phash?.toLowerCase();
  if (!phash || !isValidPhash(phash)) throw new GuildImageError("That picture is too plain to recognise reliably. Use one with more detail.");
  const existing = listGuildImages(guildId);
  const same = existing.find((image) => image.phash === phash);
  if (same?.kind === input.kind) throw new GuildImageError("That image is already on the list.");
  if (!same && existing.length >= MAX_GUILD_IMAGES) throw new GuildImageError(`A server can keep up to ${MAX_GUILD_IMAGES} images. Remove one first.`);
  if (same) getDb().delete(guildImageHashes).where(and(eq(guildImageHashes.guildId, guildId), eq(guildImageHashes.id, same.id))).run();
  const row = {
    id: randomUUID(),
    guildId,
    phash,
    kind: input.kind,
    label: input.label.trim().slice(0, MAX_LABEL),
    addedBy: input.addedBy,
    createdAt: new Date(),
  };
  getDb().insert(guildImageHashes).values(row).run();
  cache.delete(guildId);
  return { id: row.id, phash, kind: row.kind, label: row.label, addedBy: row.addedBy, createdAt: row.createdAt.getTime() };
}

export function removeGuildImage(guildId: string, id: string): boolean {
  const result = getDb().delete(guildImageHashes).where(and(eq(guildImageHashes.guildId, guildId), eq(guildImageHashes.id, id))).run();
  cache.delete(guildId);
  return result.changes > 0;
}
