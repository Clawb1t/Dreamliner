import { eq, lte } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { pendingAccountErasures } from "../../db/schema.js";
import { getLogger } from "../logger.js";

const log = getLogger("erasure");

/**
 * "Erase my data" with a recovery window. Erasing schedules it ERASURE_GRACE_DAYS ahead; signing
 * back in on the website before then cancels it and everything is as it was. Once the window
 * passes, the hourly sweep runs the real erasure (bridge/userProfiles.ts deleteUserPersonalData).
 * 14 days keeps the whole thing well inside GDPR's one month, even if a sweep is late.
 *
 * While an erasure is pending the account is hidden from everyone else, like Ghost Mode with no
 * allow list: core/privacy/ghostMode.ts asks isErasurePending.
 */
export const ERASURE_GRACE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export type PendingErasure = { userId: string; requestedAt: number; purgeAfter: number };

// The pending set is tiny and read on every privacy check, so it's held in memory.
let pendingCache: Map<string, PendingErasure> | null = null;

function pending(): Map<string, PendingErasure> {
  if (!pendingCache) {
    pendingCache = new Map(
      getDb()
        .select()
        .from(pendingAccountErasures)
        .all()
        .map((row) => [row.userId, row] as const),
    );
  }
  return pendingCache;
}

/** Tests: forget the in-memory copy. */
export function resetErasureCacheForTests(): void {
  pendingCache = null;
}

export function getPendingErasure(userId: string): PendingErasure | null {
  return pending().get(userId) ?? null;
}

export function isErasurePending(userId: string): boolean {
  return pending().has(userId);
}

export function listPendingErasureIds(): Set<string> {
  return new Set(pending().keys());
}

/** Schedules the erasure (keeps the original date if one is already pending). */
export function scheduleAccountErasure(userId: string, now = Date.now()): PendingErasure {
  const existing = getPendingErasure(userId);
  if (existing) return existing;
  const row: PendingErasure = { userId, requestedAt: now, purgeAfter: now + ERASURE_GRACE_DAYS * DAY_MS };
  getDb().insert(pendingAccountErasures).values(row).onConflictDoNothing().run();
  pending().set(userId, row);
  return row;
}

/** Cancels a pending erasure (signing back in). Returns whether there was one. */
export function cancelAccountErasure(userId: string): boolean {
  const had = isErasurePending(userId);
  getDb().delete(pendingAccountErasures).where(eq(pendingAccountErasures.userId, userId)).run();
  pending().delete(userId);
  return had;
}

/** Erases every account whose window has passed. Returns the user ids erased. */
export async function runDueErasures(now = Date.now()): Promise<string[]> {
  const due = getDb().select().from(pendingAccountErasures).where(lte(pendingAccountErasures.purgeAfter, now)).all();
  if (!due.length) return [];
  const { deleteUserPersonalData } = await import("../../bridge/userProfiles.js");
  const erased: string[] = [];
  for (const row of due) {
    try {
      await deleteUserPersonalData(row.userId);
      cancelAccountErasure(row.userId);
      erased.push(row.userId);
    } catch (error) {
      log.error(`[erasure] Couldn't erase ${row.userId}; will retry next sweep.`, error);
    }
  }
  if (erased.length) log.info(`[erasure] Erased ${erased.length} account(s) after the grace period.`);
  return erased;
}
