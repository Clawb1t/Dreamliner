/**
 * Clips v2 edit settings and the timeline maths around them. Pure: no DB, no ffmpeg.
 *
 * Two timelines exist:
 * - the original window (stems, speech.json, waveform, edit settings), and
 * - the current video (after trim), which is what `transcript` and search matches use, so a
 *   player can seek straight to them.
 */

import type { SpeechInterval } from "./audioAnalysis.js";

export type ClipEdit = { trimStartMs: number; trimEndMs: number; mutedUserIds: string[] };
export type TranscriptSegment = { startMs: number; endMs: number; text: string };

export const MIN_CLIP_LENGTH_MS = 1000;

export type EditValidation = { ok: true; edit: ClipEdit | null } | { ok: false; error: string };

/**
 * Checks a requested edit against the original window. Returns `edit: null` when the request is
 * the same as the original (full length, nobody muted), so "no edit" has one representation.
 */
export function validateClipEdit(
  input: { trimStartMs?: unknown; trimEndMs?: unknown; mutedUserIds?: unknown },
  context: { originalDurationMs: number; speakerIds: string[] },
): EditValidation {
  const { originalDurationMs, speakerIds } = context;
  const start = input.trimStartMs === undefined ? 0 : input.trimStartMs;
  const end = input.trimEndMs === undefined ? originalDurationMs : input.trimEndMs;
  if (typeof start !== "number" || !Number.isFinite(start)) return { ok: false, error: "trimStartMs must be a number." };
  if (typeof end !== "number" || !Number.isFinite(end)) return { ok: false, error: "trimEndMs must be a number." };

  const trimStartMs = Math.round(start);
  const trimEndMs = Math.round(end);
  if (trimStartMs < 0) return { ok: false, error: "The start can't be before the beginning of the clip." };
  if (trimEndMs > originalDurationMs) return { ok: false, error: "The end can't be after the end of the clip." };
  if (trimEndMs - trimStartMs < MIN_CLIP_LENGTH_MS) return { ok: false, error: "A clip needs to be at least 1 second long." };

  const rawMuted = input.mutedUserIds === undefined ? [] : input.mutedUserIds;
  if (!Array.isArray(rawMuted) || rawMuted.some((id) => typeof id !== "string")) {
    return { ok: false, error: "mutedUserIds must be a list of user ids." };
  }
  const speakers = new Set(speakerIds);
  const mutedUserIds = [...new Set(rawMuted as string[])];
  if (mutedUserIds.some((id) => !speakers.has(id))) return { ok: false, error: "You can only mute people who speak in this clip." };
  mutedUserIds.sort();

  if (trimStartMs === 0 && trimEndMs === originalDurationMs && mutedUserIds.length === 0) return { ok: true, edit: null };
  return { ok: true, edit: { trimStartMs, trimEndMs, mutedUserIds } };
}

export function parseEdit(raw: string | null | undefined): ClipEdit | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ClipEdit>;
    if (typeof value.trimStartMs !== "number" || typeof value.trimEndMs !== "number") return null;
    return {
      trimStartMs: value.trimStartMs,
      trimEndMs: value.trimEndMs,
      mutedUserIds: Array.isArray(value.mutedUserIds) ? value.mutedUserIds.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return null;
  }
}

/** The [start, end) of the original window the current video covers. */
export function effectiveRange(edit: ClipEdit | null, originalDurationMs: number): { startMs: number; endMs: number } {
  if (!edit) return { startMs: 0, endMs: originalDurationMs };
  return {
    startMs: Math.max(0, Math.min(edit.trimStartMs, originalDurationMs)),
    endMs: Math.max(0, Math.min(edit.trimEndMs, originalDurationMs)),
  };
}

/**
 * Whether a transcript segment should be hidden because the only people talking during it are
 * hidden (muted or removed). A segment nobody's interval covers is kept: the transcript isn't
 * per speaker, so without evidence it stays.
 */
export function segmentOnlyFromHidden(
  segment: { startMs: number; endMs: number },
  speech: SpeechInterval[],
  hiddenUserIds: Set<string>,
): boolean {
  if (hiddenUserIds.size === 0) return false;
  let anyHidden = false;
  for (const interval of speech) {
    if (interval.endMs <= segment.startMs || interval.startMs >= segment.endMs) continue;
    if (hiddenUserIds.has(interval.userId)) anyHidden = true;
    else return false;
  }
  return anyHidden;
}

/** Transcript on the original timeline -> what the current video shows: hidden speakers' lines
 *  dropped, then trimmed and shifted so 0 is the start of the video. */
export function transcriptForVideo(
  transcript: TranscriptSegment[],
  options: { range: { startMs: number; endMs: number }; speech: SpeechInterval[]; hiddenUserIds: Set<string> },
): TranscriptSegment[] {
  const { range, speech, hiddenUserIds } = options;
  const out: TranscriptSegment[] = [];
  for (const seg of transcript) {
    if (seg.endMs <= range.startMs || seg.startMs >= range.endMs) continue;
    if (segmentOnlyFromHidden(seg, speech, hiddenUserIds)) continue;
    const startMs = Math.max(seg.startMs, range.startMs) - range.startMs;
    const endMs = Math.min(seg.endMs, range.endMs) - range.startMs;
    if (endMs <= startMs) continue;
    out.push({ startMs, endMs, text: seg.text });
  }
  return out;
}

/** Talk intervals on the video's timeline (trimmed and shifted) for the speaking highlight. */
export function intervalsForVideo(
  intervals: Array<{ startMs: number; endMs: number }>,
  range: { startMs: number; endMs: number },
): Array<{ startMs: number; endMs: number }> {
  const out: Array<{ startMs: number; endMs: number }> = [];
  for (const iv of intervals) {
    if (iv.endMs <= range.startMs || iv.startMs >= range.endMs) continue;
    out.push({ startMs: Math.max(iv.startMs, range.startMs) - range.startMs, endMs: Math.min(iv.endMs, range.endMs) - range.startMs });
  }
  return out;
}

/** Lowercase, accents stripped, punctuation turned into spaces, whitespace collapsed. */
export function normaliseSearchText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Segments matching a search: the whole phrase in one segment, or failing that, every word of
 * the query in one segment. Returns the matching segments in order.
 */
export function matchTranscript(segments: TranscriptSegment[], query: string): TranscriptSegment[] {
  const needle = normaliseSearchText(query);
  if (!needle) return [];
  const words = needle.split(" ").filter(Boolean);
  const matches: TranscriptSegment[] = [];
  for (const seg of segments) {
    const hay = ` ${normaliseSearchText(seg.text)} `;
    if (hay.includes(needle) || words.every((w) => hay.includes(w))) matches.push(seg);
  }
  return matches;
}
