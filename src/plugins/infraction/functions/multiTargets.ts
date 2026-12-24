/**
 * Who /multi is acting on right now. Discord's audit log credits the bot for every one of those
 * bans and kicks, so without this Incident Response would report the bot itself as an attacker.
 * The run reports itself instead, under the staff member who started it.
 */
const KEEP_AFTER_MS = 60_000;
const targets = new Map<string, Map<string, number>>();

export function holdMultiTargets(guildId: string, userIds: readonly string[]): void {
  const held = targets.get(guildId) ?? new Map<string, number>();
  for (const id of userIds) held.set(id, Number.POSITIVE_INFINITY);
  targets.set(guildId, held);
}

/** Audit log entries can arrive late, so they're kept a little longer once the run is over. */
export function releaseMultiTargets(guildId: string, userIds: readonly string[], now = Date.now()): void {
  const held = targets.get(guildId);
  if (!held) return;
  for (const id of userIds) held.set(id, now + KEEP_AFTER_MS);
  setTimeout(() => {
    for (const [id, until] of held) if (until <= Date.now()) held.delete(id);
    if (held.size === 0 && targets.get(guildId) === held) targets.delete(guildId);
  }, KEEP_AFTER_MS + 1_000).unref?.();
}

export function isMultiTarget(guildId: string, userId: string | null | undefined, now = Date.now()): boolean {
  const until = userId ? targets.get(guildId)?.get(userId) : undefined;
  return until !== undefined && until > now;
}
