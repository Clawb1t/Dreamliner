import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import type { Guild } from "discord.js";
import { getDb } from "../db/client.js";
import { evidenceMessages, logMessages } from "../db/schema.js";
import { flushLogMessageStore } from "./logging/messageStore.js";

/** Evidence snapshots are kept 42 days regardless of the server's content-retention
 * setting, the same fixed window as the `log_messages` table they're sourced from. */
export const EVIDENCE_KEEP_MS = 42 * 24 * 60 * 60 * 1000;

/** "investigation": messages a moderator saved from an investigation report.
 *  "ban": everything a member sent in the 7 days before they were banned. */
export type EvidenceSource = "case" | "manual" | "investigation" | "ban";

export type CaptureEvidenceInput = {
  guildId: string;
  userId: string;
  limit: number;
  capturedBy?: string | null;
  source: EvidenceSource;
  caseId?: number | null;
  /** Leaves out channels the person capturing can't read. */
  canRead?: (channelId: string) => boolean;
};

export type CapturedEvidenceMessage = {
  channelId: string;
  /** Resolved from the live guild channel cache when a `Guild` is passed to the list
   * function, null when the channel no longer exists or none was provided. */
  channelName: string | null;
  messageId: string;
  authorName: string;
  content: string;
  sentAt: Date;
};

export type EvidenceCapture = {
  captureId: string;
  guildId: string;
  userId: string;
  source: EvidenceSource;
  caseId: number | null;
  capturedBy: string | null;
  capturedAt: string;
  expiresAt: string;
  messages: CapturedEvidenceMessage[];
};

/**
 * Snapshots a member's `limit` most recent messages (from `log_messages`, which already
 * retains 42 days of content for every message regardless of the server's content-retention
 * setting) into `evidence_messages` under one new capture id. Null if the member has no recent
 * tracked messages in this server.
 */
export async function captureEvidence(input: CaptureEvidenceInput): Promise<{ captureId: string; count: number } | null> {
  flushLogMessageStore();
  const db = getDb();
  const theirs = and(eq(logMessages.guildId, input.guildId), eq(logMessages.authorId, input.userId));
  const channels = input.canRead
    ? db
        .selectDistinct({ id: logMessages.channelId })
        .from(logMessages)
        .where(theirs)
        .all()
        .map((row) => row.id)
        .filter(input.canRead)
    : null;
  const rows = await db
    .select()
    .from(logMessages)
    .where(channels ? and(theirs, inArray(logMessages.channelId, channels)) : theirs)
    .orderBy(desc(logMessages.updatedAt))
    .limit(input.limit)
    .all();

  if (rows.length === 0) return null;
  const captureId = insertCapture({ ...input, messages: rows.map((row) => ({ ...row, sentAt: row.updatedAt })) });
  return { captureId, count: rows.length };
}

/** How far back a ban's capture goes, and the most messages it keeps (the newest). */
export const BAN_EVIDENCE_DAYS = 7;
const BAN_EVIDENCE_MAX = 5_000;
const DISCORD_EPOCH = 1_420_070_400_000n;

/** When a message was sent, from its id. */
function sentAtFromId(messageId: string): number {
  try {
    return Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH);
  } catch {
    return 0;
  }
}

/**
 * Saves every message a member sent in this server in the last 7 days as one "ban" capture, before a
 * ban's message wipe can take them (deleted messages are held in the store for a few minutes for
 * exactly this). Skipped if one was already saved for this ban. Null when there's nothing to save.
 */
export function captureBanEvidence(input: {
  guildId: string;
  userId: string;
  caseId?: number | null;
  capturedBy?: string | null;
}): { captureId: string; count: number } | null {
  flushLogMessageStore();
  const db = getDb();
  const now = Date.now();
  const recent = db
    .select({ id: evidenceMessages.id })
    .from(evidenceMessages)
    .where(
      and(
        eq(evidenceMessages.guildId, input.guildId),
        eq(evidenceMessages.userId, input.userId),
        eq(evidenceMessages.source, "ban"),
        gte(evidenceMessages.capturedAt, new Date(now - 10 * 60_000)),
      ),
    )
    .limit(1)
    .get();
  if (recent) return null;

  const since = now - BAN_EVIDENCE_DAYS * 86_400_000;
  // updated_at is the last edit, never before the message was sent, so this keeps every message sent
  // since then (plus older ones edited lately, which the id check below drops).
  const rows = db
    .select()
    .from(logMessages)
    .where(and(eq(logMessages.guildId, input.guildId), eq(logMessages.authorId, input.userId), gte(logMessages.updatedAt, new Date(since))))
    .all()
    .map((row) => ({ ...row, sentAt: new Date(sentAtFromId(row.messageId) || row.updatedAt.getTime()) }))
    .filter((row) => row.sentAt.getTime() >= since)
    .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())
    .slice(0, BAN_EVIDENCE_MAX);
  if (rows.length === 0) return null;

  let captureId = "";
  db.transaction(() => {
    captureId = insertCapture({ ...input, source: "ban", messages: rows });
  });
  return { captureId, count: rows.length };
}

/** Saves these messages as one capture and returns its id. */
export function insertCapture(
  input: Pick<CaptureEvidenceInput, "guildId" | "userId" | "capturedBy" | "source" | "caseId"> & {
    messages: Array<{ channelId: string; messageId: string; authorName: string; content: string; sentAt: Date }>;
  },
): string {
  const captureId = randomUUID();
  const now = new Date();
  const rows = input.messages.map((message) => ({
        guildId: input.guildId,
        userId: input.userId,
        captureId,
        channelId: message.channelId,
        messageId: message.messageId,
        authorName: message.authorName,
        content: message.content,
        sentAt: message.sentAt,
        capturedAt: now,
        capturedBy: input.capturedBy ?? null,
        source: input.source,
        caseId: input.caseId ?? null,
      }));
  // A ban capture can be thousands of messages: insert in chunks to stay under SQLite's limits.
  for (let i = 0; i < rows.length; i += 500) getDb().insert(evidenceMessages).values(rows.slice(i, i + 500)).run();
  return captureId;
}

/** Deletes evidence captures older than the fixed 42-day window. */
export async function sweepExpiredEvidence(): Promise<number> {
  const db = getDb();
  const cutoff = new Date(Date.now() - EVIDENCE_KEEP_MS);
  const deleted = await db
    .delete(evidenceMessages)
    .where(lt(evidenceMessages.capturedAt, cutoff))
    .returning({ id: evidenceMessages.id });
  return deleted.length;
}

function groupIntoCaptures(
  rows: (typeof evidenceMessages.$inferSelect)[],
  guild?: Guild,
): EvidenceCapture[] {
  const byCapture = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byCapture.get(row.captureId) ?? [];
    list.push(row);
    byCapture.set(row.captureId, list);
  }

  const captures: EvidenceCapture[] = [];
  for (const [captureId, groupRows] of byCapture) {
    const first = groupRows[0]!;
    const capturedAt = first.capturedAt;
    captures.push({
      captureId,
      guildId: first.guildId,
      userId: first.userId,
      source: first.source as EvidenceSource,
      caseId: first.caseId,
      capturedBy: first.capturedBy,
      capturedAt: capturedAt.toISOString(),
      expiresAt: new Date(capturedAt.getTime() + EVIDENCE_KEEP_MS).toISOString(),
      messages: groupRows
        .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())
        .map((row) => ({
          channelId: row.channelId,
          channelName: guild?.channels.cache.get(row.channelId)?.name ?? null,
          messageId: row.messageId,
          authorName: row.authorName,
          content: row.content,
          sentAt: row.sentAt,
        })),
    });
  }

  captures.sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
  return captures;
}

export type ListEvidenceQuery = {
  userId?: string;
  caseId?: number;
  source?: EvidenceSource;
  limit?: number;
  offset?: number;
};

/** Lists evidence captures for a guild, newest first, grouped by capture batch. Channel names
 * are resolved from the live guild's channel cache. */
export async function listEvidenceCaptures(
  guild: Guild,
  query: ListEvidenceQuery = {},
): Promise<{ captures: EvidenceCapture[]; total: number }> {
  const db = getDb();
  const filters = [eq(evidenceMessages.guildId, guild.id)];
  if (query.userId) filters.push(eq(evidenceMessages.userId, query.userId));
  if (query.caseId != null) filters.push(eq(evidenceMessages.caseId, query.caseId));
  if (query.source) filters.push(eq(evidenceMessages.source, query.source));

  const rows = await db
    .select()
    .from(evidenceMessages)
    .where(and(...filters))
    .orderBy(desc(evidenceMessages.capturedAt))
    .all();

  const captures = groupIntoCaptures(rows, guild);
  const limit = query.limit ?? 40;
  const offset = query.offset ?? 0;
  return { captures: captures.slice(offset, offset + limit), total: captures.length };
}

/** Every evidence capture tied to a specific case (auto-captured, or manually added and
 * later linked). Channel names are resolved from the live guild's channel cache. */
export async function listEvidenceForCase(guild: Guild, caseId: number): Promise<EvidenceCapture[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(evidenceMessages)
    .where(and(eq(evidenceMessages.guildId, guild.id), eq(evidenceMessages.caseId, caseId)))
    .orderBy(desc(evidenceMessages.capturedAt))
    .all();
  return groupIntoCaptures(rows, guild);
}

export async function listEvidenceForCases(
  guild: Guild,
  caseIds: number[],
): Promise<Map<number, EvidenceCapture[]>> {
  const map = new Map<number, EvidenceCapture[]>();
  if (caseIds.length === 0) return map;
  const db = getDb();
  const rows = await db
    .select()
    .from(evidenceMessages)
    .where(and(eq(evidenceMessages.guildId, guild.id), inArray(evidenceMessages.caseId, caseIds)))
    .orderBy(desc(evidenceMessages.capturedAt))
    .all();
  const byCase = new Map<number, typeof rows>();
  for (const row of rows) {
    if (row.caseId == null) continue;
    const list = byCase.get(row.caseId) ?? [];
    list.push(row);
    byCase.set(row.caseId, list);
  }
  for (const [caseId, groupRows] of byCase) {
    map.set(caseId, groupIntoCaptures(groupRows, guild));
  }
  return map;
}
