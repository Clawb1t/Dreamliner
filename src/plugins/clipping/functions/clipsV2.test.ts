import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bucketPeaks, buildSpeechIntervals, combinePeaks, frameLevels, mixMonoTracks, normalisePeakLanes } from "./audioAnalysis.js";
import {
  effectiveRange,
  intervalsForVideo,
  matchTranscript,
  normaliseSearchText,
  parseEdit,
  segmentOnlyFromHidden,
  transcriptForVideo,
  validateClipEdit,
} from "./clipEdit.js";
import { buildZip, crc32 } from "./zip.js";
import { KeyedRenderQueue } from "./renderQueue.js";
import { enableExpression, layoutTiles } from "./render.js";
import { panelLengths } from "./panel.js";
import { shouldAutoRecord } from "./autoRecord.js";

const SR = 48000;

function toneTrack(totalMs: number, on: Array<[number, number]>, amplitude = 8000): Int16Array {
  const out = new Int16Array(Math.round((SR * totalMs) / 1000));
  for (const [a, b] of on) {
    for (let i = Math.round((a / 1000) * SR); i < Math.round((b / 1000) * SR); i++) out[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / SR) * amplitude);
  }
  return out;
}

describe("validateClipEdit", () => {
  const ctx = { originalDurationMs: 30_000, speakerIds: ["111", "222"] };

  it("accepts a trim inside the original and sorts and dedupes mutes", () => {
    const r = validateClipEdit({ trimStartMs: 1000.4, trimEndMs: 20_000, mutedUserIds: ["222", "111", "222"] }, ctx);
    assert.deepEqual(r, { ok: true, edit: { trimStartMs: 1000, trimEndMs: 20_000, mutedUserIds: ["111", "222"] } });
  });

  it("treats the full window with nobody muted as no edit", () => {
    assert.deepEqual(validateClipEdit({ trimStartMs: 0, trimEndMs: 30_000, mutedUserIds: [] }, ctx), { ok: true, edit: null });
    assert.deepEqual(validateClipEdit({}, ctx), { ok: true, edit: null });
  });

  it("rejects trims outside the window or shorter than 1 second", () => {
    assert.equal(validateClipEdit({ trimStartMs: -1, trimEndMs: 5000 }, ctx).ok, false);
    assert.equal(validateClipEdit({ trimStartMs: 0, trimEndMs: 30_001 }, ctx).ok, false);
    assert.equal(validateClipEdit({ trimStartMs: 5000, trimEndMs: 5999 }, ctx).ok, false);
    assert.equal(validateClipEdit({ trimStartMs: 5000, trimEndMs: 6000 }, ctx).ok, true);
    assert.equal(validateClipEdit({ trimStartMs: "a", trimEndMs: 6000 }, ctx).ok, false);
    assert.equal(validateClipEdit({ trimStartMs: Number.NaN }, ctx).ok, false);
  });

  it("only mutes people who speak in the clip", () => {
    assert.equal(validateClipEdit({ mutedUserIds: ["333"] }, ctx).ok, false);
    assert.equal(validateClipEdit({ mutedUserIds: "111" }, ctx).ok, false);
    assert.equal(validateClipEdit({ mutedUserIds: [111] }, ctx).ok, false);
  });

  it("round-trips through parseEdit and effectiveRange", () => {
    const r = validateClipEdit({ trimStartMs: 2000, trimEndMs: 9000, mutedUserIds: ["111"] }, ctx);
    assert.ok(r.ok && r.edit);
    const parsed = parseEdit(JSON.stringify(r.edit));
    assert.deepEqual(parsed, r.edit);
    assert.deepEqual(effectiveRange(parsed, 30_000), { startMs: 2000, endMs: 9000 });
    assert.deepEqual(effectiveRange(null, 30_000), { startMs: 0, endMs: 30_000 });
    assert.equal(parseEdit("not json"), null);
  });
});

describe("speech intervals", () => {
  it("finds talk runs, bridges short pauses and drops blips", () => {
    const track = toneTrack(5000, [
      [500, 1200],
      [1400, 2000], // 200ms pause: bridged
      [3000, 3060], // 60ms blip: dropped
      [4000, 4600],
    ]);
    const levels = frameLevels(track, SR, 20);
    assert.equal(levels.length, 250);
    const intervals = buildSpeechIntervals(levels, 20, 5000);
    assert.deepEqual(intervals, [
      { startMs: 500, endMs: 2000 },
      { startMs: 4000, endMs: 4600 },
    ]);
  });

  it("keeps a run that lasts to the end of the window, capped at the window", () => {
    const track = toneTrack(1000, [[600, 1000]]);
    assert.deepEqual(buildSpeechIntervals(frameLevels(track, SR, 20), 20, 1000), [{ startMs: 600, endMs: 1000 }]);
  });

  it("returns nothing for silence or quiet noise", () => {
    assert.deepEqual(buildSpeechIntervals(frameLevels(new Int16Array(SR), SR, 20), 20, 1000), []);
    const quiet = toneTrack(1000, [[0, 1000]], 100);
    assert.deepEqual(buildSpeechIntervals(frameLevels(quiet, SR, 20), 20, 1000), []);
  });
});

describe("waveform peaks", () => {
  it("buckets peak amplitude per 50ms, padded to the window length", () => {
    const samples = new Int16Array(SR / 10); // 100ms
    samples[100] = 16384; // first bucket
    samples[2400 + 5] = -32768; // second bucket
    const peaks = bucketPeaks(samples, SR, 50, 200);
    assert.equal(peaks.length, 4);
    assert.equal(peaks[0], 0.5);
    assert.equal(peaks[1], 1);
    assert.equal(peaks[2], 0);
    assert.equal(peaks[3], 0);
  });

  it("normalises all lanes by the same factor and combines by loudest lane", () => {
    const lanes = normalisePeakLanes([
      [0.1, 0.25],
      [0.5, 0],
    ]);
    assert.deepEqual(lanes, [
      [0.2, 0.5],
      [1, 0],
    ]);
    assert.deepEqual(combinePeaks(lanes, 3), [1, 0.5, 0]);
    assert.deepEqual(normalisePeakLanes([[0, 0]]), [[0, 0]]);
  });

  it("mixes mono tracks without halving a lone speaker", () => {
    const a = Int16Array.from([1000, 1000, 0]);
    const b = Int16Array.from([3000, 0, 0]);
    assert.deepEqual([...mixMonoTracks([a, b], 3)], [2000, 1000, 0]);
  });
});

describe("transcript on the video timeline", () => {
  const transcript = [
    { startMs: 0, endMs: 2000, text: "Alpha talks" },
    { startMs: 3000, endMs: 5000, text: "Bravo talks" },
    { startMs: 6000, endMs: 8000, text: "Both talk" },
    { startMs: 9000, endMs: 9500, text: "Nobody detected" },
  ];
  const speech = [
    { userId: "A", startMs: 0, endMs: 2000 },
    { userId: "B", startMs: 3000, endMs: 5000 },
    { userId: "A", startMs: 6000, endMs: 7000 },
    { userId: "B", startMs: 7000, endMs: 8000 },
  ];

  it("hides lines only hidden speakers said, keeps mixed and unattributed lines", () => {
    const hidden = new Set(["B"]);
    assert.equal(segmentOnlyFromHidden(transcript[1]!, speech, hidden), true);
    assert.equal(segmentOnlyFromHidden(transcript[2]!, speech, hidden), false);
    assert.equal(segmentOnlyFromHidden(transcript[3]!, speech, hidden), false);
    assert.equal(segmentOnlyFromHidden(transcript[1]!, speech, new Set()), false);
  });

  it("trims and shifts to the video's start", () => {
    const out = transcriptForVideo(transcript, { range: { startMs: 1000, endMs: 7000 }, speech, hiddenUserIds: new Set(["B"]) });
    assert.deepEqual(out, [
      { startMs: 0, endMs: 1000, text: "Alpha talks" },
      { startMs: 5000, endMs: 6000, text: "Both talk" },
    ]);
  });

  it("shifts talk intervals for the speaking highlight", () => {
    assert.deepEqual(
      intervalsForVideo(
        [
          { startMs: 0, endMs: 2000 },
          { startMs: 6000, endMs: 9000 },
        ],
        { startMs: 1000, endMs: 7000 },
      ),
      [
        { startMs: 0, endMs: 1000 },
        { startMs: 5000, endMs: 6000 },
      ],
    );
  });
});

describe("transcript search", () => {
  const segments = [
    { startMs: 0, endMs: 1000, text: "Let's go to the café tomorrow" },
    { startMs: 1000, endMs: 2000, text: "Tomorrow is fine, let's GO." },
    { startMs: 2000, endMs: 3000, text: "Something else entirely" },
  ];

  it("normalises case, accents and punctuation", () => {
    assert.equal(normaliseSearchText("  Café, TOMORROW!! "), "cafe tomorrow");
  });

  it("matches the phrase, or every word in one segment", () => {
    assert.deepEqual(
      matchTranscript(segments, "cafe").map((s) => s.startMs),
      [0],
    );
    assert.deepEqual(
      matchTranscript(segments, "let's go").map((s) => s.startMs),
      [0, 1000],
    );
    assert.deepEqual(
      matchTranscript(segments, "tomorrow go").map((s) => s.startMs),
      [0, 1000],
    );
    assert.deepEqual(matchTranscript(segments, "pizza"), []);
    assert.deepEqual(matchTranscript(segments, "!!"), []);
  });
});

describe("zip", () => {
  it("computes the standard CRC-32", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });

  it("writes a stored archive with local headers, central directory and end record", () => {
    const zip = buildZip([
      { name: "a.ogg", data: Buffer.from("hello") },
      { name: "b.ogg", data: Buffer.from("world!") },
    ]);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    assert.equal(zip.readUInt16LE(end + 10), 2);
    const centralOffset = zip.readUInt32LE(end + 16);
    assert.equal(zip.readUInt32LE(centralOffset), 0x02014b50);
    assert.ok(zip.includes(Buffer.from("hello")) && zip.includes(Buffer.from("world!")));
  });
});

describe("render queue", () => {
  it("never runs a key twice at once and re-runs once for requests made mid-render", async () => {
    let running = 0;
    let maxRunning = 0;
    const runs: string[] = [];
    let release: (() => void) | null = null;
    const queue = new KeyedRenderQueue(async (key) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      runs.push(key);
      if (runs.length === 1) await new Promise<void>((r) => (release = r));
      running--;
    }, 1);

    const first = queue.request("a");
    await new Promise((r) => setImmediate(r));
    const second = queue.request("a");
    const third = queue.request("a");
    assert.equal(queue.hasPendingRerun("a"), true);
    release!();
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(await third, true);
    assert.deepEqual(runs, ["a", "a"]);
    assert.equal(maxRunning, 1);
  });

  it("reports failures and keeps going", async () => {
    const queue = new KeyedRenderQueue(async (key) => {
      if (key === "bad") throw new Error("nope");
    }, 1);
    assert.equal(await queue.request("bad"), false);
    assert.equal(await queue.request("good"), true);
  });
});

describe("layout and panel", () => {
  it("lays out 1 to 12 tiles inside the frame without overlap", () => {
    for (let n = 1; n <= 12; n++) {
      const tiles = layoutTiles(n);
      assert.equal(tiles.length, n);
      for (const t of tiles) {
        assert.ok(t.cx - t.d / 2 >= 0 && t.cx + t.d / 2 <= 1280, `n=${n} x`);
        assert.ok(t.cy - t.d / 2 >= 0 && t.cy + t.d / 2 + 44 <= 720 - 150 + 20, `n=${n} y`);
      }
      for (let i = 0; i < tiles.length; i++) {
        for (let j = i + 1; j < tiles.length; j++) {
          const a = tiles[i]!;
          const b = tiles[j]!;
          assert.ok(Math.hypot(a.cx - b.cx, a.cy - b.cy) >= a.d, `n=${n} overlap ${i},${j}`);
        }
      }
    }
  });

  it("builds overlay enable expressions in seconds", () => {
    assert.equal(
      enableExpression([
        { startMs: 0, endMs: 1500 },
        { startMs: 2000, endMs: 2250 },
      ]),
      "between(t,0.000,1.500)+between(t,2.000,2.250)",
    );
  });

  it("only offers clip lengths up to clip_max_seconds", () => {
    assert.deepEqual(panelLengths(300), [30, 60, 120, 300]);
    assert.deepEqual(panelLengths(240), [30, 60, 120]);
    assert.deepEqual(panelLengths(30), [30]);
  });

  it("auto-records only in watched channels with enough members", () => {
    const config = { auto_record: true, auto_record_min_members: 2, auto_record_channels: [] as string[] };
    assert.equal(shouldAutoRecord(config, { id: "1", humans: 2, isAfk: false }), true);
    assert.equal(shouldAutoRecord(config, { id: "1", humans: 1, isAfk: false }), false);
    assert.equal(shouldAutoRecord(config, { id: "1", humans: 5, isAfk: true }), false);
    assert.equal(shouldAutoRecord({ ...config, auto_record: false }, { id: "1", humans: 5, isAfk: false }), false);
    assert.equal(shouldAutoRecord({ ...config, auto_record_channels: ["2"] }, { id: "1", humans: 5, isAfk: false }), false);
    assert.equal(shouldAutoRecord({ ...config, auto_record_channels: ["1"] }, { id: "1", humans: 5, isAfk: false }), true);
  });
});
