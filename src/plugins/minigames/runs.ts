import { and, desc, eq, gt, notInArray, sql } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { minigameBests } from "../../db/schema.js";

/*
 * Endless runs (Altitude infinite, Geodaily infinite). A run in progress lives in memory, one per
 * member per mode, and is dropped after half an hour without a move; only each member's best run is
 * stored (minigame_bests). A restart ends runs in progress, which is fine for a casual mode.
 */

export type BestGame = "altitude-infinite" | "geodaily-infinite";

const RUN_IDLE_MS = 30 * 60_000;

export class RunStore<T> {
  private runs = new Map<string, { run: T; at: number }>();

  get(userId: string): T | null {
    const hit = this.runs.get(userId);
    if (!hit) return null;
    if (Date.now() - hit.at > RUN_IDLE_MS) {
      this.runs.delete(userId);
      return null;
    }
    return hit.run;
  }

  set(userId: string, run: T): void {
    const now = Date.now();
    if (this.runs.size > 5000) for (const [k, v] of this.runs) if (now - v.at > RUN_IDLE_MS) this.runs.delete(k);
    this.runs.set(userId, { run, at: now });
  }

  delete(userId: string): void {
    this.runs.delete(userId);
  }
}

export type BestRecord = { best: number; runs: number };

export async function getBest(userId: string, game: BestGame): Promise<BestRecord> {
  const row = await getDb()
    .select({ best: minigameBests.best, runs: minigameBests.runs })
    .from(minigameBests)
    .where(and(eq(minigameBests.userId, userId), eq(minigameBests.game, game)))
    .get();
  return { best: row?.best ?? 0, runs: row?.runs ?? 0 };
}

/** Counts a finished run and keeps it if it beats the member's best. */
export async function recordRun(userId: string, game: BestGame, guildId: string, value: number, now = Date.now()): Promise<BestRecord & { isBest: boolean }> {
  const before = await getBest(userId, game);
  const isBest = value > before.best;
  const at = new Date(now);
  await getDb()
    .insert(minigameBests)
    .values({ userId, game, best: value, bestGuildId: guildId, runs: 1, bestAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: [minigameBests.userId, minigameBests.game],
      set: isBest
        ? { best: value, bestGuildId: guildId, bestAt: at, runs: sql`${minigameBests.runs} + 1`, updatedAt: at }
        : { runs: sql`${minigameBests.runs} + 1`, updatedAt: at },
    });
  return { best: Math.max(before.best, value), runs: before.runs + 1, isBest };
}

/** The best runs, everywhere or set in one server. `hidden` members are skipped. */
export async function getBestBoard(game: BestGame, hidden: ReadonlySet<string>, guildId: string | null, limit = 25) {
  const ids = [...hidden].slice(0, 900);
  const where = and(
    eq(minigameBests.game, game),
    gt(minigameBests.best, 0),
    guildId ? eq(minigameBests.bestGuildId, guildId) : undefined,
    ids.length ? notInArray(minigameBests.userId, ids) : undefined,
  );
  return getDb()
    .select({ userId: minigameBests.userId, best: minigameBests.best, runs: minigameBests.runs })
    .from(minigameBests)
    .where(where)
    .orderBy(desc(minigameBests.best), minigameBests.bestAt)
    .limit(limit)
    .all();
}
