import {
  AuditLogEvent,
  type Guild,
  type GuildAuditLogsEntry,
} from "discord.js";
import { createPruner } from "../../core/mapPrune.js";

type AuditCacheEntry = {
  at: number;
  entries: GuildAuditLogsEntry[];
};

const cache = new Map<string, AuditCacheEntry>();
/** Lookups already on their way, so a burst (a mass role grant) shares one request. */
const inFlight = new Map<string, Promise<GuildAuditLogsEntry[]>>();
const CACHE_TTL_MS = 8_000;
/** Entries hold audit log entries (and the users behind them); drop them once stale. */
const pruneCache = createPruner(cache, (entry, now) => now - entry.at >= CACHE_TTL_MS, 30_000);

async function fetchRecent(
  guild: Guild,
  type: AuditLogEvent,
): Promise<GuildAuditLogsEntry[]> {
  const key = `${guild.id}:${type}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.entries;

  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = (async () => {
    try {
      // 25 entries cost the same request as 6 and cover a burst of changes to different members.
      const logs = await guild.fetchAuditLogs({ type, limit: 25 });
      const entries = [...logs.entries.values()];
      pruneCache();
      cache.set(key, { at: Date.now(), entries });
      return entries;
    } catch {
      // Cache the failure briefly too (e.g. no View Audit Log permission), so a burst doesn't retry each time.
      cache.set(key, { at: Date.now(), entries: hit?.entries ?? [] });
      return hit?.entries ?? [];
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, request);
  return request;
}

function matchEntry(
  entries: GuildAuditLogsEntry[],
  options: {
    targetId?: string | null;
    maxAgeMs?: number;
  },
): GuildAuditLogsEntry | null {
  const maxAgeMs = options.maxAgeMs ?? 15_000;
  const now = Date.now();
  for (const entry of entries) {
    if (options.targetId && entry.targetId !== options.targetId) continue;
    const created = entry.createdTimestamp ?? 0;
    if (created && now - created > maxAgeMs) continue;
    return entry;
  }
  return null;
}

export async function findAuditExecutor(
  guild: Guild,
  type: AuditLogEvent,
  options: { targetId?: string | null; maxAgeMs?: number } = {},
): Promise<{ id: string; name: string | null; reason: string | null } | null> {
  const entries = await fetchRecent(guild, type);
  const entry = matchEntry(entries, options);
  if (!entry?.executorId) return null;
  return {
    id: entry.executorId,
    name: entry.executor?.username ?? null,
    reason: entry.reason ?? null,
  };
}

export async function findKickOrBanReason(
  guild: Guild,
  type: AuditLogEvent.MemberKick | AuditLogEvent.MemberBanAdd,
  targetId: string,
): Promise<{ executorId: string | null; reason: string | null } | null> {
  const entries = await fetchRecent(guild, type);
  const entry = matchEntry(entries, { targetId, maxAgeMs: 20_000 });
  if (!entry) return null;
  return {
    executorId: entry.executorId ?? null,
    reason: entry.reason ?? null,
  };
}
