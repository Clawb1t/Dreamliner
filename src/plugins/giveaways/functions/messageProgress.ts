/**
 * The message requirement: members must send a number of messages in the server while a giveaway
 * is running before they can enter. Every message from a member counts once per running giveaway
 * that has a requirement; scheduled and paused giveaways don't count.
 *
 * Which servers have such a giveaway running is kept in memory, so a message in a server without
 * one costs a map lookup and nothing else. The store drops it whenever a giveaway changes.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { giveawayMessageProgress, giveaways } from "../../../db/schema.js";

const REFRESH_MS = 60_000;

let goals: Map<string, number[]> | null = null;
let loadedAt = 0;
let loading: Promise<Map<string, number[]>> | null = null;
/** Bumped on every change, so a load that started before the change is not kept. */
let generation = 0;

/** Called by the store after any giveaway is created, edited, started, paused or ended. */
export function forgetMessageGoals(): void {
  goals = null;
  generation++;
}

async function loadGoals(): Promise<Map<string, number[]>> {
  const rows = await getDb()
    .select({ id: giveaways.id, guildId: giveaways.guildId })
    .from(giveaways)
    .where(and(eq(giveaways.status, "active"), gt(giveaways.messageRequirement, 0)))
    .all();
  const map = new Map<string, number[]>();
  for (const row of rows) {
    const list = map.get(row.guildId);
    if (list) list.push(row.id);
    else map.set(row.guildId, [row.id]);
  }
  return map;
}

/** Running giveaways with a message requirement in this server (usually none). */
export async function activeMessageGoals(guildId: string): Promise<number[]> {
  if (goals && Date.now() - loadedAt <= REFRESH_MS) return goals.get(guildId) ?? [];
  const startedAt = generation;
  loading ??= loadGoals().finally(() => {
    loading = null;
  });
  const fresh = await loading;
  if (startedAt === generation) {
    goals = fresh;
    loadedAt = Date.now();
  }
  return fresh.get(guildId) ?? [];
}

/** Counts one message towards every running giveaway in the server that has a requirement. */
export async function recordGiveawayMessage(guildId: string, userId: string): Promise<void> {
  const ids = await activeMessageGoals(guildId);
  if (!ids.length) return;
  const now = new Date();
  const db = getDb();
  for (const giveawayId of ids) {
    await db
      .insert(giveawayMessageProgress)
      .values({ giveawayId, userId, count: 1, updatedAt: now })
      .onConflictDoUpdate({
        target: [giveawayMessageProgress.giveawayId, giveawayMessageProgress.userId],
        set: { count: sql`${giveawayMessageProgress.count} + 1`, updatedAt: now },
      })
      .run();
  }
}

/** Messages this member has sent while the giveaway was running. */
export async function getMessageProgress(giveawayId: number, userId: string): Promise<number> {
  const row = await getDb()
    .select({ count: giveawayMessageProgress.count })
    .from(giveawayMessageProgress)
    .where(and(eq(giveawayMessageProgress.giveawayId, giveawayId), eq(giveawayMessageProgress.userId, userId)))
    .get();
  return row?.count ?? 0;
}

/** "▰▰▰▱▱▱▱▱▱▱" style bar for the progress reply. */
export function progressBar(count: number, goal: number, width = 10): string {
  const ratio = goal > 0 ? Math.min(1, Math.max(0, count / goal)) : 1;
  const filled = Math.round(ratio * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}
