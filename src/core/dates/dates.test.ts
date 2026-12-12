import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-dates-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const fmt = await import("./format.js");
const store = await import("./userDateFormat.js");
const { getDb } = await import("../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const SAMPLE = new Date(Date.UTC(2026, 11, 9, 15, 5));

describe("date formats", () => {
  it("reads each country's conventions from the platform", () => {
    assert.deepEqual(fmt.conventionsForRegion("US"), { order: "mdy", clock: "12h" });
    assert.deepEqual(fmt.conventionsForRegion("GB"), { order: "dmy", clock: "24h" });
    assert.deepEqual(fmt.conventionsForRegion("JP"), { order: "ymd", clock: "24h" });
    assert.equal(fmt.conventionsForRegion("nope"), null);
    assert.deepEqual(fmt.conventionsForDiscordLocale("en-US"), { order: "mdy", clock: "12h" });
    assert.deepEqual(fmt.conventionsForDiscordLocale("en-GB"), { order: "dmy", clock: "24h" });
  });

  it("formats in the chosen order and clock", () => {
    const us = { order: "mdy", clock: "12h" } as const;
    const uk = { order: "dmy", clock: "24h" } as const;
    assert.equal(fmt.formatShortDate(SAMPLE, us), "Dec 9, 2026");
    assert.equal(fmt.formatShortDate(SAMPLE, uk), "9 Dec 2026");
    assert.equal(fmt.formatClock(SAMPLE, us), "3:05 PM");
    assert.equal(fmt.formatClock(SAMPLE, uk), "15:05");
    assert.equal(fmt.formatChartDay("2026-12-09", us), "12/9");
    assert.equal(fmt.formatChartDay("2026-12-09", uk), "9/12");
    assert.equal(fmt.formatChartDay("2026-12-09", { order: "ymd", clock: "24h" }), "12-09");
  });

  it("uses a saved choice first, then the Discord language", () => {
    const user = "100000000000000009";
    assert.deepEqual(store.datePrefsFor(user, "en-US"), { order: "mdy", clock: "12h" });
    store.setUserDateFormat(user, { order: "dmy", clock: null });
    assert.deepEqual(store.datePrefsFor(user, "en-US"), { order: "dmy", clock: "12h" });
    store.forgetUserDateFormat(user);
    assert.deepEqual(store.getUserDateFormat(user), { order: "dmy", clock: null });
    store.setUserDateFormat(user, { order: null, clock: null });
    store.forgetUserDateFormat(user);
    assert.deepEqual(store.datePrefsFor(user, null), fmt.DEFAULT_DATE_PREFS);
  });
});
