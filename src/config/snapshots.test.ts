import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client, Guild } from "discord.js";
import YAML from "yaml";

// Isolated scratch DB for this file (each test file runs in its own process).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-snapshots-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../scripts/migrate.js");
runMigrations();
const { configManager } = await import("./manager.js");
const snapshots = await import("./snapshots.js");
const { changesIfRestored, rollbackToSnapshot, undoSnapshotChanges } = await import("./snapshotRollback.js");
const store = await import("../core/serverAutopilot/store.js");
const { handleSnapshotsBridge } = await import("../bridge/webSnapshots.js");
const { getDb } = await import("../db/client.js");
const raw = (getDb() as unknown as { session: { client: Database.Database } }).session.client;

after(() => {
  try {
    raw.close();
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const ANN = "210000000000000001";
const BEN = "210000000000000002";
let next = 0;
const newGuild = () => `1100000000000000${String(++next).padStart(2, "0")}`;
/** Moves a server's snapshots into the past, so the next save isn't joined to the last one. */
const age = (guildId: string, seconds = 60) => raw.prepare("UPDATE guild_snapshots SET created_at = created_at - ? WHERE guild_id = ?").run(seconds, guildId);
const save = async (guildId: string, patch: Record<string, unknown>, by = ANN) => {
  const result = await configManager.patchPluginConfig(guildId, "music", patch, by);
  assert.ok(result.success, JSON.stringify(result));
};
const volume = async (guildId: string) => (await configManager.getEffectiveConfig(guildId)).plugins.music!.config!.default_volume;

describe("saving a snapshot on change", () => {
  it("records who changed what, after a starting point", async () => {
    const guild = newGuild();
    const start = await volume(guild);
    await save(guild, { default_volume: 33 });
    const [change, baseline, ...rest] = snapshots.listSnapshots(guild);
    assert.equal(rest.length, 0);
    assert.equal(baseline!.reason, "baseline");
    assert.deepEqual([change!.reason, change!.createdBy, change!.source, change!.areas, change!.changeCount], ["change", ANN, "member", ["music"], 1]);
    assert.deepEqual(snapshots.getSnapshot(guild, change!.id)!.changes, [{ path: ["plugins", "music", "config", "default_volume"], before: start, after: 33 }]);
  });

  it("saves nothing when nothing changed", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 33 });
    age(guild);
    await save(guild, { default_volume: 33 });
    assert.equal(snapshots.listSnapshots(guild).length, 2);
  });

  it("joins saves made together by the same person, and only those", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 33 });
    await save(guild, { default_volume: 44, dj_mode: true });
    const [joined] = snapshots.listSnapshots(guild);
    assert.equal(snapshots.listSnapshots(guild).length, 2);
    assert.equal(joined!.changeCount, 2);
    await save(guild, { default_volume: 55 }, BEN);
    assert.equal(snapshots.listSnapshots(guild).length, 3);
    age(guild);
    await save(guild, { default_volume: 66 }, BEN);
    assert.equal(snapshots.listSnapshots(guild).length, 4);
  });

  it("forgets a change that was put straight back", async () => {
    const guild = newGuild();
    const start = await volume(guild);
    await save(guild, { default_volume: 33 });
    await save(guild, { default_volume: start });
    assert.deepEqual(snapshots.listSnapshots(guild).map((s) => s.reason), ["baseline"]);
  });

  it("names the bot's own jobs instead of a person", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 33 }, "system:premium");
    const [row] = snapshots.listSnapshots(guild);
    assert.deepEqual([row!.createdBy, row!.source], [null, "premium"]);
  });

  it("keeps a full save working through the dashboard's path", async () => {
    const guild = newGuild();
    await configManager.saveGuildConfig(guild, YAML.stringify({ plugins: { music: { config: { default_volume: 12 } } } }), ANN);
    assert.equal(snapshots.listSnapshots(guild)[0]!.changeCount, 1);
  });
});

describe("restoring", () => {
  it("goes back to a snapshot, and records that so it can be undone", async () => {
    const guild = newGuild();
    for (const value of [20, 30, 40]) {
      await save(guild, { default_volume: value });
      age(guild);
    }
    const first = snapshots.listSnapshots(guild).at(-2)!;
    assert.ok((await rollbackToSnapshot(guild, first.id, BEN)).ok);
    assert.equal(await volume(guild), 20);
    assert.deepEqual(await changesIfRestored(guild, snapshots.getSnapshot(guild, first.id)!.overrides), []);
    const [restore] = snapshots.listSnapshots(guild);
    assert.deepEqual([restore!.reason, restore!.createdBy, restore!.label], ["rollback", BEN, `Went back to snapshot #${first.id}`]);
    assert.ok((await undoSnapshotChanges(guild, restore!.id, BEN)).ok);
    assert.equal(await volume(guild), 40);
  });

  it("undoes one change without touching later ones", async () => {
    const guild = newGuild();
    const start = await volume(guild);
    await save(guild, { default_volume: 20, dj_mode: true });
    const target = snapshots.listSnapshots(guild)[0]!.id;
    age(guild);
    await save(guild, { vote_skip_threshold_percent: 70 });
    age(guild);
    await save(guild, { dj_mode: false });
    const result = await undoSnapshotChanges(guild, target, ANN);
    assert.ok(result.ok);
    const music = (await configManager.getEffectiveConfig(guild)).plugins.music!.config!;
    assert.deepEqual([music.default_volume, music.vote_skip_threshold_percent, music.dj_mode], [start, 70, false]);
    const again = await undoSnapshotChanges(guild, target, ANN);
    assert.ok(!again.ok);
  });

  it("can go back to the starting point", async () => {
    const guild = newGuild();
    const start = await volume(guild);
    await save(guild, { default_volume: 20 });
    const baseline = snapshots.listSnapshots(guild).at(-1)!;
    assert.ok((await rollbackToSnapshot(guild, baseline.id, ANN)).ok);
    assert.equal(await volume(guild), start);
  });
});

describe("what's kept", () => {
  it("counts automatic and hand-saved snapshots apart, and keeps the ones backups need", async () => {
    const guild = newGuild();
    const make = (reason: "manual" | "server_autopilot") => snapshots.createSnapshot({ guildId: guild, label: null, reason, createdBy: ANN });
    const mine = make("manual");
    const linked = make("server_autopilot");
    const orphan = make("server_autopilot");
    store.insertBackup({ guildId: guild, reason: "manual", structure: "{}", configSnapshotId: linked.id, createdBy: ANN, createdAt: new Date() });
    age(guild, 3600);
    raw.exec("BEGIN");
    const add = raw.prepare("INSERT INTO guild_snapshots (guild_id, reason, created_at, config_json) VALUES (?, 'change', ?, '')");
    for (let i = 0; i < 130; i++) add.run(guild, Math.floor(Date.now() / 1000));
    raw.exec("COMMIT");
    snapshots.pruneSnapshots(guild);
    const kept = snapshots.listSnapshots(guild);
    assert.equal(kept.filter((s) => s.reason === "change").length, snapshots.SNAPSHOTS_KEPT.automatic);
    assert.ok(snapshots.getSnapshot(guild, mine.id));
    assert.ok(snapshots.getSnapshot(guild, linked.id));
    assert.equal(snapshots.getSnapshot(guild, orphan.id), null);
  });

  it("keeps ten backups of each kind and drops their settings with them", () => {
    const guild = newGuild();
    const add = (reason: "manual" | "auto") => {
      const settings = snapshots.createSnapshot({ guildId: guild, label: null, reason: "server_autopilot", createdBy: ANN });
      return store.insertBackup({ guildId: guild, reason, structure: "{}", configSnapshotId: settings.id, createdBy: ANN, createdAt: new Date() });
    };
    const first = add("manual");
    for (let i = 0; i < 12; i++) add("auto");
    assert.ok(store.getBackup(guild, first.id));
    assert.equal(store.listBackups(guild).length, 11);
    for (let i = 0; i < 10; i++) add("manual");
    assert.equal(store.getBackup(guild, first.id), null);
    assert.equal(snapshots.getSnapshot(guild, first.configSnapshotId!), null);
  });
});

describe("the Snapshots page", () => {
  const people = new Map([ANN, BEN].map((id) => [id, { displayName: id === ANN ? "Ann" : "Ben", displayAvatarURL: () => "a.png" }]));
  const guildOf = (id: string) => ({ id, name: "Test", members: { cache: people, fetch: async () => null }, client: {} }) as unknown as Guild;
  const client = { guilds: { cache: new Map() } } as unknown as Client;
  const call = (guildId: string, method: string, path: string, query = "", body: Record<string, unknown> = {}) =>
    handleSnapshotsBridge(client, guildOf(guildId), method, path.split("/").filter(Boolean), new URLSearchParams(query), body, ANN);

  it("lists, filters and searches", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 20 });
    age(guild);
    await save(guild, { dj_mode: true }, BEN);
    snapshots.createSnapshot({ guildId: guild, label: "Before the event", reason: "manual", createdBy: ANN });
    const ids = async (query: string) => ((await call(guild, "GET", "", query)).json.snapshots as Array<{ label: string | null; person: { name: string } | null }>).length;
    assert.equal(await ids(""), 4);
    assert.equal(await ids("kind=changes"), 2);
    assert.equal(await ids("kind=manual"), 1);
    assert.equal(await ids(`actor=${BEN}`), 1);
    assert.equal(await ids("area=music"), 2);
    assert.equal(await ids("q=event"), 1);
    assert.equal(await ids("q=dj mode"), 1);
    const [, latest] = (await call(guild, "GET", "")).json.snapshots as Array<{ named: unknown }>;
    assert.deepEqual(latest!.named, [{ area: "music", steps: [{ key: "dj_mode" }] }]);
    const stats = (await call(guild, "GET", "")).json.stats as { total: number; people30d: number; daily: unknown[] };
    assert.deepEqual([stats.total, stats.people30d, stats.daily.length], [4, 2, 30]);
  });

  it("shows one, undoes it and refuses a restore that changes nothing", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 20 });
    const { id } = snapshots.listSnapshots(guild)[0]!;
    const one = (await call(guild, "GET", String(id))).json as { changed: { total: number }; restore: { total: number }; undo: Record<string, number>; olderId: number };
    assert.deepEqual([one.changed.total, one.restore.total, one.undo], [1, 0, { undoable: 1, alreadyBack: 0, changedSince: 0 }]);
    assert.ok(one.olderId);
    assert.equal((await call(guild, "POST", `${id}/rollback`)).status, 400);
    assert.equal((await call(guild, "POST", `${id}/undo`)).json.undone, 1);
    assert.equal((await call(newGuild(), "GET", String(id))).status, 404);
    assert.equal((await call(newGuild(), "DELETE", String(id))).status, 404);
  });

  it("round-trips a download through an upload", async () => {
    const guild = newGuild();
    await save(guild, { default_volume: 21 });
    const { id } = snapshots.listSnapshots(guild)[0]!;
    const { configJson } = (await call(guild, "GET", `${id}/download`)).json;
    const other = newGuild();
    const uploaded = (await call(other, "POST", "import", "", { configJson, label: "From another server" })).json.snapshot as { id: number };
    assert.ok((await rollbackToSnapshot(other, uploaded.id, ANN)).ok);
    assert.equal(await volume(other), 21);
    assert.equal((await call(other, "POST", "import", "", { configJson: "nope" })).status, 400);
  });
});
