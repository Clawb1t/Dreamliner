import { promptById, type AltitudePrompt, type Tier } from "./data.js";
import { ROUND_GRACE_MS, ROUND_SECONDS, TIERS, climbNumber, feetFor, promptsForDay, randomPrompts } from "./game.js";
import { judgeAnswer, recordAnswer, rejectionText, type Verdict } from "./judge.js";
import { RunStore, getBest, recordRun } from "../runs.js";

/*
 * Altitude infinite: an endless climb on fuel. Every prompt burns fuel, a little more each time, and
 * every accepted answer refuels by its tier, so common answers slowly run the tank dry while rare
 * ones keep you flying. Running out of time burns the fuel and earns nothing. The run ends when the
 * tank is empty; its height is the score. Prompts are random, never today's solo prompts, and never
 * repeat within a run. Same 20-second clock (kept on the server) and judging as solo.
 */

export const START_FUEL = 100;
export const MAX_FUEL = 150;
/** Fuel back for an answer of each tier. */
export const REFUEL: Record<Tier, number> = { runway: 5, holding: 10, cruising: 25, high: 40, stratosphere: 55, space: 70 };

/** What the prompt at `index` (0 first) burns: 25, rising 2 a prompt, topping out at 45. */
export function fuelCost(index: number): number {
  return Math.min(45, 25 + index * 2);
}

type InfRound = { promptId: string; openedAt: number; cost: number; answer: string | null; tier: Tier | null; points: number; refuel: number };

type Run = {
  guildId: string;
  rounds: InfRound[];
  fuel: number;
  score: number;
  over: boolean;
  overReason: "fuel" | "prompts" | null;
  recorded: { best: number; isBest: boolean } | null;
  busy: boolean;
};

export type InfinitePublicRound = { prompt: string; answer: string | null; tier: Tier | null; tierName: string | null; tierLine: string | null; points: number; cost: number; refuel: number };

export type InfiniteState = {
  fuel: number;
  maxFuel: number;
  score: number;
  feet: number;
  flown: number;
  nextCost: number;
  current: { prompt: string; deadline: number; cost: number } | null;
  last: InfinitePublicRound | null;
  recent: InfinitePublicRound[];
  over: boolean;
  overReason: Run["overReason"];
  /** The member's best run, in feet. */
  best: number;
  isBest: boolean;
  now: number;
};

const runs = new RunStore<Run>();

const deadlineOf = (r: InfRound) => r.openedAt + ROUND_SECONDS * 1000;
const isOpen = (r: InfRound | undefined, now: number) => !!r && r.answer === null && now <= deadlineOf(r) + ROUND_GRACE_MS;

function publicRound(r: InfRound): InfinitePublicRound {
  return {
    prompt: promptById(r.promptId)?.text ?? "",
    answer: r.answer || null,
    tier: r.tier,
    tierName: r.tier ? TIERS[r.tier].name : null,
    tierLine: r.tier ? TIERS[r.tier].line : null,
    points: r.points,
    cost: r.cost,
    refuel: r.refuel,
  };
}

/** Settles a closed prompt's fuel, and ends the run if the tank is empty. */
function settle(run: Run, round: InfRound): void {
  run.fuel = Math.max(0, Math.min(MAX_FUEL, run.fuel - round.cost + round.refuel));
  run.score += round.points;
  if (run.fuel <= 0) {
    run.over = true;
    run.overReason = "fuel";
  }
}

/** Closes an open prompt whose time ran out. Returns whether anything changed. */
function expireOpen(run: Run, now: number): boolean {
  const last = run.rounds.at(-1);
  if (last && last.answer === null && now > deadlineOf(last) + ROUND_GRACE_MS) {
    last.answer = "";
    settle(run, last);
    return true;
  }
  return false;
}

async function finish(userId: string, run: Run, bestBefore: number): Promise<number> {
  if (!run.over || run.recorded) return run.recorded?.best ?? bestBefore;
  // Recorded once, even if two requests race here. Bests are stored in feet.
  const height = feetFor(run.score);
  run.recorded = { best: Math.max(bestBefore, height), isBest: height > bestBefore };
  const saved = await recordRun(userId, "altitude-infinite", run.guildId, height).catch(() => null);
  if (saved) run.recorded = { best: saved.best, isBest: saved.isBest };
  return run.recorded.best;
}

async function toState(userId: string, run: Run | null, now: number): Promise<InfiniteState> {
  const stored = await getBest(userId, "altitude-infinite");
  if (run?.over) await finish(userId, run, stored.best);
  const last = run?.rounds.at(-1);
  const open = run && isOpen(last, now) ? last! : null;
  const closed = run ? run.rounds.filter((r) => r !== open) : [];
  return {
    fuel: run?.fuel ?? START_FUEL,
    maxFuel: MAX_FUEL,
    score: run?.score ?? 0,
    feet: feetFor(run?.score ?? 0),
    flown: closed.length,
    nextCost: fuelCost(run?.rounds.length ?? 0),
    current: open ? { prompt: promptById(open.promptId)?.text ?? "", deadline: deadlineOf(open), cost: open.cost } : null,
    last: closed.length ? publicRound(closed.at(-1)!) : null,
    recent: closed.slice(-8).reverse().map(publicRound),
    over: !!run?.over,
    overReason: run?.overReason ?? null,
    best: Math.max(stored.best, run?.recorded?.best ?? 0),
    isBest: !!run?.recorded?.isBest,
    now,
  };
}

/** The member's run (or a fresh tank if they haven't started one). */
export async function getInfinite(userId: string, now = Date.now()): Promise<InfiniteState & { started: boolean }> {
  const run = runs.get(userId);
  if (run) expireOpen(run, now);
  return { ...(await toState(userId, run, now)), started: !!run };
}

function pickPrompt(run: Run, now: number): AltitudePrompt | null {
  const exclude = new Set([...run.rounds.map((r) => r.promptId), ...promptsForDay(climbNumber(now)).map((p) => p.id)]);
  return randomPrompts(1, exclude)[0] ?? null;
}

/**
 * Opens the next prompt, starting a run if needed. `fresh` abandons a run in progress (it still
 * counts if it beat the member's best) and starts again on a full tank.
 */
export async function openInfinite(userId: string, guildId: string, fresh: boolean, now = Date.now()): Promise<{ ok: true; state: InfiniteState } | { ok: false; error: string }> {
  let run = runs.get(userId);
  if (run?.busy) return { ok: false, error: "Still checking your last answer." };
  if (run && !run.over && fresh && run.rounds.length) {
    expireOpen(run, now);
    run.over = true;
    run.overReason = run.overReason ?? "fuel";
    await finish(userId, run, (await getBest(userId, "altitude-infinite")).best);
  }
  if (!run || run.over || fresh) {
    run = { guildId, rounds: [], fuel: START_FUEL, score: 0, over: false, overReason: null, recorded: null, busy: false };
    runs.set(userId, run);
  }
  expireOpen(run, now);
  if (run.over) return { ok: true, state: await toState(userId, run, now) };
  if (isOpen(run.rounds.at(-1), now)) return { ok: true, state: await toState(userId, run, now) };
  const prompt = pickPrompt(run, now);
  if (!prompt) {
    run.over = true;
    run.overReason = "prompts";
    return { ok: true, state: await toState(userId, run, now) };
  }
  run.rounds.push({ promptId: prompt.id, openedAt: now, cost: fuelCost(run.rounds.length), answer: null, tier: null, points: 0, refuel: 0 });
  runs.set(userId, run);
  return { ok: true, state: await toState(userId, run, now) };
}

/** Answers the open prompt. A rejected answer can be swapped while the clock runs. */
export async function answerInfinite(
  userId: string,
  raw: string,
  judge: (prompt: AltitudePrompt, text: string) => Promise<Verdict> = judgeAnswer,
  now = Date.now(),
): Promise<{ ok: true; state: InfiniteState; round: InfinitePublicRound } | { ok: false; error: string; retry: boolean }> {
  const run = runs.get(userId);
  const open = run?.rounds.at(-1);
  if (!run || run.over || !open || open.answer !== null) return { ok: false, error: "Open a prompt first.", retry: false };
  if (run.busy) return { ok: false, error: "Still checking your last answer.", retry: false };
  if (now > deadlineOf(open) + ROUND_GRACE_MS) {
    expireOpen(run, now);
    return { ok: false, error: "Time's up on that one.", retry: false };
  }
  const prompt = promptById(open.promptId);
  if (!prompt) return { ok: false, error: "That prompt isn't available any more.", retry: false };
  run.busy = true;
  let verdict: Verdict;
  try {
    verdict = await judge(prompt, raw);
  } finally {
    run.busy = false;
  }
  if (!verdict.ok) return { ok: false, error: rejectionText(verdict.reason, raw), retry: true };
  if (open.answer !== null) return { ok: false, error: "That prompt's already closed.", retry: false };
  open.answer = verdict.display;
  open.tier = verdict.tier;
  open.points = TIERS[verdict.tier].points;
  open.refuel = REFUEL[verdict.tier];
  settle(run, open);
  runs.set(userId, run);
  await recordAnswer(prompt.id, verdict.key).catch(() => undefined);
  const state = await toState(userId, run, now);
  return { ok: true, state, round: publicRound(open) };
}
