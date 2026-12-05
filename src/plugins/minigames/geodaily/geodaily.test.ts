import { test } from "node:test";
import assert from "node:assert/strict";
import { allCountries, cleanFlag, countryByCode, directionTo, distanceKm, flagImage, resolveCountry } from "./countries.js";
import { MAX_GUESSES, MAX_SCORE, ROUND_SECONDS, applyGuess, clueFor, cluesFor, geoNumber, pointsFor, promptsForDay, publicRound, randomPick, type GeoRound } from "./game.js";

test("covers the UN members plus the observers and Taiwan and Kosovo", () => {
  const codes = new Set(allCountries().map((c) => c.code));
  assert.equal(codes.size, 197);
  for (const c of ["GB", "VA", "PS", "TW", "XK", "SO", "CY"]) assert.ok(codes.has(c), c);
});

test("resolves names, aliases and small typos, but never guesses between two", () => {
  assert.equal(resolveCountry("united kingdom")?.code, "GB");
  assert.equal(resolveCountry("UK")?.code, "GB");
  assert.equal(resolveCountry("Turkey")?.code, "TR");
  assert.equal(resolveCountry("Côte d'Ivoire")?.code, "CI");
  assert.equal(resolveCountry("Austrailia")?.code, "AU");
  assert.equal(resolveCountry("narnia"), null);
  assert.equal(resolveCountry(""), null);
});

test("every clue a country is offered with points at it alone", () => {
  const neighbourSets = new Map<string, number>();
  const capitals = new Map<string, number>();
  for (const c of allCountries()) {
    neighbourSets.set(c.neighbours.join(","), (neighbourSets.get(c.neighbours.join(",")) ?? 0) + 1);
    if (c.capital) capitals.set(c.capital, (capitals.get(c.capital) ?? 0) + 1);
  }
  for (const c of allCountries()) {
    const kinds = cluesFor(c);
    assert.ok(kinds.includes("flag"), c.code);
    if (kinds.includes("neighbours")) assert.equal(neighbourSets.get(c.neighbours.join(",")), 1, c.code);
    if (kinds.includes("capital")) assert.ok(!c.capital!.toLowerCase().includes(c.name.toLowerCase()), c.code);
    for (const kind of kinds) {
      const clue = clueFor({ code: c.code, kind });
      const text = JSON.stringify({ ...clue, image: undefined });
      assert.ok(!text.includes(`"${c.name}"`), `${c.code} ${kind} gives the name away`);
    }
  }
});

test("flags don't carry the country in ids or titles", () => {
  for (const code of ["GB", "IR", "US", "BR"]) {
    const svg = Buffer.from(flagImage(code)!.split(",")[1], "base64").toString("utf8");
    assert.ok(!/<title/i.test(svg), code);
    assert.ok(!/\sid="(?!g\d+")/.test(svg), code);
  }
  assert.equal(cleanFlag('<svg id="flag-icons-xx"><title>Xland</title><desc>x</desc><!-- Xland --><path/></svg>'), "<svg><path/></svg>");
});

test("each day has five different countries with an outline and a flag, and repeats per day", () => {
  for (const day of [1, 2, 39, 40, 41, 400]) {
    const picks = promptsForDay(day);
    assert.equal(picks.length, 5);
    assert.equal(new Set(picks.map((p) => p.code)).size, 5);
    assert.ok(picks.some((p) => p.kind === "outline"));
    assert.ok(picks.some((p) => p.kind === "flag"));
    for (const p of picks) assert.ok(cluesFor(countryByCode(p.code)!).includes(p.kind));
    assert.deepEqual(promptsForDay(day), picks);
  }
  // No country comes back within a cycle.
  const seen = new Set<string>();
  const perCycle = Math.floor(allCountries().length / 5);
  for (let d = 1; d <= perCycle; d++) for (const p of promptsForDay(d)) {
    assert.ok(!seen.has(p.code), `day ${d} repeats ${p.code}`);
    seen.add(p.code);
  }
});

test("Geodaily 1 is 5 December 2026", () => {
  assert.equal(geoNumber(Date.UTC(2026, 11, 5, 12)), 1);
  assert.equal(geoNumber(Date.UTC(2026, 11, 6, 0, 0, 1)), 2);
});

test("distance and direction are sensible", () => {
  const gb = countryByCode("GB")!;
  const fr = countryByCode("FR")!;
  const au = countryByCode("AU")!;
  assert.ok(distanceKm(gb, fr) < 1200);
  assert.ok(distanceKm(gb, au) > 14000);
  assert.ok(["S", "SE", "SW"].includes(directionTo(gb, fr)));
});

test("scoring rewards early, quick guesses and caps at the max", () => {
  assert.equal(pointsFor(0, ROUND_SECONDS * 1000), 100);
  assert.equal(pointsFor(1, 0), 50);
  assert.equal(pointsFor(2, 0), 25);
  assert.equal(MAX_SCORE, 500);
});

test("a round takes three guesses, ignores repeats and unknowns, and hides the answer until it's over", () => {
  const r: GeoRound = { code: "FR", kind: "flag", openedAt: 0, guesses: [], solved: false, points: 0, closedAt: null };
  assert.equal(publicRound(r, 1000).answer, null);
  assert.equal(applyGuess(r, null, 1000).ok, false);
  const first = applyGuess(r, countryByCode("ES"), 1000);
  assert.ok(first.ok && first.hint.borders && !first.hint.correct);
  assert.equal(applyGuess(r, countryByCode("ES"), 1100).ok, false);
  applyGuess(r, countryByCode("DE"), 1200);
  assert.equal(r.guesses.length, 2);
  const third = applyGuess(r, countryByCode("FR"), 2000);
  assert.ok(third.ok && third.hint.correct);
  assert.equal(r.points, 25 + Math.round(20 * (28 / 30)));
  assert.equal(publicRound(r, 2000).answer?.code, "FR");

  const late: GeoRound = { code: "FR", kind: "flag", openedAt: 0, guesses: [], solved: false, points: 0, closedAt: null };
  assert.equal(applyGuess(late, countryByCode("FR"), ROUND_SECONDS * 1000 + 10_000).ok, false);

  const miss: GeoRound = { code: "FR", kind: "flag", openedAt: 0, guesses: [], solved: false, points: 0, closedAt: null };
  for (const c of ["ES", "DE", "IT"]) applyGuess(miss, countryByCode(c), 500);
  assert.equal(miss.guesses.length, MAX_GUESSES);
  assert.notEqual(miss.closedAt, null);
  assert.equal(miss.solved, false);
});

test("endless picks never repeat a country in the run", () => {
  const used = new Set(allCountries().slice(1).map((c) => c.code));
  const pick = randomPick(used, () => 0.5);
  assert.equal(pick?.code, allCountries()[0].code);
  used.add(pick!.code);
  assert.equal(randomPick(used), null);
});
