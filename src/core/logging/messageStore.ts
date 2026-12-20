import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Message, PartialMessage } from "discord.js";
import { getDb } from "../../db/client.js";
import { logMessages } from "../../db/schema.js";
import { createWriteBatcher } from "../writeBatcher.js";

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

export async function deleteLogMessage(guildId: string, channelId: string, messageId: string): Promise<void> {
  pendingMessages.discard(keyOf(guildId, channelId, messageId));
  const db = getDb();
  await db
    .delete(logMessages)
    .where(
      and(
        eq(logMessages.guildId, guildId),
        eq(logMessages.channelId, channelId),
        eq(logMessages.messageId, messageId),
      ),
    );
}

/** Deletes several stored messages from one channel in one statement (bulk deletes). */
export async function deleteLogMessages(guildId: string, channelId: string, messageIds: string[]): Promise<void> {
  if (!messageIds.length) return;
  for (const id of messageIds) pendingMessages.discard(keyOf(guildId, channelId, id));
  const db = getDb();
  for (let i = 0; i < messageIds.length; i += 500) {
    db.delete(logMessages)
      .where(
        and(
          eq(logMessages.guildId, guildId),
          eq(logMessages.channelId, channelId),
          inArray(logMessages.messageId, messageIds.slice(i, i + 500)),
        ),
      )
      .run();
  }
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
