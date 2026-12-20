/** Tracking pauses: start, change, end, expiry, listeners, and reading the server from events. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-tracking-pause-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
{
  const db = new Database(join(scratchDir, "test.db"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle/migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, file), "utf8"));
  db.close();
}

const pause = await import("./trackingPause.js");
const { getDb } = await import("../db/client.js");

after(() => {
  pause.resetTrackingPausesForTests();
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const GUILD = "123456789012345678";

describe("tracking pauses", () => {
  it("pauses, tells listeners once, survives a reload and resumes", async () => {
    const heard: Array<[string, boolean]> = [];
    pause.onTrackingPauseChange((g, p) => void heard.push([g, p]));

    assert.equal(pause.isTrackingPaused(GUILD), false);
    const p = pause.pauseTracking({ guildId: GUILD, minutes: 90, reason: "Event", actorId: "1" });
    assert.ok(Math.abs(p.until.getTime() - (Date.now() + 90 * 60_000)) < 2000);
    assert.equal(pause.isTrackingPaused(GUILD), true);
    pause.pauseTracking({ guildId: GUILD, minutes: 30, actorId: "1" }); // changing the end isn't a new pause
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(heard, [[GUILD, true]]);

    // Read back from the database, as after a restart.
    pause.resetTrackingPausesForTests();
    pause.onTrackingPauseChange((g, p2) => void heard.push([g, p2]));
    assert.equal(pause.isTrackingPaused(GUILD), true);
    assert.equal(pause.listTrackingPauses().length, 1);

    assert.equal(pause.resumeTracking(GUILD, "1"), true);
    assert.equal(pause.resumeTracking(GUILD, "1"), false);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(heard.at(-1), [GUILD, false]);
    assert.equal(pause.isTrackingPaused(GUILD), false);
  });

  it("clamps the length and ignores pauses that have ended", () => {
    const p = pause.pauseTracking({ guildId: GUILD, minutes: 10 ** 9, actorId: "1" });
    assert.ok(p.until.getTime() <= Date.now() + pause.MAX_PAUSE_MINUTES * 60_000 + 1000);
    (getDb() as unknown as { session: { client: Database.Database } }).session.client
      .prepare("UPDATE guild_tracking_pauses SET until = ? WHERE guild_id = ?")
      .run(Date.now() - 1000, GUILD);
    pause.resetTrackingPausesForTests();
    assert.equal(pause.isTrackingPaused(GUILD), false);
  });

  it("finds the server on messages, voice states and reactions", () => {
    assert.equal(pause.eventGuildId({ guildId: GUILD }), GUILD);
    assert.equal(pause.eventGuildId({ guild: { id: GUILD } }), GUILD);
    assert.equal(pause.eventGuildId({ message: { guildId: GUILD } }), GUILD);
    assert.equal(pause.eventGuildId({ guildId: null }), null);
    assert.equal(pause.eventGuildId(null), null);
  });
});
