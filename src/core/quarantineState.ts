import { and, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { quarantines } from "../db/schema.js";

/**
 * Who is quarantined right now, and in which channel. Kept in memory because it's asked on every
 * member update, message and role hand-out, and nearly always the answer is "nobody". The store
 * (plugins/quarantine/functions/store.ts) keeps it in step with the table. Lives in core so role
 * hand-outs in other plugins can check it without importing the plugin.
 */

type Entry = { id: number; channelId: string | null };

let byMember: Map<string, Entry> | null = null;
const byChannel = new Map<string, { id: number; guildId: string; userId: string }>();
const perGuild = new Map<string, number>();

const key = (guildId: string, userId: string) => `${guildId}:${userId}`;

function load(): Map<string, Entry> {
  if (byMember) return byMember;
  byMember = new Map();
  const rows = getDb()
    .select({ id: quarantines.id, guildId: quarantines.guildId, userId: quarantines.userId, channelId: quarantines.channelId })
    .from(quarantines)
    .where(and(eq(quarantines.status, "active")))
    .all();
  for (const row of rows) markQuarantined(row);
  return byMember;
}

/** Whether this member is quarantined in this server. */
export function isQuarantined(guildId: string, userId: string): boolean {
  return load().has(key(guildId, userId));
}

export function activeQuarantineId(guildId: string, userId: string): number | null {
  return load().get(key(guildId, userId))?.id ?? null;
}

/** The active quarantine a private channel belongs to. */
export function quarantineForChannel(channelId: string): { id: number; guildId: string; userId: string } | null {
  load();
  return byChannel.get(channelId) ?? null;
}

export function activeQuarantineCount(guildId: string): number {
  load();
  return perGuild.get(guildId) ?? 0;
}

export function markQuarantined(row: { id: number; guildId: string; userId: string; channelId: string | null }): void {
  const map = byMember ?? load();
  const k = key(row.guildId, row.userId);
  const previous = map.get(k);
  if (previous?.channelId) byChannel.delete(previous.channelId);
  if (!previous) perGuild.set(row.guildId, (perGuild.get(row.guildId) ?? 0) + 1);
  map.set(k, { id: row.id, channelId: row.channelId });
  if (row.channelId) byChannel.set(row.channelId, { id: row.id, guildId: row.guildId, userId: row.userId });
}

export function unmarkQuarantined(guildId: string, userId: string): void {
  const map = load();
  const previous = map.get(key(guildId, userId));
  if (!previous) return;
  map.delete(key(guildId, userId));
  if (previous.channelId) byChannel.delete(previous.channelId);
  const left = (perGuild.get(guildId) ?? 1) - 1;
  if (left > 0) perGuild.set(guildId, left);
  else perGuild.delete(guildId);
}

/** Forget everything, so the next question reads the table again (tests, and a server's data being erased). */
export function resetQuarantineState(): void {
  byMember = null;
  byChannel.clear();
  perGuild.clear();
}
