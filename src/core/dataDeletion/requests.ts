import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { dataDeletionRequests } from "../../db/schema.js";

/**
 * Data deletion requests and the deletion audit trail (table data_deletion_requests).
 *
 * - Server owners and managers ask for a server's data to be deleted from the website's request
 *   portal (kind "guild", status "pending"). A superuser checks it (owner and ID shown side by
 *   side) and either deletes the data (status "completed") or declines it.
 * - A superuser can also delete a server's or a user's data directly. That's logged here as an
 *   already completed row with the superuser as requester, so every deletion leaves a trace.
 * Only ids, names and counts are kept, never any deleted content.
 */

export type DeletionKind = "guild" | "user";
export type DeletionStatus = "pending" | "completed" | "declined" | "withdrawn";
export type DeletionRequest = typeof dataDeletionRequests.$inferSelect;

/** Open requests one person may have at once. */
export const MAX_OPEN_REQUESTS_PER_USER = 3;
const REASON_MAX = 1000;
const NOTE_MAX = 500;

export class DeletionRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const GUILD_ID_RE = /^\d{15,22}$/;

export function createGuildDeletionRequest(input: {
  guildId: string;
  guildName: string | null;
  requesterId: string;
  isOwner: boolean;
  canManage: boolean;
  reason: string | null;
  now?: number;
}): DeletionRequest {
  if (!GUILD_ID_RE.test(input.guildId)) throw new DeletionRequestError("That isn't a valid server ID.");
  if (!input.isOwner && !input.canManage) throw new DeletionRequestError("Only the server owner or someone with Manage Server can ask for its data to be deleted.", 403);
  const db = getDb();
  const open = db
    .select()
    .from(dataDeletionRequests)
    .where(and(eq(dataDeletionRequests.requesterId, input.requesterId), eq(dataDeletionRequests.status, "pending")))
    .all();
  if (open.some((row) => row.kind === "guild" && row.targetId === input.guildId)) {
    throw new DeletionRequestError("You already have an open request for this server.", 409);
  }
  if (open.length >= MAX_OPEN_REQUESTS_PER_USER) {
    throw new DeletionRequestError(`You can have up to ${MAX_OPEN_REQUESTS_PER_USER} open requests at a time.`, 429);
  }
  const reason = input.reason?.trim().slice(0, REASON_MAX) || null;
  return db
    .insert(dataDeletionRequests)
    .values({
      kind: "guild",
      targetId: input.guildId,
      targetName: input.guildName?.trim().slice(0, 100) || null,
      requesterId: input.requesterId,
      requesterIsOwner: input.isOwner,
      requesterCanManage: input.canManage,
      reason,
      status: "pending",
      createdAt: input.now ?? Date.now(),
    })
    .returning()
    .get();
}

export function getDeletionRequest(id: number): DeletionRequest | null {
  return getDb().select().from(dataDeletionRequests).where(eq(dataDeletionRequests.id, id)).get() ?? null;
}

/** A requester's own requests, newest first. */
export function listRequestsBy(requesterId: string, limit = 25): DeletionRequest[] {
  return getDb()
    .select()
    .from(dataDeletionRequests)
    .where(and(eq(dataDeletionRequests.requesterId, requesterId), eq(dataDeletionRequests.kind, "guild"), inArray(dataDeletionRequests.status, ["pending", "completed", "declined", "withdrawn"])))
    .orderBy(desc(dataDeletionRequests.createdAt), desc(dataDeletionRequests.id))
    .limit(limit)
    .all();
}

/** Superuser queue: open requests first (oldest first), then recent history. */
export function listRequestsForReview(historyLimit = 50): { open: DeletionRequest[]; history: DeletionRequest[] } {
  const db = getDb();
  const open = db.select().from(dataDeletionRequests).where(eq(dataDeletionRequests.status, "pending")).orderBy(dataDeletionRequests.createdAt).all();
  const history = db
    .select()
    .from(dataDeletionRequests)
    .where(inArray(dataDeletionRequests.status, ["completed", "declined", "withdrawn"]))
    .orderBy(desc(dataDeletionRequests.reviewedAt), desc(dataDeletionRequests.id))
    .limit(historyLimit)
    .all();
  return { open, history };
}

export function openRequestsForTarget(kind: DeletionKind, targetId: string): DeletionRequest[] {
  return getDb()
    .select()
    .from(dataDeletionRequests)
    .where(and(eq(dataDeletionRequests.kind, kind), eq(dataDeletionRequests.targetId, targetId), eq(dataDeletionRequests.status, "pending")))
    .all();
}

function resolve(id: number, status: DeletionStatus, reviewerId: string, note: string | null, deletedRows: number | null, now: number): DeletionRequest {
  const row = getDeletionRequest(id);
  if (!row) throw new DeletionRequestError("That request doesn't exist.", 404);
  if (row.status !== "pending") throw new DeletionRequestError("That request has already been handled.", 409);
  return getDb()
    .update(dataDeletionRequests)
    .set({ status, reviewedBy: reviewerId, reviewedAt: now, reviewNote: note?.trim().slice(0, NOTE_MAX) || null, deletedRows })
    .where(eq(dataDeletionRequests.id, id))
    .returning()
    .get();
}

export function declineDeletionRequest(id: number, reviewerId: string, note: string | null, now = Date.now()): DeletionRequest {
  return resolve(id, "declined", reviewerId, note, null, now);
}

/** The requester changes their mind. */
export function withdrawDeletionRequest(id: number, requesterId: string, now = Date.now()): DeletionRequest {
  const row = getDeletionRequest(id);
  if (!row || row.requesterId !== requesterId) throw new DeletionRequestError("That request doesn't exist.", 404);
  return resolve(id, "withdrawn", requesterId, null, null, now);
}

/**
 * Records a completed deletion. Every open request for the same target is closed with it (so a
 * server asked about twice is marked done once deleted); with none, a direct superuser deletion is
 * logged as its own completed row.
 */
export function recordCompletedDeletion(input: {
  kind: DeletionKind;
  targetId: string;
  targetName: string | null;
  reviewerId: string;
  deletedRows: number;
  note: string | null;
  now?: number;
}): DeletionRequest[] {
  const now = input.now ?? Date.now();
  const open = openRequestsForTarget(input.kind, input.targetId);
  if (open.length) return open.map((row) => resolve(row.id, "completed", input.reviewerId, input.note, input.deletedRows, now));
  const row = getDb()
    .insert(dataDeletionRequests)
    .values({
      kind: input.kind,
      targetId: input.targetId,
      targetName: input.targetName?.slice(0, 100) || null,
      requesterId: input.reviewerId,
      reason: null,
      status: "completed",
      createdAt: now,
      reviewedBy: input.reviewerId,
      reviewedAt: now,
      reviewNote: input.note?.trim().slice(0, NOTE_MAX) || null,
      deletedRows: input.deletedRows,
    })
    .returning()
    .get();
  return [row];
}
