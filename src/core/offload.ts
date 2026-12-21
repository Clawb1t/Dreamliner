import { isMainThread, Worker } from "node:worker_threads";
import { getLogger } from "./logger.js";

/**
 * Runs slow database queries on a worker thread.
 *
 * SQLite (better-sqlite3) is synchronous: a query that scans millions of rows blocks the whole
 * process while it runs, so the bot can't answer anything else, including every other website
 * request, which then times out. A function wrapped with `offloaded` runs on a small pool of worker
 * threads instead, each with its own read connection (the database is in WAL mode, so readers don't
 * block the bot's writes), and the main thread just awaits the result.
 *
 * Only for read-only, argument-and-result-is-plain-data functions. The worker finds the function
 * again by module path and export name, so `offloaded` must wrap an *exported* function whose
 * export name equals the name passed here.
 */

const log = getLogger("offload");

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const POOL_SIZE = 2;
const TASK_TIMEOUT_MS = 60_000;
const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";

type Slot = { worker: Worker; pending: Map<number, Pending>; busy: number };
type Pool = { size: number; idleMs: number; slots: Slot[]; idleTimer: NodeJS.Timeout | null };
/** "queries" is the default pool. Heavy jobs that hold memory (image checks) name their own. */
const pools = new Map<string, Pool>([["queries", { size: POOL_SIZE, idleMs: 0, slots: [], idleTimer: null }]]);
let nextId = 1;
let disabled = false;
const counters = { onWorker: 0, fellBack: 0 };

/** How many calls ran on a worker vs fell back to the main thread (for tests and diagnostics). */
export function offloadStats(): { onWorker: number; fellBack: number } {
  return { ...counters };
}

/** Stops a pool's workers once they've had nothing to do for a while, freeing what they hold. */
function scheduleIdleStop(pool: Pool): void {
  if (!pool.idleMs) return;
  if (pool.idleTimer) clearTimeout(pool.idleTimer);
  pool.idleTimer = setTimeout(() => {
    pool.idleTimer = null;
    if (pool.slots.some((slot) => slot.busy > 0)) return;
    for (const slot of pool.slots.splice(0)) void slot.worker.terminate();
  }, pool.idleMs);
  pool.idleTimer.unref();
}

function spawn(pool: Pool): Slot | null {
  try {
    const worker = new Worker(new URL(`./offloadWorker.${ext}`, import.meta.url));
    const slot: Slot = { worker, pending: new Map(), busy: 0 };
    worker.on("message", (message: { id: number; ok: boolean; value?: unknown; error?: string }) => {
      const entry = slot.pending.get(message.id);
      if (!entry) return;
      slot.pending.delete(message.id);
      slot.busy--;
      if (message.ok) entry.resolve(message.value);
      else entry.reject(new Error(message.error ?? "worker task failed"));
    });
    const fail = (error: Error) => {
      for (const entry of slot.pending.values()) entry.reject(error);
      slot.pending.clear();
      slot.busy = 0;
      const index = pool.slots.indexOf(slot);
      if (index !== -1) pool.slots.splice(index, 1);
    };
    worker.on("error", (error) => {
      log.warn(`worker error: ${error.message}`);
      fail(error);
    });
    worker.on("exit", (code) => fail(new Error(`worker exited with code ${code}`)));
    worker.unref();
    return slot;
  } catch (error) {
    log.warn(`couldn't start a worker thread, running heavy queries on the main thread: ${error instanceof Error ? error.message : error}`);
    disabled = true;
    return null;
  }
}

function pickSlot(pool: Pool): Slot | null {
  if (disabled) return null;
  if (pool.slots.length < pool.size) {
    const created = spawn(pool);
    if (created) {
      pool.slots.push(created);
      return created;
    }
    return null;
  }
  return pool.slots.reduce((best, slot) => (slot.busy < best.busy ? slot : best));
}

function poolFor(options: OffloadOptions["pool"]): Pool {
  const name = options?.name ?? "queries";
  let pool = pools.get(name);
  if (!pool) {
    pool = { size: options?.size ?? 1, idleMs: options?.idleMs ?? 0, slots: [], idleTimer: null };
    pools.set(name, pool);
  }
  return pool;
}

function callWorker(modulePath: string, name: string, args: unknown[], options: OffloadOptions = {}): Promise<unknown> {
  const { timeoutMs = TASK_TIMEOUT_MS } = options;
  const pool = poolFor(options.pool);
  const slot = pickSlot(pool);
  if (!slot) return Promise.reject(new Error("no worker available"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (slot.pending.delete(id)) {
        slot.busy--;
        reject(new Error(`${name} timed out on the worker`));
        scheduleIdleStop(pool);
        // A job that never ends would hold up everything behind it: start afresh for the next one.
        if (options.stopOnTimeout) void slot.worker.terminate();
      }
    }, timeoutMs);
    slot.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        scheduleIdleStop(pool);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        scheduleIdleStop(pool);
        reject(error);
      },
    });
    slot.busy++;
    slot.worker.postMessage({ id, modulePath, name, args });
  });
}

export type OffloadOptions = {
  /** How long the worker gets before the call fails (default 60s). */
  timeoutMs?: number;
  /**
   * false: never run on the main thread. A worker failure or timeout rejects instead, and with
   * workers unavailable the call rejects straight away (for CPU-heavy work, like GIF encoding,
   * that would block the bot). Default true.
   */
  mainThreadFallback?: boolean;
  /** Run on a separate set of workers, so slow jobs don't hold up database queries. */
  pool?: { name: string; size: number; /** Stop the workers after this long without work (0 = keep). */ idleMs?: number };
  /** Replace the worker when a call times out, in case it's stuck. */
  stopOnTimeout?: boolean;
};

/**
 * Wraps a read-only async function so that on the main thread it runs on a worker, and inside the
 * worker (or if workers are unavailable) it runs directly. `modulePath` is relative to `src/`
 * without extension, e.g. "plugins/stats/functions/voice".
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function offloaded<F extends (...args: any[]) => Promise<any>>(modulePath: string, name: string, impl: F, options: OffloadOptions = {}): F {
  const fallback = options.mainThreadFallback !== false;
  const wrapped = (...args: Parameters<F>): ReturnType<F> => {
    if (!isMainThread) return impl(...args) as ReturnType<F>;
    if (disabled || process.env.DISABLE_OFFLOAD === "1") {
      if (fallback) return impl(...args) as ReturnType<F>;
      return Promise.reject(new Error(`${name} needs a worker thread`)) as ReturnType<F>;
    }
    return callWorker(modulePath, name, args, options)
      .then((value) => {
        counters.onWorker++;
        return value;
      })
      .catch((error: unknown) => {
      if (!fallback) throw error;
      // A worker problem must never take a page down: fall back to running it here.
      counters.fellBack++;
      log.warn(`${name} fell back to the main thread: ${error instanceof Error ? error.message : error}`);
      return impl(...args);
    }) as ReturnType<F>;
  };
  return wrapped as unknown as F;
}

/** For shutdown and tests. */
export async function stopOffloadWorkers(): Promise<void> {
  const all = [...pools.values()].flatMap((pool) => pool.slots.splice(0));
  await Promise.all(all.map((slot) => slot.worker.terminate()));
}
