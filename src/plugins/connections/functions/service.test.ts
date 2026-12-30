/** Receiving, posting, updating and going quiet, plus everything meant to keep other people out. */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordAPIError, PermissionFlagsBits, type Client, type Guild } from "discord.js";

const dir = mkdtempSync(join(tmpdir(), "dl-connections-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
process.env.DASHBOARD_BRIDGE_SECRET = "test-secret-for-connections";
process.env.DREAMLINER_ENV = "local";
delete process.env.CONNECTIONS_BASE_URL;
const { runMigrations } = await import("../../../scripts/migrate.js");
await runMigrations();
const { getDb } = await import("../../../db/client.js");
const schema = await import("../../../db/schema.js");
const { configManager } = await import("../../../config/manager.js");
const { flushAllWriteBatchers } = await import("../../../core/writeBatcher.js");
const { purgeGuildData } = await import("../../../core/dataDeletion/guildPurge.js");
const { zConnection } = await import("../../../config/schemas/connections.js");
const { CONNECTIONS_ROUTE } = await import("../../../bridge/connectionsRoute.js");
const { ExactLimiter } = await import("../../../bridge/rateLimit.js");
const { handleConnectionsBridge } = await import("../../../bridge/webConnections.js");
const { heldBytes, receive } = await import("./receive.js");
const { receiveDirect, receiveFromSite } = await import("./http.js");
const { checkQuiet, setReachForTests, startListening } = await import("./checkins.js");
const { basicsOf } = await import("./payload.js");
const { renderMessage } = await import("./render.js");
const { fill } = await import("./template.js");
const store = await import("./store.js");
const { checkTarget, setNetForTests, signature } = await import("./outbound.js");
const { handleConnectionButton } = await import("./press.js");
const { actionRow } = await import("./actionStore.js");
after(() => {
  flushAllWriteBatchers();
  (getDb() as unknown as { $client: { close(): void } }).$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const OWNER = "200000000000000001";
const ROLE = "400000000000000001";
const CHANNEL = "500000000000000001";
const ELSEWHERE = "500000000000000009";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

type Call = { what: "send" | "edit" | "delete"; id: string; payload: Record<string, any> };
let calls: Call[] = [];
let messageId = 0;
let attempts = 0;
let failWith: Error | null = null;
let refuse = new Set<bigint>();
let reactions = 0;
let stuck: Promise<void> | null = null;
const channels = new Map<string, unknown>();
const guilds = new Map<string, Guild>();
const client = { user: { id: "999999999999999999", displayAvatarURL: () => "https://cdn.example/bot.png" }, channels: { cache: channels, fetch: async () => null }, guilds: { cache: guilds }, users: { cache: new Map(), fetch: async () => null } } as unknown as Client;

function addChannel(id: string, guild: Guild) {
  const existing = new Set<string>();
  channels.set(id, {
    id, name: "alerts", type: 0, guildId: guild.id, guild,
    isTextBased: () => true, isSendable: () => true, isDMBased: () => false, isThread: () => false,
    permissionsFor: () => ({ has: (wanted: bigint | bigint[]) => ![wanted].flat().some((one) => refuse.has(one)) }),
    send: async (payload: Record<string, any>) => {
      attempts++;
      await stuck;
      if (failWith) throw failWith;
      const message = {
        id: String(++messageId),
        react: async () => {
          reactions++;
          throw new DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, "PUT", "", {});
        },
      };
      existing.add(message.id);
      calls.push({ what: "send", id: message.id, payload });
      return message;
    },
    messages: {
      edit: async (messageId: string, payload: Record<string, any>) => {
        if (!existing.has(messageId)) throw new DiscordAPIError({ code: 10008, message: "Unknown Message" }, 10008, 404, "PATCH", "", {});
        calls.push({ what: "edit", id: messageId, payload });
        return { id: messageId };
      },
      delete: async (messageId: string) => {
        existing.delete(messageId);
        calls.push({ what: "delete", id: messageId, payload: {} });
      },
    },
  });
}

let made = 0;
type Made = { guild: Guild; token: string; state: import("./store.js").State; save: (patch: Record<string, unknown>, enabled?: boolean) => Promise<void> };
async function connection(patch: Record<string, unknown> = {}): Promise<Made> {
  const n = String(++made).padStart(3, "0");
  const channelId = `500000000000001${n}`;
  const guild = { id: `100000000000000${n}`, name: "Northwind", ownerId: OWNER, available: true, memberCount: 5, client, members: { me: { id: "999999999999999999" }, cache: new Map(), fetch: async () => null }, roles: { cache: new Map([[ROLE, {}]]) }, iconURL: () => null } as unknown as Guild;
  guilds.set(guild.id, guild);
  addChannel(channelId, guild);
  const save = async (next: Record<string, unknown>, enabled = true) => {
    const saved = await configManager.saveGuildConfig(guild.id, JSON.stringify({ plugins: { connections: { enabled, config: { connections: [zConnection.parse({ id: "conn0001", name: "Web server", channel_id: channelId, ...next })] } } } }), OWNER);
    assert.ok(saved.success, JSON.stringify(saved));
  };
  await save(patch);
  const listed = await bridge(guild, "GET", "");
  const { address } = (listed.json.connections as Record<string, { address: string }>).conn0001!;
  const token = address.split("/").pop()!;
  return { guild, token, state: store.stateForToken(token)!, save };
}
const bridge = (guild: Guild, method: string, path: string, body: Record<string, unknown> = {}, canManage = true, query = "") =>
  handleConnectionsBridge(client, guild, method, path.split("/").filter(Boolean), new URLSearchParams(query), body, `2000000000000${String(++staff).padStart(5, "0")}`, canManage);
let staff = 0;

let ip = 0;
const send = (token: string, body: unknown = { title: "Hi", message: "There" }, extra: Partial<Parameters<typeof receive>[1]> = {}) =>
  receive(client, { token, action: "", method: "POST", contentType: "application/json", headers: {}, query: new URLSearchParams(), ip: `10.0.0.${++ip}`, ...reading(body), ...extra });
const reading = (body: unknown) => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return { size: bytes.length, readBody: async () => bytes };
};
const words = (call: Call | undefined) => JSON.stringify(call?.payload.components ?? call?.payload.embeds);
const events = (guild: Guild) => store.listEvents(guild.id, { connectionIds: ["conn0001"] }).map((e) => e.kind);

beforeEach(() => {
  calls = [];
  failWith = null;
  refuse = new Set();
  [reactions, attempts, stuck] = [0, 0, null];
  setReachForTests(true);
});

// ── How it works ────────────────────────────────────────────────────────────

test("something sent to an address is posted in its channel", async () => {
  const { guild, token, state } = await connection();
  const sent = await send(token, { title: "Backup finished", message: "Took 4 minutes" });
  assert.deepEqual([sent.status, sent.json.posted], [200, true]);
  assert.match(words(calls[0]), /Backup finished.*Took 4 minutes/);
  assert.deepEqual([state.received, state.status, events(guild)], [1, "up", ["posted"]]);
  assert.equal(store.lastPayloadOf(state), '{"title":"Backup finished","message":"Took 4 minutes"}');
});

test("a check-in posts nothing, and works by opening a link", async () => {
  const { token, state } = await connection();
  assert.equal((await send(token, "", { action: "ping", method: "GET" })).status, 200);
  assert.ok(state.lastSeenAt);
  assert.deepEqual([calls.length, state.received], [0, 0]);
  assert.equal((await send(token, "", { action: "send", method: "GET", query: new URLSearchParams("message=Door") })).status, 200);
  assert.match(words(calls[0]), /Door/);
});

test("one message keeps updating, and is posted again if it's deleted", async () => {
  const { token, guild } = await connection({ mode: "update", group_by: "{data.host}" });
  await send(token, { title: "a", host: "one" });
  await send(token, { title: "b", host: "two" });
  assert.deepEqual(calls.map((c) => c.what), ["send", "send"], "one each");
  const [first] = calls;
  const live = store.liveMessages(guild.id, "conn0001");
  assert.equal(live.length, 2);
  // Too soon after the last edit: it waits, and only the newest is shown.
  assert.equal((await send(token, { title: "c", host: "one" })).status, 202);
  assert.equal((await send(token, { title: "d", host: "one" })).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 5_300));
  assert.deepEqual(calls.slice(2).map((c) => [c.what, c.id]), [["edit", first!.id]]);
  assert.match(words(calls[2]), /### d/);
  assert.equal(calls[2]!.payload.flags, undefined);
});

test("a picture is attached, and left out of what's remembered", async () => {
  const { token, state } = await connection();
  await send(token, PNG, { contentType: "image/png" });
  assert.equal(calls[0]!.payload.files.length, 1);
  assert.match(words(calls[0]), /attachment:\/\/picture\.png/);
  assert.equal(store.lastPayloadOf(state), "{}");
});

test("rules, gaps and repeats leave things out without failing the sender", async () => {
  const quietly = await connection({ rules: [{ id: "r001", name: "Noise", conditions: [{ field: "level", op: "is", value: "info" }], action: "ignore" }] });
  assert.deepEqual((await send(quietly.token, { level: "info" })).json.posted, false);
  const spaced = await connection({ limits: { min_gap_seconds: 60 } });
  assert.equal((await send(spaced.token)).json.posted, true);
  assert.equal((await send(spaced.token, { title: "Other" })).json.posted, false);
  const once = await connection({ limits: { skip_repeats: true } });
  assert.deepEqual([(await send(once.token)).json.posted, (await send(once.token)).json.posted, (await send(once.token, { title: "New" })).json.posted], [true, false, true]);
});

test("a message that can't be posted says why, and is shown until the next one works", async () => {
  const { guild, token, state } = await connection();
  failWith = new DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, "POST", "", {});
  const refused = await send(token);
  assert.equal(refused.status, 422);
  assert.match(String(state.lastError), /permission to post/);
  failWith = null;
  // It isn't tried again for a minute, unless someone checks from the dashboard.
  assert.equal((await send(token)).status, 422);
  const saved = store.connectionsIn(await configManager.getEffectiveConfig(guild.id))[0]!;
  assert.equal((await bridge(guild, "POST", "test", { connection: saved, show: "message" })).status, 200);
  await send(token);
  assert.equal(state.lastError, null);
});

test("it says when a connection goes quiet, once, and when it's back", async () => {
  const { guild, token, state } = await connection({ checkin: { enabled: true, after_seconds: 120, ping_roles: [ROLE] } });
  await checkQuiet(client, Date.now() + 3_600_000);
  assert.equal(calls.length, 0, "never heard from, so not down");
  await send(token, "", { action: "ping" });
  const now = Date.now();
  await checkQuiet(client, now + 60_000);
  assert.equal(state.status, "up");
  setReachForTests(false);
  // Nothing has reached the bot for a while either, so it can't be this connection's fault.
  const { canBeReached } = await import("./checkins.js");
  assert.equal(typeof (await canBeReached()), "boolean");
  setReachForTests(true);
  await checkQuiet(client, now + 121_000);
  await checkQuiet(client, now + 140_000);
  assert.equal(state.status, "down");
  assert.equal(calls.length, 1);
  assert.match(words(calls[0]), /Web server has gone quiet/);
  assert.deepEqual(calls[0]!.payload.allowedMentions, { parse: [], roles: [ROLE] });
  await send(token, "", { action: "ping" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(words(calls[1]), /Web server is back/);
  assert.deepEqual(calls[1]!.payload.allowedMentions, { parse: [], roles: [] });
  assert.deepEqual([state.status, events(guild)], ["up", ["back", "down"]]);
  assert.ok(store.downtimeOf(guild.id, "conn0001", 0)[0]!.endedAt);
});

test("time spent off, paused, or before the bot started isn't counted as quiet", async () => {
  const { guild, token, state, save } = await connection({ checkin: { enabled: true, after_seconds: 60 } });
  await send(token, "", { action: "ping" });
  const now = Date.now();
  startListening(now + 600_000);
  await checkQuiet(client, now + 630_000);
  assert.equal(state.status, "up", "the bot only just started");
  startListening(now);
  await save({ enabled: false, checkin: { enabled: true, after_seconds: 60 } });
  await checkQuiet(client, now + 900_000);
  await save({ checkin: { enabled: true, after_seconds: 60 } });
  await checkQuiet(client, now + 930_000);
  assert.equal(state.status, "up", "it was only just switched back on");
  store.patchState(state, { mutedUntil: new Date(now + 1_000_000) });
  await checkQuiet(client, now + 990_000);
  // Connections from the tests above go quiet too, so only this one's messages count.
  const said = () => events(guild).filter((kind) => kind === "down").length;
  assert.deepEqual([state.status, state.alertedAt, said()], ["down", null, 1]);
  await checkQuiet(client, now + 1_010_000);
  assert.ok(state.alertedAt, "said once alerts are back on");
  assert.equal(said(), 2);
});

test("a connection that was off a long time isn't quiet the minute it's switched on", async () => {
  const checkin = { enabled: true, after_seconds: 3_600 };
  const { token, state, save } = await connection({ checkin });
  await send(token, "", { action: "ping" });
  const now = Date.now();
  await save({ enabled: false, checkin });
  await checkQuiet(client, now + 7_200_000);
  await save({ checkin });
  for (const minutes of [122, 124, 170]) await checkQuiet(client, now + minutes * 60_000);
  assert.equal(state.status, "up");
  await checkQuiet(client, now + 181 * 60_000);
  assert.equal(state.status, "down");
});

test("the dashboard previews and tests with what last arrived", async () => {
  const { guild, token } = await connection();
  const draft = { ...zConnection.parse({ id: "conn0001", name: "Draft", channel_id: "500000000000001001" }), sample: '{"title":"Example"}' };
  await send(token, { title: "Real" });
  const last = await bridge(guild, "POST", "preview", { connection: draft });
  assert.deepEqual([(last.json.post as { title: string }).title, last.json.source], ["Real", "last"]);
  assert.equal(((await bridge(guild, "POST", "preview", { connection: draft, source: "example" })).json.post as { title: string }).title, "Example");
  const activity = await bridge(guild, "GET", "activity");
  assert.equal((activity.json.events as unknown[]).length, 1);
});

// ── Keeping people out ──────────────────────────────────────────────────────

test("security: a wrong, old, malformed or deleted address all look the same", async () => {
  const { guild, token, state, save } = await connection();
  const unknown = await send("A".repeat(32));
  assert.equal(unknown.status, 404);
  for (const bad of ["", "x", `${token}x`, token.slice(1), token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase(), "../../etc/passwd", "__proto__", "' OR 1=1 --"]) assert.deepEqual(await send(bad), unknown, bad);
  await bridge(guild, "POST", "c/conn0001/address");
  assert.deepEqual(await send(token), unknown, "replaced");
  const next = store.addressOf(state)!.split("/").pop()!;
  assert.notEqual(next, token);
  assert.equal((await send(next)).status, 200);
  await configManager.saveGuildConfig(guild.id, JSON.stringify({ plugins: { connections: { enabled: true, config: { connections: [] } } } }), OWNER);
  assert.deepEqual(await send(next), unknown, "deleted, even before the dashboard is opened again");
  await save({ enabled: false });
  assert.equal((await send(next)).status, 409);
  guilds.delete(guild.id);
  assert.deepEqual(await send(next), unknown, "Dreamliner left");
  assert.equal(calls.length, 1);
});

test("security: addresses are long, random and unreadable in the database", async () => {
  const all = await Promise.all(Array.from({ length: 5 }, () => connection()));
  const tokens = all.map((item) => item.token);
  assert.equal(new Set(tokens).size, 5);
  for (const token of tokens) assert.match(token, /^[\w-]{32}$/);
  const dump = JSON.stringify([getDb().select().from(schema.connections).all(), getDb().select().from(schema.connectionEvents).all(), getDb().select().from(schema.guildConfigs).all()]);
  for (const token of tokens) assert.ok(!dump.includes(token));
  // Someone with the database but another secret can't get the addresses back out.
  process.env.DASHBOARD_BRIDGE_SECRET = "another-secret";
  assert.equal(store.addressOf(all[0]!.state), null);
  assert.equal((await send(tokens[0]!)).status, 200, "but they keep working");
  process.env.DASHBOARD_BRIDGE_SECRET = "test-secret-for-connections";
  assert.ok(store.addressOf(all[0]!.state));
});

test("security: only Manage Server sees or changes anything, and never another server's", async () => {
  const mine = await connection();
  const theirs = await connection();
  for (const [method, path] of [["GET", ""], ["GET", "activity"], ["GET", "c/conn0001"], ["POST", "c/conn0001/address"], ["POST", "c/conn0001/mute"], ["POST", "preview"], ["POST", "test"]]) {
    const refused = await bridge(mine.guild, method!, path!, { minutes: 5 }, false);
    assert.equal(refused.status, 403, path);
    assert.ok(!JSON.stringify(refused).includes(mine.token));
  }
  assert.ok(!JSON.stringify(await bridge(mine.guild, "GET", "")).includes(theirs.token));
  // A channel from another server, in the settings or in a test, is never posted in.
  const other = [...channels.keys()].at(-1)!;
  await mine.save({ channel_id: other });
  assert.equal((await send(mine.token)).status, 422);
  await mine.save({ rules: [{ id: "r001", conditions: [{ field: "title", op: "exists" }], channel_id: other }] });
  assert.equal((await send(mine.token)).status, 422);
  const tested = await bridge(mine.guild, "POST", "test", { connection: zConnection.parse({ id: "conn0001", name: "x", channel_id: other }) });
  assert.equal(tested.status, 422);
  assert.equal(calls.length, 0);
  assert.equal(ELSEWHERE in channels, false);
});

test("security: what's sent can't ping anyone or use placeholders of its own", async () => {
  const { token } = await connection({ message: { content: "{message}", ping_roles: [ROLE, "400000000000000009"] } });
  await send(token, { title: "@everyone {guild}", message: `@everyone @here <@&${ROLE}> <@${OWNER}> {data.secret} {member_count}`, secret: "s3cret" });
  assert.deepEqual(calls[0]!.payload.allowedMentions, { parse: [], roles: [ROLE] });
  assert.ok(!words(calls[0]).includes("s3cret"));
  assert.match(words(calls[0]), /\{guild\}/);
});

test("security: nothing inside JavaScript itself can be reached through a placeholder", () => {
  const values = { known: { title: "x" }, data: JSON.parse('{"a":{"b":1},"list":[1],"__proto__":{"polluted":true}}') as Record<string, unknown> };
  for (const path of ["data.__proto__", "__proto__.polluted", "constructor", "data.constructor.name", "a.constructor.prototype", "data.a.toString", "toString", "hasOwnProperty", "list.constructor", "data.a.__proto__.x"]) assert.equal(fill(`[{${path}}]`, values), "[]", path);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("security: links that aren't http are dropped everywhere", () => {
  const guild = { name: "x", iconURL: () => null, client: { user: null } } as unknown as Guild;
  const message = zConnection.parse({ id: "abc12345", message: { style: "embed", image: "url", image_url: "{data.bad}", title: "t", title_url: "{data.bad}", author_name: "a", author_url: "{data.bad}", author_icon: "url", author_icon_url: "{data.bad}", thumbnail: "url", thumbnail_url: "{data.bad}", buttons: [{ label: "Go", url: "{data.bad}" }] } }).message;
  for (const bad of ["javascript:alert(1)", "data:text/html,<script>", "file:///etc/passwd", "vbscript:x", " java\nscript:x", "//evil", "discord://x"]) {
    const post = renderMessage(message, { guild, connection: { name: "x", channel_id: "" }, now: new Date(), data: { bad, image: bad } });
    assert.deepEqual([post.titleUrl, post.author?.url, post.author?.iconUrl, post.thumbnailUrl, post.images, post.buttons], [null, null, null, null, [], []], bad);
  }
});

test("security: the preview never makes a staff member's browser load a sender's link", async () => {
  const { guild, token } = await connection();
  const spy = "https://spy.example/pixel.png";
  await send(token, { title: "x", image: spy, icon: spy });
  const draft = zConnection.parse({ id: "conn0001", message: { style: "embed", thumbnail: "url", thumbnail_url: "{data.icon}", author_name: "a", author_icon: "url", author_icon_url: "{data.icon}", footer_text: "f", footer_icon: "url", footer_icon_url: "https://mine.example/ok.png", sender: { enabled: true, avatar_url: "{data.icon}" } } });
  const { post, sender } = (await bridge(guild, "POST", "preview", { connection: draft })).json as { post: Record<string, any>; sender: { avatarUrl: string } };
  assert.ok(!JSON.stringify([post, sender]).includes("spy.example"));
  assert.equal(post.images[0].url, "stand-in:picture");
  assert.equal(post.footer.iconUrl, "https://mine.example/ok.png");
});

test("security: hostile input is refused or cut short, quickly", async () => {
  const { token } = await connection({ message: { author_name: "{message}", footer_text: "{message}", style: "embed", content: "{message|plain}{message|code}{data|cut:50}" } });
  const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
  const nested = `{"a":`.repeat(5_000) + "1" + "}".repeat(5_000);
  const attacks: Array<[string, string]> = [
    ["application/json", deep], ["text/plain", deep], ["application/json", nested], ["application/json", '{"__proto__":{"x":1},"constructor":{"prototype":{"y":1}}}'],
    ["application/json", JSON.stringify({ message: "[".repeat(200_000) })], ["application/json", JSON.stringify({ message: "<a:".repeat(70_000) })],
    ["application/json", JSON.stringify({ title: `${" ".repeat(200_000)}x`, message: "\n ".repeat(100_000) })], ["application/json", JSON.stringify(Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => [`k${i}`, i])))],
    ["application/x-www-form-urlencoded", Array.from({ length: 20_000 }, (_, i) => `k${i}=v`).join("&")], ["multipart/form-data; boundary=x", "--x\r\nnot a form"], ["multipart/form-data", "x"],
    ["application/json", "\u0000".repeat(1_000)], ["image/svg+xml", "<svg onload=alert(1)>"], ["application/json", '{"image":"data:image/png;base64,AAAA' + "A".repeat(500) + '"}'],
  ];
  for (const [type, body] of attacks) {
    const started = performance.now();
    const answer = await send(token, body, { contentType: type });
    const took = performance.now() - started;
    assert.ok([200, 400, 413, 415].includes(answer.status), `${type} ${body.slice(0, 30)} → ${answer.status} ${JSON.stringify(answer.json)}`);
    assert.ok(took < 400, `${type} ${body.slice(0, 30)} took ${took.toFixed(0)}ms`);
  }
  assert.equal(({} as { x?: number; y?: number }).x ?? ({} as { y?: number }).y, undefined);
  for (const call of calls) assert.ok(JSON.stringify(call.payload.embeds).length < 6_500);
  assert.equal(typeof basicsOf(JSON.parse('{"title":{"toString":1}}') as Record<string, unknown>).title, "string");
});

test("security: one address, one server or one guesser can't flood it", async () => {
  const { token } = await connection();
  const answers = await Promise.all(Array.from({ length: 90 }, () => send(token)));
  assert.ok(answers.filter((a) => a.status === 429).length >= 30);
  assert.ok(calls.length <= 11, `only a few wait to be posted, not ${calls.length}`);
  assert.ok(answers.find((a) => a.status === 429)!.retryAfter! > 0);
  const guesses = await Promise.all(Array.from({ length: 80 }, () => send("B".repeat(32), {}, { ip: "203.0.113.7" })));
  assert.equal(guesses.filter((a) => a.status === 404).length, 60);
  // Guessing never locks out a real address, even from the same place.
  const { token: fine } = await connection();
  assert.equal((await send(fine, {}, { ip: "203.0.113.7" })).status, 200);
});

test("security: big data is refused before it's worked through, and repeats of it cost nothing", async () => {
  const { token } = await connection({ message: { style: "embed", content: "{data}{data}{data}".repeat(60), description: "{data.a|nothing}{title|__proto__}{title|constructor}ok" } });
  const keys = JSON.stringify(Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [i.toString(36), 1])));
  const strings = JSON.stringify(Array.from({ length: 9_000 }, () => "x".repeat(400)));
  const parts = `${Array.from({ length: 20_000 }, (_, i) => `--b\r\nContent-Disposition: form-data; name="f${i}"; filename="a"\r\n\r\nx\r\n`).join("")}--b--`;
  const nearly = JSON.stringify({ title: "Fine", rows: Array.from({ length: 1_800 }, (_, i) => ({ id: i, note: "y".repeat(80) })) });
  for (const [type, body, status] of [["application/json", keys, 413], ["application/json", strings, 413], ["multipart/form-data; boundary=b", parts, 413], ['multipart/form-data; x="; boundary=zz"; boundary=b', parts, [400, 413]], ["application/json", nearly, 200]] as const) {
    const started = performance.now();
    const answer = await send(token, body, { contentType: type });
    const took = performance.now() - started;
    assert.ok([status].flat().includes(answer.status), `${type} ${body.slice(0, 30)} → ${answer.status} ${JSON.stringify(answer.json)}`);
    assert.ok(took < 250, `${type} ${body.slice(0, 30)} took ${took.toFixed(0)}ms`);
  }
  // A picture is allowed to be bigger than text is.
  const photo = await send(token, { title: "Door", image: `data:image/png;base64,${Buffer.concat([PNG, Buffer.alloc(2_000_000)]).toString("base64")}` });
  assert.equal(photo.status, 200, JSON.stringify(photo.json));
});

test("security: pictures waiting for Discord can't fill the memory", async () => {
  let go = () => {};
  stuck = new Promise((resolve) => (go = resolve));
  const { token } = await connection({ mode: "update", group_by: "{data.n}" });
  const picture = Buffer.concat([PNG, Buffer.alloc(4_000_000 - PNG.length)]);
  const waiting = Array.from({ length: 40 }, (_, n) => send(token, picture, { contentType: "image/png", query: new URLSearchParams({ n: String(n) }) }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(heldBytes() > 0 && heldBytes() <= 24 * 1024 * 1024, `${heldBytes()} bytes held`);
  // Somebody else's server still gets through.
  const { token: other } = await connection();
  const fine = send(other);
  go();
  assert.equal((await fine).status, 200);
  const answers = await Promise.all(waiting);
  assert.ok(answers.filter((a) => a.status === 429).length >= 30);
  assert.equal(heldBytes(), 0, "all of it is let go");
});

test("security: waiting updates let go of what they replace", async () => {
  const { token } = await connection({ mode: "update" });
  for (let i = 0; i < 6; i++) await send(token, { title: String(i) });
  assert.ok(heldBytes() < 5_000, "only the newest waits");
  await new Promise((resolve) => setTimeout(resolve, 5_300));
  assert.equal(heldBytes(), 0);
  assert.match(words(calls.at(-1)), /5/);
});

test("security: once Discord says no, it isn't asked again and again", async () => {
  const no = () => new DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, "POST", "", {});
  const { token } = await connection({ message: { reactions: ["👍", "👎", "🎉"] } });
  for (let i = 0; i < 5; i++) assert.equal((await send(token, { title: i })).status, 200);
  assert.equal(reactions, 1, "one refused reaction stops the rest");
  refuse = new Set([PermissionFlagsBits.AddReactions]);
  const { token: second } = await connection({ message: { reactions: ["👍"] } });
  await send(second);
  assert.equal(reactions, 1, "not tried without the permission");
  refuse = new Set([PermissionFlagsBits.AttachFiles]);
  assert.match(String((await send(second, PNG, { contentType: "image/png" })).json.error), /can't attach pictures/);
  refuse = new Set();
  failWith = no();
  attempts = 0;
  for (let i = 0; i < 8; i++) assert.equal((await send(second, { title: i })).status, 422);
  assert.equal(attempts, 1);
});

test("security: one busy address can't use up the server's share or make others look quiet", async () => {
  const { guild, token } = await connection({ enabled: false });
  assert.equal((await send(token)).status, 409);
  const two = [{ id: "conn0001", name: "A", channel_id: "" }, { id: "conn0002", name: "B", channel_id: "" }].map((item) => zConnection.parse(item));
  await configManager.saveGuildConfig(guild.id, JSON.stringify({ plugins: { connections: { enabled: true, config: { connections: two } } } }), OWNER);
  const { address } = ((await bridge(guild, "GET", "")).json.connections as Record<string, { address: string }>).conn0002!;
  for (let i = 0; i < 400; i++) await send(token, "", { action: "send", method: "GET" });
  assert.equal((await send(address.split("/").pop()!, "", { action: "ping" })).status, 200);
  assert.equal((await send(address.split("/").pop()!, "", { action: "send", method: "GET" })).status, 422, "only its missing channel stops it");
});

test("security: activity and removed connections stay bounded", async () => {
  const { guild, state, save } = await connection();
  const other = { guildId: guild.id, connectionId: "conn0009" };
  for (let i = 0; i < 260; i++) {
    store.logEvent(state, "posted", String(i));
    store.logEvent(other, "posted", String(i));
  }
  const count = (id: string) => store.listEvents(guild.id, { connectionIds: [id], limit: 1_000 }).length;
  assert.ok(count("conn0001") <= 120 && count("conn0009") <= 120, `${count("conn0001")} and ${count("conn0009")}`);
  for (let i = 0; i < 70; i++) store.syncStates(guild.id, [zConnection.parse({ id: `gone${String(i).padStart(4, "0")}`, name: "x" })]);
  assert.ok([...store.allStates().values()].filter((item) => item.guildId === guild.id).length <= 51);
  await save({});
});

test("security: a body is only read for a real address, and never past the limit", async () => {
  const { token } = await connection();
  let read = 0;
  const readBody = async () => (read++, Buffer.from("{}"));
  await send("C".repeat(32), "", { readBody });
  await send(token, "", { readBody, method: "DELETE" });
  await send(token, "", { readBody, action: "admin" });
  await send(token, "", { readBody, action: "ping" });
  assert.equal(read, 0);
});

test("security: link previews in chat apps don't count, and a plain visit posts nothing", async () => {
  const { token, state } = await connection();
  assert.equal((await send(token, "", { method: "GET" })).status, 405);
  assert.equal((await send(token, "", { method: "GET", action: "send", headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" }, query: new URLSearchParams("message=x") })).status, 403);
  assert.deepEqual([calls.length, state.lastSeenAt], [0, null]);
});

test("security: over real HTTP, limits hold and nothing secret comes back", async () => {
  const { token } = await connection();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    void (url.pathname === "/site" ? receiveFromSite(client, req, res) : receiveDirect(client, req, res, url, "198.51.100.1").then((ours) => void (ours || res.writeHead(404).end()))).catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(`${base}/in/${token}`, { method: "POST", body: "{}" })).status, 404, "closed unless it's been set up");
    process.env.CONNECTIONS_BASE_URL = base;
    const fine = await fetch(`${base}/in/${token}`, { method: "POST", body: '{"title":"x"}' });
    assert.equal(fine.status, 200);
    assert.deepEqual([fine.headers.get("cache-control"), fine.headers.get("x-content-type-options"), fine.headers.get("access-control-allow-origin")], ["no-store", "nosniff", null]);
    const big = await fetch(`${base}/in/${token}`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(5 * 1024 * 1024) }).then((r) => r.status, () => 413);
    assert.equal(big, 413);
    // Sent bit by bit, without saying how long it is.
    const stream = new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(256 * 1024)) });
    const endless = await fetch(`${base}/in/${token}`, { method: "POST", body: stream, duplex: "half" } as RequestInit & { duplex: "half" }).then((r) => r.status, () => 413);
    assert.equal(endless, 413);
    const forwarded = (value: unknown) => fetch(`${base}/site`, { method: "POST", headers: { "x-connection": typeof value === "string" ? value : Buffer.from(JSON.stringify(value)).toString("base64url") }, body: "{}" });
    for (const bad of ["", "%%%", [], null, { token: { x: 1 } }, { token: ["a"] }]) assert.equal((await forwarded(bad)).status, 404);
    assert.equal((await forwarded({ token, method: "POST", action: "", contentType: "application/json" })).status, 200);
    assert.ok(!(await (await fetch(`${base}/in/${token}/ping`)).text()).includes(token));
  } finally {
    delete process.env.CONNECTIONS_BASE_URL;
    server.closeAllConnections();
    server.close();
  }
});

test("security: deleting a server's data closes its addresses straight away", async () => {
  const { guild, token } = await connection();
  await send(token);
  const removed = purgeGuildData(guild.id);
  assert.ok(removed.tables.connections && removed.tables.connection_events);
  assert.equal((await send(token)).status, 404);
  flushAllWriteBatchers();
  assert.equal(getDb().select().from(schema.connections).all().filter((row) => row.guildId === guild.id).length, 0);
});

// ── Buttons that send something out ─────────────────────────────────────────

/** Made for these tests only: a certificate for panel.example.net and other.example.net. */
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgyVbk+CJCcdyzBWl/
W6bfnaL9WR7gKZ3OO8SH11UwMp2hRANCAASUTnV8YGSGs+IWDtE6SprvuMenElkx
ThR03fL39qLKk5SDNkBEnCevWcI4u3WGECH1QjvHIeglCUhgCcpiBeQr
-----END PRIVATE KEY-----`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBwjCCAWigAwIBAgIUMMjX9OAHvc3tHhDcS7MCj7IAUwAwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcGFuZWwuZXhhbXBsZS5uZXQwIBcNMjYxMjMwMTkzNDIzWhgP
MjEyNjEyMDYxOTM0MjNaMBwxGjAYBgNVBAMMEXBhbmVsLmV4YW1wbGUubmV0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAElE51fGBkhrPiFg7ROkqa77jHpxJZMU4U
dN3y9/aiypOUgzZARJwnr1nCOLt1hhAh9UI7xyHoJQlIYAnKYgXkK6OBhTCBgjAd
BgNVHQ4EFgQUcYWKT7YorVbwP1MyUSrEgp9PCa0wHwYDVR0jBBgwFoAUcYWKT7Yo
rVbwP1MyUSrEgp9PCa0wDwYDVR0TAQH/BAUwAwEB/zAvBgNVHREEKDAmghFwYW5l
bC5leGFtcGxlLm5ldIIRb3RoZXIuZXhhbXBsZS5uZXQwCgYIKoZIzj0EAwIDSAAw
RQIhAKmQ3sTvMA5Co/niUiefER3xgjxAL2BM2Gf5JmMV1ABHAiA2PqqaT6zKcpEg
dHdljjoHTXV3w3Fk9aHHSnQ9aXPXDQ==
-----END CERTIFICATE-----`;

type Got = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let places = 1;
async function receiver(use: (at: { got: Got[]; place: string; port: number; answer: (next: (res: http.ServerResponse) => void) => void }) => Promise<void>) {
  const got: Got[] = [];
  // An address each, so one test's limits don't reach the next.
  const place = `127.0.0.${++places}`;
  let answer = (res: http.ServerResponse): void => void res.writeHead(204).end();
  const server = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      got.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, place, resolve));
  setNetForTests({ lookup: async () => [{ address: place, family: 4 }], isBlocked: (address) => address !== place, ca: TEST_CERT });
  try {
    await use({ got, place, port: (server.address() as { port: number }).port, answer: (next) => void (answer = next) });
  } finally {
    setNetForTests(null);
    server.closeAllConnections();
    server.close();
  }
}

const ACTION = { id: "restart1", label: "Restart", roles: [ROLE] };
const setTarget = (guild: Guild, body: Record<string, unknown>, canManage = true) => bridge(guild, "POST", "c/conn0001/action/restart1", { do: "save", method: "POST", headers: [], body: "", ...body }, canManage);

type Said = { how: string; text: string };
let presser = 0;
/** A press in Discord by someone with these roles, and everything they were told. */
async function press(guild: Guild, customId: string, options: { roles?: string[]; manage?: boolean; user?: string } = {}): Promise<{ said: Said[]; ids: string[] }> {
  const said: Said[] = [];
  let ids: string[] = [];
  const hear = (how: string) => async (payload?: unknown) => {
    const text = JSON.stringify(payload ?? "");
    said.push({ how, text });
    ids = [...text.matchAll(/"custom_?[iI]d":"([^"]+)"/g)].map((match) => match[1]!);
  };
  await handleConnectionButton({
    customId, guild, client, user: { id: options.user ?? `30000000000000${String(++presser).padStart(4, "0")}`, username: 'sam"},{"x":"' }, inCachedGuild: () => true,
    member: { permissions: { has: () => Boolean(options.manage) }, roles: { cache: new Map((options.roles ?? []).map((id) => [id, {}])) } },
    reply: hear("reply"), update: hear("update"), editReply: hear("edit"), followUp: hear("follow"), deferReply: hear("defer"), deferUpdate: hear("defer"),
  } as never);
  return { said, ids };
}

test("a button asks first, sends a signed request, and says how it went", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, token } = await connection({ actions: [{ ...ACTION, announce: true }] });
    await send(token);
    assert.doesNotMatch(words(calls[0]), /conn:press/, "not shown until it sends somewhere");
    const saved = await setTarget(guild, { url: `https://panel.example.net:${port}/api/power?id=7`, headers: [{ name: "Authorization", value: "Bearer s3cret" }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    await send(token);
    assert.match(words(calls[1]), /conn:press:conn0001:restart1/);

    const asked = await press(guild, "conn:press:conn0001:restart1", { roles: [ROLE] });
    assert.equal(got.length, 0, "nothing is sent until it's confirmed");
    const cancelled = await press(guild, asked.ids[1]!, { roles: [ROLE] });
    assert.match(cancelled.said[0]!.text, /Nothing was sent/);
    const done = await press(guild, asked.ids[0]!, { roles: [ROLE] });
    assert.match(done.said.map((item) => item.text).join(), /It answered 204/);
    assert.equal(done.said.at(-1)!.how, "follow");
    assert.equal(got.length, 1);
    const [{ method, url, headers, body }] = got as [Got];
    assert.deepEqual([method, url, headers.authorization, headers["content-type"]], ["POST", "/api/power?id=7", "Bearer s3cret", "application/json"]);
    assert.equal((JSON.parse(body) as { user: { username: string } }).user.username, 'sam"},{"x":"');
    const { json } = await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "secret" });
    assert.equal(headers["x-dreamliner-signature"], signature(String(json.secret), String(headers["x-dreamliner-timestamp"]), body));
    assert.equal(events(guild)[0], "sent");
  });
});

test("the button panel is posted once and then updated, and buttons work from the dashboard", async () => {
  await receiver(async ({ got, port, answer }) => {
    const { guild } = await connection({ actions: [ACTION], panel: { title: "Game server", text: "Choose what to do." } });
    assert.equal((await bridge(guild, "POST", "c/conn0001/panel")).status, 400, "nothing to press yet");
    await setTarget(guild, { url: `https://panel.example.net:${port}/`, method: "PUT", body: '{"signal":"restart","by":"{username}"}' });
    assert.equal((await bridge(guild, "POST", "c/conn0001/panel")).status, 200);
    assert.equal((await bridge(guild, "POST", "c/conn0001/panel")).status, 200);
    assert.deepEqual(calls.map((call) => call.what), ["send", "edit"]);
    assert.match(words(calls[0]), /Game server.*conn:press/);
    answer((res) => void res.writeHead(403).end("<html>secret page</html>"));
    const sent = await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "send" });
    assert.match(String(sent.json.detail), /answered 403, so the key may be wrong/);
    assert.deepEqual([got[0]!.method, got[0]!.body], ["PUT", '{"signal":"restart","by":"Dashboard"}']);
    assert.equal((await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "send" })).status, 429, "too soon");
  });
});

test("security: only the roles that were picked can press a button, whatever they send", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, save } = await connection({ actions: [{ ...ACTION, confirm: false, cooldown_seconds: 10 }] });
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    const id = "conn:press:conn0001:restart1";
    assert.match((await press(guild, id)).said[0]!.text, /don't have a role/);
    assert.match((await press(guild, id, { roles: ["400000000000000009"] })).said[0]!.text, /don't have a role/);
    // Skipping straight to "yes", an old "yes", and one from the future.
    for (const at of ["", Date.now().toString(36), (Date.now() - 120_000).toString(36), (Date.now() + 120_000).toString(36), "zzzzzzzzzzzz", "-1"]) await press(guild, `conn:yes:conn0001:restart1:${at}`);
    for (const at of ["", (Date.now() - 120_000).toString(36), (Date.now() + 120_000).toString(36), "NaN!"]) assert.match((await press(guild, `conn:yes:conn0001:restart1:${at}`, { roles: [ROLE] })).said[0]!.text, /took too long/);
    for (const odd of ["conn:", "conn:press", "conn:press:conn0001", "conn:press:nothere1:restart1", "conn:press:conn0001:__proto__", "conn:run:conn0001:restart1"]) await press(guild, odd, { manage: true });
    assert.equal(got.length, 0);
    // A list holding @everyone's id lets nobody in.
    await save({ actions: [{ ...ACTION, confirm: false, roles: [guild.id] }] });
    assert.match((await press(guild, id, { roles: [guild.id] })).said[0]!.text, /don't have a role/);
    // Another server's members can't press this one's button.
    const other = await connection({});
    await press(other.guild, id, { manage: true });
    await save({ actions: [{ ...ACTION, confirm: false, enabled: false }] });
    assert.match((await press(guild, id, { manage: true })).said[0]!.text, /doesn't do anything/);
    assert.equal(got.length, 0);
    await save({ actions: [{ ...ACTION, confirm: false }] });
    await press(guild, id, { manage: true });
    assert.equal(got.length, 1);
  });
});

test("security: buttons can't be used to flood anything", async () => {
  await receiver(async ({ got, port, answer }) => {
    const { guild, save } = await connection({ actions: [{ ...ACTION, confirm: false, cooldown_seconds: 10 }] });
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    const id = "conn:press:conn0001:restart1";
    // Twenty people at the same moment.
    await Promise.all(Array.from({ length: 20 }, () => press(guild, id, { manage: true })));
    assert.equal(got.length, 1);
    await assert.rejects(save({ actions: [{ ...ACTION, cooldown_seconds: 1 }] }), "nobody can turn the wait off");
    // Without the wait, each person, server and address still has a limit, and failing makes it rest.
    const again = () => void (actionRow(guild.id, "conn0001", "restart1")!.lastPressedAt = null);
    for (let i = 0; i < 6; i++) {
      again();
      await press(guild, id, { manage: true, user: "300000000000009999" });
    }
    assert.equal(got.length, 4, "three a minute for one person");
    answer((res) => void res.writeHead(500).end());
    for (let i = 0; i < 8; i++) {
      again();
      await press(guild, id, { manage: true });
    }
    assert.ok(got.length <= 9, `${got.length} sent`);
    again();
    assert.match((await press(guild, id, { manage: true })).said.at(-1)!.text, /resting|Too many/);
    for (let n = 0; n < 5; n++) {
      const { guild: next } = await connection({ actions: Array.from({ length: 5 }, (_, i) => ({ ...ACTION, id: `button${i}`, confirm: false })) });
      for (let i = 0; i < 5; i++) {
        await bridge(next, "POST", `c/conn0001/action/button${i}`, { do: "save", method: "POST", headers: [], body: "", url: `https://n${n}-${i}.example.net:${port}/` });
        await press(next, `conn:press:conn0001:button${i}`, { manage: true });
      }
    }
    assert.ok(got.length <= 20, `one address got ${got.length}, under any name`);
  });
});

test("security: a button never sends to anything private, insecure or on Discord", async () => {
  const check = (url: string, extra: object = {}) => checkTarget({ url, method: "POST", headers: [], body: "", ...extra });
  for (const url of [
    "http://example.com/", "ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)", "example.com", "", "https://", "https://localhost/", "https://127.0.0.1/", "https://127.1/", "https://2130706433/", "https://0x7f000001/", "https://0/",
    "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:7f00:1]/", "https://10.0.0.5/", "https://192.168.1.1/", "https://172.16.0.1/", "https://100.64.0.1/", "https://169.254.169.254/latest/meta-data/", "https://[fd00:ec2::254]/",
    "https://metadata.google.internal/", "https://router.lan/", "https://user:pass@example.com/", "https://example.com:22/", "https://example.com:25/", "https://discord.com/api/webhooks/1/x", "https://DISCORD.com./api", "https://canary.discord.com/", "https://discordapp.com/", `https://example.com/${"a".repeat(1_000)}`,
  ]) await assert.rejects(check(url), undefined, url);
  // A public name that points somewhere private, alone or among public ones.
  for (const list of [["127.0.0.1"], ["8.8.8.8", "10.0.0.1"], ["::1"], ["169.254.169.254"]]) {
    setNetForTests({ lookup: async () => list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) });
    await assert.rejects(check("https://panel.example.net/"), /private/);
  }
  setNetForTests({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] });
  await check("https://panel.example.net/");
  for (const name of ["Host", "content-length", "Transfer-Encoding", "Connection", "X-Dreamliner-Signature", "X-Forwarded-For", "User-Agent", "Proxy-Authorization", "bad name", "a:b", "a\r\nHost"]) await assert.rejects(check("https://panel.example.net/", { headers: [{ name, value: "x" }] }), undefined, name);
  for (const value of ["a\r\nHost: evil", "a\nb", "\u0000", "é"]) await assert.rejects(check("https://panel.example.net/", { headers: [{ name: "X-Key", value }] }));
  for (const extra of [{ method: "TRACE" }, { method: "CONNECT" }, { body: '{"a":' }, { body: "x".repeat(2_001) }, { headers: Array.from({ length: 6 }, (_, i) => ({ name: `x-${i}`, value: "1" })) }, { headers: [{ name: "a", value: "1" }, { name: "A", value: "2" }] }]) await assert.rejects(check("https://panel.example.net/", extra));
  setNetForTests(null);
});

test("security: a name that changes, a redirect, a bad certificate or a silent server gets nowhere", async () => {
  await receiver(async ({ got, place, port, answer }) => {
    const { guild } = await connection({ actions: [{ ...ACTION, confirm: false }] });
    const go = async (): Promise<string> => {
      actionRow(guild.id, "conn0001", "restart1")!.lastPressedAt = null;
      return (await press(guild, "conn:press:conn0001:restart1", { manage: true })).said.at(-1)!.text;
    };
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    answer((res) => void res.writeHead(302, { location: `https://other.example.net:${port}/elsewhere` }).end());
    assert.match(await go(), /points somewhere else/);
    assert.equal(got.length, 1, "not followed");
    // An endless answer is dropped, not read.
    answer((res) => {
      res.writeHead(200);
      const more = () => void (res.writable && !res.destroyed && res.write(Buffer.alloc(64 * 1024), () => setImmediate(more)));
      more();
    });
    const started = performance.now();
    assert.match(await go(), /answered 200/);
    assert.ok(performance.now() - started < 1_000);
    // Fine when it was saved, private by the time it's pressed.
    setNetForTests({ lookup: async () => [{ address: "10.0.0.8", family: 4 }] });
    assert.match(await go(), /private/);
    setNetForTests({ lookup: async () => [{ address: place, family: 4 }], isBlocked: () => false });
    assert.match(await go(), /certificate isn't valid/);
    assert.equal(got.length, 2);
  });
});

test("security: where a button sends to is never shown again, and can't be tricked out", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, token, save } = await connection({ actions: [{ ...ACTION, confirm: false }] });
    const secret = { url: `https://panel.example.net:${port}/hook/pathsecret?key=querysecret`, headers: [{ name: "Authorization", value: "headersecret" }] };
    assert.equal((await setTarget(guild, secret, false)).status, 403);
    assert.equal((await setTarget(guild, secret)).status, 200);
    const raw = JSON.stringify([getDb().select().from(schema.connectionActions).all(), await configManager.getEffectiveConfig(guild.id), (await bridge(guild, "GET", "c/conn0001")).json, (await bridge(guild, "GET", "activity")).json]);
    for (const word of ["pathsecret", "querysecret", "headersecret"]) assert.ok(!raw.includes(word), word);
    assert.ok(raw.includes(`panel.example.net:${port}`), "only the host is");
    await press(guild, "conn:press:conn0001:restart1", { manage: true });
    assert.deepEqual([got[0]!.url, got[0]!.headers.authorization], ["/hook/pathsecret?key=querysecret", "headersecret"]);
    // Changing anything means knowing the address and the key: nothing saved is filled in.
    for (const change of [{ url: "" }, { url: secret.url, headers: [{ name: "Authorization", value: null }] }, { url: secret.url, headers: [{ name: "Authorization", value: "" }] }, { method: "PUT" }]) {
      assert.notEqual((await setTarget(guild, change)).status, 200, JSON.stringify(change));
    }
    const before = (await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "secret" })).json.secret;
    await setTarget(guild, { url: `https://other.example.net:${port}/` });
    assert.notEqual((await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "secret" })).json.secret, before);
    // What arrives can't add a button of its own.
    await send(token, { title: "x", components: [{ type: 1 }], actions: [{ customId: "conn:press:a:b" }], message: "conn:press:conn0001:evil0001" });
    assert.equal(words(calls.at(-1)).match(/"customId"/g)?.length, 1);
    // Deleting the button deletes the key.
    await save({ actions: [] });
    await bridge(guild, "GET", "");
    assert.equal(actionRow(guild.id, "conn0001", "restart1"), null);
    await save({ actions: [ACTION] });
    await setTarget(guild, secret);
    assert.ok(actionRow(guild.id, "conn0001", "restart1"));
    purgeGuildData(guild.id);
    assert.equal(actionRow(guild.id, "conn0001", "restart1"), null);
    assert.equal(store.stateForToken(token), null);
  });
});

test("the bridge lets every page's request through, and nothing else", () => {
  const passes = (path: string) => CONNECTIONS_ROUTE.test(`/bridge/guilds/1/connections${path}`);
  for (const path of ["", "/activity", "/preview", "/test", "/c/conn0001", "/c/conn0001/address", "/c/conn0001/mute", "/c/conn0001/panel", "/c/conn0001/action/restart1"]) assert.ok(passes(path), path);
  for (const path of ["/c", "/c/x", "/c/conn0001/action", "/c/conn0001/action/a.b", "/c/conn0001/other", "/c/conn0001/panel/x", "/../config"]) assert.ok(!passes(path), path);
});

test("security: off is off, the wait can't be skipped, and nothing is left behind", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, save } = await connection({ actions: [{ ...ACTION, confirm: false, cooldown_seconds: 86_400 }] });
    const url = `https://panel.example.net:${port}/`;
    await setTarget(guild, { url });
    const sendNow = () => bridge(guild, "POST", "c/conn0001/action/restart1", { do: "send" });
    await save({ enabled: false, actions: [{ ...ACTION, confirm: false }] });
    assert.match(String((await sendNow()).json.error), /isn't running/);
    await save({ enabled: true, actions: [{ ...ACTION, enabled: false }] });
    assert.match(String((await sendNow()).json.error), /turned off/);
    assert.equal(got.length, 0);
    await save({ actions: [{ ...ACTION, confirm: false, cooldown_seconds: 86_400 }] });
    assert.equal((await sendNow()).status, 200);
    await bridge(guild, "POST", "c/conn0001/action/restart1", { do: "remove" });
    await setTarget(guild, { url });
    assert.equal((await sendNow()).status, 429);
    assert.equal(got.length, 1);
    // A failed look up doesn't say where the button goes.
    actionRow(guild.id, "conn0001", "restart1")!.lastPressedAt = null;
    setNetForTests({ lookup: async () => [] });
    assert.doesNotMatch(JSON.stringify((await press(guild, "conn:press:conn0001:restart1", { manage: true })).said), /example\.net/);
    // Erased while the address was being looked up.
    setNetForTests({ lookup: async () => (purgeGuildData(guild.id), [{ address: "8.8.8.8", family: 4 }]) });
    assert.equal((await setTarget(guild, { url })).status, 404);
    assert.equal(actionRow(guild.id, "conn0001", "restart1"), null);
  });
});

test("a button with nothing to say is left out, so it can't stop the message", async () => {
  await receiver(async ({ port }) => {
    const { guild, token } = await connection({ actions: [{ ...ACTION, label: "<:fire:123456789012345678>" }] });
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    assert.equal((await send(token)).status, 200);
    assert.doesNotMatch(words(calls[0]), /conn:press/);
  });
});

test("security: the small limits are exact at every moment", () => {
  const limiter = new ExactLimiter(3, 60_000);
  const taken: number[] = [];
  for (let now = 1_000_000; now < 1_400_000; now += 700) if (limiter.take("a", now).ok) taken.push(now);
  for (const at of taken) assert.ok(taken.filter((other) => other > at - 60_000 && other <= at).length <= 3);
  assert.ok(taken.length >= 18);
});

test("old activity and long deleted connections are cleared away", async () => {
  const { guild, token, state } = await connection();
  await send(token);
  store.patchState(state, { removedAt: new Date(Date.now() - 31 * 86_400_000) });
  store.pruneConnections();
  assert.equal(store.getState(guild.id, "conn0001"), null);
  assert.deepEqual(events(guild), []);
  assert.equal(store.uptime([{ startedAt: 0, endedAt: 25 }], 0, 100), 0.75);
  assert.equal(store.uptime([{ startedAt: 90, endedAt: null }], 0, 100), 0.9);
});

// ── Automations ─────────────────────────────────────────────────────────────

const automations = await import("./automations.js");
const { automationState, patchAutomation } = await import("./automationStore.js");
const { emptyOutbox, putInOutbox } = await import("./outbox.js");
const { isStaffRole } = await import("./commands.js");
const { emitLog } = await import("../../../core/logging/send.js");
const { onLogEvent } = await import("../../../core/logging/listeners.js");
const { onPress } = await import("./press.js");
const { setSchedulerClient } = await import("../../../core/scheduler.js");
const { zAutomation } = await import("../../../config/schemas/connections.js");
const giveaways = await import("../../giveaways/functions/store.js");
const { endGiveawayNow } = await import("../../giveaways/functions/lifecycle.js");
const { zPersistEmbedConfig } = await import("../../../config/schemas/persist.js");
onLogEvent(automations.fromLog);
onPress(automations.fromPress);
setSchedulerClient(client);
(client.guilds as unknown as { fetch: (id: string) => Promise<unknown> }).fetch = async (id) => guilds.get(id) ?? null;

const channelOf = (guild: Guild) => `500000000000001${guild.id.slice(-3)}`;
const later = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await done()); i++) await later(20);
}
async function automate(guild: Guild, list: Array<Record<string, unknown>>, patch: Record<string, unknown> = {}, plugins: Record<string, unknown> = {}) {
  const config = { connections: [zConnection.parse({ id: "conn0001", name: "Web server", channel_id: channelOf(guild), actions: [{ ...ACTION, confirm: false }], ...patch })], automations: list };
  const saved = await configManager.saveGuildConfig(guild.id, JSON.stringify({ plugins: { giveaways: { enabled: true, config: {} }, ...plugins, connections: { enabled: true, config } } }), OWNER);
  assert.ok(saved.success, JSON.stringify(saved));
}
const PRESS = { type: "press", connection_id: "conn0001", action_id: "restart1" };
const outbox = (guild: Guild) => getDb().select().from(schema.connectionOutbox).all().filter((row) => row.guildId === guild.id);
const happen = (guild: Guild, on: "member_join" | "quiet" | "schedule", person = { id: "300000000000009999", username: "sam" }) => automations.happened(guild, { on, person, values: automations.valuesOf(guild, {}, person) });

async function giveaway(guild: Guild, winners: string[]) {
  const made = await giveaways.createGiveaway({
    guildId: guild.id, channelId: channelOf(guild), title: "Nitro", prize: "Nitro", status: "active", entryMethod: "button", reactionEmoji: "", buttonLabel: "Enter", buttonEmoji: "", buttonStyle: "primary",
    embedConfig: zPersistEmbedConfig.parse({}), winnerCount: winners.length, requireRoleIds: [], requireRoleMode: "any", blacklistRoleIds: [], bypassRoleIds: [], minAccountAgeDays: 0, minJoinAgeDays: 0,
    bonusRoleWeights: [], boosterBonusWeight: 0, dmWinner: false, dmNonWinners: false, claimWindowMinutes: 0, startsAt: new Date(Date.now() - 3_600_000), endsAt: new Date(Date.now() + 3_600_000), createdBy: OWNER,
  } as Parameters<typeof giveaways.createGiveaway>[0]);
  for (const userId of winners) await giveaways.addEntry({ giveawayId: made.id, userId, weight: 1 });
  return made;
}

test("a finished giveaway is sent out, and the other end can mark its prize as claimed", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, token } = await connection();
    await automate(guild, [
      { id: "auto0001", name: "Tell the shop", when: { on: "giveaway_end" }, steps: [PRESS, { type: "message", channel_id: channelOf(guild), text: "{prize} went to {winners}" }] },
      { id: "auto0002", name: "Claimed", when: { on: "arrived", connection_id: "conn0001" }, conditions: [{ field: "data.event", op: "is", value: "claimed" }], steps: [{ type: "giveaway", do: "claim", target: "{data.giveaway_id}", member: "{data.user_id}" }] },
      { id: "auto0003", name: "Heard", when: { on: "giveaway_claim" }, steps: [{ type: "message", channel_id: channelOf(guild), text: "Claimed by {claimed_by.id}" }] },
    ]);
    assert.equal((await setTarget(guild, { url: `https://panel.example.net:${port}/` })).status, 200);
    const winner = "300000000000000042";
    const made = await giveaway(guild, [winner]);
    assert.ok((await endGiveawayNow(client, made, null)).ok);
    await until(() => got.length > 0 && !outbox(guild).length);
    const body = JSON.parse(got[0]!.body) as Record<string, any>;
    assert.deepEqual([body.event, body.trigger, body.automation.name], ["automation", "giveaway_end", "Tell the shop"]);
    assert.deepEqual([body.details.giveaway_id, body.details.prize, body.details.winners], [made.id, "Nitro", [{ id: winner, username: "", claimed: false }]]);
    assert.equal(got[0]!.headers["x-dreamliner-delivery"], body.id);
    await until(() => calls.some((call) => JSON.stringify(call.payload).includes("Nitro went to")));
    assert.ok(calls.some((call) => JSON.stringify(call.payload).includes(`Nitro went to <@${winner}>`)));

    const unrelated = await send(token, { event: "hello", giveaway_id: made.id, user_id: winner });
    assert.equal(unrelated.json.results, undefined);
    const wrong = await send(token, { event: "claimed", giveaway_id: made.id, user_id: "300000000000000043" });
    assert.deepEqual(wrong.json.results, [{ do: "giveaway.claim", ok: false, message: "That member didn't win this giveaway." }]);
    const right = await send(token, { event: "claimed", giveaway_id: made.id, user_id: winner });
    assert.equal((right.json.results as Array<{ ok: boolean }>)[0]!.ok, true, JSON.stringify(right.json));
    assert.equal((await giveaways.listWinners(made.id))[0]!.status, "claimed");
    await until(() => calls.some((call) => JSON.stringify(call.payload).includes("Claimed by")));
    assert.ok(calls.some((call) => JSON.stringify(call.payload).includes(`Claimed by ${winner}`)));
    assert.match(JSON.stringify((await send(token, { event: "claimed", giveaway_id: made.id, user_id: winner })).json.results), /already claimed/);
  });
});

test("what couldn't be sent is tried again with the same id, and dropped in the end", async () => {
  await receiver(async ({ got, port, answer }) => {
    const { guild } = await connection();
    await automate(guild, [{ id: "auto0001", name: "Joins", when: { on: "member_join" }, steps: [PRESS] }]);
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    answer((res) => void res.writeHead(503).end());
    await happen(guild, "member_join");
    await until(() => outbox(guild)[0]?.tries === 1);
    assert.match(String(automationState(guild.id, "auto0001")?.lastResult), /503.*tried again/);
    answer((res) => void res.writeHead(200).end());
    await emptyOutbox(client, Date.now() + 30_000);
    assert.equal(got.length, 1, "not before it's due");
    await emptyOutbox(client, Date.now() + 61_000);
    assert.deepEqual([got.length, outbox(guild).length], [2, 0]);
    assert.equal(got[0]!.headers["x-dreamliner-delivery"], got[1]!.headers["x-dreamliner-delivery"]);

    answer((res) => void res.writeHead(500).end());
    await happen(guild, "member_join");
    await until(() => outbox(guild)[0]?.tries === 1);
    await emptyOutbox(client, Date.now() + 25 * 3_600_000);
    assert.equal(outbox(guild).length, 0);
    assert.match(String(automationState(guild.id, "auto0001")?.lastResult), /given up on/);
    // Turned off since: nothing is saved up for later.
    putInOutbox(guild.id, "conn0001", "restart1", { automation: { id: "auto0001", name: "Joins" }, trigger: "member_join", note: "", details: {}, person: null });
    await automate(guild, [], { enabled: false });
    const before = got.length;
    await emptyOutbox(client, Date.now() + 1_000);
    assert.deepEqual([outbox(guild).length, got.length], [0, before]);
  });
});

test("security: restarting something is never repeated, and automations keep to their own limits", async () => {
  await receiver(async ({ got, port, answer }) => {
    const { guild, token } = await connection();
    await automate(guild, [
      { id: "auto0001", name: "Quiet", when: { on: "quiet" }, steps: [PRESS] },
      { id: "auto0002", name: "Loop", when: { on: "arrived" }, steps: [PRESS] },
    ]);
    await setTarget(guild, { url: `https://panel.example.net:${port}/` });
    answer((res) => void res.writeHead(503).end());
    await happen(guild, "quiet");
    assert.deepEqual([got.length, outbox(guild).length], [1, 0]);
    for (let i = 0; i < 10; i++) await send(token, { n: i });
    assert.equal(got.length, 1, "at most once a minute");
    actionRow(guild.id, "conn0001", "restart1")!.lastPressedAt = null;
    for (let i = 0; i < 150; i++) putInOutbox(guild.id, "conn0001", "restart1", { automation: { id: "auto0001", name: "Q" }, trigger: "member_join", note: "", details: {}, person: null });
    assert.equal(outbox(guild).length, 100);
    purgeGuildData(guild.id);
    assert.equal(outbox(guild).length, 0);
  });
});

test("security: one automation can lead to one more, and then it stops", async () => {
  const { guild } = await connection();
  let ran = 0;
  await automate(guild, [{ id: "auto0001", name: "Joins", when: { on: "member_join" }, steps: [{ type: "message", channel_id: channelOf(guild), text: "Hello {username}" }] }]);
  const channel = channels.get(channelOf(guild)) as { send: (payload: Record<string, any>) => Promise<unknown> };
  const real = channel.send;
  channel.send = async (payload) => {
    ran++;
    const sent = await real(payload);
    // As if posting it made the same thing happen again.
    await happen(guild, "member_join");
    return sent;
  };
  await happen(guild, "member_join");
  assert.equal(ran, 2);
});

test("a name can't ping or use placeholders, and events of logs that are off still count", async () => {
  const { guild } = await connection();
  await automate(guild, [{ id: "auto0001", name: "Joins", when: { on: "member_join" }, steps: [{ type: "message", channel_id: channelOf(guild), text: "Hello {username}" }] }, { id: "auto0002", name: "Appeals", when: { on: "appeal" }, steps: [{ type: "message", channel_id: channelOf(guild), text: "New appeal" }] }]);
  await happen(guild, "member_join", { id: "300000000000009999", username: "@everyone {server}" });
  assert.match(JSON.stringify(calls[0]!.payload), /@everyone \{server\}/);
  assert.deepEqual(calls[0]!.payload.allowedMentions.parse ?? [], []);
  const config = structuredClone(await configManager.getEffectiveConfig(guild.id)) as Record<string, any>;
  config.plugins.logs = { ...config.plugins.logs, enabled: false };
  await emitLog(client, config as never, { title: "Appeal", information: [] } as never, { guildId: guild.id, eventType: "appeal_submitted", targetId: "300000000000009999" });
  await until(() => calls.length > 1);
  assert.match(JSON.stringify(calls[1]!.payload), /New appeal/);
});

test("it runs at its time once a day, and never late", () => {
  const at = (iso: string) => Date.parse(iso);
  const daily = zAutomation.parse({ id: "auto0001", when: { on: "schedule", schedule: { every: "days", time: "04:00", timezone: "Europe/London" } } });
  const state = { createdAt: new Date(0), lastRunAt: null, slot: null };
  assert.equal(automations.dueNow(daily, state, at("2026-07-01T03:00:10Z")), "2026-07-01", "summer time");
  assert.equal(automations.dueNow(daily, state, at("2026-07-01T02:59:50Z")), null);
  assert.equal(automations.dueNow(daily, { ...state, slot: "2026-07-01" }, at("2026-07-01T03:01:00Z")), null);
  assert.equal(automations.dueNow(daily, state, at("2026-07-01T03:11:00Z")), null);
  const weekly = zAutomation.parse({ ...daily, when: { ...daily.when, schedule: { ...daily.when.schedule, days: [1] } } });
  assert.equal(automations.dueNow(weekly, state, at("2026-07-01T03:00:10Z")), null, "a Wednesday");
  const hourly = zAutomation.parse({ id: "auto0002", when: { on: "schedule", schedule: { every: "hours", hours: 6 } } });
  assert.equal(automations.dueNow(hourly, { ...state, createdAt: new Date(at("2026-07-01T00:00:00Z")) }, at("2026-07-01T05:59:00Z")), null);
  assert.equal(automations.dueNow(hourly, { ...state, createdAt: new Date(at("2026-07-01T00:00:00Z")) }, at("2026-07-01T06:00:00Z")), "due");
});

test("security: what arrives can't reach another server, a staff role or a bot", async () => {
  const { guild, token } = await connection();
  const other = await connection();
  const theirs = await giveaway(other.guild, ["300000000000000050"]);
  await endGiveawayNow(client, theirs, null);
  const given: string[] = [];
  const role = (id: string, permissions: bigint, position = 1) => ({ id, name: `role ${id.slice(-1)}`, managed: false, permissions: { bitfield: permissions }, comparePositionTo: () => position - 10 });
  const [vip, staffRole] = [role("400000000000000101", 0n), role("400000000000000102", PermissionFlagsBits.ManageMessages)];
  Object.assign(guild.roles, { cache: new Map([[vip.id, vip], [staffRole.id, staffRole]]) });
  Object.assign(guild, { channels: { cache: { some: () => false } } });
  Object.assign(guild.members.me!, { permissions: { has: () => true }, roles: { highest: {} } });
  Object.assign(guild.members, { fetch: async (id: string) => ({ user: { username: "sam", bot: id.endsWith("9") }, roles: { cache: new Map(), add: async (ids: string[]) => void given.push(...ids) } }) });
  const steps = (role_ids: string[]) => [{ type: "role", do: "give", member: "{data.user_id}", role_ids }];
  await automate(guild, [
    { id: "auto0001", name: "VIP", when: { on: "arrived" }, conditions: [{ field: "data.do", op: "is", value: "vip" }], steps: steps([vip.id]) },
    { id: "auto0002", name: "Staff", when: { on: "arrived" }, conditions: [{ field: "data.do", op: "is", value: "staff" }], steps: steps([staffRole.id]) },
    { id: "auto0003", name: "Claim", when: { on: "arrived" }, conditions: [{ field: "data.do", op: "is", value: "claim" }], steps: [{ type: "giveaway", do: "claim", target: "{data.id}", member: "{data.user_id}" }] },
    { id: "auto0004", name: "Reroll", when: { on: "arrived" }, conditions: [{ field: "data.do", op: "is", value: "reroll" }], steps: [{ type: "giveaway", do: "reroll", target: "{data.id}", member: "{data.user_id}" }] },
    { id: "auto0005", name: "Unfinished", when: { on: "arrived" }, conditions: [{ field: "", op: "is", value: "" }], steps: steps([vip.id]) },
  ]);
  const said = async (body: unknown) => JSON.stringify((await send(token, body)).json.results ?? null);
  assert.match(await said({ do: "staff", user_id: "300000000000000001" }), /staff permissions/);
  assert.match(await said({ do: "vip", user_id: "300000000000000009" }), /Bots are left alone/);
  assert.match(await said({ do: "vip", user_id: "everyone" }), /didn't say who/);
  // Naming a role in what's sent changes nothing.
  assert.match(await said({ do: "vip", user_id: "300000000000000001", role_ids: [staffRole.id] }), /Gave role 1/);
  assert.deepEqual(given, [vip.id]);
  assert.match(await said({ do: "claim", id: theirs.id, user_id: "300000000000000050" }), /no giveaway/);
  assert.equal((await giveaways.listWinners(theirs.id))[0]!.status, "won");
  const ours = await giveaway(guild, ["300000000000000051"]);
  await endGiveawayNow(client, ours, null);
  assert.match(await said({ do: "reroll", id: ours.id }), /didn't say which winner/);
  assert.match(await said({ do: "claim", id: "1 OR 1=1" }), /didn't say which giveaway/);
  assert.equal(await said({ do: "nothing" }), "null");
  assert.ok(isStaffRole({ permissions: { bitfield: PermissionFlagsBits.Administrator } } as never));
});

test("automations are run and listed from the dashboard, for Manage Server only and within the limit", async () => {
  const { guild } = await connection();
  const list = Array.from({ length: 6 }, (_, i) => ({ id: `auto000${i}`, name: `Number ${i}`, when: { on: "giveaway_end" }, steps: [{ type: "message", channel_id: channelOf(guild), text: "{prize}!" }, { type: "giveaway", do: "end", target: "1" }] }));
  await automate(guild, list);
  assert.ok(CONNECTIONS_ROUTE.test("/bridge/guilds/1/connections/automations/auto0001"));
  assert.equal((await bridge(guild, "GET", "automations", {}, false)).status, 403);
  const ran = await bridge(guild, "POST", "automations/auto0000");
  assert.equal(ran.status, 200, JSON.stringify(ran.json));
  assert.match(String(ran.json.detail), /Posted in #alerts.*left out of the test/);
  assert.match(JSON.stringify(calls[0]!.payload), /Nitro!/);
  assert.equal((await bridge(guild, "POST", "automations/auto0005")).status, 400, "past the free limit");
  const { json } = await bridge(guild, "GET", "automations");
  assert.deepEqual([json.limit, (json.automations as Record<string, { runs: number }>).auto0000!.runs], [5, 1]);
  patchAutomation(guild.id, "auto0001", { runs: 3 });
  await automate(guild, list.slice(0, 1));
  await bridge(guild, "GET", "automations");
  assert.equal(automationState(guild.id, "auto0001"), null);
});

test("another system can answer a ticket and decide a suggestion, by number and only here", async () => {
  const { guild, token } = await connection();
  const other = await connection();
  const now = new Date();
  const ticket = (of: Guild, number: number, status = "open") => ({ guildId: of.id, panelId: "p", categoryId: "c", number, channelId: channelOf(of), openerId: "300000000000000001", status, createdAt: now, lastActivityAt: now });
  const suggestion = (of: Guild, suggestionNumber: number) => ({ guildId: of.id, suggestionNumber, authorId: "300000000000000001", content: "A photo channel", createdAt: now, updatedAt: now });
  await getDb().insert(schema.tickets).values([ticket(guild, 3), ticket(guild, 4, "closed"), ticket(other.guild, 77)]);
  await getDb().insert(schema.suggestions).values([suggestion(guild, 5), suggestion(other.guild, 88)]);
  await automate(guild, [
    { id: "auto0001", name: "Reply", when: { on: "arrived" }, conditions: [{ field: "data.ticket", op: "exists" }], steps: [{ type: "ticket", do: "reply", target: "{data.ticket}", text: "{data.text}" }] },
    { id: "auto0002", name: "Comment", when: { on: "arrived" }, conditions: [{ field: "data.suggestion", op: "exists" }], steps: [{ type: "suggestion", do: "comment", target: "{data.suggestion}", text: "{data.text}" }] },
  ], {}, { tickets: { enabled: true, config: {} }, suggestions: { enabled: true, config: {} } });
  const said = async (body: unknown) => JSON.stringify((await send(token, body)).json.results ?? null);
  assert.match(await said({ ticket: 3, text: "@everyone we're on it" }), /Replied in ticket #3/);
  const reply = calls.find((call) => call.payload.content === "@everyone we're on it");
  assert.deepEqual(reply?.payload.allowedMentions, { parse: [] });
  assert.match(await said({ ticket: 4, text: "Hi" }), /is closed/);
  assert.match(await said({ ticket: 77, text: "Hi" }), /no ticket #77/);
  assert.match(await said({ ticket: 3, text: " " }), /empty/);
  assert.match(await said({ suggestion: 5, text: "Good idea" }), /Commented on suggestion #5/);
  assert.match(await said({ suggestion: 88, text: "Hi" }), /no suggestion #88/);
});

test("custom commands press a button and read what last arrived, in their own server only", async () => {
  const { ACTION_MAP } = await import("../../dream_commands/engine/registry.js");
  await receiver(async ({ got, port }) => {
    const { guild, token } = await connection();
    const other = await connection();
    await automate(guild, []);
    assert.equal((await setTarget(guild, { url: `https://panel.example.net:${port}/` })).status, 200);
    await send(token, { players: 12, title: "Up" });
    const config = await configManager.getEffectiveConfig(guild.id);
    const context = { guild, client, guildConfig: config, vars: new Map(), rng: Math.random, commandName: "restart", runner: { id: "300000000000000001", user: { username: "sam" } } };
    const run = (type: string, settings: Record<string, unknown>) => ACTION_MAP.get(type)!.run(context as never, settings as never) as Promise<{ outputs: Record<string, string> }>;
    assert.equal((await run("connection_read", { connection: "conn0001", value: "{data.players}" })).outputs.value, "12");
    assert.equal((await run("connection_read", { connection: "conn0001", value: "data.nothing" })).outputs.value, "");
    assert.equal((await run("connection_read", { connection: "conn0001", value: "title" })).outputs.status, "up");
    await assert.rejects(run("connection_read", { connection: "conn9999", value: "title" }), /turned off or gone/);
    assert.match((await run("connection_press", { connection_button: "conn0001:restart1", note: 'Map "Dust"' })).outputs.message!, /answered 204/);
    const body = JSON.parse(got[0]!.body) as Record<string, any>;
    assert.deepEqual([body.event, body.note, body.user.username], ["button", 'Map "Dust"', "sam"]);
    await assert.rejects(run("connection_press", { connection_button: "conn0001:nothere1", note: "" }), /turned off or gone/);
    // The other server has no such button, whatever the step says.
    await assert.rejects(ACTION_MAP.get("connection_press")!.run({ ...context, guild: other.guild, guildConfig: await configManager.getEffectiveConfig(other.guild.id) } as never, { connection_button: "conn0001:restart1", note: "" } as never), /turned off or gone/);
    assert.equal(got.length, 1);
  });
});

const MESSAGE = (guild: Guild, text = "{data.n} here") => ({ type: "message", channel_id: channelOf(guild), text });
const parcelFor = (id: string) => ({ automation: { id, name: "Test" }, trigger: "giveaway_end", note: "", details: {}, person: null });

test("security: one server's full outbox never holds up another's", async () => {
  await receiver(async ({ got, port, answer }) => {
    const [loud, quietOne] = [await connection(), await connection()];
    const buttons = ["restart1", "restart2", "restart3"].map((id) => ({ ...ACTION, id, confirm: false }));
    for (const { guild } of [loud, quietOne]) await automate(guild, [{ id: "auto0001", name: "Test", when: { on: "giveaway_end" }, steps: [PRESS] }], { actions: buttons });
    // Nothing is saved up for a button that has nowhere to send it.
    assert.match(putInOutbox(loud.guild.id, "conn0001", "restart2", parcelFor("auto0001"))!, /anywhere to send/);
    assert.equal(outbox(loud.guild).length, 0);

    for (const id of ["restart1", "restart2", "restart3"]) assert.equal((await bridge(loud.guild, "POST", `c/conn0001/action/${id}`, { do: "save", method: "POST", headers: [], body: "", url: `https://panel.example.net:${port}/loud` })).status, 200);
    assert.equal((await setTarget(quietOne.guild, { url: `https://panel.example.net:${port}/quiet` })).status, 200);
    const now = Date.now();
    for (const id of ["restart1", "restart2", "restart3"]) for (let i = 0; i < 100; i++) assert.equal(putInOutbox(loud.guild.id, "conn0001", id, parcelFor("auto0001"), now - 5_000), null);
    assert.match(putInOutbox(loud.guild.id, "conn0001", "restart1", parcelFor("auto0001"))!, /too much waiting/);
    assert.equal(putInOutbox(quietOne.guild.id, "conn0001", "restart1", parcelFor("auto0001"), now - 1_000), null);
    const slow: http.ServerResponse[] = [];
    answer((res) => void slow.push(res));
    const looks = emptyOutbox(client, now);
    await until(() => got.length >= 3);
    // Two of the busy server's three, and the other server's.
    assert.deepEqual(got.map((one) => one.url).sort(), ["/loud", "/loud", "/quiet"]);
    answer((res) => void res.writeHead(204).end());
    for (const res of slow) res.writeHead(204).end();
    await looks;
    assert.equal(outbox(quietOne.guild).length, 0);

    // Deleting the automation stops what it had waiting.
    await automate(loud.guild, [], { actions: buttons });
    const before = got.length;
    await emptyOutbox(client, now);
    await emptyOutbox(client, now);
    assert.equal(got.length, before);
    assert.equal(automationState(loud.guild.id, "auto0001"), null, "a deleted automation isn't brought back");
  });
});

test("security: messages from automations don't pile up, and stop when they're turned off", async () => {
  const { guild, token } = await connection();
  await automate(guild, [{ id: "auto0001", name: "Loud", when: { on: "arrived", connection_id: "conn0001" }, steps: Array.from({ length: 5 }, () => MESSAGE(guild)) }], { channel_id: "" });
  let open = () => {};
  stuck = new Promise((resolve) => (open = resolve));
  const sends = Array.from({ length: 30 }, (_, n) => send(token, { n }));
  await until(() => attempts >= 5);
  await later(100);
  assert.ok(attempts <= 5, `${attempts} at once`);
  const { heldBytes } = await import("./receive.js");
  assert.ok(heldBytes() > 0, "what arrived counts for as long as it's kept");
  await automate(guild, []);
  open();
  await Promise.all(sends);
  assert.ok(calls.length <= 5, `${calls.length} posted after it was deleted`);
  await until(() => heldBytes() === 0);
  assert.equal(heldBytes(), 0);
});

test("security: a role that makes someone staff in another way isn't given either", async () => {
  const { guild, token } = await connection();
  const { permissionRoleManager } = await import("../../../config/permissionRoleManager.js");
  const role = (id: string, name: string) => ({ id, name, managed: false, permissions: { bitfield: 0n }, comparePositionTo: () => -1 });
  const [helper, room, vip] = [role("400000000000000201", "Helper"), role("400000000000000202", "Room"), role("400000000000000203", "VIP")];
  const given: string[] = [];
  Object.assign(guild.roles, { cache: new Map([helper, room, vip].map((one) => [one.id, one])) });
  const list = [{ permissionOverwrites: { cache: new Map([[room.id, { allow: { bitfield: PermissionFlagsBits.ManageMessages } }]]) } }];
  Object.assign(guild, { channels: { cache: { some: (fn: (channel: unknown) => boolean) => list.some(fn) } } });
  Object.assign(guild.members.me!, { permissions: { has: () => true }, roles: { highest: {} } });
  Object.assign(guild.members, { fetch: async () => ({ user: { username: "sam", bot: false }, roles: { cache: new Map(), add: async (ids: string[]) => void given.push(...ids) } }) });
  await permissionRoleManager.ensureDefaultRoles(guild.id);
  const moderator = getDb().select().from(schema.guildPermissionRoles).all().find((row) => row.guildId === guild.id && row.builtIn === "moderator")!;
  getDb().insert(schema.guildPermissionRoleTargets).values({ roleId: moderator.id, targetType: "role", targetId: helper.id }).run();
  await automate(guild, [helper, room, vip].map((one, i) => ({ id: `auto000${i}`, name: one.name, when: { on: "arrived" }, conditions: [{ field: "data.want", op: "is", value: one.name }], steps: [{ type: "role", do: "give", member: "{data.user_id}", role_ids: [one.id] }] })));
  const said = async (want: string) => JSON.stringify((await send(token, { want, user_id: "300000000000000001" })).json.results ?? null);
  assert.match(await said("Helper"), /comes with staff permissions/);
  assert.match(await said("Room"), /comes with staff permissions/);
  const answer = await said("VIP");
  assert.match(answer, /Gave VIP to 300000000000000001/);
  assert.doesNotMatch(answer, /sam/, "the address doesn't reveal who an ID belongs to");
  assert.deepEqual(given, [vip.id]);
});

test("security: automations never lock people out of a button, but do wait for them", async () => {
  await receiver(async ({ got, port }) => {
    const { guild, token } = await connection();
    await automate(guild, [{ id: "auto0001", name: "Restart", when: { on: "arrived", connection_id: "conn0001" }, steps: [PRESS] }], { actions: [{ ...ACTION, confirm: false, cooldown_seconds: 3600 }] });
    assert.equal((await setTarget(guild, { url: `https://panel.example.net:${port}/` })).status, 200);
    await send(token, { n: 1 });
    await until(() => got.length === 1);
    await send(token, { n: 2 });
    assert.equal(got.length, 1, "the automation keeps to the wait");
    await press(guild, "conn:press:conn0001:restart1", { roles: [ROLE] });
    assert.equal(got.length, 2, "a person doesn't have to");
    const { said } = await press(guild, "conn:press:conn0001:restart1", { roles: [ROLE] });
    assert.match(JSON.stringify(said), /pressed recently/);
  });
});

test("security: what's erased stays erased, even if something was still being sent", async () => {
  const { purgeGuildData } = await import("../../../core/dataDeletion/guildPurge.js");
  await receiver(async ({ got, port, answer }) => {
    const { guild } = await connection();
    await automate(guild, [{ id: "auto0001", name: "Test", when: { on: "giveaway_end" }, steps: [PRESS] }]);
    assert.equal((await setTarget(guild, { url: `https://panel.example.net:${port}/` })).status, 200);
    assert.equal(putInOutbox(guild.id, "conn0001", "restart1", parcelFor("auto0001"), Date.now() - 1_000), null);
    let finish = () => {};
    answer((res) => void (finish = () => void res.writeHead(204).end()));
    const sending = emptyOutbox(client);
    await until(() => got.length === 1);
    patchAutomation(guild.id, "auto0001", { lastResult: "Something about Sam" });
    await purgeGuildData(guild.id);
    finish();
    await sending;
    const { flushAllWriteBatchers } = (await import("../../../core/writeBatcher.js")) as { flushAllWriteBatchers?: () => void };
    if (flushAllWriteBatchers) flushAllWriteBatchers();
    else await later(5_300);
    assert.equal(getDb().select().from(schema.connectionAutomations).all().filter((row) => row.guildId === guild.id).length, 0);
    assert.equal(outbox(guild).length, 0);
  });
});
