import { test } from "node:test";
import assert from "node:assert/strict";
import { editDistance, matchKnown, normaliseAnswer, promptById, typoAllowance } from "./data.js";
import { PROMPTS_PER_DAY, computeStats, promptsForDay, tierForShare } from "./game.js";

const fruit = () => promptById("fruit")!;
const weather = () => promptById("weather")!;
const match = (p: ReturnType<typeof fruit>, raw: string) => matchKnown(p, raw)?.key ?? null;

test("normalises case, accents, punctuation and leading articles", () => {
  assert.equal(normaliseAnswer("  The Crème Brûlée! "), "creme brulee");
  assert.equal(normaliseAnswer("Fish & Chips"), "fish and chips");
});

test("edit distance counts a swapped pair as one slip", () => {
  assert.equal(editDistance("recieve", "receive", 2), 1);
  assert.equal(editDistance("banana", "banaan", 2), 1);
  assert.equal(typoAllowance(3), 0);
  assert.equal(typoAllowance(6), 1);
  assert.equal(typoAllowance(11), 2);
});

test("exact, alias and plural matches", () => {
  assert.equal(match(fruit(), "Bananas"), "banana");
  assert.equal(match(fruit(), "pitaya"), "dragon fruit");
  assert.equal(match(fruit(), "cherries"), "cherry");
});

test("autocorrect forgives a typo in a longer word", () => {
  assert.equal(match(fruit(), "avacado"), "avocado");
  assert.equal(match(fruit(), "pinapple"), "pineapple");
  assert.equal(match(fruit(), "strawbery"), "strawberry");
  assert.equal(match(fruit(), "pomegranite"), "pomegranate");
  assert.equal(match(weather(), "blizard"), "blizzard");
});

test("autocorrect is loose but not wild", () => {
  // Four letters: only a swapped pair.
  assert.equal(match(fruit(), "lmie"), "lime");
  assert.equal(match(fruit(), "lome"), null);
  // Short words must start with the right letter.
  assert.equal(match(fruit(), "xango"), null);
  // Too far off to guess.
  assert.equal(match(fruit(), "bnnaa"), null);
  assert.equal(match(fruit(), "car"), null);
});

test("five prompts a day, the same for everyone, no repeats within a cycle", () => {
  const day = promptsForDay(12);
  assert.equal(day.length, PROMPTS_PER_DAY);
  assert.deepEqual(day.map((p) => p.id), promptsForDay(12).map((p) => p.id));
  const seen = new Set<string>();
  for (let d = 1; d <= 10; d++) for (const p of promptsForDay(d)) {
    assert.ok(!seen.has(p.id), `${p.id} came back on day ${d}`);
    seen.add(p.id);
  }
});

test("tiers follow how many people gave the answer", () => {
  assert.equal(tierForShare(0.3), "runway");
  assert.equal(tierForShare(0.3, true), "holding");
  assert.equal(tierForShare(0.04), "cruising");
  assert.equal(tierForShare(0.015), "high");
  assert.equal(tierForShare(0.005), "stratosphere");
  assert.equal(tierForShare(0.001), "space");
});

test("stats: streaks, best and average", () => {
  const plays = [
    { day: 1, score: 200, finished: true, spaceCount: 1 },
    { day: 2, score: 300, finished: true, spaceCount: 0 },
    { day: 4, score: 100, finished: true, spaceCount: 2 },
    { day: 5, score: 400, finished: false, spaceCount: 0 },
  ];
  const s = computeStats(plays, 5);
  assert.equal(s.played, 3);
  assert.equal(s.best, 300);
  assert.equal(s.average, 200);
  assert.equal(s.bestStreak, 2);
  assert.equal(s.currentStreak, 1);
  assert.equal(s.spaceCount, 3);
});
