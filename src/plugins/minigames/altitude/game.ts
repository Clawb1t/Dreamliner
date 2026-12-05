import { allPrompts, type AltitudePrompt, type Tier } from "./data.js";

/*
 * Altitude solo: a daily climb of five prompts, the same for everyone in every server, changing at
 * 00:00 UTC. Each prompt gives you a short window to name one answer; the rarer it is, the higher
 * you climb. Every point is 84 ft, so a perfect climb (5 x 100) reaches 42,000 ft, just under a
 * Dreamliner's ceiling. Party mode (./party.ts) uses the same prompts and judging.
 */

export const PROMPTS_PER_DAY = 5;
export const ROUND_SECONDS = 20;
/** Extra time allowed for the answer to arrive (network and Discord's proxy). */
export const ROUND_GRACE_MS = 2500;
export const FEET_PER_POINT = 84;
export const MAX_SCORE = PROMPTS_PER_DAY * 100;
export const CEILING_FEET = MAX_SCORE * FEET_PER_POINT;

const EPOCH_DAY = Date.UTC(2026, 11, 1) / 86_400_000;
const DAY_MS = 86_400_000;

export const TIERS: Record<Tier, { points: number; name: string; line: string }> = {
  runway: { points: 10, name: "Runway", line: "Everyone's first thought. Still on the ground." },
  holding: { points: 15, name: "Holding pattern", line: "Felt clever. Half the server had the same idea." },
  cruising: { points: 30, name: "Cruising", line: "Solid. Climbing with the crowd." },
  high: { points: 60, name: "High altitude", line: "Not many people went there." },
  stratosphere: { points: 85, name: "Stratosphere", line: "A rare pick. The air's thin up here." },
  space: { points: 100, name: "Edge of space", line: "Almost nobody thought of that." },
};

export const TIER_ORDER: Tier[] = ["runway", "holding", "cruising", "high", "stratosphere", "space"];

/** Answers a prompt needs before real shares replace the authored tiers. */
export const CROWD_MIN_ANSWERS = 60;

/**
 * The tier for an answer given by `share` of everyone who answered (0-1). A known "clever" pick
 * (authored holding) stays a holding pattern while it's still common.
 */
export function tierForShare(share: number, authoredTrap = false): Tier {
  if (share >= 0.15) return authoredTrap ? "holding" : "runway";
  if (share >= 0.06) return authoredTrap ? "holding" : "cruising";
  if (share >= 0.025) return "cruising";
  if (share >= 0.01) return "high";
  if (share >= 0.003) return "stratosphere";
  return "space";
}

/** The tier for an AI estimate of how many in 100 people would give the answer. */
export function tierForEstimate(percent: number): Tier {
  return tierForShare(Math.max(0, Math.min(100, percent)) / 100);
}

export function climbNumber(at = Date.now()): number {
  return Math.floor(at / DAY_MS - EPOCH_DAY) + 1;
}

export function nextClimbAt(at = Date.now()): number {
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

function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  const rand = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Today's five prompts. The whole list is dealt out in a fixed shuffled order, five a day, so no
 * prompt comes back until every other one has had its turn; each pass through uses a new shuffle.
 */
export function promptsForDay(day: number, pool: AltitudePrompt[] = allPrompts()): AltitudePrompt[] {
  if (pool.length <= PROMPTS_PER_DAY) return pool.slice(0, PROMPTS_PER_DAY);
  const daysPerCycle = Math.floor(pool.length / PROMPTS_PER_DAY);
  const index = Math.max(0, day - 1);
  const cycle = Math.floor(index / daysPerCycle);
  const offset = (index % daysPerCycle) * PROMPTS_PER_DAY;
  const order = shuffled(
    [...pool].sort((a, b) => a.id.localeCompare(b.id)),
    0xa17 ^ (cycle * 2654435761),
  );
  return order.slice(offset, offset + PROMPTS_PER_DAY);
}

/** Prompts for a party round: random, leaving out today's solo prompts so a party can't spoil them. */
export function randomPrompts(count: number, excludeIds: Set<string>, rand: () => number = Math.random): AltitudePrompt[] {
  const pool = allPrompts().filter((p) => !excludeIds.has(p.id));
  const out: AltitudePrompt[] = [];
  const copy = [...pool];
  while (out.length < count && copy.length) out.push(copy.splice(Math.floor(rand() * copy.length), 1)[0]);
  return out;
}

export function feetFor(score: number): number {
  return Math.max(0, Math.round(score)) * FEET_PER_POINT;
}

/** A landmark for an altitude, shown as you climb past it. */
export const LANDMARKS: { feet: number; label: string }[] = [
  { feet: 1_000, label: "Gear up" },
  { feet: 2_717, label: "Taller than the tallest building" },
  { feet: 10_000, label: "Seatbelt sign usually goes off" },
  { feet: 18_000, label: "Altimeters set to standard pressure" },
  { feet: 29_032, label: "Higher than Everest" },
  { feet: 35_000, label: "Typical cruising altitude" },
  { feet: 40_000, label: "Most airliners stop climbing here" },
  { feet: 42_000, label: "The ceiling. A perfect climb." },
];

/** The share-card squares for a climb: one per prompt, coloured by tier. */
export function climbSquares(tiers: (Tier | null)[]): string {
  const square: Record<Tier, string> = { runway: "⬜", holding: "🟫", cruising: "🟦", high: "🟩", stratosphere: "🟪", space: "🟨" };
  return tiers.map((t) => (t ? square[t] : "⬛")).join("");
}

export type AltitudeStats = { played: number; best: number; average: number; currentStreak: number; bestStreak: number; spaceCount: number };

export function computeStats(plays: { day: number; score: number; finished: boolean; spaceCount: number }[], today: number): AltitudeStats {
  const finished = plays.filter((p) => p.finished).sort((a, b) => a.day - b.day);
  let best = 0;
  let total = 0;
  let run = 0;
  let bestRun = 0;
  let prev: number | null = null;
  let spaceCount = 0;
  for (const p of finished) {
    best = Math.max(best, p.score);
    total += p.score;
    spaceCount += p.spaceCount;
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
    spaceCount,
  };
}
