/** The staff inbox: what counts as waiting, what each viewer may see, and the order it's in. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client, Guild } from "discord.js";

const dir = mkdtempSync(join(tmpdir(), "dl-inbox-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
const { runMigrations } = await import("../scripts/migrate.js");
await runMigrations();
const { getDb } = await import("../db/client.js");
const schema = await import("../db/schema.js");
const { configManager } = await import("../config/manager.js");
const { buildInbox } = await import("./webInbox.js");
after(() => {
  (getDb() as unknown as { $client: { close(): void } }).$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const GUILD = "100000000000000001";
const OWNER = "200000000000000001";
const STAFF = "200000000000000002";
const MIRA = "300000000000000001";
const FORM = "11111111-1111-4111-8111-111111111111";
const POLL = "22222222-2222-4222-8222-222222222222";
const HOUR = 3_600_000;
const now = Math.floor(Date.now() / 1000) * 1000;
const ago = (hours: number) => new Date(now - hours * HOUR);

const user = (id: string) => ({ id, username: `user${id.slice(-1)}`, displayAvatarURL: () => `https://cdn.example/${id}.png` });
const client = { user: { id: "999999999999999999" }, users: { cache: new Map(), fetch: async (id: string) => user(id) } } as unknown as Client;
const members = { cache: new Map(), fetchMe: async () => null, fetch: async () => { throw new Error("not a member"); } };
const guild = { id: GUILD, ownerId: OWNER, client, members, roles: { cache: new Map() }, channels: { cache: new Map() } } as unknown as Guild;

const saved = await configManager.saveGuildConfig(
  GUILD,
  JSON.stringify({
    plugins: {
      tickets: { enabled: true, config: { ai_responder: { enabled: true } } },
      incident_response: { enabled: true },
      impersonation: { enabled: true },
      suggestions: { enabled: true },
      team_control: { enabled: true },
      appeals: { enabled: true },
      quarantine: { enabled: true },
      consistency: { enabled: false },
      applications: {
        enabled: true,
        config: {
          openings: [
            { id: FORM, name: "Moderator", kind: "application" },
            { id: POLL, name: "Feedback", kind: "feedback", review_mode: "none" },
          ],
        },
      },
    },
  }),
  OWNER,
);
assert.ok(saved.success, JSON.stringify(saved));

const db = getDb();
const ticket = (number: number, over: Partial<typeof schema.tickets.$inferInsert> = {}) =>
  db.insert(schema.tickets).values({ guildId: GUILD, panelId: "p", categoryId: "c", number, channelId: `c${number}`, openerId: MIRA, createdAt: ago(5), lastActivityAt: ago(5), ...over } as typeof schema.tickets.$inferInsert).run();
ticket(1);
ticket(2, { lastStaffReplyAt: ago(1) }); // Staff spoke last.
ticket(3, { status: "closed" });
ticket(4, { lastStaffReplyAt: ago(9), lastActivityAt: ago(8), createdAt: ago(20), claimedBy: STAFF, escalationStep: 0 });
const appeal = (userId: string, status: string, hours: number) =>
  db.insert(schema.appeals).values({ guildId: GUILD, userId, kind: "manual", status, answersJson: "[]", createdAt: ago(hours), updatedAt: ago(hours) } as typeof schema.appeals.$inferInsert).run();
appeal(MIRA, "pending", 2);
appeal(MIRA, "needs_info", 30);
appeal(STAFF, "pending", 40);
db.insert(schema.quarantines).values({ guildId: GUILD, userId: MIRA, source: "avatar", reason: "Profile picture", createdAt: ago(3), updatedAt: ago(3) } as typeof schema.quarantines.$inferInsert).run();
const response = (openingId: string, status: string, over = {}) =>
  db.insert(schema.applications).values({ guildId: GUILD, openingId, openingName: "Moderator", userId: MIRA, status, answersJson: "[]", createdAt: ago(1), ...over } as typeof schema.applications.$inferInsert).run();
response(FORM, "pending", { anonymous: true });
response(FORM, "accepted");
response(POLL, "pending");
const incident = (severity: string, status: string, hours: number) =>
  db.insert(schema.incidents).values({ guildId: GUILD, entityType: "user", entityId: MIRA, severity, status, title: "Raid", firstSignalAt: ago(hours), lastSignalAt: ago(hours), createdAt: ago(hours), updatedAt: ago(hours) }).run();
incident("low", "open", 9);
incident("critical", "open", 1);
incident("high", "acknowledged", 2);
incident("high", "resolved", 2);
const alert = (id: string, subjectUserId: string, status = "open") =>
  db.insert(schema.impersonationAlerts).values({ id, guildId: GUILD, subjectUserId, subjectUsername: "own3r", matchedLabel: "Owner", trigger: "join", nameSimilarity: 92, status, createdAt: ago(1) }).run();
alert("aaaaaaaa-0000-4000-8000-000000000001", MIRA);
alert("aaaaaaaa-0000-4000-8000-000000000002", MIRA, "dismissed");
alert("aaaaaaaa-0000-4000-8000-000000000003", STAFF);
const suggestion = (suggestionNumber: number, status: string, anonymous = false) =>
  db.insert(schema.suggestions).values({ guildId: GUILD, suggestionNumber, authorId: MIRA, content: "More\nemoji", status, anonymous, createdAt: ago(1), updatedAt: ago(1) }).run();
suggestion(1, "awaiting_review", true);
suggestion(2, "approved");
const timeOff = (userId: string, status: string) =>
  db.insert(schema.teamLeave).values({ guildId: GUILD, userId, kind: "loa", reason: "Holiday", startsAt: ago(-24), endsAt: ago(-48), status, createdAt: ago(1) }).run();
timeOff(MIRA, "pending");
timeOff(MIRA, "approved");
timeOff(STAFF, "pending");
const answer = (status: string) =>
  db.insert(schema.ticketAiKnowledge).values({ guildId: GUILD, kind: "learned", status, title: "How do I appeal?", content: "Use the form.", createdAt: ago(1), updatedAt: ago(1) }).run();
answer("pending");
answer("active");

const of = (inbox: Awaited<ReturnType<typeof buildInbox>>, kind: string) => inbox.items.filter((item) => item.kind === kind);

test("only what's waiting for staff is in it", async () => {
  const inbox = await buildInbox(client, guild, STAFF, true);
  assert.deepEqual(inbox.queues, [
    { kind: "incidents", waiting: 2 },
    { kind: "tickets", waiting: 2 },
    { kind: "appeals", waiting: 1 },
    { kind: "quarantine", waiting: 1 },
    { kind: "impersonation", waiting: 1 },
    { kind: "applications", waiting: 1 },
    { kind: "suggestions", waiting: 1 },
    { kind: "leave", waiting: 1 },
    { kind: "answers", waiting: 1 },
  ]);
  assert.deepEqual(of(inbox, "tickets").map((item) => item.title), ["Ticket #4", "Ticket #1"], "the longest wait first, from the member's last message");
  const overdue = of(inbox, "tickets")[0]!;
  assert.equal(overdue.since, ago(8).toISOString());
  assert.equal(overdue.handler?.id, STAFF);
  assert.equal(overdue.tag?.label, "Overdue");
});

test("the new queues say what's needed to decide", async () => {
  const inbox = await buildInbox(client, guild, STAFF, true);
  assert.deepEqual(of(inbox, "incidents").map((item) => item.tag?.label ?? null), ["Critical", null]);
  assert.equal(of(inbox, "suggestions")[0]?.person, null, "an anonymous suggestion stays anonymous");
  assert.equal(of(inbox, "suggestions")[0]?.detail, "More emoji");
  assert.ok(of(inbox, "impersonation")[0]?.facts?.some((fact) => fact.value === "92%"));
  assert.ok(of(inbox, "answers")[0]?.facts?.some((fact) => fact.value === "Use the form."));
});

test("nobody is asked to decide their own appeal", async () => {
  assert.equal(of(await buildInbox(client, guild, STAFF, true), "appeals")[0]?.person?.id, MIRA);
  assert.equal(of(await buildInbox(client, guild, OWNER, true), "appeals").length, 2);
});

test("anonymous answers and caught profile pictures stay hidden", async () => {
  const inbox = await buildInbox(client, guild, OWNER, true);
  assert.equal(of(inbox, "applications")[0]?.person, null);
  assert.equal(of(inbox, "quarantine")[0]?.person?.avatar, null);
  assert.ok(of(inbox, "tickets")[0]?.person?.avatar);
});

test("someone without the permissions sees nothing", async () => {
  const inbox = await buildInbox(client, guild, "400000000000000001", false);
  assert.deepEqual(inbox, { queues: [], items: [], setup: null, offences: [] });
});

test("the navbar only gets the counts", async () => {
  const inbox = await buildInbox(client, guild, OWNER, true, true);
  assert.equal(inbox.items.length, 0);
  assert.equal(inbox.queues.find((queue) => queue.kind === "appeals")?.waiting, 2);
});
