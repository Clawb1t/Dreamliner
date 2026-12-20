/**
 * Sharding: the bot runs several gateway shards inside this one process (discord.js internal
 * sharding), so everything else (the dashboard bridge, schedulers, caches, the database) stays a
 * single instance exactly as before. Each shard is its own gateway connection with its own guilds,
 * heartbeat and rate limits; guild.shardId says which one a server is on.
 *
 * SHARD_COUNT in .env sets the exact number of shards. Without it, DEFAULT_SHARDS is used. Either
 * way it's never fewer than Discord's recommended count, since Discord refuses a shard that
 * carries too many servers.
 */
import { fetchRecommendedShardCount } from "discord.js";
import { getLogger } from "./logger.js";

const log = getLogger("sharding");

export const DEFAULT_SHARDS = 3;

export async function resolveShardCount(token: string): Promise<number> {
  const requested = Number(process.env.SHARD_COUNT);
  let recommended = 1;
  try {
    recommended = await fetchRecommendedShardCount(token);
  } catch (error) {
    log.warn("Couldn't fetch Discord's recommended shard count:", error);
  }
  const wanted = Number.isInteger(requested) && requested > 0 ? requested : DEFAULT_SHARDS;
  const count = Math.max(wanted, recommended);
  if (count > wanted) log.warn(`${wanted} shards is fewer than Discord requires for this many servers; using ${count}.`);
  log.info(`Starting ${count} shards (Discord recommends ${recommended}).`);
  return count;
}

export function shardIds(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}
