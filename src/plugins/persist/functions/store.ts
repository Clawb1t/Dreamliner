import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { persistedMessages } from "../../../db/schema.js";

export type PersistedMessageRow = {
  guildId: string;
  channelId: string;
  messageId: string;
};

/**
 * Per-guild set of channel ids that have a tracked sticky row, so message deletes in every
 * other channel (nearly all of them) skip the DB lookup. Loaded lazily per guild, kept in sync
 * by the writers below, and refreshed after a TTL in case rows change outside this module.
 */
const TRACKED_CHANNELS_TTL_MS = 10 * 60_000;
const trackedChannels = new Map<string, { ids: Set<string>; loadedAt: number }>();

function loadTrackedChannels(guildId: string): Set<string> {
  const cached = trackedChannels.get(guildId);
  if (cached && Date.now() - cached.loadedAt < TRACKED_CHANNELS_TTL_MS) return cached.ids;
  const rows = getDb()
    .select({ channelId: persistedMessages.channelId })
    .from(persistedMessages)
    .where(eq(persistedMessages.guildId, guildId))
    .all();
  const ids = new Set(rows.map((row) => row.channelId));
  trackedChannels.set(guildId, { ids, loadedAt: Date.now() });
  return ids;
}

/** Cheap check: does this channel have a tracked sticky message at all? */
export function hasPersistedChannel(guildId: string, channelId: string): boolean {
  return loadTrackedChannels(guildId).has(channelId);
}

export async function listPersistedMessages(guildId: string): Promise<PersistedMessageRow[]> {
  const rows = await getDb().select().from(persistedMessages).where(eq(persistedMessages.guildId, guildId)).all();
  return rows.map((row) => ({
    guildId: row.guildId,
    channelId: row.channelId,
    messageId: row.messageId,
  }));
}

export async function getPersistedMessage(guildId: string, channelId: string): Promise<PersistedMessageRow | undefined> {
  const row = await getDb()
    .select()
    .from(persistedMessages)
    .where(and(eq(persistedMessages.guildId, guildId), eq(persistedMessages.channelId, channelId)))
    .get();

  if (!row) return undefined;
  return {
    guildId: row.guildId,
    channelId: row.channelId,
    messageId: row.messageId,
  };
}

export async function upsertPersistedMessage(input: {
  guildId: string;
  channelId: string;
  messageId: string;
}): Promise<void> {
  await getDb()
    .insert(persistedMessages)
    .values(input)
    .onConflictDoUpdate({
      target: [persistedMessages.guildId, persistedMessages.channelId],
      set: { messageId: input.messageId },
    });
  trackedChannels.get(input.guildId)?.ids.add(input.channelId);
}

export async function removePersistedMessage(guildId: string, channelId: string): Promise<boolean> {
  const result = await getDb()
    .delete(persistedMessages)
    .where(and(eq(persistedMessages.guildId, guildId), eq(persistedMessages.channelId, channelId)))
    .returning()
    .get();
  trackedChannels.get(guildId)?.ids.delete(channelId);
  return Boolean(result);
}
