/**
 * Bans a restore is putting back. They were logged when they first happened, so the ban handlers
 * (logs, ban evidence) leave them out instead of posting hundreds of old bans as new ones.
 */
const quiet = new Set<string>();
const key = (guildId: string, userId: string) => `${guildId}:${userId}`;

export function expectRestoredBans(guildId: string, userIds: readonly string[]): void {
  for (const id of userIds) quiet.add(key(guildId, id));
  // Long enough for every ban event of the batch to arrive.
  setTimeout(() => {
    for (const id of userIds) quiet.delete(key(guildId, id));
  }, 2 * 60_000).unref();
}

export const isRestoredBan = (guildId: string, userId: string): boolean => quiet.has(key(guildId, userId));
