import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { PermissionFlagsBits as P, type Guild } from "discord.js";

const scratch = mkdtempSync(join(tmpdir(), "dreamliner-backups-test-"));
process.env.DATABASE_URL = `file:${join(scratch, "test.db")}`;
const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const { getDb } = await import("../../db/client.js");
const store = await import("../serverAutopilot/store.js");
const { currentIds, remapIds } = await import("./links.js");
const assets = await import("./assets.js");
const { compareContents, countsOf, matchingRule, missingEvents } = await import("./contents.js");
const { parseParts, partProblem, restoreSteps } = await import("./parts.js");
const { banBatches, restoreBans, restoreMemberRoles } = await import("./restore.js");
const { isRestoredBan } = await import("./quietBans.js");
const { permissionRoleManager } = await import("../../config/permissionRoleManager.js");
import type { ActorInfo } from "../actorPermissions.js";
import type { SavedEvent, SavedRule, SavedServer } from "./contents.js";
import type { PartJob } from "./restore.js";

assets.setBackupAssetsRootForTests(scratch);
after(() => {
  assets.setBackupAssetsRootForTests(null);
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* Windows can hold the file a moment longer */
  }
});

const GUILD = "100000000000000000";
const id = (n: number) => String(600000000000000000n + BigInt(n));
const actor = (patch: Partial<ActorInfo> = {}): ActorInfo => ({ userId: id(1), owner: false, administrator: false, superuser: false, permissions: P.ManageRoles | P.ManageGuild | P.BanMembers | P.SendMessages, highestPosition: 9, ...patch });

function fakeJob(guild: Guild) {
  const log = { notes: [] as string[], skipped: [] as string[], problems: [] as string[] };
  const job: PartJob = {
    guild,
    created: 0,
    updated: 0,
    items: {},
    begin: () => undefined,
    finish: (_id, note = "") => void log.notes.push(note),
    skip: (_id, note) => void log.skipped.push(note),
    problem: (_id, message) => void log.problems.push(message),
    op: (_id, _label, fn) => fn(),
    list: async (_id, items, _label, fn) => {
      for (const item of items) await fn(item);
      return { done: items.length, failed: 0, stopped: false };
    },
  };
  return { job, log };
}

describe("ids that changed", () => {
  it("follows a role made again twice, whichever old id is asked about", () => {
    const links = [["a", "b"], ["a", "c"]] as const;
    assert.deepEqual(currentIds(links, (x) => x === "c"), { a: "c", b: "c" });
    assert.deepEqual(currentIds([["a", "b"], ["b", "c"]], (x) => x === "c"), { a: "c", b: "c" });
  });

  it("leaves ids alone that still exist, or have nothing alive behind them", () => {
    assert.deepEqual(currentIds([["a", "b"]], (x) => x === "a" || x === "b"), {});
    assert.deepEqual(currentIds([["a", "b"]], () => false), {});
  });

  it("replaces ids in lists, keys and text, but never in file names", () => {
    const map = { [id(1)]: id(2) };
    assert.deepEqual(remapIds({ roles: [id(1), id(3)], text: `See <#${id(1)}>`, [id(1)]: true, file: `emoji-${id(1)}.png` }, map), { roles: [id(2), id(3)], text: `See <#${id(2)}>`, [id(2)]: true, file: `emoji-${id(1)}.png` });
  });
});

describe("saved files", () => {
  it("only reads names it could have written", () => {
    mkdirSync(join(scratch, GUILD, "backups"), { recursive: true });
    writeFileSync(join(scratch, GUILD, "backups", "emoji-1.png"), "x");
    assert.equal(assets.readAsset(GUILD, "emoji-1.png")?.toString(), "x");
    for (const bad of ["../test.db", "emoji-1.exe", "emoji/1.png", "", null]) assert.equal(assets.readAsset(GUILD, bad), null);
  });

  it("removes files no backup uses, but not ones just saved", () => {
    const dir = join(scratch, GUILD, "backups");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    for (const name of ["emoji-2.png", "emoji-3.png"]) {
      writeFileSync(join(dir, name), "x");
      utimesSync(join(dir, name), old, old);
    }
    writeFileSync(join(dir, "emoji-4.png"), "x");
    assert.equal(assets.pruneAssets(GUILD, new Set(["emoji-2.png"])), 1);
    assert.deepEqual(["emoji-2.png", "emoji-3.png", "emoji-4.png"].map((name) => existsSync(join(dir, name))), [true, false, true]);
  });
});

const backupRow = (reason: "manual" | "auto" = "manual") => ({ guildId: GUILD, reason, structure: JSON.stringify({ version: 1, guildId: GUILD, roles: [], channels: [{ id: id(50), name: "x", overwrites: [{ id: id(7), type: "member" }, { id: id(20), type: "role" }] }] }), roleCount: 0, channelCount: 1, createdAt: new Date() });

describe("storing a backup", () => {
  const contents = { members: [{ userId: id(7), roles: [id(20), id(21)] }, { userId: id(8), roles: [id(21)] }], bans: [{ userId: id(7), reason: "Spam" }], emojis: [] };

  it("reads back what was saved, and only the parts asked for", () => {
    const row = store.insertBackup(backupRow(), contents, ["emoji-2.png"]);
    assert.deepEqual(store.getBackupContents(row.id), contents);
    assert.deepEqual(Object.keys(store.getBackupContents(row.id, ["bans"])), ["bans"]);
    assert.deepEqual(countsOf(contents), { emojis: 0, members: 2, bans: 1 });
  });

  it("forgets a member who erases their data, keeping everyone else and the ban list", () => {
    const row = store.insertBackup(backupRow(), contents);
    assert.ok(store.countBackupsWithMember(id(7)) >= 1);
    store.removeMemberFromBackups(id(7));
    assert.equal(store.countBackupsWithMember(id(7)), 0);
    const left = store.getBackupContents(row.id);
    assert.deepEqual(left.members, [{ userId: id(8), roles: [id(21)] }]);
    assert.equal(left.bans?.length, 1);
    assert.deepEqual(JSON.parse(store.getBackup(GUILD, row.id)!.structure).channels[0].overwrites, [{ id: id(20), type: "role" }]);
  });

  it("never pushes out a backup that is being restored", () => {
    const row = store.insertBackup(backupRow("auto"), contents);
    store.holdBackup(row.id);
    for (let i = 0; i < 12; i++) store.insertBackup(backupRow("auto"));
    assert.ok(store.getBackup(GUILD, row.id));
    store.releaseBackup(row.id);
    store.insertBackup(backupRow("auto"));
    assert.equal(store.getBackup(GUILD, row.id), null);
    assert.deepEqual(store.getBackupContents(row.id), {}, "its parts go with it");
  });
});

describe("comparing with the server now", () => {
  const server = (patch: Record<string, unknown> = {}, community = true): SavedServer => ({ settings: { name: "Test", rules_channel_id: id(50), ...patch }, files: {}, community, widget: null, welcome: null, onboarding: { prompts: [{ id: "1", title: "Pick", options: [{ id: "2", title: "A" }] }] } });
  const rule = (patch: Partial<SavedRule> = {}): SavedRule => ({ id: id(60), name: "Spam", trigger_type: 3, enabled: true, ...patch });
  const event = (patch: Partial<SavedEvent> = {}): SavedEvent => ({ id: id(70), name: "Quiz", scheduled_start_time: "2030-01-01T10:00:00Z", ...patch });

  it("finds nothing when nothing changed, even if onboarding got new ids", () => {
    const now = server();
    now.onboarding = { prompts: [{ id: "8", title: "Pick", options: [{ id: "9", title: "A" }] }] };
    assert.deepEqual(compareContents({ server: server(), automod: [rule()], events: [event()], emojis: [] }, { server: now, automod: [rule()], events: [event()], emojis: [] }), { missing: [], changed: [] });
  });

  it("names what changed, and leaves out what only a Community server can have", () => {
    const { changed } = compareContents({ server: server() }, { server: server({ name: "Raided", rules_channel_id: null }, false) });
    assert.deepEqual(changed, [{ kind: "server", name: "Raided", changes: ["name"] }]);
  });

  it("matches an emoji by name when it was made again by hand", () => {
    const emoji = { id: id(80), name: "wave", animated: false, roles: [], file: "emoji-1.png" };
    assert.equal(compareContents({ emojis: [emoji] }, { emojis: [{ ...emoji, id: id(81) }] }).missing.length, 0);
    assert.equal(compareContents({ emojis: [emoji] }, { emojis: [] }).missing[0]!.name, "wave");
    assert.equal(compareContents({ emojis: [emoji] }, {}).missing.length, 0, "unknown isn't the same as gone");
  });

  it("reuses the one rule a server can have of a kind", () => {
    assert.equal(matchingRule(rule(), [rule({ id: id(61), name: "Other" })])?.id, id(61));
    assert.equal(matchingRule(rule({ trigger_type: 1 }), [rule({ id: id(61), name: "Other", trigger_type: 1 })]), null);
  });

  it("only brings back events that haven't started", () => {
    const now = Date.parse("2029-01-01T00:00:00Z");
    assert.equal(missingEvents([event(), event({ id: id(71), scheduled_start_time: "2028-01-01T10:00:00Z" })], [], now).length, 1);
  });
});

describe("restoring in parts", () => {
  it("runs only the steps that were asked for", () => {
    assert.deepEqual(restoreSteps(new Set(["bans"]), false), ["backup", "bans"]);
    assert.ok(restoreSteps(new Set(["structure"]), false).includes("plugins"), "settings follow the new channels");
    assert.deepEqual(parseParts(["bans", "nonsense"]), ["bans"]);
    assert.equal(parseParts(undefined), null);
  });

  const guildWith = (bits: bigint) => ({ members: { me: { permissions: { has: (bit: bigint) => (bits & bit) === bit } } } }) as unknown as Guild;
  it("needs the permission from the member and from Dreamliner", () => {
    assert.match(partProblem("bans", guildWith(P.BanMembers | P.ManageGuild), actor({ permissions: P.ManageGuild }))!, /^You need Ban Members/);
    assert.match(partProblem("bans", guildWith(P.ManageGuild), actor())!, /^Dreamliner needs Ban Members/);
    assert.equal(partProblem("bans", guildWith(P.BanMembers | P.ManageGuild), actor()), null);
  });

  function serverWith(memberRoles: Record<string, string[]>) {
    const given: string[] = [];
    const roles = new Map([
      [id(30), { id: id(30), name: "Mods", position: 5, managed: false, permissions: { bitfield: P.SendMessages } }],
      [id(31), { id: id(31), name: "Admins", position: 6, managed: false, permissions: { bitfield: P.Administrator } }],
      [id(22), { id: id(22), name: "Kept", position: 2, managed: false, permissions: { bitfield: 0n } }],
    ]);
    const members = new Map(Object.entries(memberRoles).map(([userId, has]) => [userId, { id: userId, user: { username: userId }, roles: { cache: new Map(has.map((r) => [r, true])), add: async (role: string) => void given.push(`${userId}:${role}`) } }]));
    const bulk: Array<{ ids: string[]; reason: string; deleteMessageSeconds: number }> = [];
    const guild = {
      id: GUILD,
      ownerId: id(1),
      memberCount: members.size,
      roles: { cache: roles },
      members: { cache: members, me: { roles: { highest: { position: 10 } } } },
      bans: { bulkCreate: async (ids: string[], options: { reason: string; deleteMessageSeconds: number }) => (bulk.push({ ids, ...options }), { bannedUsers: ids, failedUsers: [] }) },
      client: { rest: { get: async () => [{ reason: null, user: { id: id(90) } }] } },
    } as unknown as Guild;
    return { guild, given, bulk };
  }

  it("gives back only roles that were made again and that the member could give", async () => {
    const { guild, given } = serverWith({ [id(7)]: [], [id(8)]: [id(30)] });
    const { job, log } = fakeJob(guild);
    const members = [
      { userId: id(7), roles: [id(20), id(21), id(22)] },
      { userId: id(8), roles: [id(20)] },
      { userId: id(9), roles: [id(20)] },
    ];
    await restoreMemberRoles({ job, actor: actor(), contents: { members }, grantable: () => [] }, { [id(20)]: id(30), [id(21)]: id(31) });
    assert.deepEqual(given, [`${id(7)}:${id(30)}`], "not Admins (more power than the member has), not Kept (taken away on purpose), not someone who left");
    assert.match(log.notes[0]!, /1 member has/);
  });

  it("puts bans back without touching anyone who is in the server", async () => {
    const { guild, bulk } = serverWith({ [id(7)]: [] });
    const { job, log } = fakeJob(guild);
    const bans = [id(7), id(90), id(91), id(1)].map((userId) => ({ userId, reason: "Raid" }));
    await restoreBans({ job, actor: actor(), contents: { bans }, grantable: () => [] });
    assert.deepEqual(bulk, [{ ids: [id(91)], reason: "Raid", deleteMessageSeconds: 0 }], "not the member, the one already banned, or the owner");
    assert.match(log.notes[0]!, /1 left alone/);
    assert.ok(isRestoredBan(GUILD, id(91)), "logs leave it out");
  });

  it("groups bans by reason, 200 at a time", () => {
    const bans = Array.from({ length: 250 }, (_, i) => ({ userId: id(1000 + i), reason: i < 240 ? "Raid" : "" }));
    assert.deepEqual(banBatches(bans).map((batch) => [batch.reason, batch.ids.length]), [["Raid", 200], ["Raid", 40], ["", 10]]);
  });
});

describe("Dreamliner Roles", () => {
  it("follow a Discord role that was made again", async () => {
    await permissionRoleManager.ensureDefaultRoles(GUILD);
    const raw = (getDb() as unknown as { session: { client: Database.Database } }).session.client;
    const role = raw.prepare("SELECT id FROM guild_permission_roles WHERE guild_id = ? AND built_in = 'moderator'").get(GUILD) as { id: number };
    await permissionRoleManager.setTargets(GUILD, role.id, [{ type: "role", id: id(20) }, { type: "user", id: id(20) }], "test");
    assert.equal(permissionRoleManager.followRemadeRoles(GUILD, { [id(20)]: id(30) }), 1);
    const targets = raw.prepare("SELECT target_type AS type, target_id AS id FROM guild_permission_role_targets WHERE role_id = ? ORDER BY type").all(role.id);
    assert.deepEqual(targets, [{ type: "role", id: id(30) }, { type: "user", id: id(20) }]);
    assert.equal(permissionRoleManager.followRemadeRoles("100000000000000009", { [id(30)]: id(31) }), 0, "another server's are left alone");
  });
});
