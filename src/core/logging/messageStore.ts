import { and, eq, lte, sql } from "drizzle-orm";
import type { Message, PartialMessage } from "discord.js";
import { getDb } from "../../db/client.js";
import { logMessages } from "../../db/schema.js";
import { createWriteBatcher, registerShutdownFlush } from "../writeBatcher.js";

const RETENTION_MS = 42 * 24 * 60 * 60 * 1000;
/** Old messages are cleared out at most this often per server (it used to run on every message). */
const PRUNE_EVERY_MS = 15 * 60 * 1000;
const lastPrune = new Map<string, number>();

type Row = typeof logMessages.$inferInsert;
const keyOf = (guildId: string, channelId: string, messageId: string) => `${guildId}:${channelId}:${messageId}`;

// Every message in every server is stored (for edit and delete logs), so they're saved together
// about once a second instead of one write each.
const pendingMessages = createWriteBatcher<string, Row>({
  name: "log message",
  intervalMs: 1_000,
  write: (entries) => {
    const rows = entries.map(([, row]) => row);
    const db = getDb();
    for (let i = 0; i < rows.length; i += 200) {
      db.insert(logMessages)
        .values(rows.slice(i, i + 200))
        .onConflictDoUpdate({
          target: [logMessages.guildId, logMessages.channelId, logMessages.messageId],
          set: {
            authorId: sql`excluded.author_id`,
            authorName: sql`excluded.author_name`,
            channelName: sql`excluded.channel_name`,
            content: sql`excluded.content`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .run();
    }
  },
});

export type StoredLogMessage = {
  guildId: string;
  channelId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  channelName: string | null;
  content: string;
};

function channelNameFrom(message: Message | PartialMessage): string | null {
  if (message.channel.isTextBased() && "name" in message.channel && message.channel.name) {
    return message.channel.name;
  }
  return null;
}

export async function upsertLogMessage(message: Message | PartialMessage): Promise<void> {
  if (!message.guild || !message.author || message.author.bot) return;

  pendingMessages.add(keyOf(message.guild.id, message.channelId, message.id), {
    guildId: message.guild.id,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    authorName: message.author.username,
    channelName: channelNameFrom(message),
    content: message.content ?? "",
    updatedAt: new Date(),
  });
  maybePruneOldLogMessages(message.guild.id);
}

export async function getLogMessage(
  guildId: string,
  channelId: string,
  messageId: string,
): Promise<StoredLogMessage | null> {
  const row =
    pendingMessages.peek(keyOf(guildId, channelId, messageId)) ??
    (await getDb()
    .select()
    .from(logMessages)
    .where(
      and(
        eq(logMessages.guildId, guildId),
        eq(logMessages.channelId, channelId),
        eq(logMessages.messageId, messageId),
      ),
    )
    .get());
  if (!row) return null;
  return {
    guildId: row.guildId,
    channelId: row.channelId,
    messageId: row.messageId,
    authorId: row.authorId,
    authorName: row.authorName,
    channelName: row.channelName ?? null,
    content: row.content ?? "",
  };
}

// Deleted messages stay in the store for a few minutes before they're removed. A ban that deletes
// the member's messages sends those deletions at the same moment as the ban, so without this the
// ban's evidence capture found nothing left to save.
const DELETE_HOLD_MS = 10 * 60 * 1000;
const heldDeletes = new Map<string, number>();
let holdTimer: NodeJS.Timeout | null = null;

function removeHeld(olderThan: number): void {
  const due: Array<[string, string, string]> = [];
  for (const [key, at] of heldDeletes) {
    if (at > olderThan) continue;
    heldDeletes.delete(key);
    due.push(key.split(":") as [string, string, string]);
  }
  if (!due.length) return;
  try {
    const db = getDb();
    db.transaction(() => {
      for (const [guildId, channelId, messageId] of due) {
        db.delete(logMessages)
          .where(and(eq(logMessages.guildId, guildId), eq(logMessages.channelId, channelId), eq(logMessages.messageId, messageId)))
          .run();
      }
    });
  } catch {
    // Old rows are cleared by the retention prune anyway.
  }
}

registerShutdownFlush("held message deletes", () => removeHeld(Number.POSITIVE_INFINITY));

function holdDelete(guildId: string, channelId: string, messageId: string): void {
  const key = keyOf(guildId, channelId, messageId);
  // Still waiting to be saved: save it now so it can be held like the rest.
  if (pendingMessages.peek(key)) pendingMessages.flush();
  heldDeletes.set(key, Date.now());
  if (!holdTimer) {
    holdTimer = setInterval(() => {
      removeHeld(Date.now() - DELETE_HOLD_MS);
      if (heldDeletes.size === 0 && holdTimer) {
        clearInterval(holdTimer);
        holdTimer = null;
      }
    }, 60_000);
    holdTimer.unref();
  }
}

/** Saves any stored messages still waiting to be written (before reading a member's history). */
export function flushLogMessageStore(): void {
  pendingMessages.flush();
}

export async function deleteLogMessage(guildId: string, channelId: string, messageId: string): Promise<void> {
  holdDelete(guildId, channelId, messageId);
}

/** Deletes several stored messages from one channel in one statement (bulk deletes). */
/** Removes several stored messages from one channel (bulk deletes), after the same short hold. */
export async function deleteLogMessages(guildId: string, channelId: string, messageIds: string[]): Promise<void> {
  for (const id of messageIds) holdDelete(guildId, channelId, id);
}

/** Clears out a server's messages older than the retention window, at most every 15 minutes. */
function maybePruneOldLogMessages(guildId: string): void {
  const now = Date.now();
  if (now - (lastPrune.get(guildId) ?? 0) < PRUNE_EVERY_MS) return;
  lastPrune.set(guildId, now);
  const cutoff = new Date(now - RETENTION_MS);
  // Uses the (guild_id, updated_at) index (migration 0188), so it only touches expired rows.
  try {
    getDb().delete(logMessages).where(and(eq(logMessages.guildId, guildId), lte(logMessages.updatedAt, cutoff))).run();
  } catch {
    // Retried at the next window.
  }
}
