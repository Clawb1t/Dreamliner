import type { Client } from "discord.js";
import { fetchMemberCached } from "./people.js";

export type MemberGuild = { id: string; name: string; icon: string | null; banner: string | null; memberCount: number };

const CACHE_MS = 2 * 60_000;
const CONCURRENCY = 6;
const cache = new Map<string, { until: number; value: Promise<MemberGuild[]> }>();

/**
 * Every server Dreamliner is in that `userId` is a member of, sorted by name (superusers too: this
 * is "your servers", not "every server you could open"). The result is remembered for two minutes per user, and the
 * member lookups themselves are cached by fetchMemberCached, so repeat calls are cheap.
 */
export function listMemberGuilds(client: Client, userId: string): Promise<MemberGuild[]> {
  const now = Date.now();
  const hit = cache.get(userId);
  if (hit && hit.until > now) return hit.value;

  const value = (async () => {
    const guilds = [...client.guilds.cache.values()];
    const shape = (g: (typeof guilds)[number]): MemberGuild => ({ id: g.id, name: g.name, icon: g.icon, banner: g.banner, memberCount: g.memberCount });

    const found: MemberGuild[] = [];
    let next = 0;
    const worker = async () => {
      while (next < guilds.length) {
        const guild = guilds[next++]!;
        const member = guild.members.cache.get(userId) ?? (await fetchMemberCached(guild, userId).catch(() => null));
        if (member) found.push(shape(guild));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, guilds.length) }, worker));
    return found.sort((a, b) => a.name.localeCompare(b.name));
  })();

  cache.set(userId, { until: now + CACHE_MS, value });
  value.catch(() => cache.delete(userId));
  if (cache.size > 2000) {
    for (const [key, entry] of cache) if (entry.until <= now) cache.delete(key);
  }
  return value;
}
