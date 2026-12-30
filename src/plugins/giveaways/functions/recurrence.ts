/**
 * Repeating giveaways: the date maths and wording, with no Discord or database access. The
 * website keeps an identical copy in src/lib/giveawayRepeat.ts, so the editor's list of next
 * starts is worked out exactly like the bot's. Change both together.
 *
 * Days are counted as whole days since 1970 and turned into an instant in the schedule's own time
 * zone, so a giveaway keeps its local start time when the clocks change.
 */

export type GiveawayRecurrence = "none" | "daily" | "weekly" | "monthly";
export type RepeatUnit = "day" | "week" | "month";

export type RepeatRule = {
  unit: RepeatUnit;
  /** Every this many days, weeks or months. */
  every: number;
  /** Weeks only: 0 (Sunday) to 6 (Saturday). */
  weekdays: number[];
  /** Months only: 1 to 31. A shorter month uses its last day, so 31 is always the last day. */
  monthDay: number | null;
  /** Local start time, in seconds since midnight. Kept here so a clock change never moves it for good. */
  time: number;
  timeZone: string;
  /** How long each giveaway runs. Pausing or adding time to one doesn't change it. */
  durationMs: number;
  /** Giveaways in the whole series, counting the first. Null: no limit. */
  maxRuns: number | null;
  /** Last local date (YYYY-MM-DD) one may start on. Null: no end date. */
  until: string | null;
};

export type SeriesRun = { run: number; startsAt: Date; endsAt: Date };

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;

export const REPEAT_LIMITS = { day: 365, week: 52, month: 12, maxRuns: 1000 } as const;
export const RECURRENCE_BY_UNIT: Record<RepeatUnit, GiveawayRecurrence> = { day: "daily", week: "weekly", month: "monthly" };

/** A run may start this much before the last one ends (clock skew, rounding), and still follow it. */
const HANDOVER_MS = 90_000;
/** Far more dates than any schedule needs to look through; stops a bad rule from looping. */
const MAX_DATES = 20_000;

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function isRecurrence(value: unknown): value is GiveawayRecurrence {
  return value === "none" || value === "daily" || value === "weekly" || value === "monthly";
}

// -- Time zones -----------------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatters.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    if (formatters.size > 200) formatters.clear();
    formatters.set(timeZone, cached);
  }
  return cached;
}

/** The local calendar day (days since 1970) and time of day of an instant. */
export function localTime(at: number, timeZone: string): { day: number; time: number } {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(at)) parts[part.type] = Number(part.value);
  return {
    day: Date.UTC(parts.year!, parts.month! - 1, parts.day!) / DAY_MS,
    time: parts.hour! * 3600 + parts.minute! * 60 + parts.second!,
  };
}

function offsetMs(at: number, timeZone: string): number {
  const { day, time } = localTime(at, timeZone);
  return day * DAY_MS + time * 1000 - Math.floor(at / 1000) * 1000;
}

/**
 * The instant a local day and time falls on. When the clocks go back and the time happens twice,
 * the first one; when they go forward and it doesn't exist, the same amount later (02:30 -> 03:30).
 */
export function instantOf(day: number, time: number, timeZone: string): number {
  const wall = day * DAY_MS + time * 1000;
  const before = offsetMs(wall - DAY_MS, timeZone);
  const after = offsetMs(wall + DAY_MS, timeZone);
  for (const offset of [before, after]) if (offsetMs(wall - offset, timeZone) === offset) return wall - offset;
  return wall - before;
}

// -- Dates ----------------------------------------------------------------------------------------

export function dayToIso(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** 0 (Sunday) to 6. */
export function weekdayOf(day: number): number {
  return (((day + 4) % 7) + 7) % 7;
}

/** The day of `month` (months since year 0) that `monthDay` means, or that month's last day. */
function dayInMonth(month: number, monthDay: number): number {
  const year = Math.floor(month / 12);
  const last = new Date(Date.UTC(year, (month % 12) + 1, 0)).getUTCDate();
  return Date.UTC(year, month % 12, Math.min(monthDay, last)) / DAY_MS;
}

/** Every date the schedule lands on after `from`, in order. */
function* scheduleDays(rule: RepeatRule, from: number): Generator<number> {
  if (rule.unit === "day") {
    for (let day = from + rule.every; ; day += rule.every) yield day;
  }
  if (rule.unit === "week") {
    const monday = from - ((weekdayOf(from) + 6) % 7);
    const offsets = rule.weekdays.map((d) => (d + 6) % 7).sort((a, b) => a - b);
    for (let week = monday; ; week += rule.every * 7) {
      for (const offset of offsets) if (week + offset > from) yield week + offset;
    }
  }
  const date = new Date(from * DAY_MS);
  for (let month = date.getUTCFullYear() * 12 + date.getUTCMonth(); ; month += rule.every) {
    const day = dayInMonth(month, rule.monthDay ?? 1);
    if (day > from) yield day;
  }
}

/** The first start after `after` that isn't before `notBefore`. Null once the end date has passed. */
export function nextStart(rule: RepeatRule, after: Date, notBefore: Date): Date | null {
  const earliestDay = localTime(notBefore.getTime(), rule.timeZone).day - 1;
  let looked = 0;
  let from = localTime(after.getTime(), rule.timeZone).day;
  // A start the clocks pushed past midnight still belongs to the day before.
  if (instantOf(from - 1, rule.time, rule.timeZone) === after.getTime()) from--;
  for (const day of scheduleDays(rule, from)) {
    if (++looked > MAX_DATES) return null;
    if (rule.until && dayToIso(day) > rule.until) return null;
    if (day < earliestDay) continue;
    const at = instantOf(day, rule.time, rule.timeZone);
    if (at > after.getTime() && at >= notBefore.getTime()) return new Date(at);
  }
  return null;
}

/** When a run starting then ends. Whole days are calendar days, so a clock change can't make it overlap the next. */
export function runEnd(rule: RepeatRule, startsAt: Date): Date {
  if (rule.durationMs % DAY_MS !== 0) return new Date(startsAt.getTime() + rule.durationMs);
  const { day, time } = localTime(startsAt.getTime(), rule.timeZone);
  return new Date(instantOf(day + rule.durationMs / DAY_MS, time, rule.timeZone));
}

/**
 * How late a run may still be posted after a restart or a problem: up to an hour, and never past
 * the middle of the run. Later than that and it's skipped, so nothing is posted to catch up.
 */
export function lateAllowanceMs(rule: RepeatRule): number {
  return Math.min(3_600_000, Math.max(60_000, rule.durationMs / 2));
}

/**
 * The runs after `current`. Each starts once the one before it is over (`current.freeAt`, then its
 * own end), so a start that falls while one is still running is skipped and they never pile up.
 * `skip` leaves out that many of the first ones.
 */
export function upcomingRuns(
  rule: RepeatRule,
  current: { startsAt: Date; freeAt: Date; run: number },
  options: { now: Date; count: number; skip?: number },
): SeriesRun[] {
  const out: SeriesRun[] = [];
  const earliest = options.now.getTime() - lateAllowanceMs(rule);
  let { startsAt, freeAt, run } = current;
  let skip = options.skip ?? 0;
  while (out.length < options.count && !(rule.maxRuns && run >= rule.maxRuns)) {
    const start = nextStart(rule, startsAt, new Date(Math.max(freeAt.getTime() - HANDOVER_MS, earliest)));
    if (!start) break;
    startsAt = start;
    if (skip > 0) {
      skip--;
      continue;
    }
    freeAt = runEnd(rule, start);
    out.push({ run: ++run, startsAt: start, endsAt: freeAt });
  }
  return out;
}

/** True when a run is still going at the schedule's next start, so that start is skipped. */
export function runsOverlap(rule: RepeatRule, startsAt: Date): boolean {
  const next = nextStart(rule, startsAt, startsAt);
  return Boolean(next && next.getTime() < runEnd(rule, startsAt).getTime() - HANDOVER_MS);
}

// -- Reading a rule -------------------------------------------------------------------------------

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** A complete, valid rule with its keys in a fixed order, or null when anything about it is wrong. */
export function readRule(raw: unknown): RepeatRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<Record<keyof RepeatRule, unknown>>;
  if (r.unit !== "day" && r.unit !== "week" && r.unit !== "month") return null;
  if (!whole(r.every, 1, REPEAT_LIMITS[r.unit]) || !whole(r.time, 0, DAY_SECONDS - 1) || !whole(r.durationMs, 1, 366 * DAY_MS)) return null;
  const weekdays = Array.isArray(r.weekdays) ? [...new Set(r.weekdays.filter((d): d is number => whole(d, 0, 6)))].sort((a, b) => a - b) : [];
  if (r.unit === "week" && !weekdays.length) return null;
  if (r.unit === "month" && !whole(r.monthDay, 1, 31)) return null;
  if (r.maxRuns != null && !whole(r.maxRuns, 1, REPEAT_LIMITS.maxRuns)) return null;
  if (r.until != null && !isIsoDate(r.until)) return null;
  if (typeof r.timeZone !== "string" || !r.timeZone || r.timeZone.length > 64) return null;
  try {
    formatter(r.timeZone);
  } catch {
    return null;
  }
  return {
    unit: r.unit,
    every: r.every,
    weekdays: r.unit === "week" ? weekdays : [],
    monthDay: r.unit === "month" ? (r.monthDay as number) : null,
    time: r.time,
    timeZone: r.timeZone,
    durationMs: r.durationMs,
    maxRuns: (r.maxRuns as number | null | undefined) ?? null,
    until: (r.until as string | null | undefined) ?? null,
  };
}

/**
 * The rule a giveaway repeats by. Ones made before schedules had a rule (and `repeat` on
 * /giveaway start) only say daily or weekly: every 1 or 7 days at the same time in UTC.
 */
export function ruleOf(giveaway: { recurrence: GiveawayRecurrence; repeat: RepeatRule | null; startsAt: Date; endsAt: Date }): RepeatRule | null {
  if (giveaway.recurrence === "none") return null;
  if (giveaway.repeat) return giveaway.repeat;
  if (giveaway.recurrence === "monthly") return null;
  const { day, time } = localTime(giveaway.startsAt.getTime(), "UTC");
  const weekly = giveaway.recurrence === "weekly";
  return {
    unit: weekly ? "week" : "day",
    every: 1,
    weekdays: weekly ? [weekdayOf(day)] : [],
    monthDay: null,
    time,
    timeZone: "UTC",
    durationMs: Math.max(60_000, giveaway.endsAt.getTime() - giveaway.startsAt.getTime()),
    maxRuns: null,
    until: null,
  };
}

// -- Wording --------------------------------------------------------------------------------------

export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** "every 2 weeks on Monday and Friday", to follow "Repeats" or "Runs again". */
export function describeRepeat(rule: Pick<RepeatRule, "unit" | "every" | "weekdays" | "monthDay">): string {
  if (rule.unit === "day") return rule.every === 1 ? "every day" : `every ${rule.every} days`;
  if (rule.unit === "month") {
    const on = rule.monthDay === 31 ? "the last day" : `the ${ordinal(rule.monthDay ?? 1)}`;
    return `${rule.every === 1 ? "every month" : `every ${rule.every} months`} on ${on}`;
  }
  const days = [...rule.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => WEEKDAY_NAMES[d] ?? "");
  if (rule.every === 1 && days.length === 7) return "every day";
  const list = days.length > 1 ? `${days.slice(0, -1).join(", ")} and ${days[days.length - 1]}` : (days[0] ?? "");
  return rule.every === 1 ? `every ${list}` : `every ${rule.every} weeks on ${list}`;
}
