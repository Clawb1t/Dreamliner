/**
 * Community Health over messages sent before it existed. The bot already stores 42 days of messages
 * (log_messages), so the first start reads those once and the page opens with real history instead
 * of an empty one. Runs in small batches so a large database never stalls the bot.
 */
import { asc, gt, sql } from "drizzle-orm";
import { configManager } from "../../../../config/manager.js";
import { getLogger } from "../../../../core/logger.js";
import { pluginEnabled } from "../../../../core/pluginCommand.js";
import { getDb } from "../../../../db/client.js";
import { communityHealthBackfill, communityHealthDaily, logMessages } from "../../../../db/schema.js";
import { flushCommunityHealth, recordMessageHealth } from "./tally.js";

const log = getLogger("stats");
const BATCH = 500;
const DISCORD_EPOCH = 1_420_070_400_000n;

const sentAt = (messageId: string) => new Date(Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH));
/** Who a stored message speaks to. Stored messages don't say what they reply to, so only mentions count. */
const firstMention = (content: string) => /<@!?(\d{17,20})>/.exec(content)?.[1] ?? null;

/**
 * Call before any live message is counted: everything sent before `cutoff` is read here, everything
 * after it is counted as it arrives, so nothing is counted twice. If the bot stops part way, the
 * next start clears the counts and reads the stored messages again.
 */
export async function backfillCommunityHealth(cutoff = new Date()): Promise<number> {
  const db = getDb();
  if (db.select().from(communityHealthBackfill).get()) return 0;
  db.delete(communityHealthDaily).run();

  const enabled = new Map<string, boolean>();
  let read = 0;
  let cursor = 0;
  for (;;) {
    const rows = db
      .select({
        rowid: sql<number>`rowid`,
        guildId: logMessages.guildId,
        channelId: logMessages.channelId,
        messageId: logMessages.messageId,
        authorId: logMessages.authorId,
        content: logMessages.content,
      })
      .from(logMessages)
      .where(gt(sql`rowid`, cursor))
      .orderBy(asc(sql`rowid`))
      .limit(BATCH)
      .all();
    if (rows.length === 0) break;
    cursor = rows.at(-1)!.rowid;
    for (const row of rows) {
      const at = sentAt(row.messageId);
      if (at >= cutoff) continue;
      let on = enabled.get(row.guildId);
      if (on == null) enabled.set(row.guildId, (on = pluginEnabled(await configManager.getEffectiveConfig(row.guildId), "stats")));
      if (!on) continue;
      recordMessageHealth({ guildId: row.guildId, channelId: row.channelId, authorId: row.authorId, content: row.content, targetId: firstMention(row.content), at });
      read += 1;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  flushCommunityHealth();
  db.insert(communityHealthBackfill).values({ id: 1, finishedAt: new Date(), messages: read }).run();
  if (read) log.info(`Community Health read ${read} stored messages.`);
  return read;
}
