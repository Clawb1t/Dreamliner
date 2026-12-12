/**
 * The date and time format each person picked on the website (user_date_formats, migration 0178),
 * with their Discord language as the fallback. See ./format.ts.
 */
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { userDateFormats } from "../../db/schema.js";
import {
  DEFAULT_DATE_PREFS,
  conventionsForDiscordLocale,
  isClockStyle,
  isDateOrder,
  type ClockStyle,
  type DateOrder,
  type DatePrefs,
} from "./format.js";

export type DateFormatChoice = { order: DateOrder | null; clock: ClockStyle | null };

const MAX_CACHED = 20_000;
const cache = new Map<string, DateFormatChoice>();

export function getUserDateFormat(userId: string): DateFormatChoice {
  const hit = cache.get(userId);
  if (hit) return hit;
  let choice: DateFormatChoice = { order: null, clock: null };
  try {
    const row = getDb().select().from(userDateFormats).where(eq(userDateFormats.userId, userId)).get();
    if (row) choice = { order: isDateOrder(row.dateOrder) ? row.dateOrder : null, clock: isClockStyle(row.clock) ? row.clock : null };
  } catch {
    // A read failure just means "automatic".
  }
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(userId, choice);
  return choice;
}

/** Saves a choice; null for either part means automatic. Both null removes the row. */
export function setUserDateFormat(userId: string, choice: DateFormatChoice): DateFormatChoice {
  const clean: DateFormatChoice = { order: isDateOrder(choice.order) ? choice.order : null, clock: isClockStyle(choice.clock) ? choice.clock : null };
  if (!clean.order && !clean.clock) {
    getDb().delete(userDateFormats).where(eq(userDateFormats.userId, userId)).run();
  } else {
    const now = Date.now();
    getDb()
      .insert(userDateFormats)
      .values({ userId, dateOrder: clean.order, clock: clean.clock, updatedAt: now })
      .onConflictDoUpdate({ target: userDateFormats.userId, set: { dateOrder: clean.order, clock: clean.clock, updatedAt: now } })
      .run();
  }
  cache.set(userId, clean);
  return clean;
}

export function forgetUserDateFormat(userId: string): void {
  cache.delete(userId);
}

/**
 * The prefs to format dates for one person: what they chose on the website, else what their
 * Discord language implies (pass `interaction.locale`), else day-month-year with a 24-hour clock.
 */
export function datePrefsFor(userId: string | null | undefined, discordLocale?: string | null): DatePrefs {
  const choice = userId ? getUserDateFormat(userId) : { order: null, clock: null };
  const detected = conventionsForDiscordLocale(discordLocale) ?? DEFAULT_DATE_PREFS;
  return { order: choice.order ?? detected.order, clock: choice.clock ?? detected.clock };
}
