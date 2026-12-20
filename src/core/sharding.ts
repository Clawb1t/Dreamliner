/**
 * Sharding: the bot runs several gateway shards inside this one process (discord.js internal
 * sharding), so everything else (the dashboard bridge, schedulers, caches, the database) stays a
 * single instance exactly as before. Each shard is its own gateway connection with its own guilds,
 * heartbeat and rate limits; guild.shardId says which one a server is on.
 *
 * Always at least MIN_SHARDS, or Discord's recommended count if that's higher. SHARD_COUNT in .env
 * can ask for more (never fewer than the minimum or the recommendation).
 */
import { fetchRecommendedShardCount } from "discord.js";
import { getLogger } from "./logger.js";

const log = getLogger("sharding");

export const MIN_SHARDS = 3;

export async function resolveShardCount(token: string): Promise<number> {
  const requested = Number(process.env.SHARD_COUNT);
  let recommended = 1;
  try {
    recommended = await fetchRecommendedShardCount(token);
  } catch (error) {
    log.warn("Couldn't fetch Discord's recommended shard count, using the minimum:", error);
  }
  const count = Math.max(MIN_SHARDS, recommended, Number.isInteger(requested) && requested > 0 ? requested : 0);
  log.info(`Starting ${count} shards (Discord recommends ${recommended}).`);
  return count;
}

export function shardIds(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}
