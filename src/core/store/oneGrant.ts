import { eq } from "drizzle-orm";
import type { getDb } from "../../db/client.js";
import { guildOneSubscriptions } from "../../db/schema.js";

export type OneGrantTx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

const DAY_MS = 86_400_000;

export type ExtendOneGrantResult =
  | { ok: true; expiresAt: Date | null }
  /** The server already has One for good through the grant row: nothing was changed. */
  | { ok: false; reason: "forever" };

/**
 * Adds days of Dreamliner One to a server's grant row, inside the caller's transaction. Shared by
 * store-credit purchases and gift links so both stack the same way:
 * - days stack on top of an active grant; an expired or revoked grant starts fresh from now;
 * - extending a live grant keeps who granted it and its note (unless it becomes forever);
 * - `days: null` makes the grant forever;
 * - a grant that is already forever is left alone (`reason: "forever"`).
 */
export function extendOneGrant(
  tx: OneGrantTx,
  input: { guildId: string; days: number | null; actorId: string; note: string; now: Date },
): ExtendOneGrantResult {
  const { guildId, days, actorId, note, now } = input;
  const row = tx.select().from(guildOneSubscriptions).where(eq(guildOneSubscriptions.guildId, guildId)).get();
  const active = row && !row.revokedAt && (row.expiresAt === null || row.expiresAt.getTime() > now.getTime());
  if (active && row.expiresAt === null) return { ok: false, reason: "forever" };

  const base = active && row.expiresAt ? row.expiresAt.getTime() : now.getTime();
  const expiresAt = days === null ? null : new Date(base + days * DAY_MS);

  if (!row) {
    tx.insert(guildOneSubscriptions)
      .values({
        guildId,
        expiresAt,
        note,
        grantedBy: actorId,
        grantedAt: now,
        updatedBy: actorId,
        updatedAt: now,
        revokedAt: null,
      })
      .run();
  } else if (active) {
    tx.update(guildOneSubscriptions)
      .set({ expiresAt, updatedBy: actorId, updatedAt: now, ...(expiresAt === null ? { note } : {}) })
      .where(eq(guildOneSubscriptions.guildId, guildId))
      .run();
  } else {
    tx.update(guildOneSubscriptions)
      .set({
        expiresAt,
        note,
        grantedBy: actorId,
        grantedAt: now,
        updatedBy: actorId,
        updatedAt: now,
        revokedAt: null,
      })
      .where(eq(guildOneSubscriptions.guildId, guildId))
      .run();
  }
  return { ok: true, expiresAt };
}
