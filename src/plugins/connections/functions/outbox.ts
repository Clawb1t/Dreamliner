import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Client } from "discord.js";
import { getDb } from "../../../db/client.js";
import { connectionOutbox } from "../../../db/schema.js";
import { getLogger } from "../../../core/logger.js";
import { configManager } from "../../../config/manager.js";
import { actionRow } from "./actionStore.js";
import { noteAutomation } from "./automationStore.js";
import { MAX_DETAILS } from "./outbound.js";
import { runAction } from "./press.js";
import { runningAutomations, runningConnection } from "./store.js";

/**
 * What an automation sends about something that happened in Dreamliner. It's saved before it's sent, and
 * tried again when the other end is away, so "this giveaway is over" gets there. Each has an id that
 * stays the same, so whoever receives it can tell a second try from a second giveaway.
 */

const log = getLogger("connections");
const MINUTE = 60_000;
/** After it's tried and fails. After the last of them it's dropped. */
const RETRY_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE];
/** When it couldn't be tried at all, because of a limit. */
const HELD_MS = 20_000;
const KEEP_MS = 24 * 60 * MINUTE;
const WAITING_EACH = 100;
/** One button at a time, and this many buttons at once. A server gets few of them, so slow ones can't hold up everybody else. */
const AT_ONCE = 30;
const AT_ONCE_EACH = 2;

export type Parcel = { automation: { id: string; name: string }; trigger: string; note: string; details: Record<string, unknown>; person: { id: string; username: string } | null };

/** Null when it's in. Otherwise why it isn't. */
export function putInOutbox(guildId: string, connectionId: string, actionId: string, parcel: Parcel, now = Date.now()): string | null {
  // Nothing is saved up for a button that has nowhere to send it.
  if (!actionRow(guildId, connectionId, actionId)) return "doesn't have anywhere to send to yet. Enter its address first.";
  const db = getDb();
  const of = and(eq(connectionOutbox.guildId, guildId), eq(connectionOutbox.connectionId, connectionId), eq(connectionOutbox.actionId, actionId));
  if ((db.select({ waiting: sql<number>`count(*)` }).from(connectionOutbox).where(of).get()?.waiting ?? 0) >= WAITING_EACH) return "has too much waiting to be sent, so this was left out.";
  let body = JSON.stringify(parcel);
  if (body.length > MAX_DETAILS + 2_000) body = JSON.stringify({ ...parcel, details: {} });
  db.insert(connectionOutbox).values({ id: randomUUID(), guildId, connectionId, actionId, createdAt: new Date(now), dueAt: new Date(now), body }).run();
  return null;
}

/** The server each button that's sending right now belongs to. */
const busy = new Map<string, string>();
/** When each server last had a turn, so the one that waited longest goes first. */
const served = new Map<string, number>();
let looking: NodeJS.Timeout | null = null;

/** Looks shortly, once, however many are put in at the same time. */
export function emptySoon(client: Client): void {
  looking ??= setTimeout(() => {
    looking = null;
    void emptyOutbox(client).catch((error: unknown) => log.warn("Sending failed:", error));
  }, 50).unref();
}

/** Sends what's due: the oldest of each button. Called every few seconds, and as soon as something is put in. */
export async function emptyOutbox(client: Client, now = Date.now()): Promise<void> {
  const db = getDb();
  const oldest = sql`(select id from (select id, row_number() over (partition by guild_id, connection_id, action_id order by created_at, rowid) as place from connection_outbox where ${lte(connectionOutbox.dueAt, new Date(now))}) where place = 1)`;
  const waiting = db
    .select({ id: connectionOutbox.id, guildId: connectionOutbox.guildId, connectionId: connectionOutbox.connectionId, actionId: connectionOutbox.actionId, createdAt: connectionOutbox.createdAt })
    .from(connectionOutbox)
    .where(inArray(connectionOutbox.id, oldest))
    .all()
    .sort((a, b) => (served.get(a.guildId) ?? 0) - (served.get(b.guildId) ?? 0) || Number(a.createdAt) - Number(b.createdAt));
  if (served.size > 5_000) served.clear();
  await Promise.all(
    waiting.map(async ({ id, guildId, connectionId, actionId }) => {
      const key = `${guildId}:${connectionId}:${actionId}`;
      if (busy.has(key) || busy.size >= AT_ONCE || [...busy.values()].filter((other) => other === guildId).length >= AT_ONCE_EACH) return;
      const row = db.select().from(connectionOutbox).where(eq(connectionOutbox.id, id)).get();
      if (!row) return;
      busy.set(key, guildId);
      served.set(guildId, now);
      try {
        await deliver(client, row, now);
      } catch (error) {
        log.warn(`Sending ${row.id} failed:`, error);
        db.update(connectionOutbox).set({ dueAt: new Date(now + RETRY_MS[1]!) }).where(eq(connectionOutbox.id, row.id)).run();
      } finally {
        busy.delete(key);
      }
    }),
  );
}

async function deliver(client: Client, row: typeof connectionOutbox.$inferSelect, now: number): Promise<void> {
  const db = getDb();
  const drop = () => db.delete(connectionOutbox).where(eq(connectionOutbox.id, row.id)).run();
  const guild = client.guilds.cache.get(row.guildId);
  const connection = guild ? await runningConnection(row.guildId, row.connectionId) : "removed";
  const action = typeof connection === "string" ? undefined : connection.actions.find((item) => item.id === row.actionId);
  // Turned off since: it was meant to stop, so nothing is saved up for when it's back on.
  if (!guild || typeof connection === "string" || !action?.enabled) return void drop();
  const { person, ...parcel } = JSON.parse(row.body) as Parcel;
  const automations = await runningAutomations(row.guildId, await configManager.getEffectiveConfig(row.guildId));
  if (!automations.some((item) => item.id === parcel.automation.id)) return void drop();
  const result = await runAction(guild, connection, action, person, { ...parcel, id: row.id, queued: true });
  const tell = (said: string) => noteAutomation(row.guildId, parcel.automation.id, { lastOk: result.ok, lastResult: said.slice(0, 300) });
  if (result.ok) {
    drop();
    return void tell(`Sent with “${action.label}”. ${result.said}`);
  }
  const tries = row.tries + (result.sent ? 1 : 0);
  const again = result.sent ? RETRY_MS[tries - 1] : HELD_MS;
  if (again === undefined || now - Number(row.createdAt) > KEEP_MS) {
    drop();
    return void tell(`${result.said} It was given up on after ${tries} tries.`);
  }
  db.update(connectionOutbox).set({ tries, dueAt: new Date(now + again) }).where(eq(connectionOutbox.id, row.id)).run();
  if (result.sent) tell(`${result.said} It will be tried again.`);
}
