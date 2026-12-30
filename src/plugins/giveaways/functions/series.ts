/**
 * A repeating giveaway as a series of runs: checking the repeat settings someone sent, and working
 * out what comes after a given run. Only one run of a series is ever scheduled or running: the
 * next is made when the current one ends.
 */
import { isValidTimeZone } from "../../../config/schemas/images.js";
import {
  REPEAT_LIMITS,
  dayToIso,
  describeRepeat,
  isIsoDate,
  localTime,
  readRule,
  ruleOf,
  upcomingRuns,
  weekdayOf,
  type RepeatRule,
  type SeriesRun,
} from "./recurrence.js";
import type { Giveaway } from "./store.js";

/** Runs in a row that can't be posted before the series stops by itself. */
export const MAX_FAILED_RUNS = 3;

/** What the dashboard sends. Anything left out follows the first start. */
export type RepeatInput = {
  unit: RepeatRule["unit"];
  every?: number;
  weekdays?: number[];
  monthDay?: number | null;
  timeZone?: string;
  maxRuns?: number | null;
  until?: string | null;
};

/** Checks repeat settings and completes them from the giveaway's own start and running time. */
export function buildRule(
  raw: unknown,
  timing: { startsAt: Date; durationMs: number },
  previous?: { rule: RepeatRule; startsAt: Date; run: number } | null,
): { rule: RepeatRule } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "The repeat settings aren't valid." };
  const input = raw as Partial<Record<keyof RepeatInput, unknown>>;
  const unit = input.unit;
  if (unit !== "day" && unit !== "week" && unit !== "month") return { error: "Repeat by days, weeks or months." };

  const every = input.every ?? 1;
  if (typeof every !== "number" || !Number.isInteger(every) || every < 1 || every > REPEAT_LIMITS[unit]) {
    return { error: `Repeat every 1 to ${REPEAT_LIMITS[unit]} ${unit}s.` };
  }
  const timeZone = input.timeZone ?? "UTC";
  if (typeof timeZone !== "string" || !timeZone || timeZone.length > 64 || !isValidTimeZone(timeZone)) return { error: "That time zone isn't valid." };

  const start = localTime(timing.startsAt.getTime(), timeZone);
  const weekdays = input.weekdays ?? [weekdayOf(start.day)];
  if (unit === "week" && (!Array.isArray(weekdays) || !weekdays.length || weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) {
    return { error: "Pick at least one day of the week." };
  }
  const monthDay = input.monthDay ?? new Date(start.day * 86_400_000).getUTCDate();
  if (unit === "month" && (typeof monthDay !== "number" || !Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31)) {
    return { error: "Pick a day of the month from 1 to 31." };
  }

  const maxRuns = input.maxRuns ?? null;
  const fewest = Math.max(2, previous?.run ?? 0);
  if (maxRuns !== null && (typeof maxRuns !== "number" || !Number.isInteger(maxRuns) || maxRuns < fewest || maxRuns > REPEAT_LIMITS.maxRuns)) {
    return { error: `Stop the series after ${fewest} to ${REPEAT_LIMITS.maxRuns} giveaways.` };
  }
  const until = input.until ?? null;
  if (until !== null && !isIsoDate(until)) return { error: "The series end date isn't valid." };
  if (until !== null && until < dayToIso(start.day)) return { error: "The series can't end before this giveaway starts." };

  // A start moved by the clocks going forward keeps the time it was set for.
  const sameStart = previous && previous.rule.timeZone === timeZone && previous.startsAt.getTime() === timing.startsAt.getTime();
  const rule = readRule({
    unit,
    every,
    weekdays,
    monthDay,
    time: sameStart ? previous.rule.time : start.time,
    timeZone,
    durationMs: Math.max(60_000, Math.round(timing.durationMs / 60_000) * 60_000),
    maxRuns,
    until,
  });
  return rule ? { rule } : { error: "The repeat settings aren't valid." };
}

/** The rule a giveaway still repeats by, or null when it doesn't repeat (any more). */
export function seriesRule(giveaway: Giveaway): RepeatRule | null {
  return giveaway.recurrenceStopped ? null : ruleOf(giveaway);
}

/** "every week", "every 2 weeks on Monday and Friday", or null when it doesn't repeat. */
export function repeatLabel(giveaway: Giveaway): string | null {
  if (!seriesRule(giveaway)) return null;
  return giveaway.repeat ? describeRepeat(giveaway.repeat) : giveaway.recurrence === "weekly" ? "every week" : "every day";
}

/** The next starts after a giveaway that hasn't ended, leaving out one staff chose to skip. */
export function nextRuns(giveaway: Giveaway, count: number, now = new Date(), skip = giveaway.recurrenceSkip ? 1 : 0): SeriesRun[] {
  const rule = seriesRule(giveaway);
  if (!rule || giveaway.status === "ended" || giveaway.status === "cancelled") return [];
  const freeAt = new Date(Math.max(giveaway.endsAt.getTime(), giveaway.status === "scheduled" ? 0 : now.getTime()));
  return upcomingRuns(rule, { startsAt: giveaway.startsAt, freeAt, run: giveaway.recurrenceRun }, { now, count, skip });
}

/**
 * Whether moving the end leaves the start that staff chose to skip behind, because this run now goes on
 * past it. The skip has done its job then: kept, it would leave out one more.
 */
export function skipPassed(giveaway: Giveaway, endsAt: Date): boolean {
  const rule = giveaway.recurrenceSkip ? seriesRule(giveaway) : null;
  if (!rule) return false;
  const next = (freeAt: Date) => upcomingRuns(rule, { startsAt: giveaway.startsAt, freeAt, run: giveaway.recurrenceRun }, { now: giveaway.startsAt, count: 1 })[0]?.startsAt.getTime();
  return next(giveaway.endsAt) !== next(endsAt);
}

/** The run that follows one that just ended: early (End now), on time, or found late after downtime. */
export function runAfterEnding(giveaway: Giveaway, now: Date): SeriesRun | null {
  const rule = seriesRule(giveaway);
  if (!rule) return null;
  const freeAt = new Date(Math.min(giveaway.endsAt.getTime(), now.getTime()));
  const current = { startsAt: giveaway.startsAt, freeAt, run: giveaway.recurrenceRun };
  return upcomingRuns(rule, current, { now, count: 1, skip: giveaway.recurrenceSkip ? 1 : 0 })[0] ?? null;
}

/** Why a series has nothing left to run, for its page and timeline. */
export function finishedReason(giveaway: Giveaway): string {
  const rule = seriesRule(giveaway);
  if (rule?.maxRuns && giveaway.recurrenceRun >= rule.maxRuns) return `All ${rule.maxRuns} giveaways in the series have run.`;
  if (rule?.until) return "The series reached its end date.";
  return giveaway.recurrenceStopped ?? "The repeat schedule couldn't be read, so it stopped repeating.";
}
