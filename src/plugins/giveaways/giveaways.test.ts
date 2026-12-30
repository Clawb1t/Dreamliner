/**
 * Giveaways: verifiable/idempotent draws, entry requirements, bonus entries, rerolls, the claim
 * window's auto-reroll and repeating series, against a scratch database with every migration.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { RepeatRule } from "./functions/recurrence.js";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-giveaways-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
{
  const db = new Database(join(scratchDir, "test.db"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../drizzle/migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, file), "utf8"));
  db.close();
}

const store = await import("./functions/store.js");
const { createSeed, poolHash, seededRandom, verifyDraw, weightedPick } = await import("./functions/fairness.js");
const { drawWinners, rerollWinners, expireUnclaimedWinners, claimWinner } = await import("./functions/draw.js");
const { checkEntryRequirements, computeEntryWeight } = await import("./functions/entries.js");
const { localTime } = await import("./functions/recurrence.js");
const { nextRuns } = await import("./functions/series.js");
const { extendGiveaway, skipNextRun, spawnNextOccurrence, startGiveaway, stopRepeating } = await import("./functions/lifecycle.js");
const { processDueGiveaways } = await import("./functions/scheduler.js");
const { createGiveawayFromInput, editGiveawayFromInput, parseDurationText } = await import("./functions/create.js");
const { configManager } = await import("../../config/manager.js");
const { getDb } = await import("../../db/client.js");
const { zPersistEmbedConfig } = await import("../../config/schemas/persist.js");
const raw = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;

after(() => {
  try {
    raw().close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const GUILD = "123456789012345678";
const uid = (n: number) => String(100000000000000000n + BigInt(n));

async function makeGiveaway(overrides: Partial<Parameters<typeof store.createGiveaway>[0]> = {}) {
  const now = Date.now();
  return store.createGiveaway({
    guildId: GUILD,
    channelId: "223456789012345678",
    title: "Nitro",
    prize: "Nitro",
    status: "active",
    entryMethod: "button",
    reactionEmoji: "",
    buttonLabel: "Enter",
    buttonEmoji: "",
    buttonStyle: "primary",
    embedConfig: zPersistEmbedConfig.parse({}),
    winnerCount: 2,
    requireRoleIds: [],
    requireRoleMode: "any",
    blacklistRoleIds: [],
    bypassRoleIds: [],
    minAccountAgeDays: 0,
    minJoinAgeDays: 0,
    bonusRoleWeights: [],
    boosterBonusWeight: 0,
    dmWinner: false,
    dmNonWinners: false,
    claimWindowMinutes: 0,
    startsAt: new Date(now - 3_600_000),
    endsAt: new Date(now - 1000),
    createdBy: uid(999),
    ...overrides,
  });
}

async function enter(giveawayId: number, count: number, weight = 1) {
  for (let i = 1; i <= count; i++) await store.addEntry({ giveawayId, userId: uid(i), weight });
}

function member(opts: { roles?: string[]; accountAgeDays?: number; joinedDaysAgo?: number; booster?: boolean } = {}) {
  const now = Date.now();
  const roles = new Set(opts.roles ?? []);
  return {
    roles: { cache: { has: (id: string) => roles.has(id) } },
    user: { createdTimestamp: now - (opts.accountAgeDays ?? 365) * 86_400_000 },
    joinedTimestamp: now - (opts.joinedDaysAgo ?? 365) * 86_400_000,
    premiumSinceTimestamp: opts.booster ? now - 1000 : null,
  };
}

describe("fairness", () => {
  const pool = Array.from({ length: 20 }, (_, i) => ({ userId: uid(i), weight: (i % 3) + 1 }));

  it("gives the same winners for the same seed and pool, whatever order the pool is in", () => {
    const seed = createSeed();
    const a = verifyDraw(seed, pool, 5);
    const b = verifyDraw(seed, [...pool].reverse(), 5);
    assert.deepEqual(a, b);
    assert.equal(new Set(a).size, 5);
    assert.equal(poolHash(pool), poolHash([...pool].reverse()));
  });

  it("never picks excluded or zero-weight entrants, and stops when the pool runs out", () => {
    const small = [
      { userId: uid(1), weight: 1 },
      { userId: uid(2), weight: 0 },
      { userId: uid(3), weight: 2 },
    ];
    const picks = weightedPick(small, 5, new Set([uid(3)]), seededRandom("x"));
    assert.deepEqual(picks, [uid(1)]);
  });

  it("picks in proportion to weight", () => {
    const random = seededRandom("fairness");
    let heavy = 0;
    const trials = 4000;
    for (let i = 0; i < trials; i++) {
      const [pick] = weightedPick([{ userId: "a", weight: 1 }, { userId: "b", weight: 3 }], 1, new Set(), random);
      if (pick === "b") heavy++;
    }
    const share = heavy / trials;
    assert.ok(share > 0.71 && share < 0.79, `heavy share ${share}`);
  });
});

describe("draws", () => {
  it("draws once, even when called twice at the same time", async () => {
    const g = await makeGiveaway();
    await enter(g.id, 10);
    const [first, second] = await Promise.all([drawWinners(g), drawWinners(g)]);
    assert.deepEqual(first.winnerIds, second.winnerIds);
    assert.equal(first.winnerIds.length, 2);
    const draws = await store.listDraws(g.id);
    assert.equal(draws.length, 1);
    assert.equal((await store.listWinners(g.id)).length, 2);
    // The stored seed and pool reproduce the result.
    const pool = (await store.listEntries(g.id)).map((e) => ({ userId: e.userId, weight: e.weight }));
    assert.equal(draws[0]!.poolHash, poolHash(pool));
    assert.deepEqual(verifyDraw(draws[0]!.seed!, pool, 2), draws[0]!.pickedUserIds);
    const again = await drawWinners(g);
    assert.equal(again.alreadyDrawn, true);
  });

  it("only lets one caller claim a giveaway for ending", async () => {
    const g = await makeGiveaway();
    const [a, b] = await Promise.all([store.claimGiveawayForEnding(g.id), store.claimGiveawayForEnding(g.id)]);
    assert.equal([a, b].filter(Boolean).length, 1);
  });

  it("draws nobody from an empty pool", async () => {
    const g = await makeGiveaway();
    const result = await drawWinners(g);
    assert.deepEqual(result.winnerIds, []);
    assert.ok(await store.getInitialDraw(g.id));
  });
});

describe("rerolls", () => {
  it("replaces only the chosen winner, with someone who hasn't won", async () => {
    const g = await makeGiveaway({ winnerCount: 3 });
    await enter(g.id, 8);
    await drawWinners(g);
    const [target, ...rest] = await store.listCurrentWinners(g.id);
    const result = await rerollWinners(g, [target!.id], { actorId: uid(999) });
    assert.deepEqual(result.oldWinnerIds, [target!.userId]);
    assert.equal(result.newWinnerIds.length, 1);
    assert.ok(![target!.userId, ...rest.map((w) => w.userId)].includes(result.newWinnerIds[0]!));
    const current = await store.listCurrentWinners(g.id);
    assert.equal(current.length, 3);
    assert.ok(rest.every((w) => current.some((c) => c.id === w.id)));
    const draws = await store.listDraws(g.id);
    assert.deepEqual(draws.map((d) => d.kind), ["draw", "reroll"]);
  });

  it("rerolls every winner, and never twice for the same row", async () => {
    const g = await makeGiveaway({ winnerCount: 2 });
    await enter(g.id, 6);
    await drawWinners(g);
    const before = await store.listCurrentWinners(g.id);
    const all = await rerollWinners(g, null);
    assert.equal(all.oldWinnerIds.length, 2);
    assert.equal(all.newWinnerIds.length, 2);
    const stale = await rerollWinners(g, before.map((w) => w.id));
    assert.deepEqual(stale.oldWinnerIds, []);
  });
});

describe("claim window", () => {
  it("auto-rerolls winners who didn't claim in time, but not those who did", async () => {
    const g = await makeGiveaway({ winnerCount: 2, claimWindowMinutes: 10 });
    await enter(g.id, 6);
    await drawWinners(g);
    const [claimer, slow] = await store.listCurrentWinners(g.id);
    assert.deepEqual(await claimWinner(g, claimer!.userId), { ok: true });
    assert.deepEqual(await claimWinner(g, claimer!.userId), { ok: false, reason: "already_claimed" });

    assert.equal((await expireUnclaimedWinners(g)).oldWinnerIds.length, 0, "nothing is due yet");
    raw().prepare("UPDATE giveaway_winners SET selected_at = ? WHERE id = ?").run(Math.floor((Date.now() - 11 * 60_000) / 1000), slow!.id);
    assert.deepEqual(await claimWinner(g, slow!.userId), { ok: false, reason: "expired" });

    const result = await expireUnclaimedWinners(g);
    assert.deepEqual(result.oldWinnerIds, [slow!.userId]);
    assert.equal(result.newWinnerIds.length, 1);
    const winners = await store.listWinners(g.id);
    assert.equal(winners.find((w) => w.id === slow!.id)?.status, "expired_unclaimed");
    assert.equal(winners.find((w) => w.id === claimer!.id)?.status, "claimed");
    assert.equal((await store.listDraws(g.id)).at(-1)?.kind, "auto_reroll");
  });
});

describe("requirements and bonus entries", () => {
  const base = { requireRoleIds: [] as string[], requireRoleMode: "any" as const, blacklistRoleIds: [] as string[], bypassRoleIds: [] as string[], minAccountAgeDays: 0, minJoinAgeDays: 0 };
  const g = (over: Partial<typeof base>) => ({ ...base, ...over }) as unknown as Parameters<typeof checkEntryRequirements>[1];

  it("checks required roles in any and all mode", () => {
    assert.equal(checkEntryRequirements(member({ roles: ["r1"] }), g({ requireRoleIds: ["r1", "r2"] })).ok, true);
    assert.equal(checkEntryRequirements(member({ roles: ["r1"] }), g({ requireRoleIds: ["r1", "r2"], requireRoleMode: "all" } as never)).ok, false);
    assert.equal(checkEntryRequirements(member(), g({ requireRoleIds: ["r1"] })).ok, false);
  });

  it("blocks blocked roles and young accounts, and bypass roles skip everything", () => {
    assert.equal(checkEntryRequirements(member({ roles: ["bad"] }), g({ blacklistRoleIds: ["bad"] })).ok, false);
    assert.equal(checkEntryRequirements(member({ accountAgeDays: 2 }), g({ minAccountAgeDays: 7 })).ok, false);
    assert.equal(checkEntryRequirements(member({ joinedDaysAgo: 1 }), g({ minJoinAgeDays: 3 })).ok, false);
    assert.equal(checkEntryRequirements(member({ roles: ["vip", "bad"], accountAgeDays: 1 }), g({ bypassRoleIds: ["vip"], blacklistRoleIds: ["bad"], minAccountAgeDays: 30 })).ok, true);
  });

  it("gives the highest bonus role's entries plus the booster bonus", () => {
    const giveaway = { bonusRoleWeights: [{ roleId: "a", weight: 2 }, { roleId: "b", weight: 5 }], boosterBonusWeight: 1 };
    assert.equal(computeEntryWeight(member(), giveaway), 1);
    assert.equal(computeEntryWeight(member({ roles: ["a", "b"] }), giveaway), 5);
    assert.equal(computeEntryWeight(member({ roles: ["a"], booster: true }), giveaway), 3);
  });
});

describe("repeating giveaways", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const CHANNEL = "223456789012345678";

  /** A daily rule whose time matches `startsAt`. */
  function daily(startsAt: Date, over: Partial<RepeatRule> = {}): RepeatRule {
    const { time } = localTime(startsAt.getTime(), "UTC");
    return { unit: "day", every: 1, weekdays: [], monthDay: null, time, timeZone: "UTC", durationMs: 2 * HOUR, maxRuns: null, until: null, ...over };
  }

  /** A repeating giveaway in its own server, so counts aren't shared between tests. */
  let nextGuild = 700000000000000000n;
  async function makeSeries(startedAgo: number, over: Partial<Parameters<typeof store.createGiveaway>[0]> = {}, ruleOver: Partial<RepeatRule> = {}) {
    const startsAt = new Date(Math.floor((Date.now() - startedAgo) / 1000) * 1000);
    const repeat = daily(startsAt, ruleOver);
    const guildId = String(nextGuild++);
    await configManager.setPluginEnabled(guildId, "giveaways", true, uid(999));
    return makeGiveaway({ guildId, recurrence: "daily", repeat, startsAt, endsAt: new Date(startsAt.getTime() + repeat.durationMs), ...over });
  }

  /** A client in every server, whose one channel is missing, refuses posts, or works. */
  function fakeClient(channelState: "ok" | "missing" | "refuses") {
    const sent: unknown[] = [];
    const client = {
      channels: { cache: new Map(), fetch: async () => null as unknown },
      users: { fetch: async () => null },
      guilds: { cache: new Map(), fetch: async (id: string) => ({ id, name: "Server", client, iconURL: () => null, roles: { cache: new Map() }, members: { me: null } }) },
      user: { id: "1", displayAvatarURL: () => "https://example.com/a.png", username: "Dreamliner" },
    };
    const channelFor = (guildId: string) => ({
      id: CHANNEL,
      guildId,
      isTextBased: () => true,
      isSendable: () => true,
      messages: { fetch: async () => null },
      send: async (payload: unknown) => {
        if (channelState === "refuses") throw new Error("Missing Permissions");
        sent.push(payload);
        return { id: String(900000000000000000n + BigInt(sent.length)), react: async () => null };
      },
    });
    return {
      sent,
      as: (guildId: string) => {
        if (channelState !== "missing") client.channels.cache.set(CHANNEL, channelFor(guildId));
        return client as unknown as import("discord.js").Client;
      },
    };
  }

  const inGuild = (g: { guildId: string }) => store.listGiveaways(g.guildId);
  const reread = async (g: { guildId: string; id: number }) => (await store.getGiveaway(g.guildId, g.id))!;

  it("makes the next run once, however many callers ask", async () => {
    const g = await makeGiveaway({ recurrence: "weekly", status: "ended" });
    const made = (await Promise.all([spawnNextOccurrence(g), spawnNextOccurrence(g), spawnNextOccurrence(g)])).filter(Boolean);
    assert.equal(made.length, 1);
    assert.equal(made[0]!.status, "scheduled");
    assert.equal(made[0]!.recurrenceParentId, g.id);
    assert.equal(made[0]!.recurrenceRun, 2);
    assert.equal(made[0]!.startsAt.getTime() - g.startsAt.getTime(), 7 * DAY, "an old weekly one still runs a week later");
    const parent = await reread(g);
    assert.equal(parent.recurrenceNextId, made[0]!.id);
    assert.equal(await spawnNextOccurrence(parent), null);
    assert.equal((await store.listGiveaways(GUILD)).filter((x) => x.recurrenceParentId === g.id).length, 1);
    assert.ok(!(await store.getRecurringWithoutNext()).some((x) => x.id === g.id));
  });

  it("leaves nothing behind when it stops half way", async () => {
    const g = await makeSeries(3 * HOUR, { status: "ended" });
    raw().exec(`CREATE TRIGGER fail_link BEFORE UPDATE OF recurrence_next_id ON giveaways WHEN NEW.id = ${g.id} BEGIN SELECT RAISE(ABORT, 'crash'); END`);
    await assert.rejects(spawnNextOccurrence(g));
    assert.equal((await inGuild(g)).length, 1, "the copy is rolled back with the link");
    raw().exec("DROP TRIGGER fail_link");
    // The next pass picks it up.
    assert.ok((await store.getRecurringWithoutNext()).some((x) => x.id === g.id));
    assert.ok(await spawnNextOccurrence(g));
    assert.equal((await inGuild(g)).length, 2);
  });

  it("carries edits on to the next run, but not paused or added time", async () => {
    const g = await makeSeries(3 * HOUR, { status: "active" });
    await store.updateGiveaway(g.id, { prize: "Two Nitros", winnerCount: 4, endsAt: new Date(g.endsAt.getTime() + HOUR / 2) });
    await store.updateGiveaway(g.id, { status: "ended" });
    const next = await spawnNextOccurrence(g);
    assert.equal(next?.prize, "Two Nitros");
    assert.equal(next?.winnerCount, 4);
    assert.deepEqual(next?.repeat, g.repeat);
    assert.equal(next!.endsAt.getTime() - next!.startsAt.getTime(), 2 * HOUR);
    assert.equal(next!.startsAt.getTime() - g.startsAt.getTime(), DAY);
  });

  it("stops after the last one and says why", async () => {
    const g = await makeSeries(3 * HOUR, { status: "ended", recurrenceRun: 3 }, { maxRuns: 3 });
    assert.equal(await spawnNextOccurrence(g), null);
    const ended = await reread(g);
    assert.equal(ended.recurrenceStopped, "All 3 giveaways in the series have run.");
    assert.equal(ended.recurrenceNextId, null);
    assert.equal((await inGuild(g)).length, 1);
    assert.ok(!(await store.getRecurringWithoutNext()).some((x) => x.id === g.id), "it isn't looked at again");
    assert.equal((await store.listEvents(g.id)).at(-1)?.kind, "series_stopped");
  });

  it("stops on a schedule it can't read, without breaking the others", async () => {
    const bad = await makeSeries(3 * HOUR, { status: "ended" });
    const worse = await makeSeries(3 * HOUR, { status: "ended" });
    const good = await makeSeries(3 * HOUR, { status: "ended" });
    raw().prepare("UPDATE giveaways SET recurrence_rule = ? WHERE id = ?").run("{not json", bad.id);
    raw().prepare("UPDATE giveaways SET recurrence_rule = ? WHERE id = ?").run(JSON.stringify({ ...worse.repeat, timeZone: "Nowhere/Land" }), worse.id);
    await processDueGiveaways(fakeClient("ok").as(good.guildId));
    assert.match((await reread(bad)).recurrenceStopped ?? "", /couldn't be read/);
    assert.match((await reread(worse)).recurrenceStopped ?? "", /couldn't be read/);
    assert.equal((await inGuild(bad)).length, 1);
    assert.equal((await inGuild(good)).length, 2);
  });

  it("ends a run, schedules one next run, and does it once across passes and restarts", async () => {
    const g = await makeSeries(2 * HOUR + 60_000, { status: "active" });
    const { as } = fakeClient("ok");
    await processDueGiveaways(as(g.guildId));
    await processDueGiveaways(as(g.guildId));
    const rows = await inGuild(g);
    assert.deepEqual(rows.map((r) => r.status).sort(), ["ended", "scheduled"]);
    assert.equal((await reread(g)).recurrenceNextId, rows.find((r) => r.status === "scheduled")!.id);
  });

  it("starts the next run straight away when the last one ends right on it", async () => {
    const g = await makeSeries(DAY + 10_000, { status: "active" }, { durationMs: DAY });
    const { as, sent } = fakeClient("ok");
    await processDueGiveaways(as(g.guildId));
    await processDueGiveaways(as(g.guildId));
    const rows = await inGuild(g);
    assert.equal(rows.length, 2);
    const next = rows.find((r) => r.id !== g.id)!;
    assert.equal(next.status, "active");
    assert.equal(next.startsAt.getTime() - g.startsAt.getTime(), DAY);
    assert.ok(sent.length >= 1);
  });

  it("doesn't post a run that was missed while offline", async () => {
    const g = await makeSeries(3 * DAY + 5 * HOUR, { status: "scheduled" });
    const { as, sent } = fakeClient("ok");
    await processDueGiveaways(as(g.guildId));
    const moved = await reread(g);
    assert.equal(sent.length, 0);
    assert.equal(moved.status, "scheduled");
    assert.equal(moved.recurrenceFailures, 0);
    assert.ok(moved.startsAt.getTime() > Date.now() && moved.startsAt.getTime() - Date.now() < DAY);
    assert.equal((moved.startsAt.getTime() - g.startsAt.getTime()) % DAY, 0);
    assert.equal((await inGuild(g)).length, 1);
    // A giveaway that doesn't repeat still goes out late, as before.
    const single = await makeSeries(3 * HOUR, { status: "scheduled", recurrence: "none", repeat: null, endsAt: new Date(Date.now() + HOUR) });
    const other = fakeClient("ok");
    await processDueGiveaways(other.as(single.guildId));
    assert.equal((await reread(single)).status, "active");
  });

  for (const state of ["missing", "refuses"] as const) {
    it(`stops after a few runs in a row can't be posted (channel ${state === "missing" ? "deleted" : "refuses"})`, async () => {
      const g = await makeSeries(60_000, { status: "scheduled" });
      const client = fakeClient(state).as(g.guildId);
      const goBack = (ms: number) =>
        raw().prepare("UPDATE giveaways SET starts_at = ?, ends_at = ? WHERE id = ?").run(Math.floor((Date.now() - ms) / 1000), Math.floor((Date.now() - ms + 2 * HOUR) / 1000), g.id);

      for (let failed = 1; failed <= 3; failed++) {
        goBack(60_000);
        await processDueGiveaways(client);
        assert.equal((await reread(g)).status, "scheduled", "it keeps trying while the start is recent");
        assert.ok((await reread(g)).lastError);
        goBack(2 * HOUR);
        await processDueGiveaways(client);
        const after = await reread(g);
        assert.equal(after.recurrenceFailures, failed);
        assert.equal(after.status, failed < 3 ? "scheduled" : "cancelled");
      }
      const stopped = await reread(g);
      assert.match(stopped.recurrenceStopped ?? "", /3 runs in a row couldn't be posted/);
      assert.equal(stopped.lastError, stopped.recurrenceStopped);
      await processDueGiveaways(client);
      assert.equal((await inGuild(g)).length, 1, "no copies pile up");
    });
  }

  it("forgets past failures once a run is posted", async () => {
    const g = await makeSeries(60_000, { status: "scheduled" });
    await store.updateGiveaway(g.id, { recurrenceFailures: 2, lastError: "No permission" });
    await processDueGiveaways(fakeClient("ok").as(g.guildId));
    const posted = await reread(g);
    assert.equal(posted.status, "active");
    assert.equal(posted.recurrenceFailures, 0);
    assert.equal(posted.lastError, null);
  });

  it("waits while Giveaways is turned off", async () => {
    const g = await makeSeries(60_000, { status: "scheduled" });
    await configManager.setPluginEnabled(g.guildId, "giveaways", false, uid(999));
    const { as, sent } = fakeClient("ok");
    await processDueGiveaways(as(g.guildId));
    assert.equal(sent.length, 0);
    assert.equal((await reread(g)).status, "scheduled");
    assert.equal((await reread(g)).lastError, null);
  });

  it("skips the next run, and undoes it", async () => {
    const g = await makeSeries(HOUR, { status: "active" });
    const guild = undefined as never;
    const skipped = await skipNextRun(g, uid(999));
    assert.ok(skipped.ok && skipped.giveaway.recurrenceSkip);
    assert.equal(nextRuns(skipped.giveaway, 1)[0]!.startsAt.getTime() - g.startsAt.getTime(), 2 * DAY);
    const undone = await skipNextRun(skipped.giveaway, uid(999), false);
    assert.ok(undone.ok && !undone.giveaway.recurrenceSkip);

    await skipNextRun(await reread(g), uid(999));
    await store.updateGiveaway(g.id, { status: "ended", endsAt: new Date() });
    const next = (await spawnNextOccurrence(g))!;
    assert.equal(next.startsAt.getTime() - g.startsAt.getTime(), 2 * DAY);
    assert.equal(next.recurrenceSkip, false, "only one run is left out");
    assert.equal(next.recurrenceRun, 2);

    // A run that's only scheduled moves itself.
    const moved = await skipNextRun(next, uid(999));
    assert.ok(moved.ok);
    assert.equal(moved.giveaway.startsAt.getTime() - g.startsAt.getTime(), 3 * DAY);
    // A second press with the old start does nothing.
    assert.equal((await skipNextRun(next, uid(999))).ok, false);

    // Stopping lets the scheduled one finish and makes no more.
    const stopped = await stopRepeating(guild, moved.giveaway, uid(999));
    assert.ok(stopped.ok);
    assert.equal(stopped.giveaway.status, "scheduled");
    await store.updateGiveaway(next.id, { status: "ended" });
    assert.equal(await spawnNextOccurrence(await reread(next)), null);
    assert.equal((await inGuild(g)).length, 2);
    assert.equal((await skipNextRun(stopped.giveaway, uid(999))).ok, false);
  });

  it("doesn't count a start missed while it was off as another failure", async () => {
    const g = await makeSeries(60_000, { status: "scheduled" });
    const { as } = fakeClient("refuses");
    await processDueGiveaways(as(g.guildId));
    const late = async () => {
      raw().prepare("UPDATE giveaways SET starts_at = ? WHERE id = ?").run(Math.floor((Date.now() - 2 * HOUR) / 1000), g.id);
      await processDueGiveaways(as(g.guildId));
      return reread(g);
    };
    const failed = await late();
    assert.deepEqual([failed.recurrenceFailures, failed.lastError], [1, null]);
    for (let i = 0; i < 4; i++) assert.deepEqual([(await late()).status, (await reread(g)).recurrenceFailures], ["scheduled", 0]);
  });

  const inServer = (g: { guildId: string }) => {
    const client = fakeClient("ok").as(g.guildId);
    return { id: g.guildId, client, name: "Server", iconURL: () => null, roles: { cache: new Map() }, channels: { cache: client.channels.cache }, members: { me: null } } as unknown as import("discord.js").Guild;
  };

  it("keeps the series' length when one run gets more time, also for older ones without a stored schedule", async () => {
    for (const repeat of [undefined, null] as const) {
      const g = await makeSeries(HOUR, { status: "active", ...(repeat === null ? { repeat } : {}) });
      const longer = await extendGiveaway(inServer(g), g, 23 * 60, uid(999));
      assert.ok(longer.ok);
      await store.updateGiveaway(g.id, { status: "ended" });
      const next = (await spawnNextOccurrence(await reread(g), new Date(longer.giveaway.endsAt.getTime() + 1_000)))!;
      assert.equal(next.endsAt.getTime() - next.startsAt.getTime(), 2 * HOUR);
    }
  });

  it("only adds what an edit changes when the run was paused", async () => {
    const g = await makeSeries(HOUR, { status: "active" });
    const later = new Date(g.endsAt.getTime() + 3 * DAY);
    await store.updateGiveaway(g.id, { endsAt: later });
    const edited = await editGiveawayFromInput(inServer(g), await reread(g), { endsAt: new Date(later.getTime() + HOUR).toISOString() }, uid(999));
    assert.ok("giveaway" in edited);
    assert.equal(edited.giveaway.repeat?.durationMs, 3 * HOUR);
  });

  it("stays cancelled when that happens while it's being posted", async () => {
    for (const works of [true, false]) {
      const g = await makeSeries(60_000, { status: "scheduled" });
      const guild = inServer(g);
      const channel = guild.client.channels.cache.get(CHANNEL) as unknown as { send: (payload: unknown) => Promise<unknown> };
      const { send } = channel;
      channel.send = async (payload) => {
        await store.transitionGiveaway(g.id, ["active"], { status: "cancelled" });
        if (!works) throw new Error("Missing Permissions");
        return send(payload);
      };
      await startGiveaway(guild, g);
      assert.equal((await reread(g)).status, "cancelled");
    }
  });

  it("isn't posted when its start changed in the meantime, and is when it was lost half way", async () => {
    const g = await makeSeries(60_000, { status: "scheduled" });
    assert.ok((await skipNextRun(g, uid(999))).ok);
    assert.equal(await startGiveaway(inServer(g), g), null);
    assert.equal((await reread(g)).status, "scheduled");

    const lost = await makeSeries(60_000, { status: "active" });
    raw().prepare("UPDATE giveaways SET updated_at = ? WHERE id = ?").run(Math.floor((Date.now() - 6 * 60_000) / 1000), lost.id);
    await processDueGiveaways(fakeClient("ok").as(lost.guildId));
    assert.ok((await reread(lost)).messageId);
  });

  it("leaves out one start, not two, when the run goes on past the one that was skipped", async () => {
    const g = await makeSeries(HOUR, { status: "active" });
    const skipped = await skipNextRun(g, uid(999));
    assert.ok(skipped.ok);
    const longer = await extendGiveaway(inServer(g), skipped.giveaway, 24 * 60, uid(999));
    assert.ok(longer.ok);
    assert.equal(nextRuns(longer.giveaway, 1)[0]!.startsAt.getTime() - g.startsAt.getTime(), 2 * DAY);
  });

  it("won't skip past the end of the series", async () => {
    const g = await makeSeries(HOUR, { status: "active" }, { maxRuns: 2, until: new Date(Date.now() - HOUR + DAY).toISOString().slice(0, 10) });
    const result = await skipNextRun(g, uid(999));
    assert.equal(result.ok, false);
  });

  it("creates and edits a series through the shared input path", async () => {
    const guildId = String(nextGuild++);
    const client = fakeClient("ok").as(guildId);
    const guild = (await client.guilds.fetch(guildId)) as unknown as import("discord.js").Guild;
    const startsAt = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 2 * DAY);
    const base = { channelId: CHANNEL, prize: "Nitro", startsAt: startsAt.toISOString(), durationMinutes: 60 };

    const bad = await createGiveawayFromInput(guild, uid(999), { ...base, repeat: { unit: "week", weekdays: [] } });
    assert.ok("error" in bad);
    const once = await createGiveawayFromInput(guild, uid(999), { ...base, repeat: { unit: "week", until: startsAt.toISOString().slice(0, 10) } });
    assert.ok("error" in once && /only run once/.test(once.error));
    assert.equal((await store.listGiveaways(guildId)).length, 0, "nothing is saved when it's refused");

    const made = await createGiveawayFromInput(guild, uid(999), { ...base, repeat: { unit: "week", every: 2, weekdays: [1, 4], timeZone: "Europe/London", maxRuns: 4 } });
    assert.ok("giveaway" in made);
    assert.equal(made.giveaway.recurrence, "weekly");
    assert.equal(made.giveaway.repeat?.timeZone, "Europe/London");
    assert.equal(made.giveaway.repeat?.durationMs, HOUR);

    // An unrelated edit leaves the schedule alone, even with the same repeat sent back.
    const { unit, every, weekdays, timeZone, maxRuns } = made.giveaway.repeat!;
    const renamed = await editGiveawayFromInput(guild, made.giveaway, { prize: "Classic", repeat: { unit, every, weekdays, timeZone, maxRuns } }, uid(999));
    assert.ok("giveaway" in renamed);
    assert.deepEqual(renamed.giveaway.repeat, made.giveaway.repeat);
    assert.equal((await store.listEvents(made.giveaway.id)).at(-1)?.detail, "Changed prize");

    // A longer run carries on to later ones; adding time wouldn't.
    const longer = await editGiveawayFromInput(guild, renamed.giveaway, { endsAt: new Date(startsAt.getTime() + 3 * HOUR).toISOString() }, uid(999));
    assert.ok("giveaway" in longer);
    assert.equal(longer.giveaway.repeat?.durationMs, 3 * HOUR);

    const off = await editGiveawayFromInput(guild, longer.giveaway, { repeat: null, recurrence: "none" }, uid(999));
    assert.ok("giveaway" in off);
    assert.equal(off.giveaway.recurrence, "none");
    assert.equal(off.giveaway.repeat, null);

    // The simple values /giveaway start and older clients send.
    for (const [recurrence, unitExpected] of [["daily", "day"], ["weekly", "week"], ["monthly", "month"]] as const) {
      const simple = await createGiveawayFromInput(guild, uid(999), { ...base, recurrence });
      assert.ok("giveaway" in simple);
      assert.equal(simple.giveaway.recurrence, recurrence);
      assert.equal(simple.giveaway.repeat?.unit ?? null, unitExpected);
      const same = await editGiveawayFromInput(guild, simple.giveaway, { prize: "Nitro", recurrence }, uid(999));
      assert.ok("giveaway" in same);
      assert.deepEqual(same.giveaway.repeat, simple.giveaway.repeat);
    }
  });
});

describe("durations", () => {
  it("reads simple and combined durations", () => {
    assert.equal(parseDurationText("30m"), 30 * 60_000);
    assert.equal(parseDurationText("1d12h"), 36 * 3_600_000);
    assert.equal(parseDurationText("45"), 45 * 60_000);
    assert.equal(parseDurationText("2 h"), 2 * 3_600_000);
    assert.equal(parseDurationText("soon"), null);
    assert.equal(parseDurationText("1x"), null);
  });
});

describe("message requirement", () => {
  it("counts messages only for running giveaways that have one, and gates entry until the goal", async () => {
    const { recordGiveawayMessage, getMessageProgress, progressBar } = await import("./functions/messageProgress.js");
    const { checkEligibility } = await import("./functions/entries.js");
    const { translatorFor } = await import("../../i18n/index.js");
    const { t } = await translatorFor(uid(900));

    const goal = await makeGiveaway({ messageRequirement: 3 });
    const plain = await makeGiveaway();
    const paused = await makeGiveaway({ messageRequirement: 3, status: "paused" });
    const chatter = uid(900);

    await recordGiveawayMessage(GUILD, chatter);
    await recordGiveawayMessage(GUILD, chatter);
    await recordGiveawayMessage("999999999999999999", chatter);
    assert.equal(await getMessageProgress(goal.id, chatter), 2);
    assert.equal(await getMessageProgress(plain.id, chatter), 0, "no requirement, nothing counted");
    assert.equal(await getMessageProgress(paused.id, chatter), 0, "paused giveaways don't count");

    const asMember = { ...member(), id: chatter } as unknown as Parameters<typeof checkEligibility>[0];
    const before = await checkEligibility(asMember, goal, t);
    assert.equal(before.ok, false);
    assert.deepEqual(!before.ok && before.progress, { count: 2, goal: 3 });
    assert.match(!before.ok ? before.reason : "", /1 message more|1 message/);

    await recordGiveawayMessage(GUILD, chatter);
    assert.equal((await checkEligibility(asMember, goal, t)).ok, true);

    // Raising the requirement on an edit is picked up straight away (the cache is dropped).
    const raised = await store.updateGiveaway(goal.id, { messageRequirement: 5 });
    assert.equal((await checkEligibility(asMember, raised!, t)).ok, false);

    // A giveaway that ends stops counting.
    await store.updateGiveaway(goal.id, { status: "ended" });
    await recordGiveawayMessage(GUILD, chatter);
    assert.equal(await getMessageProgress(goal.id, chatter), 3);

    assert.equal(progressBar(2, 4), "▰▰▰▰▰▱▱▱▱▱");
    assert.equal(progressBar(9, 4), "▰▰▰▰▰▰▰▰▰▰");
  });
});
