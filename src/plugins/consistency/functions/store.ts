import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { appeals, consistencyReviews, modCases } from "../../../db/schema.js";
import type { CaseRow, Review, Verdict } from "./engine.js";

/** The newest cases compared for one server. Enough for years on most, and quick on the busiest. */
const CASES_MAX = 20_000;

/** `botId`: cases in its name are ones Dreamliner decided by itself. */
export function loadCases(guildId: string, since: number, botId: string): CaseRow[] {
  const db = getDb();
  const overturned = new Set(
    db.select({ caseId: appeals.caseId }).from(appeals).where(and(eq(appeals.guildId, guildId), eq(appeals.reversed, true))).all().map((row) => row.caseId),
  );
  return db
    .select({ id: modCases.id, userId: modCases.userId, modId: modCases.modId, type: modCases.type, reason: modCases.reason, createdAt: modCases.createdAt, expiresAt: modCases.expiresAt, batchId: modCases.batchId })
    .from(modCases)
    .where(and(eq(modCases.guildId, guildId), gte(modCases.createdAt, new Date(since)), inArray(modCases.type, ["warn", "mute", "tempmute", "kick", "softban", "tempban", "ban"])))
    .orderBy(sql`${modCases.id} DESC`)
    .limit(CASES_MAX)
    .all()
    .map(({ createdAt, expiresAt, ...row }) => ({ ...row, at: createdAt.getTime(), expiresAt: expiresAt?.getTime() ?? null, automatic: row.modId === botId, overturned: overturned.has(row.id) }));
}

export type StoredReview = Review & { note: string | null; reviewedBy: string; reviewedAt: Date };

export function loadReviews(guildId: string): Map<number, StoredReview> {
  const rows = getDb().select().from(consistencyReviews).where(eq(consistencyReviews.guildId, guildId)).all();
  return new Map(rows.map(({ guildId: _guild, ...row }) => [row.caseId, { ...row, verdict: row.verdict as Verdict | null }]));
}

/** Saves what staff said about a case. With nothing left to say, the row goes. */
export function saveReview(guildId: string, review: Omit<StoredReview, "reviewedAt">): void {
  const db = getDb();
  if (!review.offence && !review.verdict && !review.note) {
    db.delete(consistencyReviews).where(and(eq(consistencyReviews.guildId, guildId), eq(consistencyReviews.caseId, review.caseId))).run();
    return;
  }
  const values = { ...review, guildId, reviewedAt: new Date() };
  db.insert(consistencyReviews).values(values).onConflictDoUpdate({ target: consistencyReviews.caseId, set: values }).run();
}
