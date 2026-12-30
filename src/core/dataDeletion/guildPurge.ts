import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { getDb } from "../../db/client.js";
import { forgetStates } from "../../plugins/connections/functions/store.js";

/**
 * Deleting everything Dreamliner stores for one server (a superuser action, usually at the owner's
 * request: core/dataDeletion/requests.ts).
 *
 * Every table with a `guild_id` column is wiped for that server, found from the live schema, so a
 * table added later is covered without touching this file. Two lists adjust that:
 * - KEPT_GUILD_TABLES: rows that aren't the server's to delete (payment records we must keep, and
 *   members' own global history that merely notes where it happened).
 * - CHILD_TABLES: rows without a `guild_id` that belong to a server row (votes on a suggestion,
 *   entries in a giveaway, ...), removed through their parent.
 * Files under data/guild-assets/<guildId>/ (uploads, clips, kit images) go too.
 */

/** Tables with a guild_id that a server deletion leaves alone, and why. */
export const KEPT_GUILD_TABLES: Record<string, string> = {
  guild_one_subscriptions: "Payment record (Premium)",
  guild_one_entitlements: "Payment record (Premium)",
  one_discount_redemptions: "Payment record (Premium)",
  one_gift_redemptions: "Payment record (Premium)",
  stripe_one_seats: "Payment record (Premium)",
  store_credit_ledger: "Payment record (store credits)",
  store_entitlements: "Payment record (store)",
};

/** Rows without a guild_id that hang off a server row. Deleted before their parents. */
export const CHILD_TABLES: Array<{ table: string; column: string; parent: string; parentColumn: string }> = [
  { table: "guild_permission_role_targets", column: "role_id", parent: "guild_permission_roles", parentColumn: "id" },
  { table: "guild_permission_role_grants", column: "role_id", parent: "guild_permission_roles", parentColumn: "id" },
  { table: "suggestion_votes", column: "suggestion_id", parent: "suggestions", parentColumn: "id" },
  { table: "suggestion_comments", column: "suggestion_id", parent: "suggestions", parentColumn: "id" },
  { table: "suggestion_follows", column: "suggestion_id", parent: "suggestions", parentColumn: "id" },
  { table: "voice_clip_participants", column: "clip_id", parent: "voice_clips", parentColumn: "id" },
  { table: "voice_clip_favourites", column: "clip_id", parent: "voice_clips", parentColumn: "id" },
  { table: "voice_clip_collection_items", column: "clip_id", parent: "voice_clips", parentColumn: "id" },
  { table: "voice_clip_reactions", column: "clip_id", parent: "voice_clips", parentColumn: "id" },
  { table: "voice_clip_views", column: "clip_id", parent: "voice_clips", parentColumn: "id" },
  { table: "giveaway_entries", column: "giveaway_id", parent: "giveaways", parentColumn: "id" },
  { table: "giveaway_winners", column: "giveaway_id", parent: "giveaways", parentColumn: "id" },
  { table: "giveaway_draws", column: "giveaway_id", parent: "giveaways", parentColumn: "id" },
  { table: "giveaway_events", column: "giveaway_id", parent: "giveaways", parentColumn: "id" },
  { table: "appeal_events", column: "appeal_id", parent: "appeals", parentColumn: "id" },
  { table: "quarantine_events", column: "quarantine_id", parent: "quarantines", parentColumn: "id" },
  { table: "quarantine_messages", column: "quarantine_id", parent: "quarantines", parentColumn: "id" },
  { table: "message_kit_versions", column: "kit_id", parent: "message_kits", parentColumn: "id" },
  { table: "quiz_live_players", column: "game_id", parent: "quiz_live_games", parentColumn: "id" },
  { table: "quiz_live_answers", column: "game_id", parent: "quiz_live_games", parentColumn: "id" },
  { table: "character_memory_resets", column: "character_id", parent: "characters", parentColumn: "id" },
];

const DEFAULT_ASSETS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "guild-assets");
const GUILD_ID_RE = /^\d{15,22}$/;

let assetsRootOverride: string | null = null;
/** Tests only: where guild files live. */
export function setGuildAssetsRootForTests(root: string | null): void {
  assetsRootOverride = root;
}

function raw(): Database.Database {
  return (getDb() as unknown as { session: { client: Database.Database } }).session.client;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Every table with a guild_id column, minus the kept ones. */
export function purgeableGuildTables(db: Database.Database = raw()): string[] {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => t.name)
    .filter((name) => !(name in KEPT_GUILD_TABLES))
    .filter((name) => (db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string }>).some((c) => c.name === "guild_id"));
}

function folderBytes(path: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files++;
        bytes += statSync(full).size;
      }
    }
  };
  if (existsSync(path)) walk(path);
  return { files, bytes };
}

function guildFolder(guildId: string): string {
  return join(assetsRootOverride ?? DEFAULT_ASSETS_ROOT, guildId);
}

export type GuildDataSummary = {
  guildId: string;
  /** Rows per table, only tables with rows. */
  tables: Record<string, number>;
  totalRows: number;
  files: { files: number; bytes: number };
};

function assertGuildId(guildId: string): void {
  if (!GUILD_ID_RE.test(guildId)) throw new Error("Invalid server ID.");
}

/** What a deletion would remove, without removing it. */
export function previewGuildData(guildId: string): GuildDataSummary {
  assertGuildId(guildId);
  const db = raw();
  const tables: Record<string, number> = {};
  for (const child of CHILD_TABLES) {
    const n = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${quote(child.table)} WHERE ${quote(child.column)} IN (SELECT ${quote(child.parentColumn)} FROM ${quote(child.parent)} WHERE guild_id = ?)`)
        .get(guildId) as { n: number }
    ).n;
    if (n) tables[child.table] = (tables[child.table] ?? 0) + n;
  }
  for (const table of purgeableGuildTables(db)) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)} WHERE guild_id = ?`).get(guildId) as { n: number }).n;
    if (n) tables[table] = n;
  }
  return { guildId, tables, totalRows: Object.values(tables).reduce((a, b) => a + b, 0), files: folderBytes(guildFolder(guildId)) };
}

/** Deletes every row and file Dreamliner holds for the server (see the top of this file). One
 *  transaction for the rows; files after it commits. Returns what was removed. */
export function purgeGuildData(guildId: string): GuildDataSummary {
  assertGuildId(guildId);
  const db = raw();
  const tables: Record<string, number> = {};
  db.transaction(() => {
    for (const child of CHILD_TABLES) {
      const { changes } = db
        .prepare(`DELETE FROM ${quote(child.table)} WHERE ${quote(child.column)} IN (SELECT ${quote(child.parentColumn)} FROM ${quote(child.parent)} WHERE guild_id = ?)`)
        .run(guildId);
      if (changes) tables[child.table] = (tables[child.table] ?? 0) + changes;
    }
    for (const table of purgeableGuildTables(db)) {
      const { changes } = db.prepare(`DELETE FROM ${quote(table)} WHERE guild_id = ?`).run(guildId);
      if (changes) tables[table] = changes;
    }
  })();
  // Its connections are also held in memory, and must stop accepting anything.
  forgetStates(guildId);
  const folder = guildFolder(guildId);
  const files = folderBytes(folder);
  if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  return { guildId, tables, totalRows: Object.values(tables).reduce((a, b) => a + b, 0), files };
}
