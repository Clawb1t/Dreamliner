import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { zConsistencyConfig } from "../../../config/schemas/consistency.js";
import { buildDecisions, collectUsual, expectedFor, judge, mostSimilar, offenceSorter, severityOf, type CaseRow, type Review } from "./engine.js";
import { buildReport, needsReview } from "./report.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29);
const config = zConsistencyConfig.parse({});
let next = 1;
const row = (patch: Partial<CaseRow> & { forMs?: number } = {}): CaseRow => {
  const { forMs, ...rest } = patch;
  const at = rest.at ?? NOW - 10 * DAY;
  return { id: next++, userId: `u${next}`, modId: "a", type: "warn", reason: "Spam", at, expiresAt: forMs ? at + forMs : null, batchId: null, automatic: false, overturned: false, ...rest };
};
const many = (n: number, patch: (i: number) => Parameters<typeof row>[0]) => Array.from({ length: n }, (_, i) => row(patch(i)));
function run(rows: CaseRow[], settings = config, reviews: Review[] = []) {
  const decisions = buildDecisions(rows, new Map(reviews.map((review) => [review.caseId, review])), settings, NOW - settings.window_days * DAY);
  const usual = collectUsual(decisions);
  const judged = decisions.map((decision) => judge(decision, usual, settings));
  return { decisions, usual, judged, report: buildReport(judged, usual, settings, NOW), of: (item: CaseRow) => judged.find((decision) => decision.caseIds.includes(item.id))! };
}

describe("severity", () => {
  it("goes up with every punishment and with time", () => {
    const list = [
      { type: "warn", durationMs: null }, { type: "mute", durationMs: 10 * 60_000 }, { type: "mute", durationMs: DAY }, { type: "mute", durationMs: 28 * DAY },
      { type: "kick", durationMs: null }, { type: "softban", durationMs: null }, { type: "tempban", durationMs: DAY }, { type: "tempban", durationMs: 30 * DAY }, { type: "ban", durationMs: null },
    ] as const;
    const scores = list.map(severityOf);
    assert.deepEqual(scores, [...scores].sort((a, b) => a - b));
    assert.equal(new Set(scores).size, scores.length);
  });
});

describe("what a case was for", () => {
  const sort = offenceSorter(config.offences);
  it("reads whole words, whatever the case and punctuation", () => {
    assert.equal(sort("SPAMMING in #general!"), "spam");
    assert.equal(sort("Self-promo"), "advertising");
    assert.equal(sort("He was racist"), "hate");
    assert.equal(sort("escaped the zoo"), null, "'caps' inside a word isn't caps");
    assert.equal(sort(null), null);
  });
  it("picks the offence that explains most of the reason", () => assert.equal(sort("Ban evasion after spam"), "evasion"));
  it("lets staff correct it", () => {
    const item = row({ reason: "You know why" });
    assert.equal(run([item]).of(item).offence, null);
    const fixed = run([item], config, [{ caseId: item.id, offence: "scam", verdict: null }]).of(item);
    assert.deepEqual([fixed.offence, fixed.offenceBy], ["scam", "staff"]);
  });
});

describe("turning cases into decisions", () => {
  it("counts a /multi command once, however many people it hit", () => {
    const rows = [...many(50, () => ({ type: "ban", batchId: "abc123" })), ...many(4, () => ({}))];
    const { decisions, of } = run(rows);
    assert.equal(decisions.length, 5);
    assert.equal(decisions.find((item) => item.type === "ban")!.people, 50);
    assert.equal(of(rows[50]!).standing, "in_line", "the raid doesn't make a ban the usual answer");
  });
  it("joins what one moderator did to one member in ten minutes, keeping the strongest", () => {
    const at = NOW - DAY;
    const rows = [row({ userId: "x", type: "mute", forMs: HOUR, at }), row({ userId: "x", type: "ban", reason: null, at: at + 60_000 })];
    const { decisions } = run(rows);
    assert.equal(decisions.length, 1);
    assert.deepEqual([decisions[0]!.type, decisions[0]!.offence, decisions[0]!.id], ["ban", "spam", rows[1]!.id]);
  });
  it("counts history from the time of the case, and not cases overturned on appeal", () => {
    const rows = [
      row({ userId: "x", at: NOW - 170 * DAY }),
      row({ userId: "x", at: NOW - 40 * DAY }),
      row({ userId: "x", at: NOW - 30 * DAY, overturned: true }),
      row({ userId: "x", at: NOW - 20 * DAY, automatic: true }),
      row({ userId: "x", at: NOW - DAY }),
    ];
    const { decisions } = run(rows);
    assert.deepEqual(decisions.map((item) => item.history), [0, 0, 1, 2], "90 days back, Automod's counts as history but isn't compared");
  });
  it("leaves out notes, reversals and holds", () => assert.equal(run(["note", "unban", "unmute", "clean", "quarantine"].map((type) => row({ type }))).decisions.length, 0));
});

describe("comparing", () => {
  it("says when a punishment is far from similar ones, both ways", () => {
    const ban = row({ type: "ban" });
    const warn = row({ reason: "Racism" });
    const { of } = run([ban, warn, ...many(6, () => ({})), ...many(5, () => ({ type: "ban", reason: "Slurs" }))]);
    assert.equal(of(ban).standing, "harsher");
    assert.deepEqual(of(ban).expected!.usual, { type: "warn", durationMs: null });
    assert.equal(of(ban).expected!.similar, 6, "not itself");
    assert.equal(of(warn).standing, "lighter");
  });
  it("says nothing without enough to go on", () => {
    const ban = row({ type: "ban" });
    assert.equal(run([ban, row(), row()]).of(ban).standing, "unknown");
    const vague = row({ reason: "..." });
    assert.equal(run([vague, ...many(9, () => ({}))]).of(vague).standing, "unknown");
  });
  it("expects more for someone with a history", () => {
    const repeat = (userId: string) => [row({ userId, at: NOW - 60 * DAY }), row({ userId, at: NOW - 50 * DAY }), row({ userId, at: NOW - 40 * DAY }), row({ userId, type: "ban", at: NOW - 30 * DAY })];
    const rows = ["p", "q", "r", "s", "t"].flatMap(repeat);
    const firstTimeBan = row({ type: "ban" });
    const { of } = run([...rows, firstTimeBan]);
    assert.equal(of(rows[3]!).standing, "in_line");
    assert.equal(of(firstTimeBan).standing, "harsher");
  });
  it("uses the penalty guide first when there is one", () => {
    const offences = config.offences.map((item) => (item.id === "spam" ? { ...item, guide: [{ after: 0, type: "warn" as const }, { after: 2, type: "mute" as const, duration_ms: DAY }] } : item));
    const settings = { ...config, offences };
    const kick = row({ type: "kick" });
    const { of, usual } = run([kick, ...many(9, () => ({ type: "kick" }))], settings);
    assert.equal(of(kick).expected!.basis, "guide");
    assert.equal(of(kick).standing, "harsher");
    assert.deepEqual(expectedFor(usual, settings, { offence: "spam", history: 5 })!.usual, { type: "mute", durationMs: DAY });
    assert.equal(run([kick, ...many(9, () => ({ type: "kick" }))], { ...settings, use_guide: false }).of(kick).standing, "in_line");
  });
  it("leaves reviewed exceptions and overturned cases out of what's usual", () => {
    const odd = many(4, (i) => ({ type: "ban", overturned: i > 1 }));
    const { of, report } = run([...odd, ...many(4, () => ({}))], config, [{ caseId: odd[0]!.id, offence: null, verdict: "justified" }, { caseId: odd[1]!.id, offence: null, verdict: "unfair" }]);
    assert.equal(of(odd[2]!).expected!.similar, 4);
    assert.equal(needsReview(of(odd[2]!)), false, "an overturned case has been dealt with");
    assert.equal(report.total.harsher, 3, "the justified one counts as fair");
    assert.equal(report.score, Math.round((5 / 8) * 100));
  });
  it("shows the closest cases first", () => {
    const item = row({ type: "ban" });
    const old = row({ at: NOW - 50 * DAY });
    const fresh = row({ at: NOW - DAY });
    const { of, judged } = run([item, old, fresh, row({ reason: "Racism" })]);
    assert.deepEqual(mostSimilar(of(item), judged, 5).map((other) => other.id), [fresh.id, old.id]);
  });
});

describe("the bigger picture", () => {
  it("measures a moderator against colleagues, not against themselves", () => {
    const rows = [...many(20, () => ({ modId: "strict", type: "ban" })), ...many(6, () => ({ modId: "b" })), ...many(6, () => ({ modId: "c" }))];
    const { report } = run(rows);
    const strict = report.moderators.find((item) => item.modId === "strict")!;
    assert.equal(strict.lean, "firmer");
    assert.equal(strict.against, 20);
    assert.ok(report.insights.some((item) => item.kind === "leans" && item.modId === "strict"));
    assert.equal(run(many(20, () => ({}))).report.moderators[0]!.lean, "unknown", "nobody to compare with");
  });
  it("spots offences with no settled answer, and shows two people treated differently", () => {
    const { report } = run(many(10, (i) => ({ type: i % 2 ? "ban" : "warn", modId: i % 2 ? "a" : "b" })));
    assert.deepEqual([report.offences[0]!.mixed?.low.type, report.offences[0]!.mixed?.high.type], ["warn", "ban"]);
    assert.ok(report.total.split > 0 && report.score! < 50, "handling the same thing every which way never scores as consistent");
    assert.deepEqual([report.pairs[0]!.lighter.type, report.pairs[0]!.harsher.type], ["warn", "ban"]);
  });
  it("notices when what's usual has changed", () => {
    const { report } = run([...many(6, () => ({ at: NOW - 150 * DAY })), ...many(6, () => ({ type: "kick", at: NOW - 20 * DAY }))]);
    assert.deepEqual(report.insights.find((item) => item.kind === "shifted"), { kind: "shifted", offence: "spam", before: { type: "warn", durationMs: null }, now: { type: "kick", durationMs: null } });
  });
  it("notices one moderator always dealing with the same member, once there's a team", () => {
    const mine = many(4, (i) => ({ userId: "x", modId: "a", at: NOW - (i + 1) * DAY }));
    assert.equal(run(mine).report.repeats.length, 0);
    assert.deepEqual(run([...mine, row({ modId: "b" }), row({ modId: "c" })]).report.repeats, [{ modId: "a", userId: "x", decisions: 4, share: 1 }]);
  });
  it("collects reasons it couldn't sort", () => {
    const { report } = run([...many(3, (i) => ({ reason: i ? "breaking rule 4" : "Breaking Rule 4!" })), row({ reason: "" }), row()]);
    assert.deepEqual([report.unclear[0]!.count, report.total.noReason], [3, 1]);
    assert.ok(report.insights.some((item) => item.kind === "unclear"));
  });
  it("copes with an empty server and with a very busy one", () => {
    assert.equal(run([]).report.score, null);
    const rows = many(6_000, (i) => ({ modId: `m${i % 25}`, type: ["warn", "tempmute", "kick", "ban"][i % 4], forMs: (1 + (i % 300)) * HOUR, reason: config.offences[i % 12]!.keywords[0], at: NOW - (i % 170) * DAY, userId: `u${i % 1500}` }));
    const started = performance.now();
    run(rows);
    assert.ok(performance.now() - started < 3_000);
  });
});
