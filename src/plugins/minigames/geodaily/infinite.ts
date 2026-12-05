import { resolveCountry } from "./countries.js";
import { applyGuess, deadlineOf, expireRound, isRoundOpen, publicRound, randomPick, type GeoRound, type GuessHint, type PublicRound } from "./game.js";
import { RunStore, getBest, recordRun } from "../runs.js";

/*
 * Geodaily endless: random countries and clues, one after another, never the same country twice in
 * a run. Same rounds as the daily set (three guesses, 30 seconds). Missing a country costs one of
 * three lives; the score is how many countries you named before the last one went.
 */

export const LIVES = 3;

type Run = { guildId: string; rounds: GeoRound[]; lives: number; solved: number; over: boolean; recorded: { best: number; isBest: boolean } | null };

export type GeoInfiniteState = {
  lives: number;
  maxLives: number;
  solved: number;
  played: number;
  current: (PublicRound & { deadline: number }) | null;
  last: PublicRound | null;
  over: boolean;
  best: number;
  isBest: boolean;
  started: boolean;
  now: number;
};

const runs = new RunStore<Run>();

/** Closes a timed-out round and takes its life. */
function settleExpired(run: Run, now: number): void {
  const last = run.rounds.at(-1);
  if (expireRound(last, now)) loseIfMissed(run, last!);
}

function loseIfMissed(run: Run, round: GeoRound): void {
  if (round.solved) run.solved++;
  else run.lives = Math.max(0, run.lives - 1);
  if (run.lives <= 0) run.over = true;
}

async function toState(userId: string, run: Run | null, now: number): Promise<GeoInfiniteState> {
  const stored = await getBest(userId, "geodaily-infinite");
  if (run?.over && !run.recorded) {
    run.recorded = { best: Math.max(stored.best, run.solved), isBest: run.solved > stored.best };
    const saved = await recordRun(userId, "geodaily-infinite", run.guildId, run.solved).catch(() => null);
    if (saved) run.recorded = { best: saved.best, isBest: saved.isBest };
  }
  const last = run?.rounds.at(-1);
  const open = run && isRoundOpen(last, now) ? last! : null;
  const closed = run ? run.rounds.filter((r) => r !== open) : [];
  return {
    lives: run?.lives ?? LIVES,
    maxLives: LIVES,
    solved: run?.solved ?? 0,
    played: closed.length,
    current: open ? { ...publicRound(open, now), deadline: deadlineOf(open) } : null,
    last: closed.length ? publicRound(closed.at(-1)!, now) : null,
    over: !!run?.over,
    best: Math.max(stored.best, run?.recorded?.best ?? 0),
    isBest: !!run?.recorded?.isBest,
    started: !!run,
    now,
  };
}

export async function getGeoInfinite(userId: string, now = Date.now()): Promise<GeoInfiniteState> {
  const run = runs.get(userId);
  if (run) settleExpired(run, now);
  return toState(userId, run, now);
}

/** Opens the next country, starting a run if needed. `fresh` ends a run in progress and starts again. */
export async function openGeoInfinite(userId: string, guildId: string, fresh: boolean, now = Date.now()): Promise<GeoInfiniteState> {
  let run = runs.get(userId);
  if (run && !run.over && fresh && run.rounds.length) {
    settleExpired(run, now);
    run.over = true;
    await toState(userId, run, now);
  }
  if (!run || run.over || fresh) {
    run = { guildId, rounds: [], lives: LIVES, solved: 0, over: false, recorded: null };
    runs.set(userId, run);
  }
  settleExpired(run, now);
  if (!run.over && !isRoundOpen(run.rounds.at(-1), now)) {
    const pick = randomPick(new Set(run.rounds.map((r) => r.code)));
    if (pick) run.rounds.push({ ...pick, openedAt: now, guesses: [], solved: false, points: 0, closedAt: null });
    else run.over = true;
  }
  runs.set(userId, run);
  return toState(userId, run, now);
}

export async function guessGeoInfinite(
  userId: string,
  raw: string,
  now = Date.now(),
): Promise<{ ok: true; state: GeoInfiniteState; hint: GuessHint } | { ok: false; error: string; retry: boolean }> {
  const run = runs.get(userId);
  const open = run?.rounds.at(-1);
  if (!run || run.over || !open || open.closedAt !== null) return { ok: false, error: "Open a country first.", retry: false };
  if (expireRound(open, now)) {
    loseIfMissed(run, open);
    return { ok: false, error: "Time's up on that one.", retry: false };
  }
  const result = applyGuess(open, resolveCountry(raw), now);
  if (!result.ok) return result;
  if (open.closedAt !== null) loseIfMissed(run, open);
  runs.set(userId, run);
  return { ok: true, state: await toState(userId, run, now), hint: result.hint };
}
