import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection, type Client, type Guild } from "discord.js";

// Isolated scratch DB, set before any getDb() call.
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-investigations-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const { getDb, closeDb } = await import("../../db/client.js");
const { evidenceMessages, guildAiUsage, guildLogEvents, guildStatsChannelDaily, guildStatsDaily, investigations, logMessages, modCases } = await import("../../db/schema.js");
const { snowflakeAt, snowflakeTime } = await import("./gather.js");
const run = await import("./run.js");
const { checkReport, emptyCodes } = await import("./report.js");
const { eventText } = await import("./activity.js");
const { localTime, parseLocalTime } = await import("./time.js");
const { handleEvidenceBridge } = await import("../../bridge/webEvidenceEvents.js");
const { purgeableGuildTables } = await import("../dataDeletion/guildPurge.js");
type Generate = import("./report.js").Generate;

after(() => {
  closeDb();
  rmSync(scratchDir, { recursive: true, force: true });
});

const GUILD = "900000000000000001";
const [OPEN, SECRET] = ["900000000000000010", "900000000000000011"] as const;
const [OWNER, MOD, VICTIM, BULLY, FRIEND] = ["100000000000000001", "100000000000000002", "100000000000000003", "100000000000000004", "100000000000000005"] as const;
const NAMES: Record<string, string> = { [OWNER]: "owner", [MOD]: "moddy", [VICTIM]: "victoria", [BULLY]: "brutus", [FRIEND]: "friendly" };

const member = (id: string) => ({
  id,
  displayName: NAMES[id],
  displayAvatarURL: () => "https://cdn.example/a.png",
  permissions: { has: () => false },
  user: { id, username: NAMES[id], globalName: null, displayAvatarURL: () => "https://cdn.example/a.png" },
});
const members = new Map(Object.keys(NAMES).map((id) => [id, member(id)]));
const channel = (id: string, name: string, readers: string[]) => ({
  id,
  name,
  type: 0,
  permissionsFor: (m: { id: string }) => ({ has: () => readers.includes(m.id) }),
});
const client = { users: { cache: new Map(), fetch: async () => null } } as unknown as Client;
const guild = {
  id: GUILD,
  ownerId: OWNER,
  client,
  members: {
    cache: members,
    fetch: async (arg: string | { query: string }) => {
      if (typeof arg === "string") return members.get(arg) ?? Promise.reject(new Error("unknown"));
      return new Collection([...members].filter(([, m]) => m.displayName!.startsWith(arg.query.toLowerCase())));
    },
  },
  roles: { cache: new Map([["700", { name: "Helper" }]]) },
  channels: { cache: new Map([[OPEN, channel(OPEN, "general", [MOD])], [SECRET, channel(SECRET, "admins", [])]]) },
} as unknown as Guild;

const NOW = Date.now();
const DAY = 86_400_000;
let n = 0;
const say = (authorId: string, content: string, at: number, channelId: string = OPEN) => {
  const messageId = String(BigInt(snowflakeAt(at)) + BigInt(++n));
  getDb().insert(logMessages).values({ guildId: GUILD, channelId, messageId, authorId, authorName: NAMES[authorId]!, content, updatedAt: new Date(at) }).run();
  return messageId;
};

let insults: string[] = [];
let secret = "";
before(() => {
  for (let day = 2; day <= 4; day++) {
    say(VICTIM, "here is my new drawing", NOW - day * DAY);
    insults.push(say(BULLY, "you are such an idiot", NOW - day * DAY + 30_000));
  }
  insults.push(say(BULLY, `<@${VICTIM}> nobody wants you here, kill yourself`, NOW - DAY));
  say(FRIEND, "the bus was late again", NOW - DAY + 60_000);
  secret = say(BULLY, `<@${VICTIM}> is an idiot`, NOW - DAY, SECRET);
  getDb().insert(modCases).values({ guildId: GUILD, userId: BULLY, modId: MOD, type: "warn", reason: "insults", createdAt: new Date(NOW - 3 * DAY) }).run();
});

type Sent = { schemaName: string; user: { records?: { people: Array<{ code: string; name: string }>; messages: Array<{ code: string; by: string; text: string }>; cases: Array<{ code: string }>; log: Array<{ code: string; what: string; text: string; times?: number; by?: string }>; days: Array<{ code: string; joins: number }>; channels: Array<{ code: string; channel: string }>; messages_matched: number } } };
const autopilot = (plan: object, sent: Sent[] = []): Generate => async (input) => {
  const user = JSON.parse(input.messages.at(-1)!.content) as Sent["user"];
  sent.push({ schemaName: input.schemaName, user });
  if (input.schemaName === "investigation_plan") return { relevant: true, targets: [], suspects: [], messages: "hostile", keywords: [], ...plan };
  const records = user.records!;
  const code = (name: string) => records.people.find((p) => p.name === name)?.code ?? "P99";
  const bully = code("brutus");
  return {
    headline: `${bully} has repeatedly insulted ${code("victoria")}.`,
    summary: `${bully} did it (M1, M2).`,
    findings: [
      { person: bully, concern: "high", summary: `${bully} posted insults.`, evidence: [...records.messages.filter((m) => m.by === bully).map((m) => m.code), "C1", "M999"] },
      // Accused with somebody else's records only: dropped.
      { person: code("victoria"), concern: "high", summary: "Also involved.", evidence: ["M1"] },
      { person: "P42", concern: "low", summary: "Made up.", evidence: ["M1"] },
    ],
    gaps: [],
    next_steps: ["Read the conversation."],
  };
};

const QUESTION = "Show me everyone who has been repeatedly harassing this user over the past month.";

describe("investigate", () => {
  it("round-trips snowflake times", () => assert.equal(snowflakeTime(snowflakeAt(NOW)), NOW));

  it("finds who did it, from channels the moderator can read, with checked evidence", async () => {
    const sent: Sent[] = [];
    const report = await run.investigate(guild, { question: QUESTION, subjectId: VICTIM, askedBy: MOD }, autopilot({ targets: [VICTIM] }, sent));
    assert.deepEqual(report.findings.map((f) => f.name), ["brutus"]);
    assert.deepEqual([...report.findings[0]!.messageIds].sort(), [...insults].sort());
    assert.equal(report.findings[0]!.caseIds.length, 1);
    // The stub also accuses two people without evidence, so its own summary isn't trusted.
    assert.equal(sent.filter((s) => s.schemaName === "investigation_report").length, 2);
    assert.equal(report.headline, "The records support a concern about brutus.");
    assert.equal(report.coverage.channelsSkipped, 1);
    const texts = sent.at(-1)!.user.records!.messages.map((m) => m.text);
    assert.ok(!texts.some((t) => t.includes("bus")), "unrelated chat is never sent");
    assert.ok(!report.messages.some((m) => m.messageId === secret));
  });

  it("includes every channel for the owner", async () => {
    const report = await run.investigate(guild, { question: QUESTION, subjectId: VICTIM, askedBy: OWNER }, autopilot({ targets: [VICTIM] }));
    assert.ok(report.messages.some((m) => m.messageId === secret));
  });

  it("finds a member by name and refuses one that matches nobody", async () => {
    const report = await run.investigate(guild, { question: "who insults victoria", subjectId: null, askedBy: MOD }, autopilot({ targets: ["Victoria"] }));
    assert.equal(report.findings.length, 1);
    await assert.rejects(run.investigate(guild, { question: "who insults zed", subjectId: null, askedBy: MOD }, autopilot({ targets: ["zed"] })), /Couldn't find "zed"/);
  });
});

/** Plans as told, then reports whatever `write` returns from the records it was shown. */
const answers = (plan: object, write: (records: NonNullable<Sent["user"]["records"]>) => object, sent: Sent[] = []): Generate => async (input) => {
  const user = JSON.parse(input.messages.at(-1)!.content) as Sent["user"];
  sent.push({ schemaName: input.schemaName, user });
  if (input.schemaName === "investigation_plan") return { relevant: true, targets: [], suspects: [], channels: [], messages: "none", keywords: [], events: [], cases: false, activity: false, ...plan };
  return { summary: "", gaps: [], next_steps: [], ...write(user.records!) };
};
const point = (evidence: string[], extra: object = {}) => ({ person: "none", title: "What happened", concern: "none", summary: "It happened.", evidence, ...extra });

describe("questions that aren't about a member", () => {
  const logged = (eventType: string, summary: string, at: number, extra: object = {}) =>
    getDb().insert(guildLogEvents).values({ id: `e${++n}`, guildId: GUILD, createdAt: new Date(at), category: "server", eventType, title: "t", summary, ...extra }).run();
  before(() => {
    for (let i = 0; i < 40; i++) logged("channel_update", "Channel updated: clock", NOW - DAY - i * 60_000, { channelId: OPEN, actorId: OWNER });
    logged("role_delete", "Role deleted: Artists", NOW - DAY, { actorId: FRIEND, payload: JSON.stringify({ information: ["Time: <t:1:t>", "Role: **Artists** (`123456789012345678`)"] }) });
    logged("channel_update", "Channel updated: admins", NOW - DAY, { channelId: SECRET, actorId: OWNER });
    logged("dashboard_config", "Asked Autopilot: who is being unfair", NOW - DAY, { actorId: OWNER, payload: JSON.stringify({ investigationId: 1 }) });
    const day = (ago: number) => new Date(NOW - ago * DAY).toISOString().slice(0, 10);
    getDb().insert(guildStatsDaily).values([{ guildId: GUILD, statDate: day(1), messages: 50, joins: 31 }, { guildId: GUILD, statDate: day(60), messages: 9 }]).run();
    getDb().insert(guildStatsChannelDaily).values([{ guildId: GUILD, channelId: OPEN, statDate: day(1), messages: 50 }, { guildId: GUILD, channelId: SECRET, statDate: day(1), messages: 5 }]).run();
  });

  it("answers from the server log, without channels or investigations that aren't the asker's", async () => {
    const sent: Sent[] = [];
    const generate = answers({ events: ["Roles", "Channels", "Dashboard"] }, (r) => ({ headline: "The Artists role was deleted.", findings: [point([r.log.find((e) => e.what === "Role delete")!.code])] }), sent);
    const report = await run.investigate(guild, { question: "who deleted the artists role", subjectId: null, askedBy: MOD }, generate);
    const { log } = sent.at(-1)!.user.records!;
    assert.deepEqual(log.map((e) => [e.what, e.times]).sort(), [["Channel update", 40], ["Role delete", undefined]]);
    assert.equal(report.headline, "The Artists role was deleted.");
    const [finding] = report.findings;
    assert.deepEqual([finding!.userId, finding!.concern, finding!.events[0]!.by, finding!.events[0]!.text], [null, null, "friendly", "Role deleted: Artists. Role: Artists"]);
    assert.equal(report.coverage.events, 41);
    assert.equal(report.coverage.messages, 0, "chat isn't read when it can't help");
  });

  it("uses activity counts, leaving out channels the asker can't read", async () => {
    const sent: Sent[] = [];
    const report = await run.investigate(guild, { question: "why did so many people join", subjectId: null, askedBy: MOD }, answers({ activity: true }, (r) => ({ headline: "31 people joined.", findings: [point([r.days[0]!.code, r.channels[0]!.code])] }), sent));
    assert.deepEqual(sent.at(-1)!.user.records!.channels.map((c) => c.channel), ["general"]);
    assert.equal(report.findings[0]!.days[0]!.joins, 31);
    assert.equal(report.findings[0]!.channels[0]!.name, "general");
  });

  it("searches a topic by its words", async () => {
    const sent: Sent[] = [];
    const report = await run.investigate(guild, { question: "what do people say about the bus", subjectId: null, askedBy: MOD }, answers({ messages: "keywords", keywords: ["late bus"] }, (r) => ({ headline: "One complaint.", findings: [point([r.messages.find((m) => m.text.includes("bus"))!.code])] }), sent));
    assert.equal(sent.at(-1)!.user.records!.messages.filter((m) => m.text.includes("bus")).length, 1);
    const { matched, read, sampled, keywords } = report.coverage;
    assert.deepEqual([matched, read - sampled, keywords], [1, 1, ["late bus"]]);
    assert.ok(sampled > 0, "few matches, so others are read for context");
    assert.match(report.messages[0]!.before!, /nobody wants you here/);
  });

  it("reads everything in a picked channel and period", async () => {
    const sent: Sent[] = [];
    const generate = answers({ messages: "everything", from: localTime(NOW - 2.5 * DAY, "UTC"), to: localTime(NOW - 1.5 * DAY, "UTC") }, (r) => ({ headline: "Drawings.", findings: [point([r.messages[0]!.code])] }), sent);
    await run.investigate(guild, { question: "what happened in this channel", subjectId: null, channelId: OPEN, askedBy: MOD }, generate);
    assert.deepEqual(sent.at(-1)!.user.records!.messages.map((m) => m.text), ["here is my new drawing", "you are such an idiot"]);
    // Nothing in the channel they can't read.
    await run.investigate(guild, { question: "what happened in this channel", subjectId: null, channelId: SECRET, askedBy: MOD }, generate);
    assert.equal(sent.at(-1)!.schemaName, "investigation_plan", "there was nothing to write about");
  });

  it("drops points nothing supports, and says so when none are left", async () => {
    const report = await run.investigate(guild, { question: "why did people leave", subjectId: null, askedBy: MOD }, answers({ activity: true }, () => ({ headline: "Because of drama.", findings: [point(["M1"]), point([])] })));
    assert.deepEqual([report.headline, report.findings.length], ["The records don't answer this question.", 0]);
  });

  it("only offers channels the asker can read", async () => {
    assert.deepEqual((await run.searchableChannels(guild, MOD)).map((c) => c.id), [OPEN]);
    assert.equal((await run.searchableChannels(guild, OWNER)).length, 2);
    const ask = (body: object) => handleEvidenceBridge(client, guild, "POST", ["investigations"], new URLSearchParams(), body as Record<string, unknown>, MOD);
    assert.equal((await ask({ question: "what happened in there", channelId: SECRET })).status, 400);
    assert.equal((await ask({ question: "what happened in this channel" })).json.code, "pick_channel");
  });
});

describe("times and log text", () => {
  it("reads and writes times on the asker's clock, clock changes included", () => {
    assert.equal(localTime(Date.UTC(2026, 6, 1, 23, 30), "Europe/London"), "2026-07-02 00:30");
    assert.equal(parseLocalTime("2026-07-02 00:30", "Europe/London"), Date.UTC(2026, 6, 1, 23, 30));
    assert.equal(parseLocalTime("2026-03-08 12:00", "America/New_York"), Date.UTC(2026, 2, 8, 16));
    assert.equal(parseLocalTime("last night", "UTC"), null);
  });
  it("keeps what changed and leaves out what the entry already says", () => {
    const payload = JSON.stringify({ information: ["Time: <t:1:t>", "Member: <@1> (`123456789012345678`)", "Reason: **spam**"], extra: "**Changes (1)**\n• Topic changed" });
    assert.equal(eventText("Channel updated: rules", payload), "Channel updated: rules. Reason: spam. Changes (1) • Topic changed");
    assert.equal(eventText("Old row", "not json"), "Old row");
  });
});

describe("checkReport", () => {
  it("puts names back and strips record codes from the text", () => {
    const message = { messageId: "5", channelId: OPEN, authorId: BULLY, authorName: "brutus", content: "x", sentAt: NOW, weight: 1, before: null };
    const codes = { ...emptyCodes(), people: new Map([["P1", BULLY], ["P10", VICTIM]]), messages: new Map([["M1", message]]) };
    const report = checkReport({ headline: "P1 insulted P10 (M1).", summary: "", findings: [{ person: "P1", concern: "high", summary: "P1 was rude to P10.", evidence: ["M1"] }] }, codes, [{ id: BULLY, name: "brutus" }, { id: VICTIM, name: "victoria" }], { about: [VICTIM] });
    assert.equal(report.headline, "brutus insulted victoria.");
    assert.equal(report.dropped, 0);
    assert.equal(report.findings[0]!.summary, "brutus was rude to victoria.");
    const other = { person: "P1", concern: "low", summary: "P1 was rude.", evidence: ["M1"] };
    const text = checkReport({ headline: "brutus (P1) did.", summary: "P1 was rude. P10 was too. It stopped.", findings: [other] }, codes, [{ id: BULLY, name: "brutus" }, { id: VICTIM, name: "victoria" }]);
    assert.deepEqual([text.headline, text.summary], ["brutus did.", "brutus was rude. It stopped."]);
  });
});

describe("stored runs", () => {
  const uses = () => getDb().select().from(guildAiUsage).all()[0]?.freeUsesConsumed ?? 0;
  const call = (method: string, path: string, userId: string, body: object = {}, query = "") =>
    handleEvidenceBridge(client, guild, method, path.split("/"), new URLSearchParams(query), body as Record<string, unknown>, userId);

  it("gives the use back when it fails", async () => {
    getDb().insert(guildAiUsage).values({ guildId: GUILD, freeUsesConsumed: 2, lastUsedAt: new Date() }).run();
    const { id, finished } = run.startInvestigation(guild, { question: QUESTION, subjectId: VICTIM, askedBy: MOD, charged: true }, async () => {
      throw new Error("down");
    });
    assert.ok(run.isInvestigating(GUILD));
    await finished;
    assert.equal((await run.getInvestigation(GUILD, id))!.status, "failed");
    assert.equal(uses(), 1);
    assert.equal(run.isInvestigating(GUILD), false);
  });

  it("fails and refunds a run a restart cut off, once", async () => {
    const row = getDb().insert(investigations).values({ guildId: GUILD, createdBy: MOD, question: "q", status: "running", charged: true, createdAt: new Date() }).returning().get();
    assert.equal((await run.getInvestigation(GUILD, row.id))!.status, "failed");
    await run.getInvestigation(GUILD, row.id);
    assert.equal(uses(), 0);
  });

  it("shows a report to whoever ran it and to administrators, not other managers", async () => {
    const { id, finished } = run.startInvestigation(guild, { question: QUESTION, subjectId: VICTIM, askedBy: OWNER, charged: false }, autopilot({ targets: [VICTIM] }));
    await finished;
    assert.equal((await call("GET", `investigations/${id}`, OWNER)).status, 200);
    assert.equal((await call("GET", `investigations/${id}`, MOD)).status, 404);
    const mods = (await call("GET", "investigations", MOD)).json.investigations as Array<{ id: number }>;
    assert.ok(!mods.some((row) => row.id === id));

    const saved = await call("POST", `investigations/${id}/save`, OWNER, { targetId: BULLY });
    assert.equal(saved.status, 201);
    const detail = await call("GET", `events/${saved.json.id}`, OWNER);
    assert.equal((detail.json.messages as unknown[]).length, 5);
    assert.equal((detail.json.event as { kind: string }).kind, "investigation");
  });

  it("asks for a member before spending a use on 'this user'", async () => {
    const before = uses();
    const result = await call("POST", "investigations", MOD, { question: QUESTION });
    assert.equal(result.status, 400);
    assert.equal(result.json.code, "pick_member");
    assert.equal(uses(), before);
  });

  it("adds, edits, links, searches and deletes evidence", async () => {
    const add = await call("POST", "events", MOD, { targetId: BULLY, count: 50, note: "first look" });
    assert.equal(add.status, 201);
    assert.equal(add.json.count, 4, "the channel MOD can't read is left out");
    const id = add.json.id as string;
    const caseId = getDb().select().from(modCases).all()[0]!.id;
    assert.equal((await call("POST", `events/${id}`, MOD, { title: "Drawing channel", caseId })).status, 200);
    const list = await call("GET", "events", MOD, {}, "q=drawing channel");
    assert.equal(list.json.total, 1);
    const event = (list.json.events as Array<{ id: string; title: string; case: { id: number } }>)[0]!;
    assert.deepEqual([event.id, event.title, event.case.id], [id, "Drawing channel", caseId]);
    assert.equal((await call("GET", `events/${id}`, MOD)).json.note, "first look");
    assert.equal((await call("GET", "events", MOD, {}, `q=%23${caseId}&kind=manual`)).json.total, 1);

    const context = await call("GET", `events/${id}/context`, MOD, {}, `messageId=${insults[0]}`);
    assert.equal(context.status, 200);
    assert.equal((await call("GET", `events/${id}/context`, MOD, {}, `messageId=${secret}`)).status, 404);

    assert.equal((await call("POST", "events", MOD, { targetId: FRIEND, caseId })).status, 400, "a case about someone else");
    assert.equal((await call("DELETE", `events/${id}`, MOD)).status, 200);
    assert.equal((await call("GET", `events/${id}`, MOD)).status, 404);
    assert.ok(getDb().select().from(evidenceMessages).all().every((row) => row.captureId !== id));
  });

  it("expires reports after 42 days, and both tables go with the server's data", () => {
    getDb().insert(investigations).values({ guildId: GUILD, createdBy: MOD, question: "old", status: "done", createdAt: new Date(NOW - 43 * DAY) }).run();
    assert.equal(run.sweepExpiredInvestigations(), 1);
    const tables = JSON.stringify(purgeableGuildTables());
    assert.ok(tables.includes("investigations") && tables.includes("evidence_details"));
  });
});
