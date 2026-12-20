import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { autoreactionState } from "../../../db/schema.js";
import { createCadenceTracker, type CadenceInput } from "./cadence.js";

// Counted in memory and saved in batches (see cadence.ts): no database work per message.
const tracker = createCadenceTracker(
  {
    load(guildId, ruleId, channelId) {
      return getDb()
        .select({ messageCount: autoreactionState.messageCount, lastTriggeredAt: autoreactionState.lastTriggeredAt })
        .from(autoreactionState)
        .where(
          and(
            eq(autoreactionState.guildId, guildId),
            eq(autoreactionState.ruleId, ruleId),
            eq(autoreactionState.channelId, channelId),
          ),
        )
        .get();
    },
    save(rows) {
      const db = getDb();
      db.transaction((tx) => {
        for (const row of rows) {
          tx.insert(autoreactionState)
            .values(row)
            .onConflictDoUpdate({
              target: [autoreactionState.guildId, autoreactionState.ruleId, autoreactionState.channelId],
              set: { messageCount: row.messageCount, lastTriggeredAt: row.lastTriggeredAt },
            })
            .run();
        }
      });
    },
  },
  "autoreactions",
);

export async function shouldTriggerByCadence(input: CadenceInput): Promise<boolean> {
  return tracker.shouldTrigger(input);
}
