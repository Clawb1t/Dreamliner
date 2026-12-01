/**
 * Members who turned off being recorded everywhere (Clips v2). Read on the hot receive path, so
 * the whole set lives in memory: loaded once from `clip_recording_optouts`, then kept in step on
 * every change. Turning it on also drops anything already buffered for that person in every live
 * session, so it takes effect immediately.
 */

import { eq } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { clipRecordingOptouts } from "../../../db/schema.js";

let optedOut: Set<string> | null = null;
const listeners = new Set<(userId: string) => void>();

function load(): Set<string> {
  if (!optedOut) {
    const rows = getDb().select({ userId: clipRecordingOptouts.userId }).from(clipRecordingOptouts).all();
    optedOut = new Set(rows.map((r) => r.userId));
  }
  return optedOut;
}

export function isRecordingOptedOut(userId: string): boolean {
  return load().has(userId);
}

/** Called whenever someone opts out, so live sessions can drop their audio. */
export function onRecordingOptOut(listener: (userId: string) => void): void {
  listeners.add(listener);
}

export function setRecordingOptOut(userId: string, value: boolean): void {
  const set = load();
  const db = getDb();
  if (value) {
    db.insert(clipRecordingOptouts).values({ userId, createdAt: new Date() }).onConflictDoNothing().run();
    set.add(userId);
    for (const listener of listeners) {
      try {
        listener(userId);
      } catch {
        // A failing listener must not stop the opt-out from being saved.
      }
    }
  } else {
    db.delete(clipRecordingOptouts).where(eq(clipRecordingOptouts.userId, userId)).run();
    set.delete(userId);
  }
}

/** Test hook: forget the cached set so the next read reloads from the DB. */
export function resetRecordingOptOutCache(): void {
  optedOut = null;
}
