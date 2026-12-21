/** The dashboard's "Dehoist current members" run: why it can't start, and the progress it reports. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { Collection, PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-dehoist-scan-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const { configManager } = await import("../../../config/manager.js");
const { startDehoistScan, getDehoistScanStatus } = await import("./dehoist.js");
const { getDb } = await import("../../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const GUILD_ID = "110000000000000077";
const OWNER = "210000000000000001";

function fakeGuild(names: string[], canRename = true): { guild: Guild; renamed: string[] } {
  const renamed: string[] = [];
  const guild = {
    id: GUILD_ID,
    ownerId: OWNER,
    memberCount: names.length,
    members: {
      me: { permissions: { has: (flag: bigint) => canRename && flag === PermissionFlagsBits.ManageNicknames } },
      cache: new Collection<string, GuildMember>(),
      fetch: async () => members,
    },
  } as unknown as Guild;
  const members = new Collection<string, GuildMember>();
  names.forEach((name, i) => {
    const id = `3100000000000000${String(i).padStart(2, "0")}`;
    members.set(id, {
      id,
      guild,
      displayName: name,
      manageable: true,
      user: { bot: false, username: `user${i}` },
      roles: { cache: new Collection() },
      setNickname: async (next: string) => {
        renamed.push(next);
      },
    } as unknown as GuildMember);
  });
  return { guild, renamed };
}

async function waitForFinish(): Promise<NonNullable<ReturnType<typeof getDehoistScanStatus>>> {
  for (let i = 0; i < 100; i += 1) {
    const status = getDehoistScanStatus(GUILD_ID);
    if (status && !status.running) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("scan didn't finish");
}

describe("dehoisting current members", () => {
  it("explains why it can't start", async () => {
    const { guild } = fakeGuild(["!Bob"]);
    const off = await startDehoistScan(guild);
    assert.deepEqual(off, { ok: false, error: "Turn on Automod first." });

    await configManager.setPluginEnabled(GUILD_ID, "automod", true, OWNER);
    const notOn = await startDehoistScan(guild);
    assert.deepEqual(notOn, { ok: false, error: "Turn on dehoisting first." });

    await configManager.patchPluginConfig(GUILD_ID, "automod", { dehoist: { enabled: true } }, OWNER);
    const noPerm = await startDehoistScan(fakeGuild(["!Bob"], false).guild);
    assert.equal(noPerm.ok, false);
    assert.match(!noPerm.ok ? noPerm.error : "", /Manage Nicknames/);
  });

  it("renames hoisted members and reports progress", async () => {
    const { guild, renamed } = fakeGuild(["!Bob", "Alice", "..Cara", "J.R."]);
    const started = await startDehoistScan(guild);
    assert.equal(started.ok, true);
    assert.equal(started.ok && started.status.running, true);

    const again = await startDehoistScan(guild);
    assert.deepEqual(again, { ok: false, error: "A dehoist is already running in this server." });

    const done = await waitForFinish();
    assert.equal(done.members, 4);
    assert.equal(done.checked, 4);
    assert.equal(done.found, 2);
    assert.equal(done.renamed, 2);
    assert.equal(done.failed, 0);
    assert.equal(done.stoppedReason, null);
    assert.ok(done.finishedAt);
    assert.deepEqual(renamed.sort(), ["Bob", "Cara"]);
  });
});
