import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { connectionAutomations } from "../../../db/schema.js";
import { createWriteBatcher } from "../../../core/writeBatcher.js";
import { onForget } from "./store.js";

/** When each automation last ran. Kept in memory, because one can run on every message that arrives. */

export type AutomationState = typeof connectionAutomations.$inferSelect;
const keyOf = (guildId: string, id: string) => `${guildId}:${id}`;
let rows: Map<string, AutomationState> | null = null;
const all = () => (rows ??= new Map(getDb().select().from(connectionAutomations).all().map((row) => [keyOf(row.guildId, row.automationId), row])));

const saver = createWriteBatcher<string, AutomationState>({
  name: "connection automations",
  intervalMs: 5_000,
  write: (entries) => {
    for (const [key, row] of entries) {
      // Removed while it waited to be saved.
      if (rows && rows.get(key) !== row) continue;
      const { guildId: _guild, automationId: _id, createdAt: _created, ...rest } = row;
      getDb().insert(connectionAutomations).values(row).onConflictDoUpdate({ target: [connectionAutomations.guildId, connectionAutomations.automationId], set: rest }).run();
    }
  },
});
onForget((guildId) => {
  if (!guildId || !rows) return;
  for (const [key, row] of rows) if (row.guildId === guildId) rows.delete(key);
});

export const automationState = (guildId: string, id: string): AutomationState | null => all().get(keyOf(guildId, id)) ?? null;

export function patchAutomation(guildId: string, id: string, patch: Partial<Omit<AutomationState, "guildId" | "automationId">>, now = new Date()): AutomationState {
  const key = keyOf(guildId, id);
  let row = all().get(key);
  if (!row) all().set(key, (row = { guildId, automationId: id, createdAt: now, lastRunAt: null, lastOk: null, lastResult: null, runs: 0, slot: null }));
  Object.assign(row, patch);
  saver.add(key, row);
  return row;
}

/** How it went, for one that still exists: finishing late mustn't bring back what was erased. */
export function noteAutomation(guildId: string, id: string, patch: Parameters<typeof patchAutomation>[2]): void {
  if (automationState(guildId, id)) patchAutomation(guildId, id, patch);
}

/** Ones that were deleted from the settings are forgotten. New ones start counting from now. */
export function syncAutomations(guildId: string, ids: readonly string[]): void {
  const wanted = new Set(ids);
  for (const [key, row] of all()) {
    if (row.guildId !== guildId || wanted.has(row.automationId)) continue;
    all().delete(key);
    saver.flush();
    getDb().delete(connectionAutomations).where(and(eq(connectionAutomations.guildId, guildId), eq(connectionAutomations.automationId, row.automationId))).run();
  }
  for (const id of ids) if (!automationState(guildId, id)) patchAutomation(guildId, id, {});
}
