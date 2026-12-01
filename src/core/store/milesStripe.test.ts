import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

// Isolated scratch DB, set before any getDb() call (see credits.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-miles-stripe-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const { grantMilesForStripeCheckout, getMilesBalance, MILES_PACK_DEFS } = await import("./miles.js");
const { getDb } = await import("../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* harmless */
  }
});

const USER = "123456789012345678";
const pack = MILES_PACK_DEFS[1]; // 5,500 Miles for US$4.99

describe("Miles bought through Stripe", () => {
  it("every pack is in US dollars and its Stripe amount matches its displayed price", () => {
    for (const def of MILES_PACK_DEFS) {
      assert.equal(def.currency, "usd", def.id);
      assert.equal(def.price, "$" + (def.amountMinor / 100).toFixed(2), def.id);
    }
  });

  it("pays the pack's Miles once per checkout session", () => {
    const input = { sessionId: "cs_test_a1B2c3D4e5F6g7H8", userId: USER, packId: pack.id, amountTotal: pack.amountMinor, currency: "usd" };
    const first = grantMilesForStripeCheckout(input);
    assert.deepEqual(first, { ok: true, granted: true, miles: pack.miles, balance: pack.miles });
    const again = grantMilesForStripeCheckout(input);
    assert.deepEqual(again, { ok: true, granted: false, miles: pack.miles, balance: pack.miles });
    assert.equal(getMilesBalance(USER), pack.miles);
  });

  it("refuses a session whose amount or currency doesn't match the pack", () => {
    const base = { userId: USER, packId: pack.id, currency: "usd" };
    const cheap = grantMilesForStripeCheckout({ ...base, sessionId: "cs_test_cheap0000000001", amountTotal: 1 });
    assert.equal(cheap.ok, false);
    const gbp = grantMilesForStripeCheckout({ ...base, sessionId: "cs_test_gbp00000000001", amountTotal: pack.amountMinor, currency: "gbp" });
    assert.equal(gbp.ok, false);
    assert.equal(getMilesBalance(USER), pack.miles);
  });

  it("refuses unknown packs and malformed ids", () => {
    const ok = { sessionId: "cs_live_zZ9yY8xX7wW6vV5", userId: USER, packId: pack.id, amountTotal: pack.amountMinor, currency: "usd" };
    assert.equal(grantMilesForStripeCheckout({ ...ok, packId: "miles_999999" }).ok, false);
    assert.equal(grantMilesForStripeCheckout({ ...ok, sessionId: "pi_123" }).ok, false);
    assert.equal(grantMilesForStripeCheckout({ ...ok, userId: "nope" }).ok, false);
    assert.equal(getMilesBalance(USER), pack.miles);
  });
});
