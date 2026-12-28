/** The daily run: posts once a day, counts posts, replaces the last one, and tests leave no trace. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { ChannelType } from "discord.js";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-daily-images-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
{
  const db = new Database(join(scratchDir, "test.db"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../drizzle/migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, file), "utf8"));
  db.close();
}

const { runDailyImageSends } = await import("./daily.js");
const { previewDailyImage, testDailyImage } = await import("../../../bridge/webDailyImages.js");
const { configManager } = await import("../../../config/manager.js");
const { getDb } = await import("../../../db/client.js");
const { imageDailySends } = await import("../../../db/schema.js");

const GUILD = "123456789012345678";
const CHANNEL = "423456789012345678";
const ROLE = "523456789012345678";

type Sent = { id: string; payload: any; deleted: boolean; reactions: string[] };
const sent: Sent[] = [];
const threads: Array<{ name: string; startMessage: string }> = [];

const client: any = { user: { id: "1", displayAvatarURL: () => null }, guilds: { cache: new Map() }, channels: { cache: new Map() } };
const guild: any = { id: GUILD, name: "Northwind", memberCount: 5, client, iconURL: () => null, roles: { cache: new Map([[ROLE, {}]]) } };
const channel: any = {
  id: CHANNEL, guildId: GUILD, guild, name: "pets", type: ChannelType.GuildText,
  isTextBased: () => true, isSendable: () => true, isDMBased: () => false, isThread: () => false,
  permissionsFor: () => ({ has: () => false }),
  messages: { fetch: async (id: string) => wrap(sent.find((m) => m.id === id)!) },
  threads: { create: async (options: { name: string; startMessage: string }) => void threads.push(options) },
  send: async (payload: unknown) => {
    const entry: Sent = { id: String(900 + sent.length), payload, deleted: false, reactions: [] };
    sent.push(entry);
    return wrap(entry);
  },
};
const wrap = (entry: Sent) => ({
  id: entry.id, channelId: CHANNEL, webhookId: null, author: { id: "1" },
  react: async (emoji: string) => void entry.reactions.push(emoji),
  delete: async () => void (entry.deleted = true),
});
client.guilds.cache.set(GUILD, guild);
client.channels.cache.set(CHANNEL, channel);

const realFetch = globalThis.fetch;
const realConfig = configManager.getEffectiveConfig;
let daily: unknown[] = [];
let n = 0;

before(() => {
  globalThis.fetch = (async () => new Response(JSON.stringify([{ url: `https://cdn2.thecatapi.com/${++n}.jpg` }]), { status: 200 })) as typeof fetch;
  configManager.getEffectiveConfig = (async () => ({ plugins: { images: { enabled: true, config: { daily } } } })) as never;
});
after(() => {
  globalThis.fetch = realFetch;
  configManager.getEffectiveConfig = realConfig;
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});
beforeEach(() => {
  sent.length = 0;
  threads.length = 0;
  getDb().delete(imageDailySends).run();
});

const nowTime = () => new Date().toISOString().slice(11, 16);
const row = () => getDb().select().from(imageDailySends).get();
const make = (message: object, id = 1) => ({ id, enabled: true, channel_id: CHANNEL, source: "cat", time: nowTime(), timezone: "UTC", message });
/** Makes the last post look like yesterday's. */
const nextDay = () => getDb().update(imageDailySends).set({ lastSentDate: "2020-01-01" }).run();

test("posts once a day, counts up, and only keeps the newest when asked", async () => {
  daily = [make({ title: "#{count}", replace_previous: true, ping_roles: [ROLE, "999999999999999999"], reactions: ["❤️"], thread: { enabled: true, name: "Cat {count}" } })];
  await runDailyImageSends(client);
  await runDailyImageSends(client);
  assert.equal(sent.length, 1, "the second run on the same day does nothing");
  assert.deepEqual(sent[0]!.payload.allowedMentions.roles, [ROLE], "a role that no longer exists isn't pinged");
  assert.deepEqual(sent[0]!.reactions, ["❤️"]);
  assert.deepEqual(threads.map((t) => [t.name, t.startMessage]), [["Cat 1", "900"]]);
  assert.equal(row()?.sentCount, 1);

  nextDay();
  await runDailyImageSends(client);
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[1]!.payload.components), /#2/);
  assert.deepEqual(sent.map((m) => m.deleted), [true, false]);
  assert.equal(row()?.lastMessageId, "901");
});

test("older posts stay by default", async () => {
  daily = [make({})];
  await runDailyImageSends(client);
  nextDay();
  await runDailyImageSends(client);
  assert.deepEqual(sent.map((m) => m.deleted), [false, false]);
});

test("a new daily image doesn't inherit a deleted one's number", async () => {
  daily = [make({})];
  await runDailyImageSends(client);
  daily = [];
  await runDailyImageSends(client);
  assert.equal(row(), undefined);
});

test("a test posts without pinging, threading or counting, and previews match", async () => {
  const send = make({ style: "none", ping_roles: [ROLE], thread: { enabled: true, name: "x" } });
  const { post } = await previewDailyImage(guild, "1", { send });
  assert.equal(post.style, "none");
  assert.equal(post.images.length, 1);

  const result = await testDailyImage(guild, { send });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(sent[0]!.payload.allowedMentions.roles, []);
  assert.equal(threads.length, 0);
  assert.equal(row(), undefined);
});

test("a channel in another server is refused, and so are bad settings", async () => {
  client.channels.cache.set("623456789012345678", { ...channel, guildId: "2" });
  assert.equal((await testDailyImage(guild, { send: { ...make({}), channel_id: "623456789012345678" } })).ok, false);
  assert.equal((await testDailyImage(guild, { send: make({ image_count: 99 }) })).ok, false);
  assert.equal(sent.length, 0);
});
