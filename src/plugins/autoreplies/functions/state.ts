import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { autoreplyState } from "../../../db/schema.js";
import { createCadenceTracker, type CadenceInput } from "../../autoreactions/functions/cadence.js";

// Counted in memory and saved in batches (see cadence.ts): no database work per message.
const tracker = createCadenceTracker(
  {
    load(guildId, ruleId, channelId) {
      return getDb()
        .select({ messageCount: autoreplyState.messageCount, lastTriggeredAt: autoreplyState.lastTriggeredAt })
        .from(autoreplyState)
        .where(
          and(
            eq(autoreplyState.guildId, guildId),
            eq(autoreplyState.ruleId, ruleId),
            eq(autoreplyState.channelId, channelId),
          ),
        )
        .get();
    },
    save(rows) {
      const db = getDb();
      db.transaction((tx) => {
        for (const row of rows) {
          tx.insert(autoreplyState)
            .values(row)
            .onConflictDoUpdate({
              target: [autoreplyState.guildId, autoreplyState.ruleId, autoreplyState.channelId],
              set: { messageCount: row.messageCount, lastTriggeredAt: row.lastTriggeredAt },
            })
            .run();
        }
      });
    },
  },
  "autoreplies",
);

export async function shouldTriggerAutoreplyByCadence(input: CadenceInput): Promise<boolean> {
  return tracker.shouldTrigger(input);
}
