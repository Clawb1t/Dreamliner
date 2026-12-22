import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, like, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { QuarantineSource, QuarantineStatus } from "../../../config/schemas/quarantine.js";
import { markQuarantined, unmarkQuarantined } from "../../../core/quarantineState.js";
import { getDb } from "../../../db/client.js";
import { quarantineEvents, quarantineMessages, quarantines, quarantineSetup } from "../../../db/schema.js";

type Row = typeof quarantines.$inferSelect;

/** The message that sent someone to quarantine. */
export type QuarantineQuote = { channelId: string; messageId: string; content: string };

export type QuarantineRecord = Omit<Row, "status" | "source" | "quoteJson" | "roleIdsJson" | "hiddenChannelIdsJson"> & {
  status: QuarantineStatus;
  source: QuarantineSource;
  quote: QuarantineQuote | null;
  roleIds: string[];
  hiddenChannelIds: string[];
};

export type QuarantineEventKind =
  | "started"
  /** Something caught them again while they were already quarantined. */
  | "repeat"
  | "assigned"
  | "unassigned"
  | "note"
  | "message"
  | "extended"
  | "reminded"
  | "left"
  | "rejoined"
  | "roles_blocked"
  | "channel_deleted"
  | "channel_created"
  | "problem"
  | "released"
  | "timed_out"
  | "kicked"
  | "softbanned"
  | "banned"
  | "closed";

export type QuarantineEvent = { id: number; quarantineId: number; kind: QuarantineEventKind; actorId: string | null; body: string | null; createdAt: Date };

/** Conversations and quoted messages are kept this long after a decision, like other evidence. */
export const QUARANTINE_CONTENT_KEEP_MS = 42 * 24 * 60 * 60 * 1000;

function parseJson<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function toRecord({ quoteJson, roleIdsJson, hiddenChannelIdsJson, ...row }: Row): QuarantineRecord {
  return {
    ...row,
    status: row.status as QuarantineStatus,
    source: row.source as QuarantineSource,
    quote: parseJson<QuarantineQuote | null>(quoteJson, null),
    roleIds: parseJson<string[]>(roleIdsJson, []),
    hiddenChannelIds: parseJson<string[]>(hiddenChannelIdsJson, []),
  };
}

// ── Quarantines ─────────────────────────────────────────────────────────────

export function createQuarantine(input: {
  guildId: string;
  userId: string;
  username: string;
  source: QuarantineSource;
  reason: string;
  detail: string | null;
  quote: QuarantineQuote | null;
  actorId: string | null;
  roleIds: string[];
  expiresAt: Date | null;
}): QuarantineRecord {
  const now = new Date();
  const row = getDb()
    .insert(quarantines)
    .values({
      guildId: input.guildId,
      userId: input.userId,
      username: input.username,
      source: input.source,
      reason: input.reason,
      detail: input.detail,
      quoteJson: input.quote ? JSON.stringify(input.quote) : null,
      actorId: input.actorId,
      roleIdsJson: JSON.stringify(input.roleIds),
      expiresAt: input.expiresAt,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  markQuarantined(row);
  return toRecord(row);
}

/** Takes back a quarantine that never took hold (the bot couldn't change their roles). */
export function discardQuarantine(record: Pick<QuarantineRecord, "id" | "guildId" | "userId">): void {
  const db = getDb();
  db.delete(quarantineEvents).where(eq(quarantineEvents.quarantineId, record.id)).run();
  db.delete(quarantines).where(eq(quarantines.id, record.id)).run();
  unmarkQuarantined(record.guildId, record.userId);
}

export function getQuarantine(guildId: string, id: number): QuarantineRecord | null {
  const row = getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), eq(quarantines.id, id)))
    .get();
  return row ? toRecord(row) : null;
}

export function getActiveQuarantine(guildId: string, userId: string): QuarantineRecord | null {
  const row = getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), eq(quarantines.userId, userId), eq(quarantines.status, "active")))
    .get();
  return row ? toRecord(row) : null;
}

export function listActiveQuarantines(guildId?: string): QuarantineRecord[] {
  return getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.status, "active"), guildId ? eq(quarantines.guildId, guildId) : undefined))
    .orderBy(asc(quarantines.id))
    .all()
    .map(toRecord);
}

/** Every quarantine a member has had in a server, newest first. */
export function listUserQuarantines(guildId: string, userId: string, limit = 25): QuarantineRecord[] {
  return getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), eq(quarantines.userId, userId)))
    .orderBy(desc(quarantines.id))
    .limit(limit)
    .all()
    .map(toRecord);
}

/** Released while they were out of the server, so their roles are still to give back. */
export function getPendingRestore(guildId: string, userId: string): QuarantineRecord | null {
  const row = getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), eq(quarantines.userId, userId), eq(quarantines.rolesPending, true)))
    .orderBy(desc(quarantines.id))
    .limit(1)
    .get();
  return row ? toRecord(row) : null;
}

export type QuarantinePatch = Partial<
  Pick<
    Row,
    | "caseId"
    | "rolesPending"
    | "channelId"
    | "channelDeleteAt"
    | "reviewChannelId"
    | "reviewMessageId"
    | "threadId"
    | "assigneeId"
    | "expiresAt"
    | "remindedAt"
    | "leftAt"
  >
> & { roleIds?: string[]; hiddenChannelIds?: string[] };

export function updateQuarantine(id: number, { roleIds, hiddenChannelIds, ...patch }: QuarantinePatch): QuarantineRecord | null {
  const row = getDb()
    .update(quarantines)
    .set({
      ...patch,
      ...(roleIds ? { roleIdsJson: JSON.stringify(roleIds) } : {}),
      ...(hiddenChannelIds ? { hiddenChannelIdsJson: JSON.stringify(hiddenChannelIds) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(quarantines.id, id))
    .returning()
    .get();
  if (row?.status === "active" && patch.channelId !== undefined) markQuarantined(row);
  return row ? toRecord(row) : null;
}

/**
 * Ends an active quarantine, only if it's still active. Null when it had already ended: two
 * reviewers acting at once (or a reviewer and the deadline) never both go through.
 */
export function closeQuarantine(
  guildId: string,
  id: number,
  status: Exclude<QuarantineStatus, "active">,
  by: { reviewerId: string | null; reason: string | null },
): QuarantineRecord | null {
  const now = new Date();
  const row = getDb()
    .update(quarantines)
    .set({ status, reviewerId: by.reviewerId, decisionReason: by.reason, decidedAt: now, updatedAt: now })
    .where(and(eq(quarantines.guildId, guildId), eq(quarantines.id, id), eq(quarantines.status, "active")))
    .returning()
    .get();
  if (!row) return null;
  unmarkQuarantined(guildId, row.userId);
  return toRecord(row);
}

/** Puts a quarantine back after its decision failed (e.g. Discord refused the ban). */
export function reopenQuarantine(id: number): QuarantineRecord | null {
  const row = getDb()
    .update(quarantines)
    .set({ status: "active", reviewerId: null, decisionReason: null, decidedAt: null, updatedAt: new Date() })
    .where(eq(quarantines.id, id))
    .returning()
    .get();
  if (!row) return null;
  markQuarantined(row);
  return toRecord(row);
}

export function listExpired(now = new Date()): QuarantineRecord[] {
  return getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.status, "active"), isNotNull(quarantines.expiresAt), lte(quarantines.expiresAt, now)))
    .limit(50)
    .all()
    .map(toRecord);
}

export function listUnreminded(): QuarantineRecord[] {
  return getDb()
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.status, "active"), isNull(quarantines.remindedAt)))
    .limit(500)
    .all()
    .map(toRecord);
}

export function listChannelsToDelete(now = new Date()): QuarantineRecord[] {
  return getDb()
    .select()
    .from(quarantines)
    .where(and(isNotNull(quarantines.channelDeleteAt), lte(quarantines.channelDeleteAt, now)))
    .limit(50)
    .all()
    .map(toRecord);
}

// ── Timeline ────────────────────────────────────────────────────────────────

export function addEvent(quarantineId: number, kind: QuarantineEventKind, actorId: string | null, body: string | null = null): void {
  getDb().insert(quarantineEvents).values({ quarantineId, kind, actorId, body, createdAt: new Date() }).run();
}

export function listEvents(quarantineId: number): QuarantineEvent[] {
  return getDb()
    .select()
    .from(quarantineEvents)
    .where(eq(quarantineEvents.quarantineId, quarantineId))
    .orderBy(asc(quarantineEvents.id))
    .all()
    .map((row) => ({ ...row, kind: row.kind as QuarantineEventKind }));
}

// ── The conversation in the private channel ─────────────────────────────────

export function saveMessage(input: Omit<typeof quarantineMessages.$inferInsert, "id">): void {
  getDb().insert(quarantineMessages).values({ ...input, content: input.content?.slice(0, 4000) ?? "" }).onConflictDoNothing().run();
}

export function listMessages(quarantineId: number, limit = 200): (typeof quarantineMessages.$inferSelect)[] {
  return getDb()
    .select()
    .from(quarantineMessages)
    .where(eq(quarantineMessages.quarantineId, quarantineId))
    .orderBy(desc(quarantineMessages.id))
    .limit(limit)
    .all()
    .reverse();
}

/** Deletes conversations and quoted messages 42 days after their quarantine was decided. */
export function sweepOldContent(now = Date.now()): number {
  const db = getDb();
  const cutoff = new Date(now - QUARANTINE_CONTENT_KEEP_MS);
  const old = and(isNotNull(quarantines.decidedAt), lt(quarantines.decidedAt, cutoff));
  db.update(quarantines).set({ quoteJson: null }).where(and(old, isNotNull(quarantines.quoteJson))).run();
  return db
    .delete(quarantineMessages)
    .where(inArray(quarantineMessages.quarantineId, db.select({ id: quarantines.id }).from(quarantines).where(old)))
    .run().changes;
}

// ── What Dreamliner made for a server ───────────────────────────────────────

export type QuarantineSetup = Omit<typeof quarantineSetup.$inferSelect, "guildId" | "updatedAt">;

export function getSetup(guildId: string): QuarantineSetup {
  const row = getDb().select().from(quarantineSetup).where(eq(quarantineSetup.guildId, guildId)).get();
  return {
    roleId: row?.roleId ?? null,
    categoryId: row?.categoryId ?? null,
    pausedAt: row?.pausedAt ?? null,
    pausedBy: row?.pausedBy ?? null,
    pausedReason: row?.pausedReason ?? null,
    autoSince: row?.autoSince ?? null,
  };
}

/** How many were started since then: automatically (null), or by one staff member. */
export function countStartedSince(guildId: string, since: Date, actorId: string | null): number {
  const row = getDb()
    .select({ n: count() })
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), gte(quarantines.createdAt, since), actorId ? eq(quarantines.actorId, actorId) : isNull(quarantines.actorId)))
    .get();
  return row?.n ?? 0;
}

export function saveSetup(guildId: string, patch: Partial<QuarantineSetup>): void {
  const updatedAt = new Date();
  getDb()
    .insert(quarantineSetup)
    .values({ guildId, ...patch, updatedAt })
    .onConflictDoUpdate({ target: quarantineSetup.guildId, set: { ...patch, updatedAt } })
    .run();
}

// ── The dashboard list ──────────────────────────────────────────────────────

export type QuarantineQuery = { status: QuarantineStatus | "closed" | null; source: string | null; q: string; limit: number; offset: number };

export function listQuarantines(guildId: string, query: QuarantineQuery): { rows: QuarantineRecord[]; total: number; counts: Record<QuarantineStatus, number> } {
  const db = getDb();
  const filters: SQL[] = [eq(quarantines.guildId, guildId)];
  if (query.source) filters.push(eq(quarantines.source, query.source));
  if (query.q) {
    const q = query.q.replace(/^#/, "");
    if (/^\d{15,20}$/.test(q)) filters.push(eq(quarantines.userId, q));
    else if (/^\d+$/.test(q)) filters.push(or(eq(quarantines.id, Number(q)), eq(quarantines.caseId, Number(q)))!);
    else {
      const text = `%${q.replace(/[%_]/g, "")}%`;
      filters.push(or(like(quarantines.username, text), like(quarantines.reason, text))!);
    }
  }
  const counts: Record<QuarantineStatus, number> = { active: 0, released: 0, timed_out: 0, kicked: 0, softbanned: 0, banned: 0, left: 0 };
  for (const row of db.select({ status: quarantines.status, n: count() }).from(quarantines).where(and(...filters)).groupBy(quarantines.status).all()) {
    if (row.status in counts) counts[row.status as QuarantineStatus] = row.n;
  }
  if (query.status === "closed") filters.push(sql`${quarantines.status} <> 'active'`);
  else if (query.status) filters.push(eq(quarantines.status, query.status));
  const where = and(...filters);
  const total = db.select({ n: count() }).from(quarantines).where(where).get()?.n ?? 0;
  const rows = db
    .select()
    .from(quarantines)
    .where(where)
    // Open ones first, oldest waiting at the top; then the latest decisions.
    .orderBy(sql`case when ${quarantines.status} = 'active' then ${quarantines.id} else 9e15 - ${quarantines.id} end`)
    .limit(query.limit)
    .offset(query.offset)
    .all()
    .map(toRecord);
  return { rows, total, counts };
}

/** How a server's quarantines went over the last `days` days. */
export function quarantineStats(guildId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = getDb()
    .select({ status: quarantines.status, source: quarantines.source, createdAt: quarantines.createdAt, decidedAt: quarantines.decidedAt, reviewerId: quarantines.reviewerId })
    .from(quarantines)
    .where(and(eq(quarantines.guildId, guildId), sql`${quarantines.createdAt} >= ${since.getTime()}`))
    .all();
  const bySource: Record<string, number> = {};
  const waits: number[] = [];
  let released = 0;
  let removed = 0;
  for (const row of rows) {
    bySource[row.source] = (bySource[row.source] ?? 0) + 1;
    if (row.status === "released" || row.status === "timed_out") released++;
    if (row.status === "kicked" || row.status === "softbanned" || row.status === "banned") removed++;
    if (row.decidedAt && row.reviewerId) waits.push(row.decidedAt.getTime() - row.createdAt.getTime());
  }
  waits.sort((a, b) => a - b);
  return { total: rows.length, released, removed, bySource, medianReviewMs: waits.length ? waits[Math.floor(waits.length / 2)]! : null };
}
