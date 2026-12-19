import type Database from "better-sqlite3";
import { getDb } from "../../db/client.js";

let testDb: Database.Database | null = null;

/** Tests run against their own in-memory database with migration 0185 applied. */
export function setSiteAnalyticsTestDb(db: Database.Database | null): void {
  testDb = db;
}

/** The raw SQLite handle: the reports are aggregate queries that read best as plain SQL. */
export function analyticsDb(): Database.Database {
  return testDb ?? (getDb() as unknown as { session: { client: Database.Database } }).session.client;
}
