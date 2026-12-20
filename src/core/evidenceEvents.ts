import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { caseEvidenceFiles, evidenceDetails, evidenceMessages, logMessages, modCases } from "../db/schema.js";
import { EVIDENCE_KEEP_MS, type EvidenceSource } from "./evidence.js";

/**
 * The dashboard's Evidence list: message captures and screenshots uploaded to cases, as one list of
 * events. A capture's event id is its capture id; a screenshot's is "file-<file id>".
 */

export type EvidenceSort = "newest" | "oldest" | "expiring";
export type EvidenceKind = EvidenceSource | "file";

export type EvidenceEvent = {
  id: string;
  kind: EvidenceKind;
  userId: string;
  caseId: number | null;
  capturedBy: string | null;
  capturedAt: Date;
  /** Null for screenshots, which last as long as their case. */
  expiresAt: Date | null;
  messageCount: number;
  file: { id: string; mimeType: string; byteSize: number; caption: string | null } | null;
};

export type EvidenceEventQuery = {
  kind?: EvidenceKind;
  userId?: string;
  caseId?: number;
  q?: string;
  sort: EvidenceSort;
  limit: number;
  offset: number;
};

const FILE_PREFIX = "file-";
const SOON_MS = 7 * 86_400_000;

function captureEvents(guildId: string): EvidenceEvent[] {
  return getDb()
    .select({
      id: evidenceMessages.captureId,
      userId: sql<string>`min(${evidenceMessages.userId})`,
      source: sql<EvidenceSource>`min(${evidenceMessages.source})`,
      caseId: sql<number | null>`min(${evidenceMessages.caseId})`,
      capturedBy: sql<string | null>`min(${evidenceMessages.capturedBy})`,
      capturedAt: sql<number>`min(${evidenceMessages.capturedAt})`,
      messageCount: sql<number>`count(*)`,
    })
    .from(evidenceMessages)
    .where(eq(evidenceMessages.guildId, guildId))
    .groupBy(evidenceMessages.captureId)
    .all()
    .map(({ source, capturedAt, ...row }) => {
      const at = capturedAt * 1000;
      return { ...row, kind: source, capturedAt: new Date(at), expiresAt: new Date(at + EVIDENCE_KEEP_MS), file: null };
    });
}

function fileEvents(guildId: string): EvidenceEvent[] {
  return getDb()
    .select({ file: caseEvidenceFiles, userId: modCases.userId })
    .from(caseEvidenceFiles)
    .innerJoin(modCases, and(eq(modCases.id, caseEvidenceFiles.caseId), eq(modCases.guildId, caseEvidenceFiles.guildId)))
    .where(eq(caseEvidenceFiles.guildId, guildId))
    .all()
    .map(({ file, userId }) => ({
      id: `${FILE_PREFIX}${file.id}`,
      kind: "file" as const,
      userId,
      caseId: file.caseId,
      capturedBy: file.uploadedBy,
      capturedAt: file.uploadedAt,
      expiresAt: null,
      messageCount: 0,
      file: { id: file.id, mimeType: file.mimeType, byteSize: file.byteSize, caption: file.caption },
    }));
}

const allEvents = (guildId: string) => [...captureEvents(guildId), ...fileEvents(guildId)];
const like = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Event ids matching a search: message text, author name, title, note or file caption. */
function searchIds(guildId: string, q: string): Set<string> {
  const db = getDb();
  const pattern = like(q);
  const has = (column: unknown) => sql`${column} like ${pattern} escape '\\'`;
  return new Set([
    ...db
      .selectDistinct({ id: evidenceMessages.captureId })
      .from(evidenceMessages)
      .where(and(eq(evidenceMessages.guildId, guildId), or(has(evidenceMessages.content), has(evidenceMessages.authorName))))
      .all()
      .map((row) => row.id),
    ...db
      .select({ id: evidenceDetails.eventId })
      .from(evidenceDetails)
      .where(and(eq(evidenceDetails.guildId, guildId), or(has(evidenceDetails.title), has(evidenceDetails.note))))
      .all()
      .map((row) => row.id),
    ...db
      .select({ id: caseEvidenceFiles.id })
      .from(caseEvidenceFiles)
      .where(and(eq(caseEvidenceFiles.guildId, guildId), has(caseEvidenceFiles.caption)))
      .all()
      .map((row) => `${FILE_PREFIX}${row.id}`),
  ]);
}

export function listEvidenceEvents(guildId: string, query: EvidenceEventQuery) {
  const now = Date.now();
  const all = allEvents(guildId);
  const stats = {
    total: all.length,
    case: all.filter((e) => e.kind === "case").length,
    ban: all.filter((e) => e.kind === "ban").length,
    manual: all.filter((e) => e.kind === "manual").length,
    investigation: all.filter((e) => e.kind === "investigation").length,
    file: all.filter((e) => e.kind === "file").length,
    expiringSoon: all.filter((e) => e.expiresAt && e.expiresAt.getTime() - now < SOON_MS).length,
  };

  const q = query.q?.trim() ?? "";
  const caseNumber = /^#?(\d{1,9})$/.exec(q)?.[1];
  const matches = q ? searchIds(guildId, q) : null;
  const rows = all.filter(
    (event) =>
      (!query.kind || event.kind === query.kind) &&
      (!query.userId || event.userId === query.userId) &&
      (query.caseId == null || event.caseId === query.caseId) &&
      (query.sort !== "expiring" || event.expiresAt) &&
      (!matches || matches.has(event.id) || event.userId === q || (caseNumber != null && event.caseId === Number(caseNumber))),
  );
  rows.sort((a, b) =>
    query.sort === "newest"
      ? b.capturedAt.getTime() - a.capturedAt.getTime() || a.id.localeCompare(b.id)
      : a.capturedAt.getTime() - b.capturedAt.getTime() || a.id.localeCompare(b.id),
  );
  return { events: rows.slice(query.offset, query.offset + query.limit), total: rows.length, stats };
}

export function getEvidenceEvent(guildId: string, id: string): EvidenceEvent | null {
  return (id.startsWith(FILE_PREFIX) ? fileEvents(guildId) : captureEvents(guildId)).find((event) => event.id === id) ?? null;
}

/** Other evidence about the same member, newest first. */
export function relatedEvidence(guildId: string, event: EvidenceEvent, limit = 6): EvidenceEvent[] {
  return allEvents(guildId)
    .filter((other) => other.userId === event.userId && other.id !== event.id)
    .sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime())
    .slice(0, limit);
}

export function captureMessages(guildId: string, captureIds: string[]) {
  if (!captureIds.length) return [];
  return getDb()
    .select()
    .from(evidenceMessages)
    .where(and(eq(evidenceMessages.guildId, guildId), inArray(evidenceMessages.captureId, captureIds)))
    .orderBy(asc(evidenceMessages.sentAt), asc(evidenceMessages.messageId))
    .all();
}

export function evidenceDetailsFor(guildId: string, ids: string[]) {
  if (!ids.length) return new Map<string, typeof evidenceDetails.$inferSelect>();
  const rows = getDb().select().from(evidenceDetails).where(and(eq(evidenceDetails.guildId, guildId), inArray(evidenceDetails.eventId, ids))).all();
  return new Map(rows.map((row) => [row.eventId, row]));
}

export function saveEvidenceDetails(guildId: string, eventId: string, details: { title: string | null; note: string | null }, updatedBy: string): void {
  const where = and(eq(evidenceDetails.guildId, guildId), eq(evidenceDetails.eventId, eventId));
  if (!details.title && !details.note) {
    getDb().delete(evidenceDetails).where(where).run();
    return;
  }
  const values = { ...details, updatedBy, updatedAt: new Date() };
  getDb()
    .insert(evidenceDetails)
    .values({ guildId, eventId, ...values })
    .onConflictDoUpdate({ target: [evidenceDetails.guildId, evidenceDetails.eventId], set: values })
    .run();
}

export function linkCapture(guildId: string, captureId: string, caseId: number | null): void {
  getDb().update(evidenceMessages).set({ caseId }).where(and(eq(evidenceMessages.guildId, guildId), eq(evidenceMessages.captureId, captureId))).run();
}

export function deleteCapture(guildId: string, captureId: string): void {
  getDb().delete(evidenceMessages).where(and(eq(evidenceMessages.guildId, guildId), eq(evidenceMessages.captureId, captureId))).run();
  saveEvidenceDetails(guildId, captureId, { title: null, note: null }, "");
}

/** Titles and notes go with the evidence they were written on. */
export function sweepEvidenceDetails(): number {
  return getDb().run(sql`
    delete from evidence_details
    where not exists (select 1 from evidence_messages m where m.capture_id = evidence_details.event_id)
      and not exists (select 1 from case_evidence_files f where 'file-' || f.id = evidence_details.event_id)
  `).changes;
}

const CONTEXT_SIDE = 8;

/** The stored messages either side of one, in its channel. The caller checks who may read it. */
export function messageContext(guildId: string, channelId: string, messageId: string) {
  const db = getDb();
  const here = and(eq(logMessages.guildId, guildId), eq(logMessages.channelId, channelId));
  const before = db.select().from(logMessages).where(and(here, lt(logMessages.messageId, messageId))).orderBy(desc(logMessages.messageId)).limit(CONTEXT_SIDE).all();
  const after = db.select().from(logMessages).where(and(here, gt(logMessages.messageId, messageId))).orderBy(asc(logMessages.messageId)).limit(CONTEXT_SIDE).all();
  return { before: before.reverse(), after };
}

export function findCase(guildId: string, caseId: number) {
  return getDb().select({ id: modCases.id, userId: modCases.userId, type: modCases.type, reason: modCases.reason }).from(modCases).where(and(eq(modCases.guildId, guildId), eq(modCases.id, caseId))).get() ?? null;
}

export function casesFor(guildId: string, ids: number[]) {
  if (!ids.length) return new Map<number, { id: number; type: string }>();
  const rows = getDb().select({ id: modCases.id, type: modCases.type }).from(modCases).where(and(eq(modCases.guildId, guildId), inArray(modCases.id, ids))).all();
  return new Map(rows.map((row) => [row.id, row]));
}

export function memberCases(guildId: string, userId: string, limit = 50) {
  return getDb().select({ id: modCases.id, type: modCases.type, reason: modCases.reason, createdAt: modCases.createdAt }).from(modCases).where(and(eq(modCases.guildId, guildId), eq(modCases.userId, userId))).orderBy(desc(modCases.createdAt)).limit(limit).all();
}
