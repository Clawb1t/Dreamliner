import { and, eq, lte } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { guildUserTrail } from "../../db/schema.js";
import { createWriteBatcher } from "../writeBatcher.js";

const GAP_MS = 15 * 60 * 1000;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export function trailSnippet(content: string | null | undefined): string {
  const cleaned = (content ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}…` : cleaned;
}

// Each member's current burst (same channel, gaps under 15 minutes), kept in memory so a message
// doesn't cost a lookup plus a write. A new burst is inserted straight away (we need its id); the
// running count, end time and snippet of the current one are saved in batches.
type Burst = { id: number; channelId: string; endedAt: number; messageCount: number; snippet: string };
const bursts = new Map<string, Burst>();
let lastSweep = Date.now();

const pendingBursts = createWriteBatcher<number, Burst>({
  name: "user trail",
  intervalMs: 5_000,
  write: (entries) => {
    const db = getDb();
    for (const [id, burst] of entries) {
      db.update(guildUserTrail)
        .set({ endedAt: new Date(burst.endedAt), messageCount: burst.messageCount, snippet: burst.snippet })
        .where(eq(guildUserTrail.id, id))
        .run();
    }
  },
});

/** Old trail rows are cleared out at most this often per server (it used to be 2% of messages). */
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
const lastPrune = new Map<string, number>();

export async function recordUserTrail(
  guildId: string,
  userId: string,
  channelId: string,
  content?: string | null,
): Promise<void> {
  if (!guildId || !userId || !channelId) return;
  const now = Date.now();
  const snippet = trailSnippet(content);
  const key = `${guildId}:${userId}`;
  const last = bursts.get(key);

  if (last && last.channelId === channelId && now - last.endedAt < GAP_MS) {
    last.endedAt = now;
    last.messageCount += 1;
    if (snippet) last.snippet = snippet;
    pendingBursts.add(last.id, last);
  } else {
    // A burst that was only in memory (right after a restart) may be continued as a new row; the
    // trail tolerates that and it's rare.
    const row = getDb()
      .insert(guildUserTrail)
      .values({ guildId, userId, channelId, startedAt: new Date(now), endedAt: new Date(now), messageCount: 1, snippet })
      .returning({ id: guildUserTrail.id })
      .get();
    bursts.set(key, { id: row.id, channelId, endedAt: now, messageCount: 1, snippet });
  }

  // Forget bursts that can't be continued any more, so the map stays small.
  if (now - lastSweep > GAP_MS) {
    lastSweep = now;
    for (const [k, burst] of bursts) if (now - burst.endedAt >= GAP_MS) bursts.delete(k);
  }

  if (now - (lastPrune.get(guildId) ?? 0) > PRUNE_EVERY_MS) {
    lastPrune.set(guildId, now);
    const cutoff = new Date(now - RETENTION_MS);
    // Uses the (guild_id, ended_at) index from migration 0188.
    getDb().delete(guildUserTrail).where(and(eq(guildUserTrail.guildId, guildId), lte(guildUserTrail.endedAt, cutoff))).run();
  }
}
