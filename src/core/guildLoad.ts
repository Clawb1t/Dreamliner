/**
 * Which servers are keeping the bot busiest, for the superuser Tracking Pauses page.
 *
 * Two measures per server, in 10-second buckets kept for 5 minutes:
 * - gateway events: every packet Discord sends about the server (messages, voice, members...),
 *   counted by kind. Each one costs parsing and a cache update even with nothing listening, so
 *   this is the truest measure of the load a server brings.
 * - handler time: how long Dreamliner's plugin handlers ran for it (start to finish, so it
 *   includes waiting on Discord or the network, and handlers running at once overlap).
 *
 * Plus the process as a whole: CPU use and event loop delay (how late timers fire, which is what
 * members feel as a slow bot). Recording is a couple of map updates per event; nothing is stored.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";

const BUCKET_MS = 10_000;
const BUCKETS = 30; // 5 minutes

export type LoadGroup = "messages" | "reactions" | "voice" | "members" | "typing" | "channels" | "roles" | "commands" | "other";

type Stat = { events: number; handlerMs: number; handled: number; groups: Partial<Record<LoadGroup, number>> };
type Bucket = { epoch: number; guilds: Map<string, Stat> };

const buckets: Bucket[] = Array.from({ length: BUCKETS }, () => ({ epoch: -1, guilds: new Map() }));

function bucketFor(now: number): Bucket {
  const epoch = Math.floor(now / BUCKET_MS);
  const bucket = buckets[epoch % BUCKETS]!;
  if (bucket.epoch !== epoch) {
    bucket.epoch = epoch;
    bucket.guilds.clear();
  }
  return bucket;
}

function statFor(guildId: string, now: number): Stat {
  const guilds = bucketFor(now).guilds;
  let stat = guilds.get(guildId);
  if (!stat) {
    stat = { events: 0, handlerMs: 0, handled: 0, groups: {} };
    guilds.set(guildId, stat);
  }
  return stat;
}

export function groupForGatewayEvent(type: string): LoadGroup {
  if (type.startsWith("MESSAGE_REACTION")) return "reactions";
  if (type.startsWith("MESSAGE_") || type === "MESSAGE_CREATE") return "messages";
  if (type.startsWith("VOICE_")) return "voice";
  if (type.startsWith("GUILD_MEMBER")) return "members";
  if (type === "TYPING_START") return "typing";
  if (type.startsWith("CHANNEL_") || type.startsWith("THREAD_")) return "channels";
  if (type.startsWith("GUILD_ROLE")) return "roles";
  if (type === "INTERACTION_CREATE") return "commands";
  return "other";
}

// Per shard: every dispatch packet, for the public status page's per-shard activity.
const shardBuckets: Array<{ epoch: number; counts: Map<number, number> }> = Array.from({ length: BUCKETS }, () => ({ epoch: -1, counts: new Map() }));

function recordShardEvent(shardId: number, now: number): void {
  const epoch = Math.floor(now / BUCKET_MS);
  const bucket = shardBuckets[epoch % BUCKETS]!;
  if (bucket.epoch !== epoch) {
    bucket.epoch = epoch;
    bucket.counts.clear();
  }
  bucket.counts.set(shardId, (bucket.counts.get(shardId) ?? 0) + 1);
}

/** Events per minute for each shard over the last minute. */
export function shardEventsPerMinute(now = Date.now()): Map<number, number> {
  const current = Math.floor(now / BUCKET_MS);
  const covered = 5 * BUCKET_MS + (now - current * BUCKET_MS);
  const totals = new Map<number, number>();
  for (const bucket of shardBuckets) {
    const age = current - bucket.epoch;
    if (bucket.epoch < 0 || age < 0 || age > 5) continue;
    for (const [shardId, n] of bucket.counts) totals.set(shardId, (totals.get(shardId) ?? 0) + n);
  }
  for (const [shardId, n] of totals) totals.set(shardId, Math.round((n / covered) * 60_000));
  return totals;
}

/** Every gateway packet (client "raw" event, which also passes the shard it came in on). */
export function recordGatewayEvent(packet: { t?: string | null; d?: unknown }, shardId?: number, now = Date.now()): void {
  if (!packet.t) return;
  if (typeof shardId === "number") recordShardEvent(shardId, now);
  if (!packet.d || typeof packet.d !== "object") return;
  const d = packet.d as { guild_id?: unknown };
  if (typeof d.guild_id !== "string") return;
  const stat = statFor(d.guild_id, now);
  stat.events++;
  const group = groupForGatewayEvent(packet.t);
  stat.groups[group] = (stat.groups[group] ?? 0) + 1;
}

// Per plugin handler (e.g. "stats:messageCreate"), across every server: how often it ran, how long
// its synchronous part blocked the bot (pure CPU, before its first await) and how long it took in all.
type HandlerStat = { calls: number; syncMs: number; wallMs: number; maxSyncMs: number };
const handlerBuckets: Array<{ epoch: number; handlers: Map<string, HandlerStat> }> = Array.from({ length: BUCKETS }, () => ({ epoch: -1, handlers: new Map() }));

/** One plugin handler run (any server, or none), with its blocking and total time. */
export function recordPluginHandler(key: string, syncMs: number, wallMs: number, now = Date.now()): void {
  const epoch = Math.floor(now / BUCKET_MS);
  const bucket = handlerBuckets[epoch % BUCKETS]!;
  if (bucket.epoch !== epoch) {
    bucket.epoch = epoch;
    bucket.handlers.clear();
  }
  let stat = bucket.handlers.get(key);
  if (!stat) {
    stat = { calls: 0, syncMs: 0, wallMs: 0, maxSyncMs: 0 };
    bucket.handlers.set(key, stat);
  }
  stat.calls++;
  stat.syncMs += syncMs;
  stat.wallMs += wallMs;
  if (syncMs > stat.maxSyncMs) stat.maxSyncMs = syncMs;
}

export type PluginHandlerRow = { key: string; callsPerMin: number; syncMsPerMin: number; wallMsPerMin: number; avgSyncMs: number; maxSyncMs: number };

/** Plugin handlers over the last 5 minutes, the most blocking first. */
export function pluginHandlerReport(limit = 15, now = Date.now()): PluginHandlerRow[] {
  const current = Math.floor(now / BUCKET_MS);
  const covered = (BUCKETS - 1) * BUCKET_MS + (now - current * BUCKET_MS);
  const totals = new Map<string, HandlerStat>();
  for (const bucket of handlerBuckets) {
    const age = current - bucket.epoch;
    if (bucket.epoch < 0 || age < 0 || age >= BUCKETS) continue;
    for (const [key, stat] of bucket.handlers) {
      const t = totals.get(key) ?? { calls: 0, syncMs: 0, wallMs: 0, maxSyncMs: 0 };
      t.calls += stat.calls;
      t.syncMs += stat.syncMs;
      t.wallMs += stat.wallMs;
      t.maxSyncMs = Math.max(t.maxSyncMs, stat.maxSyncMs);
      totals.set(key, t);
    }
  }
  const perMin = (n: number) => (n / covered) * 60_000;
  return [...totals.entries()]
    .map(([key, t]) => ({
      key,
      callsPerMin: Math.round(perMin(t.calls)),
      syncMsPerMin: Math.round(perMin(t.syncMs)),
      wallMsPerMin: Math.round(perMin(t.wallMs)),
      avgSyncMs: t.calls ? Math.round((t.syncMs / t.calls) * 100) / 100 : 0,
      maxSyncMs: Math.round(t.maxSyncMs * 10) / 10,
    }))
    .sort((a, b) => b.syncMsPerMin - a.syncMsPerMin || b.wallMsPerMin - a.wallMsPerMin)
    .slice(0, limit);
}

/** One plugin handler run for a server, and how long it took. */
export function recordHandlerTime(guildId: string, ms: number, now = Date.now()): void {
  const stat = statFor(guildId, now);
  stat.handled++;
  stat.handlerMs += ms;
}

// -- The process as a whole ----------------------------------------------------------------------

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
let loopStarted = false;
let lastCpu = process.cpuUsage();
let lastCpuAt = Date.now();
let lastSample = { cpuPercent: 0, loopDelayMeanMs: 0, loopDelayP99Ms: 0, at: 0 };

function sampleProcess(): typeof lastSample {
  if (!loopStarted) {
    loopDelay.enable();
    loopStarted = true;
  }
  const now = Date.now();
  // Re-sample at most every few seconds so polling the page doesn't make the numbers jumpy.
  if (now - lastSample.at < 3_000 && lastSample.at) return lastSample;
  const cpu = process.cpuUsage(lastCpu);
  const elapsedMs = Math.max(1, now - lastCpuAt);
  lastCpu = process.cpuUsage();
  lastCpuAt = now;
  lastSample = {
    cpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10,
    loopDelayMeanMs: Math.round((loopDelay.mean / 1e6) * 10) / 10,
    loopDelayP99Ms: Math.round((loopDelay.percentile(99) / 1e6) * 10) / 10,
    at: now,
  };
  loopDelay.reset();
  return lastSample;
}

/** Starts the event loop monitor, so the first report already has a reading. */
export function startGuildLoadMonitor(): void {
  sampleProcess();
}

// -- Report --------------------------------------------------------------------------------------

export type GuildLoadRow = {
  guildId: string;
  /** Per minute, over the last minute and the last 5 minutes. */
  eventsPerMin: number;
  eventsPerMin5: number;
  handlerMsPerMin: number;
  handlerMsPerMin5: number;
  /** Share of the last 5 minutes' events, biggest first. */
  groups: Array<{ group: LoadGroup; share: number }>;
};

export type GuildLoadReport = {
  process: { cpuPercent: number; loopDelayMeanMs: number; loopDelayP99Ms: number };
  totals: { eventsPerMin: number; eventsPerMin5: number; guildsActive: number };
  guilds: GuildLoadRow[];
};

export function buildGuildLoadReport(limit = 15, now = Date.now()): GuildLoadReport {
  const current = Math.floor(now / BUCKET_MS);
  // The current bucket is part-way through, so rates use the time actually covered.
  const partialMs = now - current * BUCKET_MS;
  const covered1 = 5 * BUCKET_MS + partialMs;
  const covered5 = (BUCKETS - 1) * BUCKET_MS + partialMs;

  type Acc = { events1: number; events5: number; ms1: number; ms5: number; groups: Partial<Record<LoadGroup, number>> };
  const acc = new Map<string, Acc>();
  let events1 = 0;
  let events5 = 0;
  for (const bucket of buckets) {
    const age = current - bucket.epoch;
    if (bucket.epoch < 0 || age < 0 || age >= BUCKETS) continue;
    const inLastMinute = age <= 5;
    for (const [guildId, stat] of bucket.guilds) {
      let a = acc.get(guildId);
      if (!a) {
        a = { events1: 0, events5: 0, ms1: 0, ms5: 0, groups: {} };
        acc.set(guildId, a);
      }
      a.events5 += stat.events;
      a.ms5 += stat.handlerMs;
      events5 += stat.events;
      if (inLastMinute) {
        a.events1 += stat.events;
        a.ms1 += stat.handlerMs;
        events1 += stat.events;
      }
      for (const [group, n] of Object.entries(stat.groups) as Array<[LoadGroup, number]>) a.groups[group] = (a.groups[group] ?? 0) + n;
    }
  }

  const perMin = (n: number, covered: number) => Math.round((n / covered) * 60_000 * 10) / 10;
  const rows: GuildLoadRow[] = [...acc.entries()].map(([guildId, a]) => {
    const total = Object.values(a.groups).reduce((sum, n) => sum + (n ?? 0), 0) || 1;
    return {
      guildId,
      eventsPerMin: perMin(a.events1, covered1),
      eventsPerMin5: perMin(a.events5, covered5),
      handlerMsPerMin: Math.round(perMin(a.ms1, covered1)),
      handlerMsPerMin5: Math.round(perMin(a.ms5, covered5)),
      groups: (Object.entries(a.groups) as Array<[LoadGroup, number]>)
        .map(([group, n]) => ({ group, share: Math.round((n / total) * 1000) / 10 }))
        .sort((x, y) => y.share - x.share)
        .slice(0, 4),
    };
  });
  // Busiest right now first; the 5-minute figure breaks ties and keeps a server that just went quiet visible.
  rows.sort((x, y) => y.eventsPerMin - x.eventsPerMin || y.eventsPerMin5 - x.eventsPerMin5 || y.handlerMsPerMin5 - x.handlerMsPerMin5);

  const { cpuPercent, loopDelayMeanMs, loopDelayP99Ms } = sampleProcess();
  return {
    process: { cpuPercent, loopDelayMeanMs, loopDelayP99Ms },
    totals: { eventsPerMin: perMin(events1, covered1), eventsPerMin5: perMin(events5, covered5), guildsActive: acc.size },
    guilds: rows.slice(0, Math.max(1, Math.min(50, limit))),
  };
}

/** Tests only. */
export function resetGuildLoadForTests(): void {
  for (const bucket of buckets) {
    bucket.epoch = -1;
    bucket.guilds.clear();
  }
  for (const bucket of shardBuckets) {
    bucket.epoch = -1;
    bucket.counts.clear();
  }
  for (const bucket of handlerBuckets) {
    bucket.epoch = -1;
    bucket.handlers.clear();
  }
}
