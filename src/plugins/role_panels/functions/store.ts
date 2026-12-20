import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { rolePanelMessages } from "../../../db/schema.js";

/**
 * Per-guild set of Discord message ids that are role panels, so the reaction handler
 * can drop reactions on every other message without a DB query or a REST fetch.
 * Loaded lazily per guild, kept in sync by the writers below, and refreshed after a
 * TTL in case rows change outside this module.
 */
const TRACKED_MESSAGES_TTL_MS = 10 * 60_000;
const trackedMessages = new Map<string, { ids: Set<string>; loadedAt: number }>();

function loadTrackedMessages(guildId: string): Set<string> {
  const cached = trackedMessages.get(guildId);
  if (cached && Date.now() - cached.loadedAt < TRACKED_MESSAGES_TTL_MS) return cached.ids;
  const rows = getDb()
    .select({ messageId: rolePanelMessages.messageId })
    .from(rolePanelMessages)
    .where(eq(rolePanelMessages.guildId, guildId))
    .all();
  const ids = new Set(rows.map((row) => row.messageId));
  trackedMessages.set(guildId, { ids, loadedAt: Date.now() });
  return ids;
}

/** Cheap check: is this Discord message a posted/attached role panel? */
export function isRolePanelMessage(guildId: string, messageId: string): boolean {
  return loadTrackedMessages(guildId).has(messageId);
}

export type RolePanelMessageRow = {
  guildId: string;
  panelId: string;
  channelId: string;
  messageId: string;
  postMode: "bot" | "existing";
  fingerprint: string;
  appliedRoleIds: string[];
};

function toRow(row: typeof rolePanelMessages.$inferSelect): RolePanelMessageRow {
  let appliedRoleIds: string[] = [];
  try {
    const parsed = JSON.parse(row.appliedRoleIds) as unknown;
    if (Array.isArray(parsed)) appliedRoleIds = parsed.filter((v): v is string => typeof v === "string");
  } catch {
    // leave empty on corrupt/legacy data
  }
  return {
    guildId: row.guildId,
    panelId: row.panelId,
    channelId: row.channelId,
    messageId: row.messageId,
    postMode: row.postMode === "existing" ? "existing" : "bot",
    fingerprint: row.fingerprint,
    appliedRoleIds,
  };
}

export async function listRolePanelMessages(guildId: string): Promise<RolePanelMessageRow[]> {
  const rows = await getDb().select().from(rolePanelMessages).where(eq(rolePanelMessages.guildId, guildId)).all();
  return rows.map(toRow);
}

export async function getRolePanelMessage(guildId: string, panelId: string): Promise<RolePanelMessageRow | undefined> {
  const row = await getDb()
    .select()
    .from(rolePanelMessages)
    .where(and(eq(rolePanelMessages.guildId, guildId), eq(rolePanelMessages.panelId, panelId)))
    .get();
  return row ? toRow(row) : undefined;
}

/** Lookup used by the runtime reaction/button handlers to resolve an incoming message to its panel. */
export async function findRolePanelMessageByDiscordMessage(
  guildId: string,
  messageId: string,
): Promise<RolePanelMessageRow | undefined> {
  const row = await getDb()
    .select()
    .from(rolePanelMessages)
    .where(and(eq(rolePanelMessages.guildId, guildId), eq(rolePanelMessages.messageId, messageId)))
    .get();
  return row ? toRow(row) : undefined;
}

export async function upsertRolePanelMessage(input: {
  guildId: string;
  panelId: string;
  channelId: string;
  messageId: string;
  postMode: "bot" | "existing";
  fingerprint?: string;
  appliedRoleIds?: string[];
}): Promise<void> {
  const values = {
    guildId: input.guildId,
    panelId: input.panelId,
    channelId: input.channelId,
    messageId: input.messageId,
    postMode: input.postMode,
    fingerprint: input.fingerprint ?? "",
    appliedRoleIds: JSON.stringify(input.appliedRoleIds ?? []),
  };
  await getDb()
    .insert(rolePanelMessages)
    .values(values)
    .onConflictDoUpdate({
      target: [rolePanelMessages.guildId, rolePanelMessages.panelId],
      set: {
        channelId: values.channelId,
        messageId: values.messageId,
        postMode: values.postMode,
        fingerprint: values.fingerprint,
        appliedRoleIds: values.appliedRoleIds,
      },
    });
  // The panel may have moved to a new message; reload on next check so the old id drops out.
  trackedMessages.delete(input.guildId);
}

export async function removeRolePanelMessage(guildId: string, panelId: string): Promise<void> {
  await getDb()
    .delete(rolePanelMessages)
    .where(and(eq(rolePanelMessages.guildId, guildId), eq(rolePanelMessages.panelId, panelId)));
  trackedMessages.delete(guildId);
}
