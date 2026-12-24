/** /multi: reading IDs, who's left out, confirm, cases with a shared batch, failures, stopping, and the Cases page data. */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { Collection, PermissionFlagsBits } from "discord.js";

// Isolated scratch DB, set before any getDb() call (see permissionRoles.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-multi-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../db/client.js");
const { modCases } = await import("../../../db/schema.js");
const { configManager } = await import("../../../config/manager.js");
const { askMulti, handleMultiButton, isMultiRunning, parseUserIds, MULTI_MAX, MULTI_PREFIX } = await import("./multi.js");
const { isMultiTarget } = await import("./multiTargets.js");
const { getWebModCaseStats, listWebModCases, parseWebModCasesQuery } = await import("../../../bridge/webModeration.js");
const guildConfig = await configManager.getEffectiveConfig("100000000000000001");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* leftover temp dir is harmless */
  }
});

const GUILD = "100000000000000001";
const OWNER = "300000000000000001";
const MOD = "300000000000000003";
const BOT = "300000000000000009";
const person = (i: number) => String(400000000000000000n + BigInt(i));
const textOf = (payload: unknown) => JSON.stringify(payload);

type Opts = { failFor?: string[]; banned?: string[]; modPerms?: bigint[]; onAct?: (id: string) => void };

function world(count: number, opts: Opts = {}) {
  const kicked: string[] = [];
  const bannedNow: Array<{ id: string; seconds: number }> = [];
  const timeouts: string[] = [];
  const members = new Collection<string, Record<string, unknown>>();
  const user = (id: string) => ({ id, username: `user${id.slice(-3)}`, tag: `user${id.slice(-3)}`, displayAvatarURL: () => "https://example.com/a.png", send: async () => undefined });
  const add = (id: string, position: number, perms: bigint[] = []) => {
    const member: Record<string, unknown> = {
      id,
      user: user(id),
      manageable: position < 90,
      moderatable: position < 90,
      roles: { highest: { position }, cache: new Collection() },
      permissions: { has: (flag: bigint) => perms.includes(flag) },
      isCommunicationDisabled: () => timeouts.includes(id),
      kick: async () => {
        opts.onAct?.(id);
        if (opts.failFor?.includes(id)) throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
        kicked.push(id);
      },
      timeout: async (ms: number | null) => void (ms ? timeouts.push(id) : timeouts.splice(timeouts.indexOf(id), 1)),
    };
    members.set(id, member);
    return member;
  };
  for (let i = 0; i < count; i += 1) add(person(i), 1);
  const all = [PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers, PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.ManageGuild];
  add(OWNER, 100, all);
  add(MOD, 50, opts.modPerms ?? all);
  const me = add(BOT, 90, all);
  const client = { user: user(BOT), users: { fetch: async (id: string) => user(id) }, guilds: { cache: new Map(), fetch: async () => null } };
  const guild = {
    id: GUILD,
    name: "Northwind",
    ownerId: OWNER,
    client,
    members: {
      me,
      cache: members,
      fetch: async (arg: unknown) => {
        if (typeof arg === "string") return members.get(arg) ?? Promise.reject(new Error("Unknown Member"));
        const ids = (arg as { user: string | string[] }).user;
        return Array.isArray(ids) ? members.filter((_m, id) => ids.includes(id)) : (members.get(ids) ?? Promise.reject(new Error("Unknown Member")));
      },
      ban: async (id: string, o: { deleteMessageSeconds: number }) => {
        if (opts.failFor?.includes(id)) throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
        bannedNow.push({ id, seconds: o.deleteMessageSeconds });
      },
      unban: async (id: string) => {
        if (!opts.banned?.includes(id)) throw Object.assign(new Error("Unknown Ban"), { code: 10026 });
      },
    },
    bans: { fetch: async ({ user: id }: { user: string }) => (opts.banned?.includes(id) ? { user: user(id) } : Promise.reject(new Error("Unknown Ban"))) },
    channels: { cache: new Collection(), fetch: async () => null },
    roles: { cache: new Collection() },
  };
  for (const member of members.values()) member.guild = guild;
  return { guild, client, members, kicked, bannedNow, timeouts, actor: (id: string) => members.get(id)! };
}

type World = ReturnType<typeof world>;
type Req = { action: "kick" | "ban" | "mute" | "unban" | "unmute"; reason?: string; durationMs?: number | null; deleteDays?: number };

async function ask(w: World, ids: string[], req: Req, actorId = MOD, unreadable: string[] = []) {
  let prompt = "";
  await askMulti(async (p) => void (prompt = textOf(p)), {
    guild: w.guild as never,
    guildConfig,
    actor: w.actor(actorId) as never,
    ids,
    unreadable,
    ephemeral: false,
    request: { action: req.action, reason: req.reason ?? "Raid", durationMs: req.durationMs ?? null, deleteDays: req.deleteDays ?? 0 },
  });
  return { prompt, token: /multi:confirm:([\da-f]+)/.exec(prompt)?.[1] };
}

async function press(w: World, id: string, userId = MOD) {
  const shown: string[] = [];
  const replies: string[] = [];
  const handled = await handleMultiButton({
    customId: `${MULTI_PREFIX}${id}`,
    guildId: GUILD,
    guild: w.guild,
    client: w.client,
    user: { id: userId, username: "mod" },
    member: w.actor(userId),
    channel: null,
    inCachedGuild: () => true,
    reply: async (p: unknown) => void replies.push(textOf(p)),
    update: async (p: unknown) => void shown.push(textOf(p)),
    editReply: async (p: unknown) => void shown.push(textOf(p)),
  } as never);
  for (let i = 0; i < 400 && isMultiRunning(GUILD); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(isMultiRunning(GUILD), false, "the run finished");
  return { handled, last: shown.at(-1) ?? "", shown, replies };
}

const allCases = () => getDb().select().from(modCases).all();

beforeEach(() => {
  getDb().delete(modCases).run();
});

describe("reading the list", () => {
  it("takes IDs and mentions in any layout, drops repeats and reports the rest", () => {
    const [a, b, c, d] = [person(1), person(2), person(3), person(4)];
    const parsed = parseUserIds(`${a}, <@${b}>\n<@!${c}><@${d}>;"${a}" hello 12345`);
    assert.deepEqual(parsed.ids, [a, b, c, d]);
    assert.deepEqual(parsed.unreadable, ["hello", "12345"]);
  });
  it("never reads part of a longer number as an ID", () => {
    assert.deepEqual(parseUserIds("4000000000000000000000001").ids, []);
  });
});

describe("the preview", () => {
  it("leaves out yourself, the bot, higher roles and people who aren't here, and does nothing yet", async () => {
    const w = world(3);
    const { prompt, token } = await ask(w, [person(0), MOD, BOT, OWNER, person(77)], { action: "kick" }, MOD, ["oops"]);
    assert.ok(token);
    assert.match(prompt, /\*\*1 person\*\* will be kicked/);
    for (const why of [/cannot moderate yourself/, /cannot moderate the bot/, /equal or higher role/, /Not in this server/, /Couldn't read/]) assert.match(prompt, why);
    assert.equal(w.kicked.length, 0);
    assert.equal(allCases().length, 0);
  });
  it("refuses without the Discord permission, over the limit, and when members can't be looked up", async () => {
    const plain = world(2, { modPerms: [PermissionFlagsBits.ManageGuild] });
    assert.match((await ask(plain, [person(0)], { action: "ban" })).prompt, /Ban Members/);
    const w = world(1);
    assert.match((await ask(w, Array.from({ length: MULTI_MAX + 1 }, (_, i) => person(i)), { action: "ban" })).prompt, /one command can take 300/);
    w.guild.members.fetch = async () => Promise.reject(new Error("timeout"));
    const failed = await ask(w, [person(0)], { action: "ban" });
    assert.match(failed.prompt, /nothing was done/);
    assert.equal(failed.token, undefined);
  });
});

describe("running it", () => {
  it("kicks everyone, with one case each in one batch, and takes back the case that failed", async () => {
    const bad = person(3);
    const w = world(12, { failFor: [bad] });
    const ids = Array.from({ length: 12 }, (_, i) => person(i));
    const { token } = await ask(w, ids, { action: "kick", reason: "Raid clean-up" });
    const stranger = await press(w, `confirm:${token}`, OWNER);
    assert.match(stranger.replies[0]!, /Only the person who ran the command/);
    const { last } = await press(w, `confirm:${token}`);
    assert.equal(w.kicked.length, 11);
    const cases = allCases();
    assert.equal(cases.length, 11);
    assert.equal(new Set(cases.map((c) => c.batchId)).size, 1);
    assert.ok(cases.every((c) => c.type === "kick" && c.modId === MOD && c.reason === "Raid clean-up" && !c.active && c.batchId));
    assert.ok(!cases.some((c) => c.userId === bad));
    assert.match(last, /\*\*11 of 12\*\* people/);
    assert.match(last, /check my role is above theirs/);
    assert.match(last, new RegExp(`section=cases&batch=${cases[0]!.batchId}`));
    // Late audit log entries for these people are still recognised as the bot's own work.
    assert.equal(isMultiTarget(GUILD, person(0)), true);
    assert.equal(isMultiTarget(GUILD, person(50)), false);
    // The confirm button only works once.
    assert.match((await press(w, `confirm:${token}`)).last, /expired/);
    assert.equal(w.kicked.length, 11);
  });

  it("bans people who aren't here by ID, skips ones already banned, and can end by itself", async () => {
    const w = world(1, { banned: [person(80)] });
    const { prompt, token } = await ask(w, [person(0), person(80), person(81)], { action: "ban", durationMs: 86_400_000, deleteDays: 1 });
    assert.match(prompt, /banned by ID/);
    const { last } = await press(w, `confirm:${token}`);
    assert.deepEqual(w.bannedNow.map((b) => b.id).sort(), [person(0), person(81)]);
    assert.ok(w.bannedNow.every((b) => b.seconds === 86_400));
    assert.ok(allCases().every((c) => c.type === "tempban" && c.active && c.expiresAt));
    assert.match(last, /Already banned/);
  });

  it("mutes, then unmutes with matching cases", async () => {
    const w = world(2);
    const muted = await ask(w, [person(0), person(1)], { action: "mute", durationMs: 600_000 });
    await press(w, `confirm:${muted.token}`);
    assert.equal(w.timeouts.length, 2);
    assert.match((await ask(w, [person(0)], { action: "mute", durationMs: 600_000 })).prompt, /Already muted/);
    const un = await ask(w, [person(0), person(1)], { action: "unmute" });
    await press(w, `confirm:${un.token}`);
    assert.equal(w.timeouts.length, 0);
    assert.deepEqual(allCases().map((c) => `${c.type}:${c.active}`).sort(), ["tempmute:false", "tempmute:false", "unmute:false", "unmute:false"]);
  });

  it("stops when the person who started it loses the permission", async () => {
    const perms = [PermissionFlagsBits.KickMembers, PermissionFlagsBits.ManageGuild];
    const w = world(20, { modPerms: perms, onAct: () => void perms.splice(0, 1) });
    const { token } = await ask(w, Array.from({ length: 20 }, (_, i) => person(i)), { action: "kick" });
    const { last } = await press(w, `confirm:${token}`);
    assert.equal(w.kicked.length, 5);
    assert.match(last, /no longer has permission/);
    assert.match(last, /15 left to do/);
  });

  it("cancels without doing anything", async () => {
    const w = world(1);
    const { token } = await ask(w, [person(0)], { action: "ban" });
    assert.match((await press(w, `cancel:${token}`)).last, /Nobody was banned/);
    assert.equal(w.bannedNow.length, 0);
  });
});

describe("the Cases page", () => {
  it("filters by batch, sorts, and counts", async () => {
    const w = world(4);
    const { token } = await ask(w, [person(0), person(1), person(2)], { action: "ban", durationMs: 3_600_000 });
    await press(w, `confirm:${token}`);
    getDb().insert(modCases).values({ guildId: GUILD, userId: person(3), modId: MOD, type: "warn", reason: "Old", active: true, createdAt: new Date(Date.now() - 40 * 86_400_000) }).run();
    const batchId = allCases()[0]!.batchId!;
    const list = async (qs: string) => listWebModCases(w.guild as never, parseWebModCasesQuery(new URL(`http://x/?${qs}`)));
    const batch = await list(`batch=${batchId}`);
    assert.equal(batch.total, 3);
    assert.deepEqual(batch.cases[0]!.batch, { id: batchId, size: 3 });
    assert.equal((await list("batch=../x")).total, 4, "a broken batch id is ignored");
    assert.equal((await list("sort=oldest")).cases[0]!.type, "tempban");
    assert.equal((await list("sort=ending")).total, 3);
    const stats = getWebModCaseStats(GUILD);
    assert.equal(stats.total, 4);
    assert.equal(stats.active, 4);
    assert.deepEqual(stats.byType, { tempban: 3, warn: 1 });
    assert.equal(stats.createdLast7d, 3);
    assert.equal(stats.createdLast30d, 3);
    assert.equal(stats.daily.length, 30);
    assert.equal(stats.daily.at(-1), 3);
    assert.equal(stats.peopleLast30d, 3);
    assert.equal(stats.staffLast30d, 1);
    assert.equal(stats.ending, 3);
  });
});
