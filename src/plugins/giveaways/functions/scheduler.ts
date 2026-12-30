import { DiscordAPIError, RESTJSONErrorCodes, type Client } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { getLogger } from "../../../core/logger.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { finishGiveaway, moveMissedRun, processExpiredClaims, recordError, spawnNextOccurrence, startGiveaway } from "./lifecycle.js";
import { lateAllowanceMs } from "./recurrence.js";
import { seriesRule } from "./series.js";
import * as store from "./store.js";

export { finishGiveaway, refreshGiveawayMessage, startGiveaway } from "./lifecycle.js";

const log = getLogger("giveaways");

/** A giveaway left "ending" this long (the bot stopped mid-end) is finished again. Draws are idempotent. */
const STUCK_ENDING_MS = 2 * 60_000;

/** A giveaway that was claimed but never got its post (the bot stopped in between) is posted again after this long. */
const UNPOSTED_MS = 5 * 60_000;

let running = false;

/**
 * Posts every scheduled giveaway whose start has arrived. A repeating one that's too late (see
 * lateAllowanceMs) moves to its next start instead, and it waits while Giveaways is turned off.
 */
export async function processScheduledStarts(client: Client): Promise<void> {
  const now = new Date();
  for (const giveaway of await store.getGiveawaysDueToStart(now)) {
    try {
      const rule = seriesRule(giveaway);
      if (rule && now.getTime() - giveaway.startsAt.getTime() > lateAllowanceMs(rule)) {
        await moveMissedRun(client, giveaway, now);
        continue;
      }
      if (rule && !pluginEnabled(await configManager.getEffectiveConfig(giveaway.guildId), "giveaways")) continue;
      const guild = await client.guilds.fetch(giveaway.guildId).catch(async (error: unknown) => {
        // Only when Dreamliner was removed: an outage isn't the series' fault, and it mustn't stop for one.
        const gone = error instanceof DiscordAPIError && (error.code === RESTJSONErrorCodes.UnknownGuild || error.code === RESTJSONErrorCodes.MissingAccess);
        if (gone) await recordError(giveaway, "Dreamliner isn't in the server any more.");
        return null;
      });
      if (!guild) continue;
      await startGiveaway(guild, giveaway);
    } catch (error) {
      log.error(`Failed to start giveaway #${giveaway.id}:`, error);
    }
  }
}

export async function processExpiredClaimWindows(client: Client): Promise<void> {
  for (const giveaway of await store.getGiveawaysWithExpiredClaims(new Date())) {
    try {
      await processExpiredClaims(client, giveaway);
    } catch (error) {
      log.error(`Failed to process the claim window for giveaway #${giveaway.id}:`, error);
    }
  }
}

/**
 * One scheduler pass: starts, ends (including any that came due while the bot was offline),
 * recovers giveaways stuck mid-end, expires claim windows and schedules missing next runs.
 * Runs every 30s and once on boot. Passes never overlap.
 */
export async function processDueGiveaways(client: Client): Promise<void> {
  if (running) return;
  running = true;
  try {
    await store.requeueUnposted(new Date(Date.now() - UNPOSTED_MS));
    await processScheduledStarts(client);

    for (const row of await store.getDueGiveaways(new Date())) {
      const claimed = await store.claimGiveawayForEnding(row.id);
      if (!claimed) continue;
      try {
        await finishGiveaway(client, claimed);
      } catch (error) {
        log.error(`Failed to end giveaway #${row.id}:`, error);
      }
    }

    for (const stuck of await store.getStuckEnding(new Date(Date.now() - STUCK_ENDING_MS))) {
      try {
        log.warn(`Giveaway #${stuck.id} was left mid-end; finishing it.`);
        await finishGiveaway(client, stuck);
      } catch (error) {
        log.error(`Failed to recover giveaway #${stuck.id}:`, error);
      }
    }

    await processExpiredClaimWindows(client);

    for (const ended of await store.getRecurringWithoutNext()) {
      await spawnNextOccurrence(ended).catch((error) => log.error(`Failed to schedule the next run of giveaway #${ended.id}:`, error));
    }
  } finally {
    running = false;
  }
}
