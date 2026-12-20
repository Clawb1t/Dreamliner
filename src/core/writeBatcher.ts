/**
 * Collects small database writes in memory and saves them together, in one transaction, every
 * moment or so. better-sqlite3 is synchronous, so every separate write blocks the whole bot; a busy
 * server sending thousands of messages a minute turned that into most of the bot's time. One
 * transaction of a few hundred rows costs about the same as a single write.
 *
 * Every batcher is flushed on shutdown (SIGINT/SIGTERM/beforeExit), so a clean restart loses
 * nothing. A crash can lose up to one interval of counts, which is fine for stats and history.
 */
import { getDb } from "../db/client.js";
import { getLogger } from "./logger.js";

const log = getLogger("core");

type Flushable = { name: string; flush: () => void };
const all = new Set<Flushable>();
let hooked = false;

function hookShutdown(): void {
  if (hooked) return;
  hooked = true;
  const flushAll = () => {
    for (const batcher of all) batcher.flush();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      flushAll();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  }
  process.once("beforeExit", flushAll);
}

export type WriteBatcher<K, V> = {
  /** Adds or merges an entry; `merge` folds a new value into one already waiting under the same key. */
  add(key: K, value: V): void;
  /** The value waiting to be written under `key`, if any (so reads can see unsaved writes). */
  peek(key: K): V | undefined;
  /** Drops a waiting entry (e.g. it was deleted before it was saved). */
  discard(key: K): boolean;
  /** Writes everything now. */
  flush(): void;
  readonly size: number;
};

/**
 * A keyed batcher: entries with the same key are merged while they wait (a counter adds up, a
 * snapshot keeps the latest), then `write` saves them all inside one transaction.
 */
export function createWriteBatcher<K, V>(options: {
  name: string;
  intervalMs: number;
  /** Write early once this many entries are waiting. */
  maxEntries?: number;
  merge?: (existing: V, next: V) => V;
  write: (entries: Array<[K, V]>) => void;
}): WriteBatcher<K, V> {
  const pending = new Map<K, V>();
  let timer: NodeJS.Timeout | null = null;
  const maxEntries = options.maxEntries ?? 2_000;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending.size) return;
    const entries = [...pending.entries()];
    pending.clear();
    try {
      getDb().transaction(() => options.write(entries));
    } catch (error) {
      // The database was already closed (shutdown, tests): nothing more can be saved.
      if (error instanceof Error && /not open/i.test(error.message)) return;
      log.error(`Couldn't save ${entries.length} batched ${options.name} write(s):`, error);
    }
  };

  const batcher: WriteBatcher<K, V> = {
    add(key, value) {
      const existing = pending.get(key);
      pending.set(key, existing !== undefined && options.merge ? options.merge(existing, value) : value);
      if (pending.size >= maxEntries) {
        flush();
        return;
      }
      if (!timer) {
        timer = setTimeout(flush, options.intervalMs);
        timer.unref();
      }
    },
    peek: (key) => pending.get(key),
    discard: (key) => pending.delete(key),
    flush,
    get size() {
      return pending.size;
    },
  };
  all.add({ name: options.name, flush });
  hookShutdown();
  return batcher;
}

/** Runs `flush` on shutdown and with flushAllWriteBatchers, for write queues that aren't a batcher. */
export function registerShutdownFlush(name: string, flush: () => void): void {
  all.add({ name, flush });
  hookShutdown();
}

/** Flushes every batcher now (tests, and anything that must read its own writes straight away). */
export function flushAllWriteBatchers(): void {
  for (const batcher of all) batcher.flush();
}
