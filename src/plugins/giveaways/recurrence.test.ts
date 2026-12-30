/** Repeating giveaways, dates only: clock changes, month ends, weekday sets, long runs, downtime and series ends. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeRepeat, lateAllowanceMs, nextStart, readRule, ruleOf, runEnd, runsOverlap, upcomingRuns, type RepeatRule } from "./functions/recurrence.js";
import { buildRule } from "./functions/series.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LONDON = "Europe/London";

function rule(over: Partial<RepeatRule> = {}): RepeatRule {
  const built = readRule({ unit: "day", every: 1, weekdays: [], monthDay: null, time: 18 * 3600, timeZone: "UTC", durationMs: 2 * HOUR, maxRuns: null, until: null, ...over });
  assert.ok(built, "the test's own rule is valid");
  return built;
}

/** The starts after `start`, with runs that end on time. */
function starts(r: RepeatRule, start: string, count: number, over: { now?: string; freeAt?: string; run?: number; skip?: number } = {}): string[] {
  const startsAt = new Date(start);
  const freeAt = over.freeAt ? new Date(over.freeAt) : runEnd(r, startsAt);
  return upcomingRuns(r, { startsAt, freeAt, run: over.run ?? 1 }, { now: new Date(over.now ?? start), count, skip: over.skip }).map((x) => x.startsAt.toISOString().slice(0, 16));
}

describe("repeat dates", () => {
  it("runs every N days", () => {
    assert.deepEqual(starts(rule({ every: 3 }), "2026-01-30T18:00:00Z", 3), ["2026-02-02T18:00", "2026-02-05T18:00", "2026-02-08T18:00"]);
  });

  it("runs on chosen weekdays, every N weeks", () => {
    // Monday 5 January 2026.
    const weekly = rule({ unit: "week", weekdays: [5, 1] });
    assert.deepEqual(starts(weekly, "2026-01-05T18:00:00Z", 3), ["2026-01-09T18:00", "2026-01-12T18:00", "2026-01-16T18:00"]);
    const fortnightly = rule({ unit: "week", every: 2, weekdays: [1, 5] });
    assert.deepEqual(starts(fortnightly, "2026-01-05T18:00:00Z", 4), ["2026-01-09T18:00", "2026-01-19T18:00", "2026-01-23T18:00", "2026-02-02T18:00"]);
  });

  it("counts Sunday as the end of the week", () => {
    const r = rule({ unit: "week", every: 2, weekdays: [0, 1] });
    assert.deepEqual(starts(r, "2026-01-05T18:00:00Z", 3), ["2026-01-11T18:00", "2026-01-19T18:00", "2026-01-25T18:00"]);
  });

  it("starts on a day outside the pattern and then follows it", () => {
    // First one on a Wednesday, repeating on Mondays.
    assert.deepEqual(starts(rule({ unit: "week", weekdays: [1] }), "2026-01-07T18:00:00Z", 2), ["2026-01-12T18:00", "2026-01-19T18:00"]);
    // First one on the 5th, repeating on the 20th.
    assert.deepEqual(starts(rule({ unit: "month", monthDay: 20 }), "2026-01-05T18:00:00Z", 2), ["2026-01-20T18:00", "2026-02-20T18:00"]);
  });

  it("uses the last day of short months without moving later ones", () => {
    const last = rule({ unit: "month", monthDay: 31 });
    assert.deepEqual(starts(last, "2026-01-31T18:00:00Z", 4), ["2026-02-28T18:00", "2026-03-31T18:00", "2026-04-30T18:00", "2026-05-31T18:00"]);
    assert.deepEqual(starts(last, "2026-02-28T18:00:00Z", 1), ["2026-03-31T18:00"]);
    const thirtieth = rule({ unit: "month", monthDay: 30 });
    assert.deepEqual(starts(thirtieth, "2026-01-30T18:00:00Z", 2), ["2026-02-28T18:00", "2026-03-30T18:00"]);
  });

  it("knows leap years", () => {
    assert.deepEqual(starts(rule({ unit: "month", monthDay: 29 }), "2028-01-29T18:00:00Z", 2), ["2028-02-29T18:00", "2028-03-29T18:00"]);
    assert.deepEqual(starts(rule({ unit: "month", monthDay: 29 }), "2027-01-29T18:00:00Z", 1), ["2027-02-28T18:00"]);
    assert.deepEqual(starts(rule(), "2028-02-28T18:00:00Z", 2), ["2028-02-29T18:00", "2028-03-01T18:00"]);
  });

  it("runs every N months across a year end", () => {
    assert.deepEqual(starts(rule({ unit: "month", every: 3, monthDay: 15 }), "2026-11-15T18:00:00Z", 2), ["2027-02-15T18:00", "2027-05-15T18:00"]);
  });
});

describe("clock changes", () => {
  it("keeps the local time when the clocks go forward and back", () => {
    // UK clocks: forward on 29 March 2026, back on 25 October 2026.
    const daily = rule({ timeZone: LONDON });
    assert.deepEqual(starts(daily, "2026-03-27T18:00:00Z", 3), ["2026-03-28T18:00", "2026-03-29T17:00", "2026-03-30T17:00"]);
    assert.deepEqual(starts(daily, "2026-10-23T17:00:00Z", 3), ["2026-10-24T17:00", "2026-10-25T18:00", "2026-10-26T18:00"]);
    const weekly = rule({ unit: "week", weekdays: [6], timeZone: "America/New_York" });
    assert.deepEqual(starts(weekly, "2026-03-07T23:00:00Z", 2), ["2026-03-14T22:00", "2026-03-21T22:00"]);
  });

  it("moves a time that doesn't exist that day, only for that day", () => {
    const r = rule({ time: 1.5 * 3600, timeZone: LONDON });
    // 01:30 on 29 March is skipped, so 02:30 BST; the day after is back to 01:30 BST.
    assert.deepEqual(starts(r, "2026-03-28T01:30:00Z", 2), ["2026-03-29T01:30", "2026-03-30T00:30"]);
    // Even when the next one is worked out from the moved run.
    assert.deepEqual(starts(r, "2026-03-29T01:30:00Z", 1), ["2026-03-30T00:30"]);
  });

  it("doesn't lose a day when the clocks push a late start past midnight", () => {
    const r = rule({ time: 23 * 3600, timeZone: "America/Nuuk" });
    assert.deepEqual(starts(r, "2026-03-28T01:00:00Z", 2), ["2026-03-29T01:00", "2026-03-30T00:00"]);
    assert.deepEqual(starts(r, "2026-03-29T01:00:00Z", 1), ["2026-03-30T00:00"]);
  });

  it("runs once on the day a time happens twice", () => {
    const r = rule({ time: 1.5 * 3600, timeZone: LONDON, durationMs: 0.25 * HOUR });
    assert.deepEqual(starts(r, "2026-10-24T00:30:00Z", 2), ["2026-10-25T00:30", "2026-10-26T01:30"]);
  });

  it("uses the schedule's own calendar day, not UTC's", () => {
    // 09:00 on Monday in Auckland is Sunday evening in UTC.
    const r = rule({ unit: "week", weekdays: [1], time: 9 * 3600, timeZone: "Pacific/Auckland" });
    assert.deepEqual(starts(r, "2026-06-28T21:00:00Z", 1), ["2026-07-05T21:00"]);
  });

  it("doesn't skip a day when 24 hour runs meet a 23 hour day", () => {
    const r = rule({ timeZone: LONDON, durationMs: DAY });
    assert.deepEqual(starts(r, "2026-03-28T18:00:00Z", 3), ["2026-03-29T17:00", "2026-03-30T17:00", "2026-03-31T17:00"]);
    assert.deepEqual(starts(r, "2026-10-24T17:00:00Z", 2), ["2026-10-25T18:00", "2026-10-26T18:00"]);
  });
});

describe("long runs and downtime", () => {
  it("follows straight on when a run lasts exactly until the next start", () => {
    const r = rule({ durationMs: DAY });
    assert.deepEqual(starts(r, "2026-01-01T18:00:00Z", 2, { now: "2026-01-02T18:00:20Z" }), ["2026-01-02T18:00", "2026-01-03T18:00"]);
    assert.equal(runsOverlap(r, new Date("2026-01-01T18:00:00Z")), false);
  });

  it("skips the starts that fall while a run is still going", () => {
    const r = rule({ durationMs: 2.5 * DAY });
    assert.deepEqual(starts(r, "2026-01-01T18:00:00Z", 3), ["2026-01-04T18:00", "2026-01-07T18:00", "2026-01-10T18:00"]);
    assert.equal(runsOverlap(r, new Date("2026-01-01T18:00:00Z")), true);
    // More time was added to one run: only its own next start moves.
    assert.deepEqual(starts(rule(), "2026-01-01T18:00:00Z", 2, { freeAt: "2026-01-03T06:00:00Z" }), ["2026-01-03T18:00", "2026-01-04T18:00"]);
  });

  it("never posts to catch up after downtime", () => {
    const daily = rule();
    assert.deepEqual(starts(daily, "2026-01-01T18:00:00Z", 1, { now: "2026-01-20T03:00:00Z" }), ["2026-01-20T18:00"]);
    // Up to an hour late still counts as that start, later doesn't.
    assert.deepEqual(starts(daily, "2026-01-01T18:00:00Z", 1, { now: "2026-01-20T18:50:00Z" }), ["2026-01-20T18:00"]);
    assert.deepEqual(starts(daily, "2026-01-01T18:00:00Z", 1, { now: "2026-01-20T19:10:00Z" }), ["2026-01-21T18:00"]);
    assert.equal(lateAllowanceMs(rule({ durationMs: 30 * 60_000 })), 15 * 60_000, "never past the middle of a short run");
  });

  it("keeps to every other week after missing a few", () => {
    const r = rule({ unit: "week", every: 2, weekdays: [1] });
    assert.deepEqual(starts(r, "2026-01-05T18:00:00Z", 1, { now: "2026-02-10T00:00:00Z" }), ["2026-02-16T18:00"]);
  });

  it("gives up instead of looping when a date is absurdly far away", () => {
    assert.equal(nextStart(rule(), new Date("2026-01-01T18:00:00Z"), new Date("2200-01-01T00:00:00Z")), null);
  });
});

describe("the end of a series", () => {
  it("stops after a number of giveaways, counting the first", () => {
    const r = rule({ maxRuns: 3 });
    assert.equal(starts(r, "2026-01-01T18:00:00Z", 10).length, 2);
    assert.equal(starts(r, "2026-01-01T18:00:00Z", 10, { run: 3 }).length, 0);
    // A skipped start isn't one of the three.
    assert.deepEqual(starts(r, "2026-01-01T18:00:00Z", 10, { skip: 1 }), ["2026-01-03T18:00", "2026-01-04T18:00"]);
  });

  it("stops on a date, in the schedule's time zone", () => {
    assert.deepEqual(starts(rule({ until: "2026-01-03" }), "2026-01-01T18:00:00Z", 10), ["2026-01-02T18:00", "2026-01-03T18:00"]);
    // 20:00 on 3 January in Los Angeles is already the 4th in UTC, and still counts.
    const la = rule({ until: "2026-01-03", time: 20 * 3600, timeZone: "America/Los_Angeles" });
    assert.deepEqual(starts(la, "2026-01-02T04:00:00Z", 10), ["2026-01-03T04:00", "2026-01-04T04:00"]);
  });
});

describe("old daily and weekly giveaways", () => {
  const startsAt = new Date("2026-01-01T18:00:00Z");
  const endsAt = new Date("2026-01-01T20:00:00Z");
  const next = (recurrence: "daily" | "weekly", now: string) =>
    starts(ruleOf({ recurrence, repeat: null, startsAt, endsAt })!, startsAt.toISOString(), 1, { now, freeAt: endsAt.toISOString() })[0];

  it("still run one day or week later at the same time in UTC", () => {
    assert.equal(next("daily", "2026-01-01T20:00:00Z"), "2026-01-02T18:00");
    assert.equal(next("weekly", "2026-01-20T00:00:00Z"), "2026-01-22T18:00");
    assert.equal(ruleOf({ recurrence: "none", repeat: null, startsAt, endsAt }), null);
  });
});

describe("repeat settings", () => {
  const timing = { startsAt: new Date("2026-03-28T01:30:00Z"), durationMs: 2 * HOUR };
  const error = (raw: unknown, previous?: Parameters<typeof buildRule>[2]) => {
    const built = buildRule(raw, timing, previous);
    return "error" in built ? built.error : null;
  };

  it("fills in what's missing from the first start", () => {
    const week = buildRule({ unit: "week", timeZone: LONDON }, timing);
    assert.ok("rule" in week);
    assert.deepEqual([week.rule.weekdays, week.rule.time, week.rule.every, week.rule.durationMs], [[6], 5400, 1, 2 * HOUR]);
    const month = buildRule({ unit: "month" }, timing);
    assert.ok("rule" in month);
    assert.equal(month.rule.monthDay, 28);
  });

  it("refuses anything out of range or malformed", () => {
    for (const bad of [
      null,
      [],
      "daily",
      { unit: "year" },
      { unit: "day", every: 0 },
      { unit: "day", every: 1.5 },
      { unit: "day", every: "2" },
      { unit: "day", every: 366 },
      { unit: "week", every: 53 },
      { unit: "week", weekdays: [] },
      { unit: "week", weekdays: [7] },
      { unit: "week", weekdays: "1" },
      { unit: "month", monthDay: 32 },
      { unit: "day", timeZone: "Mars/Olympus" },
      { unit: "day", timeZone: 5 },
      { unit: "day", maxRuns: 1 },
      { unit: "day", maxRuns: 1001 },
      { unit: "day", until: "2026-02-30" },
      { unit: "day", until: "2026-03-27" },
    ]) {
      assert.ok(error(bad), JSON.stringify(bad));
    }
    assert.equal(error({ unit: "day", every: 2, maxRuns: 2, until: "2026-04-30", timeZone: LONDON }), null);
  });

  it("can't end a series before the giveaway it's already on", () => {
    const previous = { rule: rule({ maxRuns: 5 }), startsAt: timing.startsAt, run: 4 };
    assert.ok(error({ unit: "day", maxRuns: 3 }, previous));
    assert.equal(error({ unit: "day", maxRuns: 4 }, previous), null);
  });

  it("keeps the set time when a run was moved by the clocks", () => {
    const moved = new Date("2026-03-29T01:30:00Z"); // 02:30 BST, set for 01:30.
    const previous = { rule: rule({ time: 5400, timeZone: LONDON }), startsAt: moved, run: 2 };
    const built = buildRule({ unit: "day", timeZone: LONDON }, { startsAt: moved, durationMs: HOUR }, previous);
    assert.ok("rule" in built);
    assert.equal(built.rule.time, 5400);
  });

  it("reads stored rules strictly", () => {
    assert.equal(readRule({ ...rule(), unit: "week" }), null, "a weekly rule needs days");
    assert.equal(readRule({ ...rule(), timeZone: "Nowhere/Land" }), null);
    assert.equal(readRule({ ...rule(), time: 90_000 }), null);
    assert.deepEqual(readRule(JSON.parse(JSON.stringify(rule({ unit: "week", weekdays: [5, 1, 1] })))), rule({ unit: "week", weekdays: [1, 5] }));
  });

  it("says it in words", () => {
    const say = (over: Partial<RepeatRule>) => describeRepeat(rule(over));
    assert.equal(say({}), "every day");
    assert.equal(say({ every: 3 }), "every 3 days");
    assert.equal(say({ unit: "week", weekdays: [1] }), "every Monday");
    assert.equal(say({ unit: "week", every: 2, weekdays: [0, 5, 1] }), "every 2 weeks on Monday, Friday and Sunday");
    assert.equal(say({ unit: "month", monthDay: 22 }), "every month on the 22nd");
    assert.equal(say({ unit: "month", every: 2, monthDay: 31 }), "every 2 months on the last day");
  });
});
