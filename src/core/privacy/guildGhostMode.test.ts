import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "discord.js";
import type Database from "better-sqlite3";

// Isolated scratch DB, set before any getDb() call.
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-guild-ghost-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const gg = await import("./guildGhostMode.js");
const { GUILD_PROTECTED_SURFACES } = await import("./surfaces.js");
const { getDb } = await import("../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const GUILD = "200000000000000001";
const OTHER = "200000000000000002";
const MEMBER = "100000000000000001";
const STRANGER = "100000000000000002";

/** A fake client whose only server (GUILD) has one member. */
function fakeClient(): Client {
  const members = new Map([[MEMBER, {}]]);
  const guild = {
    members: {
      cache: members,
      fetch: async ({ user }: { user: string }) => {
        if (!members.has(user)) throw new Error("Unknown Member");
        return members.get(user);
      },
    },
  };
  return { guilds: { cache: new Map([[GUILD, guild]]) } } as unknown as Client;
}

describe("Server Ghost Mode", () => {
  it("is off by default and visible to everyone", async () => {
    gg.resetGuildGhostCacheForTests();
    assert.equal(gg.isGuildGhosted(GUILD), false);
    assert.equal(await gg.guildVisibleTo(fakeClient(), GUILD, null), true);
  });

  it("hides the server from strangers and signed-out visitors, not from members", async () => {
    const changed: string[] = [];
    const stop = gg.onGuildGhostModeChange((id) => changed.push(id));
    gg.setGuildGhostMode(GUILD, { enabled: true }, MEMBER);
    stop();
    assert.deepEqual(changed, [GUILD]);
    const client = fakeClient();
    assert.equal(gg.isGuildGhosted(GUILD), true);
    assert.equal(await gg.guildVisibleTo(client, GUILD, null), false);
    assert.equal(await gg.guildVisibleTo(client, GUILD, STRANGER), false);
    assert.equal(await gg.guildVisibleTo(client, GUILD, MEMBER), true);
    const hidden = await gg.hiddenGuildIdsFor(client, [GUILD, OTHER], STRANGER);
    assert.deepEqual([...hidden], [GUILD]);
  });

  it("can hide it from members too, and survives a restart (reloads from the table)", async () => {
    gg.setGuildGhostMode(GUILD, { enabled: true, membersCanView: false }, MEMBER);
    gg.resetGuildGhostCacheForTests();
    assert.equal(gg.getGuildGhostState(GUILD).membersCanView, false);
    assert.equal(await gg.guildVisibleTo(fakeClient(), GUILD, MEMBER), false);
    // Known membership (the person looking at their own profile) doesn't override it either.
    assert.deepEqual([...(await gg.hiddenGuildIdsFor(fakeClient(), [GUILD], MEMBER, new Set([GUILD])))], [GUILD]);
  });

  it("turning it off shows the server again and keeps the members choice", async () => {
    gg.setGuildGhostMode(GUILD, { enabled: false }, MEMBER);
    assert.equal(gg.isGuildGhosted(GUILD), false);
    assert.equal(gg.getGuildGhostState(GUILD).membersCanView, false);
    assert.equal(await gg.guildVisibleTo(fakeClient(), GUILD, STRANGER), true);
  });

  it("every listed server surface asks the gate", () => {
    const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const GATE = /guildVisibleTo|hiddenGuildIdsFor|isGuildGhosted|ghostedGuildIds/;
    for (const surface of GUILD_PROTECTED_SURFACES) {
      assert.match(readFileSync(join(srcRoot, surface.file), "utf-8"), GATE, `${surface.name} (${surface.file}) must use the Server Ghost Mode gate`);
    }
  });
});
