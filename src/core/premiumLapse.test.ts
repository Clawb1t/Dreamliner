import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client, Guild } from "discord.js";
import type { CharacterWrite } from "../plugins/characters/functions/store.js";

// Isolated scratch DB, set before any getDb() call.
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-premium-lapse-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../scripts/migrate.js");
runMigrations();

const lapse = await import("./premiumLapse.js");
const { getDb } = await import("../db/client.js");
const { configManager } = await import("../config/manager.js");
const brand = await import("../plugins/bot_customisation/functions/store.js");
const { createFeed, listFeeds, updateFeed } = await import("../plugins/bluesky/functions/store.js");

const { createCharacter, listCharacters } = await import("../plugins/characters/functions/store.js");

const sqlite = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;

after(() => {
  try {
    sqlite().close();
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
const ADMIN = "200000000000000002";
const PNG = Buffer.from("image").toString("base64");

type Edit = Record<string, unknown>;
let edits: Edit[] = [];
let stylePatches: unknown[] = [];
let nickname: string | null = null;
let failEdits = false;

const rest = {
  get: async () => ({ avatar: null, banner: null }),
  patch: async (_route: string, options: { body: unknown }) => void stylePatches.push(options.body),
  put: async () => undefined,
};
const client = { rest, user: { id: "300000000000000003" }, guilds: { cache: new Map<string, Guild>() } } as unknown as Client;
const guild = {
  id: GUILD,
  available: true,
  client,
  members: {
    fetchMe: async () => ({ id: "300000000000000003", nickname, permissions: { has: () => true } }),
    editMe: async (edit: Edit) => {
      if (failEdits) throw new Error("Discord is down");
      edits.push(edit);
      if ("nick" in edit) nickname = edit.nick as string | null;
    },
  },
} as unknown as Guild;
(client.guilds.cache as unknown as Map<string, Guild>).set(GUILD, guild);

let premium = false;
let live: boolean | null = false;
const deps = { activeGuildIds: async () => new Set(premium ? [GUILD] : []), checkLive: async () => live };
const sweep = () => lapse.sweepPremium(client, deps);
const pending = () => JSON.parse(lapse.getPremiumState(GUILD)?.pending ?? "null") as string[] | null;
const pluginOn = async (name: string) => (await configManager.getEffectiveConfig(GUILD)).plugins[name as "translation"]?.enabled;
const autoTranslate = async () => (await configManager.getEffectiveConfig(GUILD)).plugins.translation?.config?.auto_translate;

async function addFeeds(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await createFeed({
      guildId: GUILD,
      discordChannelId: "400000000000000004",
      did: `did:plc:${i}`,
      handle: `person${i}.test`,
      displayName: `Person ${i}`,
      avatarUrl: null,
      messageContent: "",
      mentionRoleIds: [],
      options: {} as never,
      createdBy: ADMIN,
    });
  }
}

beforeEach(async () => {
  for (const table of ["guild_premium_state", "bot_guild_profiles", "guild_configs", "bluesky_feeds", "characters", "bot_avatar_requests"]) {
    sqlite().prepare(`DELETE FROM ${table}`).run();
  }
  configManager.invalidateCache(GUILD);
  edits = [];
  stylePatches = [];
  nickname = null;
  failEdits = false;
  premium = true;
  live = false;
});

describe("Premium ending", () => {
  it("keeps the oldest rows within the free limit", () => {
    const rows = [5, 1, 4, 2, 3].map((id) => ({ id, enabled: id !== 2 }));
    assert.deepEqual(lapse.overLimit(rows, 2).map((r) => r.id), [4, 5]);
    assert.deepEqual(lapse.overLimit(rows, 10), []);
  });

  it("waits longer after each failure, up to an hour", () => {
    assert.equal(lapse.retryDelayMs(1), 60_000);
    assert.equal(lapse.retryDelayMs(3), 240_000);
    assert.equal(lapse.retryDelayMs(50), 3_600_000);
  });

  it("does nothing to a server that has Premium", async () => {
    await brand.setStoredBrandImage(GUILD, "avatar", PNG, ADMIN);
    await sweep();
    assert.equal(lapse.getPremiumState(GUILD)?.active, true);
    assert.equal(edits.length, 0);
  });

  it("takes branding, Auto Translate and extra accounts away, and gives them back", async () => {
    await brand.setStoredBrandImage(GUILD, "avatar", PNG, ADMIN);
    await brand.setStoredBotNickname(GUILD, "Northwind", ADMIN);
    nickname = "Northwind";
    await configManager.setPluginEnabled(GUILD, "bot_customisation", true, "system:test");
    await configManager.patchPluginConfig(GUILD, "translation", { auto_translate: true }, "system:test");
    await addFeeds(12);
    const mine = (await listFeeds(GUILD))[0]!;
    await updateFeed(GUILD, mine.id, { enabled: false }); // paused by the server itself
    await sweep();

    premium = false;
    await sweep();
    assert.deepEqual(pending(), []);
    assert.equal(edits[0]!.avatar, null);
    assert.equal(nickname, null);
    assert.equal(await pluginOn("bot_customisation"), false);
    assert.equal(await autoTranslate(), false);
    assert.equal((await listFeeds(GUILD)).filter((f) => f.enabled).length, 10);
    assert.equal((await listFeeds(GUILD)).length, 12);

    const before = edits.length;
    await sweep();
    assert.equal(edits.length, before, "it only happens once");

    premium = true;
    await sweep();
    assert.equal(nickname, "Northwind");
    assert.ok(edits.at(-1)!.avatar instanceof Buffer);
    assert.equal(await pluginOn("bot_customisation"), true);
    assert.equal(await autoTranslate(), true);
    const feeds = await listFeeds(GUILD);
    assert.equal(feeds.filter((f) => f.enabled).length, 11);
    assert.equal(feeds.find((f) => f.id === mine.id)!.enabled, false, "one the server paused stays paused");
    assert.equal(lapse.getPremiumState(GUILD)?.saved, "{}");
  });

  it("switches off characters past the free 2, and back on", async () => {
    for (let i = 1; i <= 4; i++) {
      createCharacter(GUILD, ADMIN, { name: `Character ${i}`, personality: "Kind", enabled: true, reviewStatus: "approved" } as CharacterWrite);
    }
    await sweep();
    premium = false;
    await sweep();
    assert.deepEqual(listCharacters(GUILD).filter((c) => c.enabled).map((c) => c.name).sort(), ["Character 1", "Character 2"]);
    premium = true;
    await sweep();
    assert.equal(listCharacters(GUILD).filter((c) => c.enabled).length, 4);
  });

  it("clears branding left behind by Premium that ended before this existed", async () => {
    await brand.setStoredBrandImage(GUILD, "banner", PNG, ADMIN);
    premium = false;
    await sweep();
    assert.equal(edits.length, 1);
    assert.equal(edits[0]!.banner, null);
  });

  it("leaves a nickname an admin gave the bot in Discord", async () => {
    await brand.setStoredBrandImage(GUILD, "avatar", PNG, ADMIN);
    nickname = "Helper";
    premium = false;
    await sweep();
    assert.equal(nickname, "Helper");
    premium = true;
    await sweep();
    assert.equal(nickname, "Helper");
  });

  it("does nothing when Discord can't be asked, or says it's still subscribed", async () => {
    await brand.setStoredBrandImage(GUILD, "avatar", PNG, ADMIN);
    await sweep();
    premium = false;
    for (const answer of [null, true]) {
      live = answer;
      await sweep();
      assert.equal(edits.length, 0);
      assert.equal(lapse.getPremiumState(GUILD)?.active, true);
    }
  });

  it("retries only the step that failed", async () => {
    await brand.setStoredBrandImage(GUILD, "avatar", PNG, ADMIN);
    await configManager.patchPluginConfig(GUILD, "translation", { auto_translate: true }, "system:test");
    await sweep();
    premium = false;
    failEdits = true;
    await sweep();
    assert.deepEqual(pending(), ["branding"]);
    assert.equal(await autoTranslate(), false);

    failEdits = false;
    await sweep();
    assert.equal(edits.length, 0, "it waits before trying again");
    sqlite().prepare("UPDATE guild_premium_state SET next_attempt_at = 1").run();
    await sweep();
    assert.equal(edits[0]!.avatar, null);
    assert.deepEqual(pending(), []);
  });
});
