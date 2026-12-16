import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated scratch DB, set before any getDb() call.
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-health-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
const { runMigrations } = await import("../../../../scripts/migrate.js");
runMigrations();

const { readTone } = await import("./tone.js");
const { STEADY_MESSAGES, groupRaids, offenderPoints, scoreHealth } = await import("./score.js");
const tally = await import("./tally.js");
const { backfillCommunityHealth } = await import("./backfill.js");
const { getDb, closeDb } = await import("../../../../db/client.js");
const { appeals, automodHits, communityHealthDaily, guildStatsDaily, logMessages, modCases } = await import("../../../../db/schema.js");
const { buildWebCommunityHealth } = await import("../../../../bridge/webCommunityHealth.js");
const { purgeableGuildTables } = await import("../../../../core/dataDeletion/guildPurge.js");

after(() => {
  closeDb();
  rmSync(scratchDir, { recursive: true, force: true });
});

const label = (text: string, directed = false) => {
  const tone = readTone(text, directed);
  return `${tone.hostile ?? (tone.kind ? "kind" : "neutral")}${tone.aimed ? " aimed" : ""}`;
};

describe("readTone", () => {
  const cases: Array<[string, string, boolean?]> = [
    // Swearing and talk about things, not people.
    ["fuck, I missed it again", "neutral"],
    ["that boss fight is fucking hard", "neutral"],
    ["this game is trash", "neutral", true],
    ["what a stupid idea for a level", "neutral", true],
    ["son of a bitch, that hurt", "neutral"],
    ["I'm such an idiot", "neutral"],
    ["im such a bitch before coffee", "neutral"],
    ["you are not stupid", "neutral"],
    ["can you pass the trash bag", "neutral"],
    ["did you fat finger that", "neutral"],
    ["it's pic number 3", "neutral"],
    ["crackers and cheese", "neutral"],
    ["> you are an idiot\nwho said this?", "neutral"],
    ["https://example.com/you-idiot", "neutral"],
    ["I got 100 wins!!!", "neutral"],
    // Aimed insults.
    ["you're an absolute idiot", "insult aimed"],
    ["you’re pathetic", "insult aimed"],
    ["ur so dumb", "insult aimed"],
    ["fuck you", "insult aimed"],
    ["fuuuuck yooou", "insult aimed"],
    ["idiot", "insult aimed", true],
    ["idiot", "neutral"],
    ["y0u 1d10t", "insult aimed"],
    // Hostile, not aimed at anyone here.
    ["that streamer is an asshole and I can't watch him", "insult"],
    // Slurs.
    ["f a g g o t", "slur"],
    ["you retard", "slur aimed"],
    // Threats, and the messages that only mention them.
    ["kys", "threat aimed"],
    ["k y s", "threat aimed"],
    ["kysssss", "threat aimed"],
    ["go kill yourself", "threat aimed"],
    ["you need to kill yourself", "threat aimed"],
    ["please don't kill yourself", "neutral"],
    ["if you ever want to kill yourself, call a helpline", "neutral"],
    // Kindness.
    ["thank you so much!", "kind"],
    ["ggs everyone", "kind"],
    ["well done on the event", "kind"],
    ["no thanks", "neutral"],
    ["thanks for nothing, you moron", "insult aimed"],
  ];
  for (const [text, expected, directed] of cases) {
    it(`${JSON.stringify(text)}${directed ? " (reply)" : ""} is ${expected}`, () => assert.equal(label(text, directed), expected));
  }
});

const tone = (over = {}) => ({ scanned: 1000, insults: 0, slurs: 0, threats: 0, harassment: 0, kind: 20, ...over });
const inputs = (over = {}) => ({ tone: tone(), raids: 0, raidsTracked: true, actions: 0, actionsTracked: true, messages: 1000, spanDays: 30, ...over });

describe("scoreHealth", () => {
  it("scores a calm server 100", () => {
    const result = scoreHealth(inputs());
    assert.equal(result.score, 100);
    assert.equal(result.band, "healthy");
  });
  it("scores from the first message, and only goes without one when nothing was read", () => {
    assert.equal(scoreHealth(inputs({ tone: tone({ scanned: 1, kind: 0 }) })).score, 100);
    assert.equal(scoreHealth(inputs({ tone: tone({ scanned: 0, kind: 0 }) })).score, null);
  });
  it("never marks a server down for a kind message", () => {
    assert.equal(scoreHealth(inputs({ tone: tone({ scanned: 5, kind: 1 }), messages: 5 })).score, 100);
  });
  it("doesn't call a server critical over one insult in ten messages", () => {
    const few = scoreHealth(inputs({ tone: tone({ scanned: 10, insults: 1, kind: 0 }), messages: 10 }));
    assert.ok(few.score! >= 60 && few.score! < 100, String(few.score));
    const same = { insults: 5, kind: 5 };
    assert.equal(scoreHealth(inputs({ tone: tone({ scanned: 20, ...same }) })).score, scoreHealth(inputs({ tone: tone({ scanned: STEADY_MESSAGES, ...same }) })).score);
  });
  it("falls with hostility, and further for threats than insults", () => {
    const insults = scoreHealth(inputs({ tone: tone({ insults: 10, harassment: 10 }) })).score!;
    const threats = scoreHealth(inputs({ tone: tone({ threats: 10, harassment: 10 }) })).score!;
    assert.ok(insults < 100 && threats < insults);
  });
  it("leaves unmeasured parts out instead of passing them", () => {
    const noisy = tone({ insults: 40, harassment: 40 });
    const off = scoreHealth(inputs({ tone: noisy, raidsTracked: false }));
    assert.equal(off.parts.find((p) => p.id === "raids")!.score, null);
    assert.ok(off.score! < scoreHealth(inputs({ tone: noisy })).score!);
  });
  it("doesn't zero a week for one raid", () => {
    const raids = (spanDays: number) => scoreHealth(inputs({ raids: 1, spanDays })).parts.find((p) => p.id === "raids")!.score;
    assert.equal(raids(7), raids(30));
  });
});

describe("groupRaids", () => {
  it("joins flags within ten minutes and counts each member once", () => {
    const min = 60_000;
    const raids = groupRaids([
      { at: 40 * min, userId: "c" },
      { at: 0, userId: "a" },
      { at: 5 * min, userId: "b" },
      { at: 5 * min, userId: null },
      { at: 6 * min, userId: "a" },
    ]);
    assert.deepEqual(raids.map((r) => r.members), [2, 1]);
  });
  it("ranks a threat above a single case", () => {
    const none = { insults: 0, slurs: 0, threats: 0, harassment: 0, actions: 0 };
    assert.ok(offenderPoints({ ...none, threats: 1, harassment: 1 }) > offenderPoints({ ...none, actions: 1 }));
  });
});

describe("backfill", () => {
  const G = "910000000000000001";
  const insert = (messageId: string, content: string) =>
    getDb()
      .insert(logMessages)
      .values({ guildId: G, channelId: "910000000000000002", messageId, authorId: "100000000000000009", authorName: "x", content, updatedAt: new Date() })
      .run();
  const idAt = (iso: string) => String((BigInt(Date.parse(iso)) - 1_420_070_400_000n) << 22n);

  it("counts stored messages once, on the day they were sent, and leaves newer ones to live counting", async () => {
    insert(idAt("2026-02-01T10:00:00Z"), "<@100000000000000008> you are an idiot");
    insert(idAt("2026-02-02T10:00:00Z"), "thanks");
    insert(idAt("2026-02-03T10:00:00Z"), "");
    insert(idAt("2026-02-09T10:00:00Z"), "sent after the bot started");
    const cutoff = new Date("2026-02-05T00:00:00Z");
    assert.equal(await backfillCommunityHealth(cutoff), 3);
    const rows = getDb().select().from(communityHealthDaily).all().filter((r) => r.guildId === G && r.entityType === "guild");
    assert.deepEqual(rows.map((r) => [r.statDate, r.scanned, r.harassment, r.kind]), [["2026-02-01", 1, 1, 0], ["2026-02-02", 1, 0, 1]]);
    assert.equal(await backfillCommunityHealth(cutoff), 0);
  });
});

describe("tally and payload", () => {
  const GUILD = "900000000000000001";
  const CHANNEL = "900000000000000002";
  const [ALICE, BOB, CAROL] = ["100000000000000001", "100000000000000002", "100000000000000003"] as const;
  const at = new Date("2026-03-10T12:00:00Z");
  const user = (id: string) => ({ id, username: `user${id.at(-1)}`, globalName: null, avatar: null, banner: null, bot: false });
  const users = new Map([ALICE, BOB, CAROL].map((id) => [id, user(id)]));
  const guild = {
    id: GUILD,
    name: "Test",
    client: { users: { cache: users, fetch: async (id: string) => users.get(id) } },
    members: { cache: new Map() },
    channels: { cache: new Map([[CHANNEL, { name: "general" }]]) },
  } as never;
  const send = (authorId: string, content: string, targetId?: string) =>
    tally.recordMessageHealth({ guildId: GUILD, channelId: CHANNEL, authorId, content, targetId, at });

  it("counts, scores, names offenders, and erases", async () => {
    for (let i = 0; i < 290; i++) send(CAROL, `message number ${i}`);
    for (let i = 0; i < 5; i++) send(ALICE, "you are an idiot", BOB);
    for (let i = 0; i < 5; i++) send(CAROL, "thank you");
    send(ALICE, "");
    const db = getDb();
    db.insert(guildStatsDaily).values({ guildId: GUILD, statDate: "2026-03-10", messages: 300 }).run();
    const cases = db
      .insert(modCases)
      .values([1, 2].map(() => ({ guildId: GUILD, userId: ALICE, modId: CAROL, type: "warn", createdAt: at })))
      .returning()
      .all();
    db.insert(modCases).values({ guildId: GUILD, userId: ALICE, modId: CAROL, type: "note", createdAt: at }).run();
    db.insert(appeals).values({ guildId: GUILD, userId: ALICE, kind: "warn", answersJson: "[]", caseId: cases[0]!.id, reversed: true, createdAt: at, updatedAt: at } as never).run();
    db.insert(automodHits).values([BOB, CAROL].map((userId) => ({ guildId: GUILD, userId, ruleId: "raid", createdAt: at }))).run();

    const health = await buildWebCommunityHealth(guild, { from: "2026-03-09", to: "2026-03-10", compare: "none" });
    assert.deepEqual(
      { scanned: health.totals.scanned, insults: health.totals.insults, aimed: health.totals.harassment, kind: health.totals.kind },
      { scanned: 300, insults: 5, aimed: 5, kind: 5 },
    );
    assert.equal(health.totals.actions, 1, "notes and overturned cases don't count");
    assert.equal(health.totals.raids, 1);
    assert.equal(health.raids[0]!.members, 2);
    assert.ok(health.score! > 0 && health.score! < 100);
    assert.equal(health.previous.score, null);
    assert.deepEqual(health.offenders.map((o) => [o.id, o.hostile, o.actions]), [[ALICE, 5, 1]]);
    assert.deepEqual(health.targeted.map((o) => [o.id, o.count]), [[BOB, 5]]);
    assert.deepEqual(health.kindest.map((o) => [o.id, o.count]), [[CAROL, 5]]);
    assert.equal(health.channels[0]!.name, "#general");
    assert.equal(health.days.length, 2);

    assert.equal(tally.listUserCommunityHealth(ALICE).length, 1);
    send(ALICE, "you are an idiot", BOB);
    assert.equal(tally.deleteUserCommunityHealth(ALICE), 1);
    tally.flushCommunityHealth();
    assert.equal(tally.countUserCommunityHealth(ALICE), 0);
    assert.ok(db.select().from(communityHealthDaily).all().length > 0);
    assert.ok(purgeableGuildTables().includes("community_health_daily"));
  });
});
