import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Verdict } from "./judge.js";
import type { Tier } from "./data.js";

// A throwaway database, so finished runs can be recorded.
const dir = mkdtempSync(join(tmpdir(), "dl-infinite-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const inf = await import("./infinite.js");
const { getBest } = await import("../runs.js");
test.after(() => {
  // Windows keeps the open database locked; the temp folder is cleared by the OS then.
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

const judgeAs = (tier: Tier) => async (_p: unknown, text: string): Promise<Verdict> =>
  text === "nope" ? { ok: false, reason: "invalid" } : { ok: true, key: text, display: text, tier };

test("fuel cost rises 2 a prompt and tops out at 45", () => {
  assert.equal(inf.fuelCost(0), 25);
  assert.equal(inf.fuelCost(1), 27);
  assert.equal(inf.fuelCost(10), 45);
  assert.equal(inf.fuelCost(50), 45);
});

test("rare answers refuel past the cost, capped at the tank size", async () => {
  let now = 1_000_000;
  const opened = await inf.openInfinite("u1", "g", false, now);
  assert.ok(opened.ok && opened.state.current);
  const answered = await inf.answerInfinite("u1", "comet", judgeAs("space"), now + 1000);
  assert.ok(answered.ok);
  assert.equal(answered.state.fuel, Math.min(inf.MAX_FUEL, inf.START_FUEL - 25 + inf.REFUEL.space));
  for (let i = 0; i < 4; i++) {
    now += 30_000;
    await inf.openInfinite("u1", "g", false, now);
    await inf.answerInfinite("u1", `rare${i}`, judgeAs("space"), now + 500);
  }
  assert.equal((await inf.getInfinite("u1", now)).fuel, inf.MAX_FUEL);
});

test("a rejected answer can be swapped, a timeout burns the fuel, and an empty tank ends the run", async () => {
  let now = 5_000_000;
  await inf.openInfinite("u2", "g", true, now);
  const rejected = await inf.answerInfinite("u2", "nope", judgeAs("runway"), now + 100);
  assert.ok(!rejected.ok && rejected.retry);
  const ok = await inf.answerInfinite("u2", "apple", judgeAs("runway"), now + 200);
  assert.ok(ok.ok);
  assert.equal(ok.state.fuel, 100 - 25 + 5);

  // Let every prompt time out until the tank runs dry.
  let state = ok.state;
  for (let i = 0; i < 10 && !state.over; i++) {
    now += 60_000;
    const r = await inf.openInfinite("u2", "g", false, now);
    assert.ok(r.ok);
    state = r.state;
    if (state.over) break;
    now += 60_000;
    state = await inf.getInfinite("u2", now);
  }
  assert.ok(state.over);
  assert.equal(state.fuel, 0);
  assert.equal(state.overReason, "fuel");
  // The run's height went on the board, in feet.
  const best = await getBest("u2", "altitude-infinite");
  assert.equal(best.best, state.feet);
  assert.ok(best.best > 0);
});
