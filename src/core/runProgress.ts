/** Small text helpers shared by commands that work through lots of members and report progress. */

export const formatCount = (value: number): string => value.toLocaleString("en-GB");

export const unixSeconds = (ms: number): number => Math.round(ms / 1000);

/** "45 seconds", "3 minutes", "1 hour 20 min". */
export function roughDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return `${h} hour${h === 1 ? "" : "s"}${rest ? ` ${rest} min` : ""}`;
}

/** The finish time as a live Discord countdown, or a holding line until there's something to go on. */
export function finishLine(done: number, total: number, startedAt: number, now = Date.now()): string | null {
  if (done <= 0) return "Working out how long this will take…";
  if (done >= total) return null;
  const finish = unixSeconds(now + ((total - done) * (now - startedAt)) / done);
  return `Estimated finish: <t:${finish}:R> (<t:${finish}:t>)`;
}
