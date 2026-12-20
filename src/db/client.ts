import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

let db: ReturnType<typeof drizzle<typeof schema>> | null = null;

export function getDatabasePath(): string {
  const url = process.env.DATABASE_URL ?? "file:./data/dreamliner.db";
  if (url.startsWith("file:")) {
    return url.slice("file:".length);
  }
  throw new Error("Only SQLite file URLs are supported in this version. Set DATABASE_URL=file:./data/dreamliner.db");
}

export function getDb() {
  if (!db) {
    const sqlite = new Database(getDatabasePath());
    sqlite.pragma("journal_mode = WAL");
    // better-sqlite3 is synchronous: every write blocks the whole bot until it finishes. With the
    // default (FULL) each commit also waits for a disk flush, which under a busy server's flood of
    // small writes was most of the bot's time. NORMAL in WAL mode flushes at checkpoints instead:
    // still corruption-safe, and a power cut loses at most the last moment of writes.
    sqlite.pragma("synchronous = NORMAL");
    // Wait briefly instead of failing if a checkpoint or a script holds the lock.
    sqlite.pragma("busy_timeout = 5000");
    // Keep temp tables/sorts in memory and a bigger page cache (32 MB) so hot tables stay in RAM.
    sqlite.pragma("temp_store = MEMORY");
    sqlite.pragma("cache_size = -32000");
    db = drizzle(sqlite, { schema });
  }
  return db;
}

export function closeDb() {
  if (db) {
    const sqlite = (db as unknown as { session: { client: Database.Database } }).session?.client;
    sqlite?.close();
    db = null;
  }
}
