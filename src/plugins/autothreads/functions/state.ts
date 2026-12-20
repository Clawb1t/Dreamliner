import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { autothreadState } from "../../../db/schema.js";
import { createCadenceTracker, type CadenceInput } from "../../autoreactions/functions/cadence.js";

// Counted in memory and saved in batches (see cadence.ts): no database work per message.
const tracker = createCadenceTracker(
  {
    load(guildId, ruleId, channelId) {
      return getDb()
        .select({ messageCount: autothreadState.messageCount, lastTriggeredAt: autothreadState.lastTriggeredAt })
        .from(autothreadState)
        .where(
          and(
            eq(autothreadState.guildId, guildId),
            eq(autothreadState.ruleId, ruleId),
            eq(autothreadState.channelId, channelId),
          ),
        )
        .get();
    },
    save(rows) {
      const db = getDb();
      db.transaction((tx) => {
        for (const row of rows) {
          tx.insert(autothreadState)
            .values(row)
            .onConflictDoUpdate({
              target: [autothreadState.guildId, autothreadState.ruleId, autothreadState.channelId],
              set: { messageCount: row.messageCount, lastTriggeredAt: row.lastTriggeredAt },
            })
            .run();
        }
      });
    },
  },
  "autothreads",
);

export async function shouldTriggerAutothreadByCadence(input: CadenceInput): Promise<boolean> {
  return tracker.shouldTrigger(input);
}
