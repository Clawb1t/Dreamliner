import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../../../db/client.js";
import { connectionActions } from "../../../db/schema.js";
import { onForget, openText, sealText, syncStates } from "./store.js";

/**
 * Where a connection's buttons send to. An address like that often holds a key that can restart a
 * server, so it's treated like a password: encrypted here, never part of the settings (which are
 * copied into snapshots and backups), and never given back to the dashboard once it's saved.
 */

export const METHODS = ["POST", "PUT", "PATCH", "DELETE", "GET"] as const;
export type Method = (typeof METHODS)[number];

const zTarget = z.object({
  url: z.string(),
  method: z.enum(METHODS),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  body: z.string(),
  /** Signs each request, so whoever gets it can tell it came from this button. */
  secret: z.string(),
});
export type Target = z.infer<typeof zTarget>;
type Row = typeof connectionActions.$inferSelect;

const keyOf = (guildId: string, connectionId: string, actionId: string) => `${guildId}:${connectionId}:${actionId}`;
let rows: Map<string, Row> | null = null;
function all(): Map<string, Row> {
  rows ??= new Map(getDb().select().from(connectionActions).all().map((row) => [keyOf(row.guildId, row.connectionId, row.actionId), row]));
  return rows;
}
onForget(() => (rows = null));

export const actionRow = (guildId: string, connectionId: string, actionId: string): Row | null => all().get(keyOf(guildId, connectionId, actionId)) ?? null;
export const actionRowsOf = (guildId: string, connectionId: string): Row[] => [...all().values()].filter((row) => row.guildId === guildId && row.connectionId === connectionId);

/** Null when there isn't one, or when the bot's secret has changed since it was saved. */
export function targetOf(row: Row | null): Target | null {
  if (!row) return null;
  try {
    return zTarget.parse(JSON.parse(openText(row.sealed)));
  } catch {
    return null;
  }
}

export const newSigningSecret = (): string => `dls_${randomBytes(24).toString("base64url")}`;

/** When buttons that lost their target were last pressed, so adding it again doesn't skip the wait. */
const pressed = new Map<string, Date>();

export function saveTarget(guildId: string, connectionId: string, actionId: string, target: Target): Row {
  const old = actionRow(guildId, connectionId, actionId);
  const row: Row = { guildId, connectionId, actionId, sealed: sealText(JSON.stringify(target)), updatedAt: new Date(), lastPressedAt: old?.lastPressedAt ?? pressed.get(keyOf(guildId, connectionId, actionId)) ?? null, lastResult: old?.lastResult ?? null };
  const { sealed, updatedAt, lastPressedAt } = row;
  getDb().insert(connectionActions).values(row).onConflictDoUpdate({ target: [connectionActions.guildId, connectionActions.connectionId, connectionActions.actionId], set: { sealed, updatedAt, lastPressedAt } }).run();
  // The same object, so a press that's still under way keeps counting towards the wait.
  if (old) return Object.assign(old, { sealed, updatedAt });
  all().set(keyOf(guildId, connectionId, actionId), row);
  return row;
}

/** Follows the saved settings: new connections get an address, deleted ones start their 30 days, and deleted buttons lose their key. */
export function syncSaved(guildId: string, connections: Parameters<typeof syncStates>[1]): ReturnType<typeof syncStates> {
  dropUnusedTargets(guildId, connections);
  return syncStates(guildId, connections);
}

/** A button that was deleted takes its key with it. */
function dropUnusedTargets(guildId: string, connections: readonly { id: string; actions: readonly { id: string }[] }[]): void {
  for (const connection of connections) for (const row of actionRowsOf(guildId, connection.id)) if (!connection.actions.some((action) => action.id === row.actionId)) removeTarget(row);
}

const where = (row: Pick<Row, "guildId" | "connectionId" | "actionId">) => and(eq(connectionActions.guildId, row.guildId), eq(connectionActions.connectionId, row.connectionId), eq(connectionActions.actionId, row.actionId));

export function patchAction(row: Row, patch: Partial<Pick<Row, "lastPressedAt" | "lastResult">>): void {
  Object.assign(row, patch);
  getDb().update(connectionActions).set(patch).where(where(row)).run();
}

export function removeTarget(row: Row): void {
  getDb().delete(connectionActions).where(where(row)).run();
  const key = keyOf(row.guildId, row.connectionId, row.actionId);
  if (pressed.size > 5_000) pressed.clear();
  if (row.lastPressedAt) pressed.set(key, row.lastPressedAt);
  all().delete(key);
}

