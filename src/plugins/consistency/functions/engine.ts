/**
 * The comparing itself, with no Discord or database in it.
 *
 * 1. Cases become decisions: a /multi command is one decision however many people it hit, and
 *    several cases the same moderator gave the same member within ten minutes are one too (the
 *    strongest counts). Otherwise one busy evening would decide what's "usual".
 * 2. Each decision is sorted into an offence from the words in its reason, and gets the member's
 *    history at that moment.
 * 3. It's compared with every other decision for the same offence, weighing those about members
 *    with a similar history most, or with the server's penalty guide when there is one.
 *
 * A decision is never part of its own comparison, and a moderator's own figures are measured
 * against their colleagues only, so somebody who does most of the work isn't their own yardstick.
 */
import type { ConsistencyAction, ConsistencyConfig, ConsistencyOffence } from "../../../config/schemas/consistency.js";

export type CaseRow = {
  id: number;
  userId: string;
  modId: string;
  type: string;
  reason: string | null;
  at: number;
  expiresAt: number | null;
  batchId: string | null;
  automatic: boolean;
  overturned: boolean;
};
export type Verdict = "justified" | "unfair";
export type Review = { caseId: number; offence: string | null; verdict: Verdict | null };
export type Outcome = { type: ConsistencyAction; durationMs: number | null };
/** mixed: similar cases went so many different ways that there's no usual to be in line with. */
export type Standing = "in_line" | "harsher" | "lighter" | "mixed" | "unknown";

export type Decision = Outcome & {
  /** The case that stands for it. */
  id: number;
  caseIds: number[];
  people: number;
  userId: string;
  modId: string;
  reason: string | null;
  at: number;
  severity: number;
  offence: string | null;
  /** Whether staff said what it was for, rather than the reason's words. */
  offenceBy: "staff" | "reason" | null;
  /** Earlier cases that counted as history when it was made. */
  history: number;
  automatic: boolean;
  overturned: boolean;
  verdict: Verdict | null;
  /** Whether it helps decide what's usual for others. */
  sets: boolean;
};

export type Expectation = {
  basis: "guide" | "cases";
  usual: Outcome;
  /** The middle half of similar decisions (both ends equal the guide's step for a guide). */
  low: Outcome & { severity: number };
  high: Outcome & { severity: number };
  /** Decisions compared with, and how many of those were about someone with the same history. */
  similar: number;
  sameHistory: number;
  /** How many of them had exactly the usual outcome. */
  matching: number;
  /** How far apart the middle half was for people with the same history. Null: too few of them. */
  spread: number | null;
};
export type Judged = Decision & { standing: Standing; gap: number; expected: Expectation | null };

const MINUTE = 60_000;
const DAY = 86_400_000;
const MERGE_WITHIN = 10 * MINUTE;
export const MIN_SIMILAR = 3;
/** 0, 1, 2 and "3 or more" earlier cases. */
export const HISTORY_BUCKETS = 4;
const bucketOf = (history: number) => Math.min(history, HISTORY_BUCKETS - 1);
/** How much a decision about someone with a different history counts, by how different. */
const HISTORY_WEIGHT = [1, 0.5, 0.2, 0.1] as const;
/** How many steps apart two punishments must be to stand out (see severityOf). */
export const TOLERANCE: Record<ConsistencyConfig["sensitivity"], number> = { relaxed: 2.8, balanced: 1.8, strict: 1 };

// ── Severity ────────────────────────────────────────────────────────────────

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * Where a punishment sits on one scale: a warning is 1, mutes 2 to 4.6 (5 minutes to 28 days), a
 * kick 5, a softban 5.5, tempbans 6 to 8 (a day to a year) and a ban 9. Lengths go up with the
 * logarithm, so an hour against a day matters as much as a day against three weeks.
 */
export function severityOf({ type, durationMs }: Outcome): number {
  const raw =
    type === "warn" ? 1
    : type === "mute" ? (durationMs ? 2 + (2.6 * Math.log(between(durationMs / MINUTE, 5, 40_320) / 5)) / Math.log(40_320 / 5) : 4.6)
    : type === "kick" ? 5
    : type === "softban" ? 5.5
    : type === "tempban" ? 6 + (durationMs ? (2 * Math.log(between(durationMs / DAY, 1, 365))) / Math.log(365) : 2)
    : 9;
  return Math.round(raw * 100) / 100;
}

/** The kinds of case that are a decision about how to treat someone. Notes, reversals and holds aren't. */
export function outcomeOf(row: Pick<CaseRow, "type" | "at" | "expiresAt">): Outcome | null {
  const length = row.expiresAt != null && row.expiresAt > row.at ? row.expiresAt - row.at : null;
  switch (row.type) {
    case "warn":
    case "kick":
    case "softban":
    case "ban":
      return { type: row.type, durationMs: null };
    case "mute":
    case "tempmute":
      return { type: "mute", durationMs: length };
    case "tempban":
      return { type: "tempban", durationMs: length };
    default:
      return null;
  }
}

// ── What it was for ─────────────────────────────────────────────────────────

export function normaliseReason(text: string): string {
  return ` ${text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/** Sorts reasons into offences by whole words. The offence whose words cover the most of the reason wins. */
export function offenceSorter(offences: readonly Pick<ConsistencyOffence, "id" | "keywords">[]): (reason: string | null) => string | null {
  const lists = offences.map(({ id, keywords }) => ({ id, words: [...new Set(keywords.map(normaliseReason))].filter((word) => word.trim()) }));
  const seen = new Map<string, string | null>();
  return (reason) => {
    if (!reason?.trim()) return null;
    const known = seen.get(reason);
    if (known !== undefined) return known;
    const text = normaliseReason(reason);
    let best: string | null = null;
    let most = 0;
    for (const { id, words } of lists) {
      const covered = words.reduce((sum, word) => sum + (text.includes(word) ? word.length : 0), 0);
      if (covered > most) [best, most] = [id, covered];
    }
    seen.set(reason, best);
    return best;
  };
}

// ── Cases to decisions ──────────────────────────────────────────────────────

type Settings = Pick<ConsistencyConfig, "offences" | "history_days" | "history_counts" | "count_automatic" | "exclude_overturned" | "use_guide" | "sensitivity">;

/** `rows` should reach back `history_days` before `since`, so the first decisions know their history. */
export function buildDecisions(rows: readonly CaseRow[], reviews: ReadonlyMap<number, Review>, settings: Settings, since: number): Decision[] {
  const sort = offenceSorter(settings.offences);
  const known = new Set(settings.offences.map((offence) => offence.id));
  const all: Decision[] = [];
  const batches = new Map<string, Decision>();
  const open = new Map<string, Decision>();

  for (const row of [...rows].sort((a, b) => a.at - b.at || a.id - b.id)) {
    const outcome = outcomeOf(row);
    if (!outcome) continue;
    const review = reviews.get(row.id);
    const said = review?.offence && known.has(review.offence) ? review.offence : null;
    const offence = said ?? sort(row.reason);
    const decision: Decision = {
      ...outcome,
      id: row.id,
      caseIds: [row.id],
      people: 1,
      userId: row.userId,
      modId: row.modId,
      reason: row.reason,
      at: row.at,
      severity: severityOf(outcome),
      offence,
      offenceBy: said ? "staff" : offence ? "reason" : null,
      history: 0,
      automatic: row.automatic,
      overturned: row.overturned,
      verdict: review?.verdict ?? null,
      sets: false,
    };

    const batch = row.batchId ? batches.get(row.batchId) : undefined;
    if (batch) {
      batch.caseIds.push(row.id);
      batch.people += 1;
      // Still on each person's own record, for their next case.
      all.push({ ...decision, id: -row.id });
      continue;
    }
    if (row.batchId) batches.set(row.batchId, decision);

    const key = `${row.modId}:${row.userId}`;
    const last = open.get(key);
    if (!row.batchId && last && row.at - last.at <= MERGE_WITHIN && last.automatic === row.automatic) {
      last.caseIds.push(row.id);
      if (decision.severity > last.severity) {
        const { type, durationMs, severity, id, reason } = decision;
        Object.assign(last, { type, durationMs, severity, id, reason: reason ?? last.reason });
      }
      // Whichever case says what it was for, or was reviewed, speaks for the pair.
      if (said || !last.offence) Object.assign(last, { offence, offenceBy: decision.offenceBy });
      last.verdict ??= decision.verdict;
      last.overturned &&= decision.overturned;
      continue;
    }
    if (!row.batchId) open.set(key, decision);
    all.push(decision);
  }

  const past = new Map<string, Decision[]>();
  const horizon = settings.history_days * DAY;
  for (const decision of all) {
    const before = past.get(decision.userId) ?? [];
    decision.history = before.filter((other) => decision.at - other.at <= horizon && !other.overturned && (settings.history_counts === "all" || (decision.offence !== null && other.offence === decision.offence))).length;
    before.push(decision);
    past.set(decision.userId, before);
  }

  const kept = all.filter((decision) => decision.id > 0 && decision.at >= since && (settings.count_automatic || !decision.automatic));
  for (const decision of kept) decision.sets = decision.offence !== null && decision.verdict === null && !(settings.exclude_overturned && decision.overturned);
  return kept;
}

// ── What's usual ────────────────────────────────────────────────────────────

type Bin = Outcome & { bucket: number; severity: number; count: number; byMod: Map<string, number> };
export type Usual = Map<string, Map<string, Bin>>;

const binKey = (bucket: number, { type, durationMs }: Outcome) => `${bucket}:${type}:${durationMs ? Math.round(durationMs / MINUTE) : ""}`;

export function collectUsual(decisions: readonly Decision[]): Usual {
  const usual: Usual = new Map();
  for (const decision of decisions) {
    if (!decision.sets || !decision.offence) continue;
    const bins = usual.get(decision.offence) ?? new Map<string, Bin>();
    usual.set(decision.offence, bins);
    const bucket = bucketOf(decision.history);
    const key = binKey(bucket, decision);
    const bin = bins.get(key) ?? { type: decision.type, durationMs: decision.durationMs, bucket, severity: decision.severity, count: 0, byMod: new Map() };
    bin.count += 1;
    bin.byMod.set(decision.modId, (bin.byMod.get(decision.modId) ?? 0) + 1);
    bins.set(key, bin);
  }
  return usual;
}

export type Question = { offence: string | null; history: number };

/** What similar decisions led to. `without` leaves one decision, or everything by one moderator, out. */
export function usualFor(usual: Usual, { offence, history }: Question, without: { decision?: Decision; modId?: string } = {}): Expectation | null {
  const bins = offence ? usual.get(offence) : undefined;
  if (!bins) return null;
  const bucket = bucketOf(history);
  const own = without.decision?.sets && without.decision.offence === offence ? binKey(bucketOf(without.decision.history), without.decision) : null;
  const list: Array<{ bin: Bin; count: number; weight: number }> = [];
  for (const [key, bin] of bins) {
    const count = bin.count - (key === own ? 1 : 0) - (without.modId ? (bin.byMod.get(without.modId) ?? 0) : 0);
    if (count > 0) list.push({ bin, count, weight: count * HISTORY_WEIGHT[Math.abs(bin.bucket - bucket)]! });
  }
  const similar = list.reduce((sum, item) => sum + item.count, 0);
  if (similar < MIN_SIMILAR) return null;
  list.sort((a, b) => a.bin.severity - b.bin.severity);
  const cut = (from: typeof list, share: number) => {
    const total = from.reduce((sum, item) => sum + item.weight, 0);
    let reached = 0;
    for (const { bin, weight } of from) {
      reached += weight;
      if (reached >= total * share - 1e-9) return bin;
    }
    return from[from.length - 1]!.bin;
  };
  const at = (share: number) => cut(list, share);
  const alike = list.filter((item) => item.bin.bucket === bucket);
  const sameHistory = alike.reduce((sum, item) => sum + item.count, 0);
  const shown = ({ type, durationMs, severity }: Bin) => ({ type, durationMs, severity });
  const { type, durationMs } = at(0.5);
  return {
    basis: "cases",
    usual: { type, durationMs },
    low: shown(at(0.25)),
    high: shown(at(0.75)),
    similar,
    sameHistory,
    matching: list.reduce((sum, { bin, count }) => sum + (bin.type === type && bin.durationMs === durationMs ? count : 0), 0),
    spread: sameHistory < MIN_SIMILAR ? null : cut(alike, 0.75).severity - cut(alike, 0.25).severity,
  };
}

export function guideFor(offences: readonly ConsistencyOffence[], { offence, history }: Question): Outcome | null {
  const steps = offences.find((item) => item.id === offence)?.guide ?? [];
  const step = [...steps].sort((a, b) => a.after - b.after).filter((item) => item.after <= history).pop();
  return step ? { type: step.type, durationMs: step.type === "mute" || step.type === "tempban" ? (step.duration_ms ?? null) : null } : null;
}

export function expectedFor(usual: Usual, settings: Settings, question: Question, without: { decision?: Decision; modId?: string } = {}): Expectation | null {
  const cases = usualFor(usual, question, without);
  const guide = settings.use_guide ? guideFor(settings.offences, question) : null;
  if (!guide) return cases;
  const step = { ...guide, severity: severityOf(guide) };
  return { basis: "guide", usual: guide, low: step, high: step, similar: cases?.similar ?? 0, sameHistory: cases?.sameHistory ?? 0, matching: cases?.matching ?? 0, spread: 0 };
}

/** How far outside the usual range something is: above 0 is harsher, below 0 is lighter. */
export function gapFrom(severity: number, expected: Pick<Expectation, "low" | "high">): number {
  if (severity > expected.high.severity) return severity - expected.high.severity;
  if (severity < expected.low.severity) return severity - expected.low.severity;
  return 0;
}

export function standingOf(gap: number, settings: Pick<Settings, "sensitivity">): Exclude<Standing, "mixed" | "unknown"> {
  const tolerance = TOLERANCE[settings.sensitivity];
  return gap >= tolerance ? "harsher" : gap <= -tolerance ? "lighter" : "in_line";
}

/**
 * So varied that anything would fall inside the range. Only people with the same history are looked
 * at, as getting firmer with repeat offences is what a fair server does. A guide is never mixed.
 */
export const isMixed = (expected: Pick<Expectation, "spread">, settings: Pick<Settings, "sensitivity">): boolean =>
  expected.spread !== null && expected.spread >= Math.max(3, TOLERANCE[settings.sensitivity]);

export function judge(decision: Decision, usual: Usual, settings: Settings): Judged {
  const expected = expectedFor(usual, settings, decision, { decision });
  if (!expected) return { ...decision, standing: "unknown", gap: 0, expected: null };
  const gap = gapFrom(decision.severity, expected);
  const standing = standingOf(gap, settings);
  return { ...decision, standing: standing === "in_line" && isMixed(expected, settings) ? "mixed" : standing, gap, expected };
}

/** The decisions to show beside this one: same offence, closest history, then most recent. */
export function mostSimilar(decision: Decision, all: readonly Judged[], limit: number): Judged[] {
  if (!decision.offence) return [];
  const apart = (other: Decision) => Math.abs(bucketOf(other.history) - bucketOf(decision.history));
  return all
    .filter((other) => other.id !== decision.id && other.sets && other.offence === decision.offence)
    .sort((a, b) => apart(a) - apart(b) || b.at - a.at)
    .slice(0, limit);
}
