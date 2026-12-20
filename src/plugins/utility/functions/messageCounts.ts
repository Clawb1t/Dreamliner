import { and, eq, sql } from "drizzle-orm";
import { offloaded } from "../../../core/offload.js";
import { cachedSwr } from "../../../bridge/responseCache.js";
import { getDb } from "../../../db/client.js";
import { guildMessageCounts, userMessageCounts } from "../../../db/schema.js";
import { createWriteBatcher } from "../../../core/writeBatcher.js";

// Message counts are tallied in memory and saved every few seconds in one transaction, instead of
// two blocking writes for every message.
const pendingGuildCounts = createWriteBatcher<string, number>({
  name: "server message counts",
  intervalMs: 5_000,
  merge: (x, y) => x + y,
  write: (entries) => {
    const db = getDb();
    for (const [key, n] of entries) {
      const [guildId, userId] = key.split("|") as [string, string];
      db.insert(guildMessageCounts)
        .values({ guildId, userId, count: n })
        .onConflictDoUpdate({
          target: [guildMessageCounts.guildId, guildMessageCounts.userId],
          set: { count: sql`${guildMessageCounts.count} + ${n}` },
        })
        .run();
    }
  },
});

const pendingUserCounts = createWriteBatcher<string, { count: number; lastAt: number }>({
  name: "member message counts",
  intervalMs: 5_000,
  merge: (x, y) => ({ count: x.count + y.count, lastAt: Math.max(x.lastAt, y.lastAt) }),
  write: (entries) => {
    const db = getDb();
    for (const [userId, { count, lastAt }] of entries) {
      const at = new Date(lastAt);
      db.insert(userMessageCounts)
        .values({ userId, count, lastMessageAt: at })
        .onConflictDoUpdate({
          target: userMessageCounts.userId,
          set: { count: sql`${userMessageCounts.count} + ${count}`, lastMessageAt: at },
        })
        .run();
    }
  },
});

export async function recordUserMessage(guildId: string, userId: string): Promise<void> {
  pendingGuildCounts.add(`${guildId}|${userId}`, 1);
  pendingUserCounts.add(userId, { count: 1, lastAt: Date.now() });
}

export async function getGuildMessageCount(guildId: string, userId: string): Promise<number> {
  const db = getDb();
  const row = await db
    .select()
    .from(guildMessageCounts)
    .where(and(eq(guildMessageCounts.guildId, guildId), eq(guildMessageCounts.userId, userId)))
    .get();
  return row?.count ?? 0;
}

export async function getGlobalMessageCount(userId: string): Promise<number> {
  const db = getDb();
  const row = await db.select().from(userMessageCounts).where(eq(userMessageCounts.userId, userId)).get();
  return row?.count ?? 0;
}

export function getTotalGuildMessages(guildId: string): Promise<number> {
  // A sum over every member's row (hundreds of thousands in a big server): reused for a couple of minutes.
  return cachedSwr(`guild:${guildId}:messages-total`, 2 * 60_000, 30 * 60_000, () => computeGuildMessagesTotal(guildId));
}

export const computeGuildMessagesTotal = offloaded("plugins/utility/functions/messageCounts", "computeGuildMessagesTotal", async function computeGuildMessagesTotal(guildId: string): Promise<number> {
  const db = getDb();
  const row = await db
    .select({ total: sql<number>`coalesce(sum(${guildMessageCounts.count}), 0)` })
    .from(guildMessageCounts)
    .where(eq(guildMessageCounts.guildId, guildId))
    .get();
  return Number(row?.total ?? 0);
});

export async function getTopMessageSenders(guildId: string, limit = 5): Promise<{ userId: string; count: number }[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(guildMessageCounts)
    .where(eq(guildMessageCounts.guildId, guildId))
    .orderBy(sql`${guildMessageCounts.count} desc`)
    .limit(limit);
  return rows.map((row) => ({ userId: row.userId, count: row.count }));
}
