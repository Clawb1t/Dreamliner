import { cleanArtistName, cleanTrackTitle } from "./lyricsText.js";

/*
 * Lyrics for the Activity's player, from LRCLIB (free, no key). The website looks them up itself in
 * src/app/api/music/lyrics/route.ts, and the page can't reach that from inside Discord, so this is
 * the same search with the same answer shape. Keep the two in step.
 */

export type LyricLine = { timeMs: number; text: string };
export type LyricsResponse =
  | { found: false }
  | { found: true; synced: LyricLine[] | null; plain: string | null; instrumental: boolean; trackName: string; artistName: string };

type LrclibRecord = {
  trackName?: string;
  artistName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
};

const LRCLIB = "https://lrclib.net/api";
const USER_AGENT = "Dreamliner (+https://dreamliner.site)";
const CACHE_TTL_MS = 6 * 60 * 60_000;
const CACHE_MAX = 600;
const cache = new Map<string, { at: number; value: LyricsResponse }>();

/** Title and artist pairs worth trying, best first ("Artist - Song (Official Video)" is split). */
export function lyricsCandidates(title: string, author: string | null | undefined): { track: string; artist: string }[] {
  const out: { track: string; artist: string }[] = [];
  const add = (track: string, artist: string) => {
    const t = track.trim();
    const a = artist.trim();
    if (!t || out.some((c) => c.track.toLowerCase() === t.toLowerCase() && c.artist.toLowerCase() === a.toLowerCase())) return;
    out.push({ track: t, artist: a });
  };
  const artist = cleanArtistName(author);
  const dash = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) {
    const left = cleanArtistName(dash[1]!);
    const right = cleanTrackTitle(dash[2]!);
    add(right, left);
    if (artist && artist.toLowerCase() !== left.toLowerCase()) add(right, artist);
  }
  add(cleanTrackTitle(title), artist);
  return out.slice(0, 3);
}

/** Parses LRC text ("[01:23.45] line") into sorted lines. Lines without text are kept as pauses. */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const row of lrc.split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const text = row.replace(/\[[^\]]*\]/g, "").trim();
    for (const stamp of stamps) {
      const frac = stamp[3] ? Number(stamp[3].padEnd(3, "0").slice(0, 3)) : 0;
      lines.push({ timeMs: Number(stamp[1]) * 60_000 + Number(stamp[2]) * 1000 + frac, text });
    }
  }
  return lines.sort((a, b) => a.timeMs - b.timeMs);
}

async function lrclib<T>(path: string, params: Record<string, string>): Promise<T | null> {
  try {
    const res = await fetch(`${LRCLIB}${path}?${new URLSearchParams(params)}`, {
      headers: { "User-Agent": USER_AGENT, "Lrclib-Client": USER_AGENT },
      signal: AbortSignal.timeout(6_000),
    });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

function usable(record: LrclibRecord | null | undefined): record is LrclibRecord {
  return Boolean(record && (record.syncedLyrics?.trim() || record.plainLyrics?.trim() || record.instrumental));
}

/** Best search hit: synced over plain, and close to the track's own length when it's known. */
function pick(records: LrclibRecord[], durationSec: number | null): LrclibRecord | null {
  const [best] = records
    .filter(usable)
    .map((record) => {
      let score = record.syncedLyrics?.trim() ? 4 : 0;
      if (durationSec && typeof record.duration === "number") {
        const off = Math.abs(record.duration - durationSec);
        score += off <= 3 ? 6 : off <= 10 ? 2 : -6;
      }
      return { record, score };
    })
    .sort((a, b) => b.score - a.score);
  return best && best.score > -4 ? best.record : null;
}

function toResponse(record: LrclibRecord): LyricsResponse {
  const synced = record.syncedLyrics?.trim() ? parseLrc(record.syncedLyrics) : [];
  return {
    found: true,
    synced: synced.length ? synced : null,
    plain: record.plainLyrics?.trim() || null,
    instrumental: Boolean(record.instrumental),
    trackName: record.trackName ?? "",
    artistName: record.artistName ?? "",
  };
}

async function search(params: Record<string, string>, durationSec: number | null): Promise<LyricsResponse | null> {
  const hits = await lrclib<LrclibRecord[]>("/search", params);
  const best = Array.isArray(hits) ? pick(hits.slice(0, 20), durationSec) : null;
  return best ? toResponse(best) : null;
}

async function lookUp(title: string, artist: string, durationSec: number | null): Promise<LyricsResponse> {
  const candidates = lyricsCandidates(title, artist);
  for (const c of candidates) {
    if (!c.artist) continue;
    const exact = await lrclib<LrclibRecord>("/get", { track_name: c.track, artist_name: c.artist, ...(durationSec ? { duration: String(durationSec) } : {}) });
    if (usable(exact)) return toResponse(exact);
  }
  for (const c of candidates) {
    const found = await search(c.artist ? { track_name: c.track, artist_name: c.artist } : { q: c.track }, durationSec);
    if (found) return found;
  }
  const first = candidates[0];
  return (first && (await search({ q: `${first.artist} ${first.track}`.trim() }, durationSec))) || { found: false };
}

const keyOf = (title: string, artist: string, durationSec: number | null) => `${title.toLowerCase()}|${artist.toLowerCase()}|${durationSec ?? ""}`;

/** An answer already looked up, which doesn't count towards the member's limit. */
export function rememberedLyrics(title: string, artist: string, durationSec: number | null): LyricsResponse | null {
  const hit = cache.get(keyOf(title, artist, durationSec));
  return hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.value : null;
}

export async function findLyrics(title: string, artist: string, durationSec: number | null): Promise<LyricsResponse> {
  const value = await lookUp(title, artist, durationSec);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(keyOf(title, artist, durationSec), { at: Date.now(), value });
  return value;
}
