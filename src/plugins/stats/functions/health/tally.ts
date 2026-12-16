/**
 * The Community Health Index's daily counts. Each message is read once in memory (tone.ts) and only
 * adds to counters here: no message text, no message ids. Batched like the Wrapped emoji counts, so
 * a busy server never costs a write per message.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../../../../db/client.js";
import { communityHealthDaily } from "../../../../db/schema.js";
import { getLogger } from "../../../../core/logger.js";
import { statDate } from "../daily.js";
import { readTone } from "./tone.js";

const log = getLogger("stats");

const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_AT_ENTRIES = 1_000;

const COUNTERS = ["scanned", "insults", "slurs", "threats", "harassment", "targeted", "kind"] as const;
type Counter = (typeof COUNTERS)[number];
type EntityType = "guild" | "channel" | "user";
type Pending = { guildId: string; date: string; type: EntityType; id: string } & Record<Counter, number>;

const pending = new Map<string, Pending>();
let timer: ReturnType<typeof setInterval> | null = null;

function bump(guildId: string, date: string, type: EntityType, id: string, add: Partial<Record<Counter, number>>): void {
  const key = `${guildId}:${date}:${type}:${id}`;
  let row = pending.get(key);
  if (!row) {
    row = { guildId, date, type, id, scanned: 0, insults: 0, slurs: 0, threats: 0, harassment: 0, targeted: 0, kind: 0 };
    pending.set(key, row);
  }
  for (const [counter, value] of Object.entries(add) as Array<[Counter, number]>) row[counter] += value;
}

export type HealthMessage = {
  guildId: string;
  channelId: string;
  authorId: string;
  content: string | null | undefined;
  /** The other member this is a reply to, or the first one it mentions. */
  targetId?: string | null;
  at?: Date;
};

export function recordMessageHealth(message: HealthMessage): void {
  // Attachments and stickers on their own have nothing to read, so they don't water down the rates.
  if (!message.content?.trim()) return;
  const target = message.targetId && message.targetId !== message.authorId ? message.targetId : null;
  const tone = readTone(message.content, Boolean(target));
  const date = statDate(message.at ?? new Date());

  const add: Partial<Record<Counter, number>> = {};
  if (tone.hostile === "insult") add.insults = 1;
  if (tone.hostile === "slur") add.slurs = 1;
  if (tone.hostile === "threat") add.threats = 1;
  if (tone.aimed) add.harassment = 1;
  if (tone.kind) add.kind = 1;

  bump(message.guildId, date, "guild", message.guildId, { scanned: 1, ...add });
  bump(message.guildId, date, "channel", message.channelId, { scanned: 1, ...add });
  if (tone.hostile || tone.kind) bump(message.guildId, date, "user", message.authorId, add);
  if (tone.aimed && target) bump(message.guildId, date, "user", target, { targeted: 1 });

  if (pending.size >= FLUSH_AT_ENTRIES) flushCommunityHealth();
  else if (!timer) {
    timer = setInterval(() => flushCommunityHealth(), FLUSH_INTERVAL_MS);
    timer.unref?.();
  }
}

/** Writes the tally in one transaction. Never throws. */
export function flushCommunityHealth(): number {
  if (pending.size === 0) return 0;
  const batch = [...pending.values()];
  pending.clear();
  try {
    getDb().transaction((tx) => {
      for (const { guildId, date, type, id, ...counts } of batch) {
        tx.insert(communityHealthDaily)
          .values({ guildId, statDate: date, entityType: type, entityId: id, ...counts })
          .onConflictDoUpdate({
            target: [communityHealthDaily.guildId, communityHealthDaily.statDate, communityHealthDaily.entityType, communityHealthDaily.entityId],
            set: Object.fromEntries(COUNTERS.map((c) => [c, sql`${communityHealthDaily[c]} + ${counts[c]}`])),
          })
          .run();
      }
    });
    return batch.length;
  } catch (error) {
    log.warn(`Failed to write ${batch.length} community health counts: ${error instanceof Error ? error.message : error}`);
    return 0;
  }
}

// --- A member's own data (export and erase) --------------------------------------------------------

const ownRows = (userId: string) => and(eq(communityHealthDaily.entityType, "user"), eq(communityHealthDaily.entityId, userId));

export function listUserCommunityHealth(userId: string) {
  flushCommunityHealth();
  return getDb().select().from(communityHealthDaily).where(ownRows(userId)).all();
}

export function countUserCommunityHealth(userId: string): number {
  return Number(getDb().select({ total: sql<number>`count(*)` }).from(communityHealthDaily).where(ownRows(userId)).get()?.total ?? 0);
}

export function deleteUserCommunityHealth(userId: string): number {
  // Unwritten counts go too, so a later flush can't bring them back.
  for (const [key, row] of pending) if (row.type === "user" && row.id === userId) pending.delete(key);
  return getDb().delete(communityHealthDaily).where(ownRows(userId)).run().changes;
}
