import { test } from "node:test";
import assert from "node:assert/strict";
import { answerFor, computeStats, isValidGuess, nextPuzzleAt, puzzleNumber, scoreGuess, shareGrid } from "./game.js";

test("scoreGuess marks exact, present and absent letters", () => {
  assert.deepEqual(scoreGuess("slate", "crane"), ["absent", "absent", "correct", "absent", "correct"]);
  assert.deepEqual(scoreGuess("crane", "crane"), ["correct", "correct", "correct", "correct", "correct"]);
  assert.deepEqual(scoreGuess("nacre", "crane"), ["present", "present", "present", "present", "correct"]);
});

test("scoreGuess only credits a repeated letter as often as the answer has it", () => {
  // One E in the answer: the exact match wins, the other E is absent.
  assert.deepEqual(scoreGuess("geese", "crane"), ["absent", "absent", "absent", "absent", "correct"]);
  // Two Os in the guess, one in the answer, neither in place: only the first is present.
  assert.deepEqual(scoreGuess("robot", "cloud"), ["absent", "present", "absent", "absent", "absent"]);
  // Answer has two Ls; guess has one in place and one elsewhere.
  assert.deepEqual(scoreGuess("llama", "hello"), ["present", "present", "absent", "absent", "absent"]);
});

test("answers are deterministic, valid and change day to day", () => {
  assert.equal(answerFor(1), answerFor(1));
  const week = Array.from({ length: 7 }, (_, i) => answerFor(i + 1));
  assert.ok(new Set(week).size > 1);
  for (const w of week) {
    assert.equal(w.length, 5);
    assert.ok(isValidGuess(w), `${w} should be a valid guess`);
  }
});

test("isValidGuess rejects non-words and wrong lengths", () => {
  assert.equal(isValidGuess("crane"), true);
  assert.equal(isValidGuess("CRANE"), true);
  assert.equal(isValidGuess("zzzzz"), false);
  assert.equal(isValidGuess("cran"), false);
  assert.equal(isValidGuess("cranes"), false);
  assert.equal(isValidGuess("cr4ne"), false);
});

test("puzzle numbers advance at midnight UTC", () => {
  const day = puzzleNumber(Date.UTC(2027, 0, 10, 23, 59));
  assert.equal(puzzleNumber(Date.UTC(2027, 0, 11, 0, 0)), day + 1);
  assert.equal(nextPuzzleAt(Date.UTC(2027, 0, 10, 12)), Date.UTC(2027, 0, 11));
});

test("shareGrid draws squares without letters", () => {
  const grid = shareGrid([["absent", "present", "correct", "absent", "absent"]]);
  assert.equal(grid, "⬛🟨🟪⬛⬛");
});

test("computeStats counts streaks and the guess distribution", () => {
  const plays = [
    { day: 1, solved: true, guessCount: 3, finished: true },
    { day: 2, solved: true, guessCount: 4, finished: true },
    { day: 3, solved: false, guessCount: 6, finished: true },
    { day: 4, solved: true, guessCount: 2, finished: true },
    { day: 5, solved: true, guessCount: 3, finished: true },
    { day: 6, solved: true, guessCount: 5, finished: true },
    { day: 7, solved: false, guessCount: 2, finished: false },
  ];
  const stats = computeStats(plays, 7);
  assert.equal(stats.played, 6);
  assert.equal(stats.won, 5);
  assert.equal(stats.currentStreak, 3);
  assert.equal(stats.bestStreak, 3);
  assert.deepEqual(stats.distribution, [0, 1, 2, 1, 1, 0]);
});

test("computeStats breaks the streak after a missed day", () => {
  const plays = [
    { day: 1, solved: true, guessCount: 3, finished: true },
    { day: 2, solved: true, guessCount: 3, finished: true },
    { day: 4, solved: true, guessCount: 3, finished: true },
  ];
  assert.equal(computeStats(plays, 4).currentStreak, 1);
  assert.equal(computeStats(plays, 4).bestStreak, 2);
  // Not played yesterday or today: no current streak.
  assert.equal(computeStats(plays, 6).currentStreak, 0);
});
