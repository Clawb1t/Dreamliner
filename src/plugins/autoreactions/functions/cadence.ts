import { getLogger } from "../../../core/logger.js";

/**
 * In-memory "every N messages" / cooldown counters for rule-based plugins (Auto Reactions, Auto
 * Replies, Auto Threads). Each matching message used to SELECT its state row and upsert it again;
 * on a busy server that is two blocking queries per message per rule. Now each (guild, rule,
 * channel) row is read from the database once, counted in memory, and written back in batches
 * every few seconds, so the decision logic is unchanged and a restart loses at most the last few
 * seconds of counting.
 */

export type CadenceRow = { messageCount: number; lastTriggeredAt: Date | null };

export type CadenceStore = {
  load(guildId: string, ruleId: number, channelId: string): CadenceRow | undefined;
  save(rows: Array<{ guildId: string; ruleId: number; channelId: string } & CadenceRow>): void;
};

export type CadenceInput = {
  guildId: string;
  ruleId: number;
  channelId: string;
  everyN?: number;
  cooldownSeconds?: number;
};

type Entry = {
  guildId: string;
  ruleId: number;
  channelId: string;
  count: number;
  /** ms since epoch, 0 = never. */
  lastTriggeredAt: number;
  dirty: boolean;
  usedAt: number;
};

const FLUSH_INTERVAL_MS = 10_000;
/** Clean entries unused for this long are dropped (they reload from the database next time). */
const IDLE_EVICT_MS = 30 * 60_000;

export function createCadenceTracker(store: CadenceStore, label: string) {
  const log = getLogger(label);
  const entries = new Map<string, Entry>();
  let timer: NodeJS.Timeout | null = null;

  function flush(): void {
    const now = Date.now();
    const dirty: Entry[] = [];
    for (const [key, entry] of entries) {
      if (entry.dirty) dirty.push(entry);
      else if (now - entry.usedAt > IDLE_EVICT_MS) entries.delete(key);
    }
    if (!dirty.length) return;
    try {
      store.save(
        dirty.map((e) => ({
          guildId: e.guildId,
          ruleId: e.ruleId,
          channelId: e.channelId,
          messageCount: e.count,
          lastTriggeredAt: e.lastTriggeredAt > 0 ? new Date(e.lastTriggeredAt) : null,
        })),
      );
      for (const entry of dirty) entry.dirty = false;
    } catch (error) {
      // Keep them dirty and retry on the next tick.
      log.error("Failed to save cadence state:", error);
    }
  }

  function ensureTimer(): void {
    if (timer) return;
    timer = setInterval(() => {
      flush();
      if (entries.size === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    }, FLUSH_INTERVAL_MS);
    timer.unref?.();
  }

  /** Same decision as the old per-message SELECT + upsert, against the in-memory row. */
  function shouldTrigger(input: CadenceInput): boolean {
    const key = `${input.guildId}:${input.ruleId}:${input.channelId}`;
    const now = Date.now();
    let entry = entries.get(key);
    if (!entry) {
      const row = store.load(input.guildId, input.ruleId, input.channelId);
      entry = {
        guildId: input.guildId,
        ruleId: input.ruleId,
        channelId: input.channelId,
        count: row?.messageCount ?? 0,
        lastTriggeredAt: row?.lastTriggeredAt?.getTime() ?? 0,
        dirty: false,
        usedAt: now,
      };
      entries.set(key, entry);
    }
    ensureTimer();
    entry.usedAt = now;

    const nextCount = entry.count + 1;
    entry.count = nextCount;
    entry.dirty = true;

    if (input.cooldownSeconds && input.cooldownSeconds > 0 && entry.lastTriggeredAt > 0) {
      const elapsed = (now - entry.lastTriggeredAt) / 1000;
      if (elapsed < input.cooldownSeconds) return false;
    }

    const triggered = !input.everyN || nextCount % input.everyN === 0;
    if (triggered) entry.lastTriggeredAt = now;
    return triggered;
  }

  return { shouldTrigger, flush };
}
