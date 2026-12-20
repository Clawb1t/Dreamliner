import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { reactionRoleMappings } from "../../../db/schema.js";

/**
 * Per-guild set of message ids that carry reaction-role mappings, so the reaction
 * handlers can drop the (very common) reactions on every other message without a
 * DB query or a REST fetch. Loaded lazily per guild, kept in sync by the writers
 * below, and refreshed after a TTL in case rows change outside this module.
 */
const TRACKED_MESSAGES_TTL_MS = 10 * 60_000;
const trackedMessages = new Map<string, { ids: Set<string>; loadedAt: number }>();

function loadTrackedMessages(guildId: string): Set<string> {
  const cached = trackedMessages.get(guildId);
  if (cached && Date.now() - cached.loadedAt < TRACKED_MESSAGES_TTL_MS) return cached.ids;
  const rows = getDb()
    .selectDistinct({ messageId: reactionRoleMappings.messageId })
    .from(reactionRoleMappings)
    .where(eq(reactionRoleMappings.guildId, guildId))
    .all();
  const ids = new Set(rows.map((row) => row.messageId));
  trackedMessages.set(guildId, { ids, loadedAt: Date.now() });
  return ids;
}

/** Cheap check: does this message have any reaction-role mapping at all? */
export function isReactionRoleMessage(guildId: string, messageId: string): boolean {
  return loadTrackedMessages(guildId).has(messageId);
}

export type ReactionRoleMapping = {
  guildId: string;
  messageId: string;
  emoji: string;
  roleId: string;
  removeOnUnreact: boolean;
};

export async function getReactionRoleMapping(
  guildId: string,
  messageId: string,
  emoji: string,
): Promise<ReactionRoleMapping | undefined> {
  const row = await getDb()
    .select()
    .from(reactionRoleMappings)
    .where(
      and(
        eq(reactionRoleMappings.guildId, guildId),
        eq(reactionRoleMappings.messageId, messageId),
        eq(reactionRoleMappings.emoji, emoji),
      ),
    )
    .get();

  if (!row) return undefined;
  return {
    guildId: row.guildId,
    messageId: row.messageId,
    emoji: row.emoji,
    roleId: row.roleId,
    removeOnUnreact: row.removeOnUnreact,
  };
}

export async function listReactionRoleMappings(guildId: string, messageId: string): Promise<ReactionRoleMapping[]> {
  const rows = await getDb()
    .select()
    .from(reactionRoleMappings)
    .where(and(eq(reactionRoleMappings.guildId, guildId), eq(reactionRoleMappings.messageId, messageId)))
    .all();

  return rows.map((row) => ({
    guildId: row.guildId,
    messageId: row.messageId,
    emoji: row.emoji,
    roleId: row.roleId,
    removeOnUnreact: row.removeOnUnreact,
  }));
}

export async function createReactionRoleMapping(input: ReactionRoleMapping): Promise<void> {
  await getDb()
    .insert(reactionRoleMappings)
    .values({
      guildId: input.guildId,
      messageId: input.messageId,
      emoji: input.emoji,
      roleId: input.roleId,
      removeOnUnreact: input.removeOnUnreact,
    })
    .onConflictDoUpdate({
      target: [reactionRoleMappings.guildId, reactionRoleMappings.messageId, reactionRoleMappings.emoji],
      set: {
        roleId: input.roleId,
        removeOnUnreact: input.removeOnUnreact,
      },
    });
  trackedMessages.get(input.guildId)?.ids.add(input.messageId);
}

export async function deleteReactionRoleMapping(guildId: string, messageId: string, emoji: string): Promise<boolean> {
  const result = await getDb()
    .delete(reactionRoleMappings)
    .where(
      and(
        eq(reactionRoleMappings.guildId, guildId),
        eq(reactionRoleMappings.messageId, messageId),
        eq(reactionRoleMappings.emoji, emoji),
      ),
    );
  // Other emojis may still map on this message; drop the cache so the next check reloads.
  trackedMessages.delete(guildId);
  return (result.changes ?? 0) > 0;
}

export async function deleteReactionRoleMappingsForMessage(guildId: string, messageId: string): Promise<number> {
  const result = await getDb()
    .delete(reactionRoleMappings)
    .where(and(eq(reactionRoleMappings.guildId, guildId), eq(reactionRoleMappings.messageId, messageId)));
  trackedMessages.get(guildId)?.ids.delete(messageId);
  return result.changes ?? 0;
}

export async function findReactionRoleMappingByReaction(
  guildId: string,
  messageId: string,
  emoji: import("discord.js").MessageReaction["emoji"],
): Promise<ReactionRoleMapping | undefined> {
  const mappings = await listReactionRoleMappings(guildId, messageId);
  const { emojiKeysMatch } = await import("../../../core/emoji.js");
  return mappings.find((m) => emojiKeysMatch(m.emoji, emoji));
}
