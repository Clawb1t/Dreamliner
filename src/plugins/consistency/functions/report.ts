/** The bigger picture from judged decisions: the score, the trend, each offence, each moderator, and what's worth a look. */
import type { ConsistencyConfig } from "../../../config/schemas/consistency.js";
import { HISTORY_BUCKETS, MIN_SIMILAR, TOLERANCE, collectUsual, gapFrom, isMixed, normaliseReason, severityOf, standingOf, usualFor, type Judged, type Outcome, type Usual } from "./engine.js";

const DAY = 86_400_000;
const PERIODS = 6;
const PERIOD_DAYS = 30;
/** Decisions a moderator needs before it says which way they lean. */
const LEAN_MIN = 5;
const LEAN_STEP = 0.8;

export type Tally = { decisions: number; compared: number; inLine: number; harsher: number; lighter: number; split: number };
export type OffenceReport = Tally & {
  id: string;
  name: string;
  /** What it usually leads to with no, one, two and three or more earlier cases. Null: not enough of them. */
  steps: Array<{ usual: Outcome; similar: number } | null>;
  /** The middle half of outcomes for all of them. */
  range: { low: Outcome; high: Outcome } | null;
  /** So varied that there's no usual to speak of. */
  mixed: { low: Outcome; high: Outcome } | null;
  moderators: number;
  /** What it used to lead to, when that has moved. */
  before: Outcome | null;
};
export type Lean = "firmer" | "softer" | "level" | "unknown";
export type ModeratorReport = Tally & {
  modId: string;
  lean: Lean;
  /** Average steps firmer (+) or softer (-) than colleagues, pulled towards 0 when there's little to go on. */
  leanBy: number;
  /** Decisions with a colleague's to compare against. */
  against: number;
  noReason: number;
  overturned: number;
  justified: number;
  unfair: number;
};
export type Period = { from: number; to: number; compared: number; inLine: number };
export type Pair = { offence: string; lighter: Judged; harsher: Judged };
export type RepeatPair = { modId: string; userId: string; decisions: number; share: number };
export type Unclear = { reason: string; count: number; caseIds: number[] };
export type Insight =
  | { kind: "mixed"; offence: string; low: Outcome; high: Outcome; decisions: number }
  | { kind: "shifted"; offence: string; before: Outcome; now: Outcome }
  | { kind: "backwards"; offence: string; first: Outcome; repeat: Outcome }
  | { kind: "leans"; modId: string; lean: "firmer" | "softer"; against: number }
  | { kind: "unclear"; count: number; share: number }
  | { kind: "overturned"; offence: string; overturned: number; decisions: number };

export type Report = {
  score: number | null;
  total: Tally & { justified: number; unfair: number; toReview: number; noReason: number; unclear: number };
  periods: Period[];
  offences: OffenceReport[];
  moderators: ModeratorReport[];
  pairs: Pair[];
  repeats: RepeatPair[];
  unclear: Unclear[];
  insights: Insight[];
};

export const percent = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 100) : null);
const outcome = ({ type, durationMs }: Outcome): Outcome => ({ type, durationMs });

/** Still waiting for someone to say whether there was a good reason. */
export const needsReview = (decision: Judged) => (decision.standing === "harsher" || decision.standing === "lighter") && decision.verdict === null && !decision.overturned;

function tally(list: readonly Judged[]): Tally {
  const out: Tally = { decisions: list.length, compared: 0, inLine: 0, harsher: 0, lighter: 0, split: 0 };
  for (const item of list) {
    if (item.standing === "unknown") continue;
    out.compared += 1;
    // Someone looked at it and there was a good reason: treated fairly, even if differently.
    if (item.standing === "in_line" || item.verdict === "justified") out.inLine += 1;
    else out[item.standing === "mixed" ? "split" : item.standing] += 1;
  }
  return out;
}

function groupBy<T>(list: readonly T[], key: (item: T) => string | null): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of list) {
    const id = key(item);
    if (id === null) continue;
    const group = out.get(id);
    if (group) group.push(item);
    else out.set(id, [item]);
  }
  return out;
}

export function buildReport(judged: readonly Judged[], usual: Usual, settings: Pick<ConsistencyConfig, "offences" | "sensitivity" | "window_days">, now: number): Report {
  const tolerance = TOLERANCE[settings.sensitivity];
  const byOffence = groupBy(judged, (item) => item.offence);
  const since = now - settings.window_days * DAY;
  const middle = since + (now - since) / 2;

  const offences: OffenceReport[] = settings.offences.flatMap(({ id, name }) => {
    const list = byOffence.get(id);
    if (!list) return [];
    const bins = usual.get(id);
    const inBucket = (bucket: number) => {
      const only: Usual = new Map([[id, new Map([...(bins ?? [])].filter(([, bin]) => bin.bucket === bucket))]]);
      const found = usualFor(only, { offence: id, history: bucket });
      return found;
    };
    const buckets = Array.from({ length: HISTORY_BUCKETS }, (_, bucket) => inBucket(bucket));
    const varied = buckets.find((found) => found && isMixed(found, settings));
    const overall = usualFor(usual, { offence: id, history: 0 });
    const half = (early: boolean) => usualFor(collectUsual(list.filter((item) => item.at < middle === early)), { offence: id, history: 0 });
    const [early, late] = [half(true), half(false)];
    const moved = early && late && early.similar >= 4 && late.similar >= 4 && Math.abs(gapFrom(late.low.severity, early)) >= tolerance && Math.abs(gapFrom(late.high.severity, early)) >= tolerance;
    return [
      {
        id,
        name,
        ...tally(list),
        steps: buckets.map((found) => found && { usual: found.usual, similar: found.similar }),
        range: overall ? { low: outcome(overall.low), high: outcome(overall.high) } : null,
        mixed: varied ? { low: outcome(varied.low), high: outcome(varied.high) } : null,
        moderators: new Set(list.map((item) => item.modId)).size,
        before: moved ? early.usual : null,
      },
    ];
  });
  offences.sort((a, b) => b.decisions - a.decisions);

  const people = judged.filter((item) => !item.automatic);
  const moderators: ModeratorReport[] = [...groupBy(people, (item) => item.modId)].map(([modId, list]) => {
    let sum = 0;
    let against = 0;
    for (const item of list) {
      const colleagues = usualFor(usual, item, { modId });
      if (!colleagues || item.verdict === "justified") continue;
      against += 1;
      sum += gapFrom(item.severity, colleagues);
    }
    const leanBy = Math.round((sum / (against + 4)) * 100) / 100;
    return {
      modId,
      ...tally(list),
      lean: against < LEAN_MIN ? "unknown" : leanBy >= LEAN_STEP ? "firmer" : leanBy <= -LEAN_STEP ? "softer" : "level",
      leanBy,
      against,
      noReason: list.filter((item) => !item.reason?.trim()).length,
      overturned: list.filter((item) => item.overturned).length,
      justified: list.filter((item) => item.verdict === "justified").length,
      unfair: list.filter((item) => item.verdict === "unfair").length,
    };
  });
  moderators.sort((a, b) => b.decisions - a.decisions);

  const periods: Period[] = Array.from({ length: PERIODS }, (_, index) => {
    const to = now - (PERIODS - 1 - index) * PERIOD_DAYS * DAY;
    const from = to - PERIOD_DAYS * DAY;
    const { compared, inLine } = tally(judged.filter((item) => item.at > from && item.at <= to));
    return { from, to, compared, inLine };
  }).filter((period) => period.to > since);

  // The clearest example for each offence of two people, with the same history, treated differently.
  const pairs = [...byOffence].flatMap(([offence, list]): Pair[] => {
    let widest: Pair | null = null;
    for (const group of groupBy(list.filter((item) => item.sets), (item) => String(Math.min(item.history, HISTORY_BUCKETS - 1))).values()) {
      const sorted = [...group].sort((a, b) => a.severity - b.severity || b.at - a.at);
      const [lighter, harsher] = [sorted[0]!, sorted[sorted.length - 1]!];
      if (harsher.severity - lighter.severity < Math.max(tolerance, 1.8) || lighter.userId === harsher.userId) continue;
      if (!widest || harsher.severity - lighter.severity > widest.harsher.severity - widest.lighter.severity) widest = { offence, lighter, harsher };
    }
    return widest ? [widest] : [];
  });
  pairs.sort((a, b) => b.harsher.severity - b.lighter.severity - (a.harsher.severity - a.lighter.severity));

  // One moderator dealing with the same member again and again, on a team where others could.
  const active = new Set(people.map((item) => item.modId)).size;
  const recent = people.filter((item) => item.at >= now - 60 * DAY && item.people === 1);
  const repeats: RepeatPair[] = active < 3 ? [] : [...groupBy(recent, (item) => item.userId)].flatMap(([userId, list]) =>
    [...groupBy(list, (item) => item.modId)].filter(([, mine]) => mine.length >= 3 && mine.length / list.length >= 0.75).map(([modId, mine]) => ({ modId, userId, decisions: mine.length, share: mine.length / list.length })),
  );
  repeats.sort((a, b) => b.decisions - a.decisions);

  const untold = judged.filter((item) => item.offence === null && item.reason?.trim());
  const unclear: Unclear[] = [...groupBy(untold, (item) => normaliseReason(item.reason!).trim() || item.reason!.trim())]
    .map(([, list]) => ({ reason: list[0]!.reason!.trim(), count: list.length, caseIds: list.slice(0, 5).map((item) => item.id) }))
    .sort((a, b) => b.count - a.count);

  const total = tally(judged);
  const noReason = judged.filter((item) => item.offence === null && !item.reason?.trim()).length;

  const insights: Insight[] = [];
  for (const item of offences) {
    if (item.mixed) insights.push({ kind: "mixed", offence: item.id, ...item.mixed, decisions: item.decisions });
    if (item.before) insights.push({ kind: "shifted", offence: item.id, before: item.before, now: usualFor(collectUsual(byOffence.get(item.id)!.filter((decision) => decision.at >= middle)), { offence: item.id, history: 0 })!.usual });
    const first = item.steps[0];
    const repeat = item.steps[2] ?? item.steps[1];
    if (first && repeat && standingOf(severityOf(repeat.usual) - severityOf(first.usual), { sensitivity: "strict" }) === "lighter") insights.push({ kind: "backwards", offence: item.id, first: first.usual, repeat: repeat.usual });
    const overturned = byOffence.get(item.id)!.filter((decision) => decision.overturned).length;
    if (overturned >= 3 && overturned / item.decisions >= 0.2) insights.push({ kind: "overturned", offence: item.id, overturned, decisions: item.decisions });
  }
  for (const item of moderators) if (item.lean === "firmer" || item.lean === "softer") insights.push({ kind: "leans", modId: item.modId, lean: item.lean, against: item.against });
  const hidden = untold.length + noReason;
  if (hidden >= MIN_SIMILAR && hidden / judged.length >= 0.2) insights.push({ kind: "unclear", count: hidden, share: hidden / judged.length });

  return {
    score: percent(total.inLine, total.compared),
    total: { ...total, justified: judged.filter((item) => item.verdict === "justified").length, unfair: judged.filter((item) => item.verdict === "unfair").length, toReview: judged.filter(needsReview).length, noReason, unclear: untold.length },
    periods,
    offences,
    moderators,
    pairs: pairs.slice(0, 6),
    repeats: repeats.slice(0, 6),
    unclear: unclear.slice(0, 50),
    insights,
  };
}
