/** "Last night" means the moderator's night, so times go to and from Autopilot in their time zone. */

export function cleanTimeZone(zone: unknown): string {
  if (typeof zone !== "string" || !zone || zone.length > 60) return "UTC";
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** "2026-12-15 18:30" in the zone. */
export function localTime(ms: number, zone: string): string {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" });
    formatters.set(zone, formatter);
  }
  return formatter.format(ms);
}

/** The moment a zone's clock showed "YYYY-MM-DD HH:MM" (the time is optional). Null if it isn't one. */
export function parseLocalTime(value: unknown, zone: string): number | null {
  const match = typeof value === "string" ? /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d))?/.exec(value.trim()) : null;
  const wanted = match ? Date.parse(`${match[1]}T${match[2] ?? "00:00"}Z`) : NaN;
  if (Number.isNaN(wanted)) return null;
  // Twice, because the first guess can land on the other side of a clock change.
  let guess = wanted;
  for (let i = 0; i < 2; i++) guess += wanted - Date.parse(`${localTime(guess, zone).replace(" ", "T")}Z`);
  return guess;
}
