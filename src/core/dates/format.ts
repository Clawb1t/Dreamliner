/**
 * Locale-aware dates for the bot's own text and images (profile cards, charts, birthdays, Team
 * Control periods, giveaway end times). Mirrors the website's src/lib/dates/format.ts: the person's
 * saved choice (Settings > Language & region on the website), else their Discord language's
 * region ("en-US" -> 12/09, 3:05 PM; "en-GB" -> 09/12, 15:05).
 *
 * Discord `<t:...>` timestamps already show in each reader's own format, so prefer those in
 * messages; this is for text Discord can't localise (images, autocomplete, plain labels).
 * Public posts that many people read (birthday announcements, scheduled reports) keep the
 * unambiguous "9 December" style and don't need this.
 */
export type DateOrder = "dmy" | "mdy" | "ymd";
export type ClockStyle = "12h" | "24h";
export type DatePrefs = { order: DateOrder; clock: ClockStyle };

export const DATE_ORDERS: readonly DateOrder[] = ["dmy", "mdy", "ymd"];
export const CLOCK_STYLES: readonly ClockStyle[] = ["12h", "24h"];
export const DEFAULT_DATE_PREFS: DatePrefs = { order: "dmy", clock: "24h" };

export function isDateOrder(value: unknown): value is DateOrder {
  return typeof value === "string" && (DATE_ORDERS as readonly string[]).includes(value);
}

export function isClockStyle(value: unknown): value is ClockStyle {
  return typeof value === "string" && (CLOCK_STYLES as readonly string[]).includes(value);
}

const SAMPLE = Date.UTC(2026, 11, 9, 15, 5);
const conventionCache = new Map<string, DatePrefs | null>();

/** How a country writes dates (from CLDR via Intl): US -> mdy/12h, GB -> dmy/24h, JP -> ymd/24h. */
export function conventionsForRegion(region: string | null | undefined): DatePrefs | null {
  const code = (region ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  if (conventionCache.has(code)) return conventionCache.get(code) ?? null;
  let result: DatePrefs | null = null;
  try {
    const tag = `${new Intl.Locale(`und-${code}`).maximize().language}-${code}`;
    const order = new Intl.DateTimeFormat(tag, { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "UTC" })
      .formatToParts(SAMPLE)
      .filter((part) => part.type === "day" || part.type === "month" || part.type === "year")
      .map((part) => part.type[0])
      .join("");
    const cycle = new Intl.DateTimeFormat(tag, { hour: "numeric" }).resolvedOptions().hourCycle;
    if (isDateOrder(order)) result = { order, clock: cycle === "h12" || cycle === "h11" ? "12h" : "24h" };
  } catch {
    result = null;
  }
  conventionCache.set(code, result);
  return result;
}

/** A Discord locale ("en-US", "en-GB", "ja", "pt-BR") -> its likely region's conventions. */
export function conventionsForDiscordLocale(locale: string | null | undefined): DatePrefs | null {
  if (!locale) return null;
  try {
    return conventionsForRegion(new Intl.Locale(locale).maximize().region);
  } catch {
    return null;
  }
}

const ENGLISH_BY_ORDER: Record<DateOrder, string> = { dmy: "en-GB", mdy: "en-US", ymd: "en-SE" };

export type DateInput = Date | string | number | null | undefined;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

/**
 * Formats a date in English with the person's order and clock. Pass `timeZone` in options for a
 * zone; the default is UTC (the bot doesn't know where people are).
 */
export function formatDateFor(value: DateInput, options: Intl.DateTimeFormatOptions, prefs: DatePrefs, fallback = ""): string {
  if (value === null || value === undefined || value === "") return fallback;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  const hasTime = options.hour !== undefined || options.timeStyle !== undefined;
  const resolved: Intl.DateTimeFormatOptions = {
    timeZone: "UTC",
    ...options,
    ...(hasTime ? { hour12: undefined, hourCycle: prefs.clock === "12h" ? "h12" : "h23" } : {}),
  };
  const locale = ENGLISH_BY_ORDER[prefs.order];
  const key = `${locale}|${JSON.stringify(resolved)}`;
  let fmt = formatterCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, resolved);
    if (formatterCache.size > 300) formatterCache.clear();
    formatterCache.set(key, fmt);
  }
  return fmt.format(date);
}

/** "9 Dec 2026" / "Dec 9, 2026". */
export function formatShortDate(value: DateInput, prefs: DatePrefs): string {
  return formatDateFor(value, { day: "numeric", month: "short", year: "numeric" }, prefs);
}

/** "9 December" / "December 9" (no year). */
export function formatDayMonthLong(value: DateInput, prefs: DatePrefs): string {
  return formatDateFor(value, { day: "numeric", month: "long" }, prefs);
}

/** "9 Dec" / "Dec 9". */
export function formatDayMonth(value: DateInput, prefs: DatePrefs): string {
  return formatDateFor(value, { day: "numeric", month: "short" }, prefs);
}

/** Chart axis label for a YYYY-MM-DD day: "9/12" / "12/9" / "12-09". */
export function formatChartDay(isoDate: string, prefs: DatePrefs): string {
  const [, month, day] = isoDate.split("-");
  const m = Number(month);
  const d = Number(day);
  if (prefs.order === "mdy") return `${m}/${d}`;
  if (prefs.order === "ymd") return `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return `${d}/${m}`;
}

/** "15:05" / "3:05 PM" (UTC unless a zone is given). */
export function formatClock(value: DateInput, prefs: DatePrefs, timeZone = "UTC"): string {
  return formatDateFor(value, { hour: "numeric", minute: "2-digit", timeZone }, prefs);
}
