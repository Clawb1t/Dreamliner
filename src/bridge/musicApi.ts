import type { Guild } from "discord.js";
import {
  clearWebQueue,
  getWebMusicHistory,
  getWebMusicState,
  joinWebVoiceSession,
  moveWebQueueTrack,
  queueWebPlaylist,
  queueWebTrack,
  removeWebQueueTrack,
  searchWebMusic,
  setWebAutoplay,
  setWebFilter,
  setWebLoopMode,
  setWebVolume,
  shuffleWebQueue,
  stopWebPlayer,
  webSetPaused,
  webSkip,
  type WebActionResult,
  type WebMusicTrack,
} from "./webMusic.js";
import { getWebPlaylist } from "./webPlaylists.js";
import { getGuildRadios, webLeaveRadio, webTuneRadio } from "./webRadio.js";

/**
 * Everything the music player can ask for in one server, by the path after `/music/` ("" is the
 * player's state). The website reaches it through the dashboard bridge and the Discord Activity
 * through its own API (src/activity/api.ts), so both follow the same rules. The caller checks that
 * the member is in the server first; permissions, DJ mode and vote-skip are checked in here.
 */

export type MusicApiResult = { status: number; body: unknown };

export const MUSIC_API_READS = ["", "history", "search", "radios"] as const;
export const MUSIC_API_WRITES = [
  "queue",
  "queue/remove",
  "queue/move",
  "queue/clear",
  "queue/playlist",
  "skip",
  "pause",
  "stop",
  "shuffle",
  "loop",
  "volume",
  "filter",
  "join",
  "autoplay",
  "radio/tune",
  "radio/leave",
] as const;

const ok = (body: unknown): MusicApiResult => ({ status: 200, body });
const fail = (status: number, error: string): MusicApiResult => ({ status, body: { error } });
/** Passes a failure on, and answers `{ ok: true }` otherwise. */
const done = (result: WebActionResult): MusicApiResult => (result.ok ? ok({ ok: true }) : fail(result.status, result.error));
/** The same, but keeps the whole result (vote counts, how many tracks were queued). */
const detailed = (result: { ok: true } | { ok: false; status: number; error: string }): MusicApiResult =>
  result.ok ? ok(result) : fail(result.status, result.error);

export async function readMusicApi(guild: Guild, userId: string, action: string, query: URLSearchParams): Promise<MusicApiResult> {
  switch (action) {
    case "":
      return ok(await getWebMusicState(guild, userId));
    // Server listening history (newest first, at most 50).
    case "history":
      return ok(await getWebMusicHistory(guild));
    case "radios":
      return ok(await getGuildRadios(guild));
    case "search": {
      const result = await searchWebMusic(guild, userId, query.get("q")?.trim() ?? "");
      return "error" in result ? fail(result.status, result.error) : ok(result);
    }
    default:
      return fail(405, "Method not allowed");
  }
}

export async function writeMusicApi(guild: Guild, userId: string, action: string, body: Record<string, unknown>): Promise<MusicApiResult> {
  switch (action) {
    case "queue": {
      const track = body.track as WebMusicTrack | undefined;
      if (!track || typeof track.encoded !== "string" || !track.encoded) return fail(400, "track is required");
      // queueWebTrack logs this itself, with more about the track than a dashboard entry would have.
      return done(await queueWebTrack(guild, userId, track));
    }
    case "queue/remove":
      return done(await removeWebQueueTrack(guild, userId, Number(body.position)));
    case "queue/move":
      return done(await moveWebQueueTrack(guild, userId, Number(body.from), Number(body.to)));
    case "queue/clear":
      return done(await clearWebQueue(guild, userId));
    case "queue/playlist": {
      const name = typeof body.playlistName === "string" ? body.playlistName.trim() : "";
      if (!name) return fail(400, "playlistName is required");
      const playlist = await getWebPlaylist(userId, name);
      if (!playlist) return fail(404, "Playlist not found.");
      return detailed(await queueWebPlaylist(guild, userId, playlist.tracks));
    }
    case "skip":
      return detailed(await webSkip(guild, userId));
    case "pause":
      return done(await webSetPaused(guild, userId, Boolean(body.paused)));
    case "stop":
      return done(await stopWebPlayer(guild, userId));
    case "shuffle":
      return done(await shuffleWebQueue(guild, userId));
    case "volume":
      return done(await setWebVolume(guild, userId, Number(body.percent)));
    case "filter":
      return done(await setWebFilter(guild, userId, String(body.preset ?? "")));
    case "loop":
      return done(await setWebLoopMode(guild, userId, String(body.mode ?? "")));
    case "join":
      return done(await joinWebVoiceSession(guild, userId));
    case "autoplay":
      return done(await setWebAutoplay(guild, userId, Boolean(body.enabled)));
    case "radio/tune": {
      const stationId = typeof body.stationId === "string" ? body.stationId.trim() : "";
      if (!/^[a-z0-9]{8,32}$/.test(stationId)) return fail(400, "stationId is required");
      return detailed(await webTuneRadio(guild, userId, stationId));
    }
    case "radio/leave":
      return detailed(await webLeaveRadio(guild, userId));
    default:
      return fail(405, "Method not allowed");
  }
}
