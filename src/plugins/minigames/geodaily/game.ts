import { allCountries, countryByCode, directionTo, distanceKm, flagImage, normaliseName, type Compass, type Country } from "./countries.js";

/*
 * Geodaily: name the country from a clue. Five prompts a day, the same for everyone in every server,
 * new at 00:00 UTC; each gets three guesses and a 30-second clock kept on the server. A wrong guess
 * says how far away and which way the answer is. Endless mode (./infinite.ts) uses the same rounds.
 *
 * Scoring: 80, 50 or 25 points for a right answer on the first, second or third guess, plus up to
 * 20 for speed. A perfect day is 500.
 */

export const PROMPTS_PER_DAY = 5;
export const ROUND_SECONDS = 30;
export const ROUND_GRACE_MS = 2500;
export const MAX_GUESSES = 3;
export const GUESS_POINTS = [80, 50, 25] as const;
export const SPEED_POINTS = 20;
export const MAX_SCORE = PROMPTS_PER_DAY * (GUESS_POINTS[0] + SPEED_POINTS);

/** Geodaily 1 is 5 December 2026. */
const EPOCH_DAY = Date.UTC(2026, 11, 5) / 86_400_000;
const DAY_MS = 86_400_000;

export type ClueKind = "outline" | "flag" | "capital" | "dialling" | "neighbours" | "native";

export const CLUE_LABELS: Record<ClueKind, string> = {
  outline: "Outline",
  flag: "Flag",
  capital: "Capital",
  dialling: "Dialling code",
  neighbours: "Neighbours",
  native: "Own name",
};

export function geoNumber(at = Date.now()): number {
  return Math.floor(at / DAY_MS - EPOCH_DAY) + 1;
}

export function nextGeoAt(at = Date.now()): number {
  return (Math.floor(at / DAY_MS) + 1) * DAY_MS;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

let neighbourSets: Map<string, number> | null = null;

/** The clues a country can be asked with. Each one must point at that country alone. */
export function cluesFor(country: Country): ClueKind[] {
  if (!neighbourSets) {
    neighbourSets = new Map();
    for (const c of allCountries()) if (c.neighbours.length) neighbourSets.set(c.neighbours.join(","), (neighbourSets.get(c.neighbours.join(",")) ?? 0) + 1);
  }
  const out: ClueKind[] = ["flag"];
  if (country.outline && country.areaKm2 >= 1500) out.push("outline");
  // "Mexico City" or "Djibouti" would give it away.
  if (country.capital && !normaliseName(country.capital).includes(normaliseName(country.name))) out.push("capital");
  if (country.dialling !== null) out.push("dialling");
  if (country.neighbours.length && neighbourSets.get(country.neighbours.join(",")) === 1) out.push("neighbours");
  if (country.native) out.push("native");
  return out;
}

export type GeoPick = { code: string; kind: ClueKind };

/**
 * Today's five. Countries are dealt from a fixed shuffled order, five a day, so none comes back
 * until every other one has had a turn. Each day has an outline and a flag, plus three other clues.
 */
export function promptsForDay(day: number): GeoPick[] {
  const codes = allCountries()
    .map((c) => c.code)
    .sort();
  const daysPerCycle = Math.floor(codes.length / PROMPTS_PER_DAY);
  const index = Math.max(0, day - 1);
  const cycle = Math.floor(index / daysPerCycle);
  const order = shuffled(codes, mulberry32(0x9e0 ^ (cycle * 2654435761)));
  const todays = order.slice((index % daysPerCycle) * PROMPTS_PER_DAY, (index % daysPerCycle) * PROMPTS_PER_DAY + PROMPTS_PER_DAY);
  const rand = mulberry32(0x5eed ^ (day * 40503));
  const wanted: ClueKind[] = ["outline", "flag", ...shuffled<ClueKind>(["capital", "dialling", "neighbours", "outline", "flag", "native"], rand).slice(0, 3)];
  const picks: GeoPick[] = [];
  const pending = todays.map((code) => countryByCode(code)!);
  // Give each wanted clue to a country that has it, so every clue fits its country.
  for (const kind of wanted) {
    const i = pending.findIndex((c) => cluesFor(c).includes(kind));
    const country = i >= 0 ? pending.splice(i, 1)[0] : pending.shift()!;
    const clues = cluesFor(country);
    picks.push({ code: country.code, kind: clues.includes(kind) ? kind : clues[Math.floor(rand() * clues.length)] });
  }
  return shuffled(picks, rand);
}

/** A random prompt for endless mode, never a country already used in the run. */
export function randomPick(exclude: Set<string>, rand: () => number = Math.random): GeoPick | null {
  const pool = allCountries().filter((c) => !exclude.has(c.code));
  if (!pool.length) return null;
  const country = pool[Math.floor(rand() * pool.length)];
  // Outlines and flags come up most; native names least.
  const weights: Record<ClueKind, number> = { outline: 3, flag: 3, capital: 2, neighbours: 2, dialling: 1, native: 1 };
  const clues = cluesFor(country);
  let roll = rand() * clues.reduce((n, k) => n + weights[k], 0);
  for (const kind of clues) {
    roll -= weights[kind];
    if (roll <= 0) return { code: country.code, kind };
  }
  return { code: country.code, kind: clues[0] };
}

/** What the page shows for a prompt. Never the country's name or code. */
export type Clue = { kind: ClueKind; label: string; question: string; text?: string; items?: string[]; outline?: string; image?: string };

export function clueFor(pick: GeoPick): Clue {
  const c = countryByCode(pick.code)!;
  const label = CLUE_LABELS[pick.kind];
  switch (pick.kind) {
    case "outline":
      return { kind: "outline", label, question: "Which country has this outline?", outline: c.outline ?? "" };
    case "flag":
      return { kind: "flag", label, question: "Whose flag is this?", image: flagImage(c.code) ?? "" };
    case "capital":
      return { kind: "capital", label, question: "Which country has this capital?", text: c.capital ?? "" };
    case "dialling":
      return { kind: "dialling", label, question: "Which country has this dialling code?", text: `+${c.dialling}` };
    case "neighbours":
      return {
        kind: "neighbours",
        label,
        question: c.neighbours.length === 1 ? "Which country's only land border is with this one?" : "Which country borders exactly these?",
        items: c.neighbours.map((n) => countryByCode(n)?.name ?? n),
      };
    case "native":
      return { kind: "native", label, question: "Which country calls itself this?", text: c.native ?? "" };
  }
}

/** One prompt being played: stored as is for the daily set, kept in memory for endless runs. */
export type GeoRound = {
  code: string;
  kind: ClueKind;
  openedAt: number;
  /** Country codes guessed, in order. */
  guesses: string[];
  solved: boolean;
  points: number;
  /** Set when the round ends (solved, out of guesses or out of time). */
  closedAt: number | null;
};

export type GuessHint = { code: string; name: string; km: number; direction: Compass | null; borders: boolean; correct: boolean };

export type PublicRound = {
  clue: Clue;
  guesses: GuessHint[];
  solved: boolean;
  points: number;
  /**
   * The answer, once the round is over. Its flag is fetched by code (GET /api/geodaily/flag/:code),
   * so a finished day doesn't resend every flag.
   */
  answer: { code: string; name: string } | null;
};

export const deadlineOf = (r: GeoRound) => r.openedAt + ROUND_SECONDS * 1000;

export function isRoundOpen(r: GeoRound | undefined, now: number): boolean {
  return !!r && r.closedAt === null && now <= deadlineOf(r) + ROUND_GRACE_MS;
}

/** Closes a round whose time ran out. Returns whether it changed. */
export function expireRound(r: GeoRound | undefined, now: number): boolean {
  if (r && r.closedAt === null && now > deadlineOf(r) + ROUND_GRACE_MS) {
    r.closedAt = deadlineOf(r);
    return true;
  }
  return false;
}

export function hintFor(guessCode: string, answerCode: string): GuessHint {
  const guess = countryByCode(guessCode)!;
  const answer = countryByCode(answerCode)!;
  const correct = guessCode === answerCode;
  return {
    code: guess.code,
    name: guess.name,
    km: correct ? 0 : distanceKm(guess, answer),
    direction: correct ? null : directionTo(guess, answer),
    borders: !correct && answer.neighbours.includes(guess.code),
    correct,
  };
}

export function publicRound(r: GeoRound, now: number): PublicRound {
  const over = !isRoundOpen(r, now);
  const answer = countryByCode(r.code)!;
  const clue = clueFor(r);
  // Once it's over, the page shows the flag from its own address instead.
  if (over) delete clue.image;
  return {
    clue,
    guesses: r.guesses.map((g) => hintFor(g, r.code)),
    solved: r.solved,
    points: r.points,
    answer: over ? { code: answer.code, name: answer.name } : null,
  };
}

export function pointsFor(guessIndex: number, msLeft: number): number {
  const base = GUESS_POINTS[guessIndex] ?? 0;
  const speed = Math.round(SPEED_POINTS * Math.max(0, Math.min(1, msLeft / (ROUND_SECONDS * 1000))));
  return base + speed;
}

/**
 * Applies a guess to an open round. Returns the hint, or why it wasn't counted (an unknown name or
 * a repeat costs nothing).
 */
export function applyGuess(r: GeoRound, guess: Country | null, now: number): { ok: true; hint: GuessHint } | { ok: false; error: string; retry: boolean } {
  if (!isRoundOpen(r, now)) return { ok: false, error: "Time's up on that one.", retry: false };
  if (!guess) return { ok: false, error: "That isn't a country Geodaily knows. Pick one from the list.", retry: true };
  if (r.guesses.includes(guess.code)) return { ok: false, error: `You've already guessed ${guess.name}.`, retry: true };
  r.guesses.push(guess.code);
  const hint = hintFor(guess.code, r.code);
  if (hint.correct) {
    r.solved = true;
    r.points = pointsFor(r.guesses.length - 1, deadlineOf(r) - now);
    r.closedAt = now;
  } else if (r.guesses.length >= MAX_GUESSES) {
    r.closedAt = now;
  }
  return { ok: true, hint };
}

/** The share-card squares: green first guess, yellow second, orange third, red missed. */
export function geoSquares(rounds: { solved: boolean; guesses: number }[]): string {
  return rounds.map((r) => (!r.solved ? "🟥" : r.guesses <= 1 ? "🟩" : r.guesses === 2 ? "🟨" : "🟧")).join("");
}

export type GeoStats = { played: number; best: number; average: number; currentStreak: number; bestStreak: number; perfect: number; firstTry: number };

export function computeStats(plays: { day: number; score: number; finished: boolean; solvedAll: boolean; firstTry: number }[], today: number): GeoStats {
  const finished = plays.filter((p) => p.finished).sort((a, b) => a.day - b.day);
  let best = 0;
  let total = 0;
  let run = 0;
  let bestRun = 0;
  let prev: number | null = null;
  let perfect = 0;
  let firstTry = 0;
  for (const p of finished) {
    best = Math.max(best, p.score);
    total += p.score;
    if (p.solvedAll) perfect++;
    firstTry += p.firstTry;
    run = prev !== null && p.day === prev + 1 ? run + 1 : 1;
    bestRun = Math.max(bestRun, run);
    prev = p.day;
  }
  const last = finished.at(-1);
  return {
    played: finished.length,
    best,
    average: finished.length ? Math.round(total / finished.length) : 0,
    currentStreak: last && last.day >= today - 1 ? run : 0,
    bestStreak: bestRun,
    perfect,
    firstTry,
  };
}
