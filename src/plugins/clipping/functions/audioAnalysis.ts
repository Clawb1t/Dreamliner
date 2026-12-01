/**
 * Pure audio maths for Clips v2: per-frame loudness, talk intervals and waveform peaks. Kept free
 * of ffmpeg, Discord and the DB so it can be tested directly.
 *
 * Everything works on mono 16-bit samples (each speaker's stem is decoded to mono 48kHz).
 */

export type SpeechInterval = { userId: string; startMs: number; endMs: number };

export type IntervalOptions = {
  /** RMS (in 16-bit sample units) a frame needs to count as speech. ~300 is about -40 dBFS. */
  threshold: number;
  /** Gaps shorter than this between two speech runs are bridged into one interval. */
  mergeGapMs: number;
  /** Intervals shorter than this (after merging) are dropped as clicks and breaths. */
  minMs: number;
};

export const DEFAULT_INTERVAL_OPTIONS: IntervalOptions = { threshold: 300, mergeGapMs: 400, minMs: 150 };

/** RMS loudness of each `frameMs` slice of `samples` (the last partial slice included). */
export function frameLevels(samples: Int16Array, sampleRate: number, frameMs: number): number[] {
  const frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const levels: number[] = [];
  for (let start = 0; start < samples.length; start += frameSize) {
    const end = Math.min(samples.length, start + frameSize);
    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i]!;
      sumSquares += v * v;
    }
    levels.push(Math.sqrt(sumSquares / (end - start)));
  }
  return levels;
}

/**
 * Turns per-frame levels into talk intervals `[startMs, endMs)`: runs of frames above the
 * threshold, with short pauses bridged (so one sentence isn't twenty flickers of the avatar ring)
 * and very short blips dropped. `totalMs` caps the last interval at the end of the window.
 */
export function buildSpeechIntervals(
  levels: number[],
  frameMs: number,
  totalMs: number,
  options: IntervalOptions = DEFAULT_INTERVAL_OPTIONS,
): Array<{ startMs: number; endMs: number }> {
  const runs: Array<{ startMs: number; endMs: number }> = [];
  let runStart: number | null = null;
  for (let i = 0; i < levels.length; i++) {
    const loud = levels[i]! >= options.threshold;
    if (loud && runStart === null) runStart = i;
    if (!loud && runStart !== null) {
      runs.push({ startMs: runStart * frameMs, endMs: i * frameMs });
      runStart = null;
    }
  }
  if (runStart !== null) runs.push({ startMs: runStart * frameMs, endMs: levels.length * frameMs });

  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run.startMs - last.endMs < options.mergeGapMs) last.endMs = run.endMs;
    else merged.push({ ...run });
  }

  return merged
    .map((r) => ({ startMs: Math.max(0, Math.round(r.startMs)), endMs: Math.min(totalMs, Math.round(r.endMs)) }))
    .filter((r) => r.endMs - r.startMs >= options.minMs);
}

/** Peak absolute amplitude of each `bucketMs` slice, as 0 to 1 of full scale. */
export function bucketPeaks(samples: Int16Array, sampleRate: number, bucketMs: number, totalMs?: number): number[] {
  const bucketSize = Math.max(1, Math.round((sampleRate * bucketMs) / 1000));
  const count = totalMs !== undefined ? Math.ceil(totalMs / bucketMs) : Math.ceil(samples.length / bucketSize);
  const peaks = new Array<number>(count).fill(0);
  for (let b = 0; b < count; b++) {
    const start = b * bucketSize;
    const end = Math.min(samples.length, start + bucketSize);
    let peak = 0;
    for (let i = start; i < end; i++) {
      const v = Math.abs(samples[i]!);
      if (v > peak) peak = v;
    }
    peaks[b] = Math.min(1, peak / 32768);
  }
  return peaks;
}

/** The per-bucket loudest lane: what the mixed track's peaks look like for display. */
export function combinePeaks(lanes: number[][], count: number): number[] {
  const out = new Array<number>(count).fill(0);
  for (const lane of lanes) {
    for (let i = 0; i < count; i++) {
      const v = lane[i] ?? 0;
      if (v > out[i]!) out[i] = v;
    }
  }
  return out;
}

/**
 * Scales every lane by the same factor so the loudest bucket across all of them is 1 (quiet
 * clips still draw a readable waveform), rounded to 3 decimals to keep the JSON small.
 */
export function normalisePeakLanes(lanes: number[][]): number[][] {
  let max = 0;
  for (const lane of lanes) for (const v of lane) if (v > max) max = v;
  const scale = max > 0 ? 1 / max : 0;
  return lanes.map((lane) => lane.map((v) => Math.round(v * scale * 1000) / 1000));
}

/** Interleaved stereo s16le to mono Int16 (average of both channels). */
export function stereoToMono(pcm: Buffer): Int16Array {
  const frames = Math.floor(pcm.length / 4);
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = Math.round((pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2)) / 2);
  }
  return out;
}

/** A Node Buffer (s16le) viewed as Int16 samples, copying only when it isn't 2-byte aligned. */
export function bufferToInt16(buffer: Buffer): Int16Array {
  if (buffer.byteOffset % 2 === 0) return new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.length / 2));
  const copy = Buffer.from(buffer);
  return new Int16Array(copy.buffer, copy.byteOffset, Math.floor(copy.length / 2));
}

/**
 * Averages mono tracks where they overlap, the same way mixer.ts does for live audio: a lone
 * speaker keeps full volume and only genuinely overlapping samples are scaled to fit. Tracks are
 * added one at a time so only one speaker's samples need to be in memory at once.
 */
export class MonoMixer {
  private readonly sum: Int32Array;
  private readonly count: Uint8Array;

  constructor(private readonly totalSamples: number) {
    this.sum = new Int32Array(totalSamples);
    this.count = new Uint8Array(totalSamples);
  }

  add(track: Int16Array): void {
    const n = Math.min(this.totalSamples, track.length);
    for (let i = 0; i < n; i++) {
      const v = track[i]!;
      if (v !== 0) {
        this.sum[i] += v;
        if (this.count[i]! < 255) this.count[i]!++;
      }
    }
  }

  finish(): Int16Array {
    const out = new Int16Array(this.totalSamples);
    for (let i = 0; i < this.totalSamples; i++) {
      const c = this.count[i]!;
      const v = c > 1 ? this.sum[i]! / c : this.sum[i]!;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
    }
    return out;
  }
}

export function mixMonoTracks(tracks: Int16Array[], totalSamples: number): Int16Array {
  const mixer = new MonoMixer(totalSamples);
  for (const track of tracks) mixer.add(track);
  return mixer.finish();
}
