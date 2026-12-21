/** Renaming members already in the server (Dehoisting and Dezalgo): why a run can't start, the progress it reports, and one final name. */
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
const { cleanedNameFor, startNameScan, getNameScanStatus } = await import("./nameCleanup.js");
const { zAutomodConfig } = await import("../../../config/schemas/automod.js");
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

async function waitForFinish(): Promise<NonNullable<ReturnType<typeof getNameScanStatus>>> {
  for (let i = 0; i < 100; i += 1) {
    const status = getNameScanStatus(GUILD_ID);
    if (status && !status.running) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("scan didn't finish");
}

describe("fixing current members' names", () => {
  it("explains why it can't start", async () => {
    const { guild } = fakeGuild(["!Bob"]);
    const off = await startNameScan(guild);
    assert.deepEqual(off, { ok: false, error: "Turn on Automod first." });

    await configManager.setPluginEnabled(GUILD_ID, "automod", true, OWNER);
    const notOn = await startNameScan(guild);
    assert.deepEqual(notOn, { ok: false, error: "Turn on Dehoisting or Dezalgo first." });

    await configManager.patchPluginConfig(GUILD_ID, "automod", { dehoist: { enabled: true } }, OWNER);
    const noPerm = await startNameScan(fakeGuild(["!Bob"], false).guild);
    assert.equal(noPerm.ok, false);
    assert.match(!noPerm.ok ? noPerm.error : "", /Manage Nicknames/);
  });

  it("renames hoisted members and reports progress", async () => {
    const { guild, renamed } = fakeGuild(["!Bob", "Alice", "..Cara", "J.R."]);
    const started = await startNameScan(guild);
    assert.equal(started.ok, true);
    assert.equal(started.ok && started.status.running, true);

    const again = await startNameScan(guild);
    assert.deepEqual(again, { ok: false, error: "Names are already being fixed in this server." });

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

  it("covers both features in one run, giving each member one final name", async () => {
    const names = ["B\u0336o\u0336b\u0336", "Alice", "!\u0337\u0321C\u0338ara", "Jos\u00e9"];
    await configManager.patchPluginConfig(GUILD_ID, "automod", { dezalgo: { enabled: true } }, OWNER);
    const { guild, renamed } = fakeGuild(names);
    const started = await startNameScan(guild);
    assert.equal(started.ok, true);
    const done = await waitForFinish();
    assert.equal(done.found, 2);
    assert.equal(done.renamed, 2);
    // Dehoisting is on as well, so the "!" goes in the same rename.
    assert.deepEqual(renamed.sort(), ["Bob", "Cara"]);
  });
});

describe("one name from both clean-ups", () => {
  const { dehoist, dezalgo } = zAutomodConfig.parse({ dehoist: { enabled: true }, dezalgo: { enabled: true } });
  const name = (displayName: string, cleanup: Parameters<typeof cleanedNameFor>[1]) => cleanedNameFor({ displayName, username: "bob" }, cleanup);

  it("runs only what applies to the member", () => {
    const messy = "!\u0336B\u0336ob";
    assert.equal(name(messy, { dezalgo, dehoist }), "Bob");
    assert.equal(name(messy, { dezalgo }), "!Bob");
    assert.equal(name("!Bob", { dezalgo }), null);
    assert.equal(name("Bob", { dezalgo, dehoist }), null);
    assert.equal(name("!Bob", {}), null);
  });
});
