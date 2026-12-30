/** What the inbox's setup checks report, and what they leave alone. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField, type Guild } from "discord.js";

const dir = mkdtempSync(join(tmpdir(), "dl-issues-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
process.env.DASHBOARD_BRIDGE_SECRET = "test-secret";
const { runMigrations } = await import("../scripts/migrate.js");
await runMigrations();
const { getDb } = await import("../db/client.js");
const schema = await import("../db/schema.js");
const { configManager } = await import("../config/manager.js");
const { getServerIssues, setIssueIgnored, describePath, onlyEnabled } = await import("./serverIssues.js");
after(() => {
  (getDb() as unknown as { $client: { close(): void } }).$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const OWNER = "200000000000000001";
const id = (n: number) => `5000000000000000${String(n).padStart(2, "0")}`;
class Collection<V> extends Map<string, V> {
  filter(fn: (v: V) => boolean) {
    return new Collection([...this].filter(([, v]) => fn(v)));
  }
  some(fn: (v: V) => boolean) {
    return [...this.values()].some(fn);
  }
}
type Made = { guild: Guild; fetched: string[] };
let made = 0;

/** A server with a working bot, a normal role, a role above the bot's and a few channels. */
async function server(plugins: Record<string, unknown>, options: { bot?: bigint; everyone?: bigint; rest?: Record<string, unknown>; over?: Record<string, unknown> } = {}): Promise<Made> {
  const guildId = `1000000000000000${String(++made).padStart(2, "0")}`;
  const saved = await configManager.saveGuildConfig(guildId, JSON.stringify({ log_channel_id: id(1), ...options.rest, plugins }), OWNER);
  assert.ok(saved.success, JSON.stringify(saved));
  const role = (roleId: string, name: string, position: number, permissions = 0n) => ({ id: roleId, name, position, managed: false, editable: position < 10, permissions: new PermissionsBitField(permissions), members: new Map() });
  const everyone = role(guildId, "@everyone", 0, options.everyone ?? P.ViewChannel);
  const roles = new Collection([everyone, role(id(20), "Member", 2), role(id(21), "Boss", 30), role(id(22), "Mods", 3, P.BanMembers), role(id(23), "Bot", 10)].map((r) => [r.id, r]));
  const fetched: string[] = [];
  const all = PermissionsBitField.All;
  const channel = (channelId: string, name: string, type: ChannelType, bot = all) => ({ id: channelId, name, type, parentId: null, isThread: () => false, isTextBased: () => type === ChannelType.GuildText, isVoiceBased: () => false, permissionsFor: () => new PermissionsBitField(bot) });
  const channels = new Collection([channel(id(1), "logs", ChannelType.GuildText), channel(id(2), "quiet", ChannelType.GuildText, P.ViewChannel), channel(id(3), "secret", ChannelType.GuildText, 0n)].map((c) => [c.id, c]));
  const me = { id: "999999999999999999", permissions: new PermissionsBitField(options.bot ?? all), roles: { highest: roles.get(id(23)) } };
  const guild = {
    id: guildId,
    ownerId: OWNER,
    available: true,
    features: [],
    incidentsData: null,
    verificationLevel: 2,
    explicitContentFilter: 2,
    mfaLevel: 1,
    members: { me, cache: new Map() },
    roles: { cache: roles, everyone },
    channels: {
      cache: channels,
      fetch: async (channelId: string) => {
        fetched.push(channelId);
        if (channelId === id(90)) throw Object.assign(new Error("Service unavailable"), { code: 0 });
        throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      },
    },
    ...options.over,
  } as unknown as Guild;
  return { guild, fetched };
}
const keys = (issues: { key: string }[]) => issues.map((issue) => issue.key);
const problems = async (guild: Guild) => (await getServerIssues(guild)).issues.filter((issue) => issue.level !== "suggestion");

test("a server with nothing wrong only gets suggestions, which aren't counted", async () => {
  const { guild } = await server({ autorole: { enabled: true, config: { roles: [{ role: id(20) }] } } });
  const found = await getServerIssues(guild);
  assert.equal(found.count, 0, JSON.stringify(found.issues));
  assert.ok(keys(found.issues).includes("setup:backup"));
});

test("deleted, unreachable and unusable channels and roles are reported once each", async () => {
  const { guild } = await server({
    autorole: { enabled: true, config: { roles: [{ role: id(21) }, { role: id(80) }] } },
    reviews: { enabled: true, config: { review_channel_id: id(81), ignored_channels: [id(82)] } },
    suggestions: { enabled: true, config: { review_channel_id: id(3), suggestions_channel_id: id(2) } },
    starboard: { enabled: false, config: { boards: {} } },
  });
  const found = await problems(guild);
  assert.deepEqual(
    keys(found).filter((key) => !key.startsWith("server:")).sort(),
    [`gone:autorole:${id(80)}`, `gone:reviews:${id(81)}`, `hidden:suggestions:${id(3)}`, `role:autorole:${id(21)}`, `silent:suggestions:${id(2)}`],
    "the deleted ignored channel does no harm",
  );
  assert.equal(found.find((issue) => issue.key.startsWith("gone:reviews"))?.link?.section, "plugin:reviews");
});

test("a channel isn't called deleted because Discord didn't answer", async () => {
  const { guild, fetched } = await server({ reviews: { enabled: true, config: { review_channel_id: id(90) } } });
  assert.deepEqual(await problems(guild), []);
  assert.deepEqual(fetched, [id(90)]);
});

test("switched off plugins and switched off parts are left alone", async () => {
  const { guild } = await server({ reviews: { enabled: false, config: { review_channel_id: id(81) } } }, { bot: PermissionsBitField.All & ~P.ManageRoles & ~P.Administrator });
  assert.deepEqual(await problems(guild), []);
  assert.deepEqual(onlyEnabled({ a: { enabled: false, channel_id: "1" }, b: [{ enabled: true, x: 1 }, { enabled: false }] }), { a: null, b: [{ enabled: true, x: 1 }, null] });
});

test("one missing permission is one problem, naming what needs it", async () => {
  const { guild } = await server({ autorole: { enabled: true }, reaction_roles: { enabled: true } }, { bot: PermissionsBitField.All & ~P.ManageRoles & ~P.Administrator });
  const found = (await problems(guild)).filter((issue) => issue.key.startsWith("permission:"));
  assert.deepEqual(keys(found), ["permission:ManageRoles"]);
  assert.match(found[0]!.detail, /Autorole and Reaction Roles/);
});

test("risky roles are pointed out", async () => {
  const { guild } = await server({ autorole: { enabled: true, config: { roles: [{ role: id(22) }] } } }, { everyone: P.ManageMessages });
  const found = keys(await problems(guild));
  assert.ok(found.some((key) => key.startsWith("risk:everyone:")));
  assert.ok(found.includes(`risk:role:autorole:${id(22)}`));
});

test("feeds, giveaways and commands that stopped working are listed", async () => {
  const { guild } = await server({ social: { enabled: true }, giveaways: { enabled: true }, dream_commands: { enabled: true } });
  const db = getDb();
  const now = new Date();
  const source = db.insert(schema.feedSources).values({ type: "rss", key: "rss:x", title: "News", nextCheckAt: now, createdAt: now, disabledReason: "Paused after 20 failed checks" }).returning().get();
  db.insert(schema.feedSubscriptions).values({ guildId: guild.id, sourceId: source.id, channelId: id(1), createdBy: OWNER, createdAt: now, updatedAt: now }).run();
  db.insert(schema.giveaways).values({ guildId: guild.id, channelId: id(1), title: "Nitro", prize: "Nitro", startsAt: now, endsAt: new Date(now.getTime() + 60_000), createdBy: OWNER, createdAt: now, updatedAt: now, status: "active", lastError: "Can't post there." }).run();
  const command = (name: string, updatedAt: Date) => db.insert(schema.dreamCommands).values({ guildId: guild.id, name, program: "{}", createdBy: OWNER, createdAt: updatedAt, updatedAt }).run();
  const run = (commandName: string, startedAt: Date) => db.insert(schema.dreamCommandRuns).values({ guildId: guild.id, commandName, userId: OWNER, trigger: "slash", status: "error", startedAt, error: "Role is gone" }).run();
  const hourAgo = new Date(now.getTime() - 3_600_000);
  command("broken", new Date(now.getTime() - 7_200_000));
  run("broken", hourAgo);
  command("fixed", now); // Saved again since it failed.
  run("fixed", hourAgo);
  const found = await problems(guild);
  assert.deepEqual(keys(found).sort(), ["command:broken", "feed:stopped:1", "giveaway:1"]);
  assert.match(found.find((issue) => issue.key === "command:broken")!.detail, /1 run failed.*Role is gone/);
});

test("ignoring lasts until it's fixed", async () => {
  const { guild } = await server({ reviews: { enabled: true, config: { review_channel_id: id(81) } } });
  const key = `gone:reviews:${id(81)}`;
  assert.equal(await setIssueIgnored(guild, "made:up", true, OWNER), false);
  assert.equal(await setIssueIgnored(guild, key, true, OWNER), true);
  let found = await getServerIssues(guild);
  assert.equal(found.count, 0);
  assert.deepEqual(keys(found.ignored), [key]);
  await setIssueIgnored(guild, key, false, OWNER);
  found = await getServerIssues(guild);
  assert.equal(found.count, 1);
});

test("settings are named the way people know them", () => {
  const config = { panels: [{ name: "Support", categories: [{ label: "Billing", category_channel_id: "1" }, {}] }] };
  assert.equal(describePath(config, "panels.0.categories.0.category_channel_id"), "Support › Billing › category channel");
  assert.equal(describePath(config, "panels.0.categories.1.role_id"), "Support › no. 2 › role");
});

test("automations and connections: only what stops them working is reported", async () => {
  const { patchAutomation } = await import("../plugins/connections/functions/automationStore.js");
  const { syncStates, connectionsIn } = await import("../plugins/connections/functions/store.js");
  const { saveTarget } = await import("../plugins/connections/functions/actionStore.js");
  const press = { type: "press", connection_id: "conn0001", action_id: "send0001" };
  const { guild } = await server({
    connections: {
      enabled: true,
      config: {
        connections: [
          { id: "conn0001", name: "Shop", actions: [{ id: "send0001", label: "Send" }, { id: "send0002", label: "Ready" }] },
          { id: "conn0002", name: "Heard", actions: [] },
          { id: "conn0003", name: "Forgotten", actions: [] },
        ],
        automations: [
          { id: "auto0001", name: "Winners", when: { on: "giveaway_end" }, steps: [press, { ...press, action_id: "send0002" }] },
          { id: "auto0002", name: "Claimed", when: { on: "arrived", connection_id: "conn0002" }, steps: [press] },
        ],
      },
    },
  });
  syncStates(guild.id, connectionsIn(await configManager.getEffectiveConfig(guild.id)));
  saveTarget(guild.id, "conn0001", "send0002", { method: "POST", url: "https://shop.example.com/", headers: [], body: "", secret: "dls_test" } as never);
  patchAutomation(guild.id, "auto0001", { lastOk: false, lastResult: "It answered 500." });
  patchAutomation(guild.id, "auto0002", { lastOk: true, lastResult: "Sent." });
  const mine = async () => (await getServerIssues(guild)).issues.map((issue) => issue.key).filter((key) => /^(connection|automation)/.test(key)).sort();
  assert.deepEqual(await mine(), ["automation:auto0001", "connection:channel:conn0003", "connection:target:conn0001:send0001"]);
});
