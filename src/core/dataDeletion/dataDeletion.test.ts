import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-deletion-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../db/client.js");
const purge = await import("./guildPurge.js");
const erasure = await import("./accountErasure.js");
const requests = await import("./requests.js");
const ghost = await import("../privacy/ghostMode.js");

const raw = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;

after(() => {
  try {
    raw().close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* Windows can hold the file a moment longer */
  }
});

const GUILD = "400000000000000001";
const OTHER = "400000000000000002";
const ALICE = "400000000000000011";
const BOB = "400000000000000012";

const cols = (table: string) => (raw().prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name);
const tableExists = (table: string) => Boolean(raw().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table));
const count = (sql: string, ...args: unknown[]) => (raw().prepare(sql).get(...args) as { n: number }).n;

describe("server data purge", () => {
  it("the kept and child table lists match the real schema", () => {
    for (const table of Object.keys(purge.KEPT_GUILD_TABLES)) {
      assert.ok(tableExists(table), `${table} is listed as kept but doesn't exist`);
      assert.ok(cols(table).includes("guild_id"), `${table} has no guild_id`);
    }
    for (const child of purge.CHILD_TABLES) {
      assert.ok(cols(child.table).includes(child.column), `${child.table}.${child.column}`);
      assert.ok(cols(child.parent).includes(child.parentColumn), `${child.parent}.${child.parentColumn}`);
      assert.ok(cols(child.parent).includes("guild_id"), `${child.parent} has no guild_id`);
      assert.ok(!cols(child.table).includes("guild_id"), `${child.table} has its own guild_id, list it nowhere`);
    }
    assert.ok(purge.purgeableGuildTables().includes("guild_configs"));
    assert.ok(!purge.purgeableGuildTables().includes("guild_one_entitlements"));
  });

  it("deletes the server's rows, child rows and files, and leaves other servers alone", () => {
    const db = raw();
    db.prepare("INSERT INTO guild_message_counts (guild_id, user_id, count) VALUES (?, ?, 5), (?, ?, 7)").run(GUILD, ALICE, OTHER, ALICE);
    const role = db.prepare("INSERT INTO guild_permission_roles (guild_id, name, created_at, updated_at) VALUES (?, 'Helpers', 0, 0) RETURNING id").get(GUILD) as { id: number };
    db.prepare("INSERT INTO guild_permission_role_grants (role_id, grant_key) VALUES (?, 'can_x')").run(role.id);

    const root = join(scratchDir, "assets");
    mkdirSync(join(root, GUILD, "files"), { recursive: true });
    writeFileSync(join(root, GUILD, "files", "a.png"), "1234");
    mkdirSync(join(root, OTHER), { recursive: true });
    writeFileSync(join(root, OTHER, "b.png"), "1");
    purge.setGuildAssetsRootForTests(root);

    const preview = purge.previewGuildData(GUILD);
    assert.equal(preview.tables.guild_message_counts, 1);
    assert.equal(preview.tables.guild_permission_role_grants, 1);
    assert.equal(preview.files.files, 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM guild_message_counts"), 2, "preview deletes nothing");

    const done = purge.purgeGuildData(GUILD);
    assert.equal(done.totalRows, preview.totalRows);
    assert.equal(count("SELECT COUNT(*) AS n FROM guild_message_counts WHERE guild_id = ?", GUILD), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM guild_message_counts WHERE guild_id = ?", OTHER), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM guild_permission_role_grants"), 0);
    assert.ok(!existsSync(join(root, GUILD)));
    assert.ok(existsSync(join(root, OTHER, "b.png")));
    purge.setGuildAssetsRootForTests(null);
  });

  it("refuses anything that isn't a server ID", () => {
    assert.throws(() => purge.purgeGuildData("1 OR 1=1"));
  });
});

describe("erasure grace period", () => {
  it("hides a pending account from others, restores on cancel, erases once due", async () => {
    const now = Date.now();
    raw().prepare("INSERT INTO user_message_counts (user_id, count) VALUES (?, 42)").run(ALICE);
    const pending = erasure.scheduleAccountErasure(ALICE, now);
    assert.equal(pending.purgeAfter - now, erasure.ERASURE_GRACE_DAYS * 86_400_000);
    assert.equal(ghost.canViewCrossServerData(BOB, ALICE), "hidden");
    assert.equal(ghost.canViewCrossServerData(ALICE, ALICE), "live");
    assert.ok(ghost.listHiddenFromLeaderboards().has(ALICE));

    // A second request keeps the first date.
    assert.equal(erasure.scheduleAccountErasure(ALICE, now + 5000).purgeAfter, pending.purgeAfter);

    assert.deepEqual(await erasure.runDueErasures(now + 1000), [], "not due yet");
    assert.equal(erasure.cancelAccountErasure(ALICE), true);
    assert.equal(ghost.canViewCrossServerData(BOB, ALICE), "snapshot");
    assert.equal(count("SELECT count AS n FROM user_message_counts WHERE user_id = ?", ALICE), 42, "nothing lost");

    erasure.scheduleAccountErasure(ALICE, now);
    erasure.resetErasureCacheForTests();
    assert.ok(erasure.isErasurePending(ALICE), "survives a restart");
    assert.deepEqual(await erasure.runDueErasures(pending.purgeAfter + 1), [ALICE]);
    assert.equal(count("SELECT COUNT(*) AS n FROM user_message_counts WHERE user_id = ?", ALICE), 0);
    assert.equal(erasure.isErasurePending(ALICE), false);
    assert.equal(erasure.cancelAccountErasure(ALICE), false, "too late to restore");
  });
});

describe("deletion requests", () => {
  it("needs owner or Manage Server, one open request per server, and closes on deletion", () => {
    assert.throws(() => requests.createGuildDeletionRequest({ guildId: GUILD, guildName: "X", requesterId: BOB, isOwner: false, canManage: false, reason: null }), /owner/);
    const first = requests.createGuildDeletionRequest({ guildId: GUILD, guildName: "Northwind", requesterId: BOB, isOwner: true, canManage: true, reason: "Closing the server" });
    assert.equal(first.status, "pending");
    assert.throws(() => requests.createGuildDeletionRequest({ guildId: GUILD, guildName: "Northwind", requesterId: BOB, isOwner: true, canManage: true, reason: null }), /already/);

    const done = requests.recordCompletedDeletion({ kind: "guild", targetId: GUILD, targetName: "Northwind", reviewerId: ALICE, deletedRows: 3, note: null });
    assert.equal(done.length, 1);
    assert.equal(done[0]!.id, first.id);
    assert.equal(done[0]!.status, "completed");
    assert.throws(() => requests.declineDeletionRequest(first.id, ALICE, null), /already/);

    // A direct deletion with no request is still logged.
    const direct = requests.recordCompletedDeletion({ kind: "user", targetId: BOB, targetName: "bob", reviewerId: ALICE, deletedRows: 9, note: "Emailed request" });
    assert.equal(direct[0]!.requesterId, ALICE);
    assert.ok(requests.listRequestsForReview().history.some((row) => row.id === direct[0]!.id));
  });

  it("lets the requester withdraw, but nobody else", () => {
    const row = requests.createGuildDeletionRequest({ guildId: OTHER, guildName: null, requesterId: BOB, isOwner: false, canManage: true, reason: null });
    assert.throws(() => requests.withdrawDeletionRequest(row.id, ALICE), /doesn't exist/);
    assert.equal(requests.withdrawDeletionRequest(row.id, BOB).status, "withdrawn");
  });
});
