import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Wordliner: the daily five-letter word. Pure rules, shared by the Activity API and the tests.
 *
 * One word a day for everyone, changing at 00:00 UTC. Puzzle 1 is EPOCH_DAY. Answers come from a
 * curated list (config/minigames/wordliner-answers.txt) in a fixed shuffled order, so the order isn't
 * the file's; any word in the guess list (a SCOWL dictionary plus every answer) can be guessed.
 */

export const WORD_LENGTH = 5;
export const MAX_GUESSES = 6;
/** 1 December 2026, 00:00 UTC: puzzle 1. */
const EPOCH_DAY = Date.UTC(2026, 11, 1) / 86_400_000;

export type LetterScore = "correct" | "present" | "absent";

const here = dirname(fileURLToPath(import.meta.url));
// src/plugins/minigames/wordliner -> project root (the same depth from dist/).
const listDir = join(here, "../../../../config/minigames");

let answers: string[] | null = null;
let guesses: Set<string> | null = null;

function readList(file: string): string[] {
  return readFileSync(join(listDir, file), "utf8")
    .split(/\r?\n/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => /^[a-z]{5}$/.test(w));
}

/** The answers in play order: the curated list shuffled once with a fixed seed. */
function answerOrder(): string[] {
  if (!answers) {
    const list = readList("wordliner-answers.txt");
    // mulberry32, seeded: the same order on every boot and every server.
    let seed = 0x6d2b79f5 ^ 0x4472_6d6c;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    answers = list;
  }
  return answers;
}

export function isValidGuess(word: string): boolean {
  guesses ??= new Set([...readList("wordliner-guesses.txt"), ...answerOrder()]);
  return guesses.has(word.toLowerCase());
}

/** Today's puzzle number (or the one for `at`). */
export function puzzleNumber(at = Date.now()): number {
  return Math.floor(at / 86_400_000) - EPOCH_DAY + 1;
}

/** When the next puzzle starts (the next 00:00 UTC), in ms. */
export function nextPuzzleAt(at = Date.now()): number {
  return (Math.floor(at / 86_400_000) + 1) * 86_400_000;
}

export function answerFor(day: number): string {
  const list = answerOrder();
  return list[(((day - 1) % list.length) + list.length) % list.length];
}

/**
 * How each letter of `guess` scores against `answer`: right place, in the word elsewhere, or not
 * in it. Repeated letters only count as often as the answer has them (exact matches first).
 */
export function scoreGuess(guess: string, answer: string): LetterScore[] {
  const g = guess.toLowerCase();
  const a = answer.toLowerCase();
  const result: LetterScore[] = Array(WORD_LENGTH).fill("absent");
  const left = new Map<string, number>();
  for (let i = 0; i < WORD_LENGTH; i++) {
    if (g[i] === a[i]) result[i] = "correct";
    else left.set(a[i], (left.get(a[i]) ?? 0) + 1);
  }
  for (let i = 0; i < WORD_LENGTH; i++) {
    if (result[i] === "correct") continue;
    const n = left.get(g[i]) ?? 0;
    if (n > 0) {
      result[i] = "present";
      left.set(g[i], n - 1);
    }
  }
  return result;
}

/** The spoiler-free grid for sharing: squares only, one row per guess. */
export function shareGrid(scores: LetterScore[][]): string {
  const square: Record<LetterScore, string> = { correct: "🟪", present: "🟨", absent: "⬛" };
  return scores.map((row) => row.map((s) => square[s]).join("")).join("\n");
}

export type WordlinerStats = {
  played: number;
  won: number;
  currentStreak: number;
  bestStreak: number;
  /** Wins by number of guesses: index 0 = solved in one. */
  distribution: number[];
};

/**
 * Stats from a member's finished plays. A streak is consecutive puzzles solved; today's unfinished
 * puzzle doesn't break the current one (it's still going) until the day is over.
 */
export function computeStats(plays: { day: number; solved: boolean; guessCount: number; finished: boolean }[], today: number): WordlinerStats {
  const finished = plays.filter((p) => p.finished).sort((a, b) => a.day - b.day);
  const distribution = Array(MAX_GUESSES).fill(0);
  let best = 0;
  let run = 0;
  let prev: number | null = null;
  for (const p of finished) {
    if (p.solved) {
      distribution[Math.min(MAX_GUESSES, Math.max(1, p.guessCount)) - 1]++;
      run = prev !== null && p.day === prev + 1 && run > 0 ? run + 1 : 1;
    } else {
      run = 0;
    }
    best = Math.max(best, run);
    prev = p.day;
  }
  const last = finished.at(-1);
  // The run only still counts if the last finished puzzle was today's or yesterday's and solved.
  const current = last && last.solved && last.day >= today - 1 ? run : 0;
  return {
    played: finished.length,
    won: finished.filter((p) => p.solved).length,
    currentStreak: current,
    bestStreak: best,
    distribution,
  };
}
