import type { Track } from "lavalink-client";
import { getLogger } from "../core/logger.js";
import { getLavalinkManager, isLavalinkConfigured } from "../plugins/music/functions/manager.js";
import {
  addTrackToPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylistTracks,
  getSharedPlaylist,
  listPlaylists,
  normalizePlaylistName,
  removeTrackFromPlaylist,
  renamePlaylist,
  reorderPlaylistTracks,
  savePlaylist,
  setPlaylistShared,
  type PlaylistRow,
  type PlaylistTrackRow,
} from "../plugins/music/functions/playlistStore.js";

import { normalizeYoutubeUrl } from "../plugins/music/radio/youtube.js";

const log = getLogger("bridge");

const MAX_PLAYLISTS_PER_USER = 25;
const MAX_PLAYLIST_TRACKS = 200;

export type WebPlaylistTrack = {
  id: number;
  encoded: string | null;
  title: string;
  author: string | null;
  uri: string | null;
  artworkUrl: string | null;
  durationMs: number;
};

export type WebPlaylist = {
  id: number;
  name: string;
  trackCount: number;
  durationMs: number;
  updatedAt: string;
  /** In its share link; null while it isn't shared. */
  shareCode: string | null;
};

/** What anyone with the link sees. It never says whose playlist it is. */
export type WebSharedPlaylist = Pick<WebPlaylist, "name" | "trackCount" | "durationMs"> & { tracks: WebPlaylistTrack[] };

export type WebPlaylistDetail = WebPlaylist & { tracks: WebPlaylistTrack[] };

export type WebPlaylistTrackInput = {
  encoded: string | null;
  title: string;
  author: string | null;
  uri: string | null;
  artworkUrl: string | null;
  durationMs: number;
};

function toWebPlaylist(row: PlaylistRow, tracks: PlaylistTrackRow[]): WebPlaylist {
  return {
    id: row.id,
    name: row.name,
    trackCount: tracks.length,
    durationMs: tracks.reduce((sum, t) => sum + t.durationMs, 0),
    updatedAt: row.updatedAt.toISOString(),
    shareCode: row.shareCode,
  };
}

function toWebPlaylistTrack(row: PlaylistTrackRow): WebPlaylistTrack {
  return {
    id: row.id,
    encoded: row.encoded,
    title: row.title,
    author: row.artist,
    uri: row.uri,
    artworkUrl: row.artworkUrl,
    durationMs: row.durationMs,
  };
}

/** Reconstructs a minimal Lavalink Track from a web-supplied track input — same shape webMusic.ts's
 *  fromWebTrack builds, just without a real requester (playlists aren't tied to a queue action). */
function toLavalinkTrack(input: WebPlaylistTrackInput): Track {
  return {
    encoded: input.encoded ?? "",
    info: {
      identifier: input.encoded ?? "",
      title: input.title,
      author: input.author ?? "",
      duration: input.durationMs,
      artworkUrl: input.artworkUrl,
      uri: input.uri ?? "",
      sourceName: "http" as Track["info"]["sourceName"],
      isSeekable: true,
      isStream: false,
      isrc: null,
    },
    pluginInfo: {},
    requester: { id: "" },
  };
}

export async function listWebPlaylists(userId: string): Promise<WebPlaylist[]> {
  const rows = await listPlaylists(userId);
  return Promise.all(rows.map(async (row) => toWebPlaylist(row, await getPlaylistTracks(row.id))));
}

export async function getWebPlaylist(userId: string, name: string): Promise<WebPlaylistDetail | null> {
  const row = await getPlaylist(userId, name);
  if (!row) return null;
  const tracks = await getPlaylistTracks(row.id);
  return { ...toWebPlaylist(row, tracks), tracks: tracks.map(toWebPlaylistTrack) };
}

export type WebPlaylistResult =
  | { ok: true; playlist: WebPlaylistDetail }
  | { ok: false; status: number; error: string };

export async function createWebPlaylist(
  userId: string,
  name: string,
  tracks: WebPlaylistTrackInput[],
): Promise<WebPlaylistResult> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, status: 400, error: "Give the playlist a name." };
  if (tracks.length === 0) return { ok: false, status: 400, error: "Add at least one track." };
  if (tracks.length > MAX_PLAYLIST_TRACKS) {
    return { ok: false, status: 400, error: `A playlist can hold at most ${MAX_PLAYLIST_TRACKS} tracks.` };
  }
  const existing = await listPlaylists(userId);
  if (existing.length >= MAX_PLAYLISTS_PER_USER) {
    return { ok: false, status: 400, error: `You can save at most ${MAX_PLAYLISTS_PER_USER} playlists.` };
  }

  const result = await savePlaylist(userId, trimmed, tracks.map(toLavalinkTrack));
  if (!result.ok) {
    return {
      ok: false,
      status: 409,
      error: `You already have a playlist named "${normalizePlaylistName(trimmed)}".`,
    };
  }
  const detail = await getWebPlaylist(userId, trimmed);
  if (!detail) return { ok: false, status: 500, error: "Playlist saved but couldn't be reloaded." };
  return { ok: true, playlist: detail };
}

export async function deleteWebPlaylist(
  userId: string,
  name: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const result = await deletePlaylist(userId, name);
  if (!result.ok) return { ok: false, status: 404, error: "Playlist not found." };
  return { ok: true };
}

export async function renameWebPlaylist(
  userId: string,
  oldName: string,
  newName: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!newName.trim()) return { ok: false, status: 400, error: "Give the playlist a name." };
  const result = await renamePlaylist(userId, oldName, newName);
  if (!result.ok) {
    return result.reason === "not_found"
      ? { ok: false, status: 404, error: "Playlist not found." }
      : { ok: false, status: 409, error: "You already have a playlist with that name." };
  }
  return { ok: true };
}

export async function addWebPlaylistTrack(
  userId: string,
  name: string,
  track: WebPlaylistTrackInput,
): Promise<WebPlaylistResult> {
  const playlist = await getPlaylist(userId, name);
  if (!playlist) return { ok: false, status: 404, error: "Playlist not found." };
  const tracks = await getPlaylistTracks(playlist.id);
  if (tracks.length >= MAX_PLAYLIST_TRACKS) {
    return { ok: false, status: 400, error: `A playlist can hold at most ${MAX_PLAYLIST_TRACKS} tracks.` };
  }
  await addTrackToPlaylist(playlist.id, toLavalinkTrack(track));
  const detail = await getWebPlaylist(userId, name);
  if (!detail) return { ok: false, status: 500, error: "Couldn't reload the playlist." };
  return { ok: true, playlist: detail };
}

export async function removeWebPlaylistTrack(
  userId: string,
  name: string,
  trackId: number,
): Promise<WebPlaylistResult> {
  const playlist = await getPlaylist(userId, name);
  if (!playlist) return { ok: false, status: 404, error: "Playlist not found." };
  await removeTrackFromPlaylist(playlist.id, trackId);
  const detail = await getWebPlaylist(userId, name);
  if (!detail) return { ok: false, status: 500, error: "Couldn't reload the playlist." };
  return { ok: true, playlist: detail };
}

/** `trackIds`: every track in the playlist, in the new order. */
export async function reorderWebPlaylist(userId: string, name: string, trackIds: unknown): Promise<WebPlaylistResult> {
  const playlist = await getPlaylist(userId, name);
  if (!playlist) return { ok: false, status: 404, error: "Playlist not found." };
  if (!Array.isArray(trackIds) || trackIds.length > MAX_PLAYLIST_TRACKS || !trackIds.every((id) => Number.isSafeInteger(id))) {
    return { ok: false, status: 400, error: "trackIds is required" };
  }
  if (!reorderPlaylistTracks(playlist.id, trackIds as number[])) {
    return { ok: false, status: 409, error: "This playlist was changed somewhere else. Open it again to see the latest." };
  }
  const detail = await getWebPlaylist(userId, name);
  return detail ? { ok: true, playlist: detail } : { ok: false, status: 500, error: "Couldn't reload the playlist." };
}

/** Turns a playlist's share link on or off. */
export async function shareWebPlaylist(userId: string, name: string, shared: boolean): Promise<{ ok: true; shareCode: string | null } | { ok: false; status: number; error: string }> {
  const playlist = await getPlaylist(userId, name);
  if (!playlist) return { ok: false, status: 404, error: "Playlist not found." };
  return { ok: true, shareCode: setPlaylistShared(playlist, shared) };
}

export async function getWebSharedPlaylist(code: string): Promise<WebSharedPlaylist | null> {
  const row = getSharedPlaylist(code);
  if (!row) return null;
  const tracks = await getPlaylistTracks(row.id);
  const { name, trackCount, durationMs } = toWebPlaylist(row, tracks);
  return { name, trackCount, durationMs, tracks: tracks.map(toWebPlaylistTrack) };
}

export type WebPlaylistImport = {
  name: string;
  tracks: WebPlaylistSearchTrack[];
  /** Live streams and repeats left out, and songs past the most a playlist can hold. */
  skipped: number;
};

const thumbnail = (track: Track): string | null =>
  track.info.artworkUrl ?? (/^[\w-]{11}$/.test(track.info.identifier) ? `https://i.ytimg.com/vi/${track.info.identifier}/mqdefault.jpg` : null);

/** Reads a YouTube playlist from its link. Nothing is saved: the player shows it as a new playlist to look over first. */
export async function importWebPlaylist(link: string): Promise<{ ok: true; playlist: WebPlaylistImport } | { ok: false; status: number; error: string }> {
  const fail = (status: number, error: string) => ({ ok: false as const, status, error });
  const url = normalizeYoutubeUrl(link.slice(0, 500));
  const listId = url ? new URL(url).searchParams.get("list") : null;
  if (!listId || !/^[\w-]{2,80}$/.test(listId)) return fail(400, "Paste a link to a YouTube or YouTube Music playlist.");
  if (!isLavalinkConfigured()) return fail(503, "Music isn't configured on this bot yet.");
  const node = getLavalinkManager().nodeManager.leastUsedNodes()[0];
  if (!node) return fail(503, "No music node is connected right now.");
  let result: Awaited<ReturnType<typeof node.search>>;
  try {
    // The playlist itself, even when the link is to one video inside it.
    result = await node.search({ query: `https://www.youtube.com/playlist?list=${listId}` }, { id: "web" });
  } catch (error) {
    log.error("Playlist import failed:", error);
    return fail(502, "YouTube couldn't be reached. Try again in a moment.");
  }
  const found = result.loadType === "playlist" ? result.tracks : [];
  const seen = new Set<string>();
  const tracks: WebPlaylistSearchTrack[] = [];
  for (const track of found) {
    if ("resolve" in track || !track.encoded || track.info.isStream || seen.has(track.info.identifier) || tracks.length >= MAX_PLAYLIST_TRACKS) continue;
    seen.add(track.info.identifier);
    tracks.push({
      encoded: track.encoded,
      title: track.info.title,
      author: track.info.author || null,
      uri: track.info.uri || null,
      artworkUrl: thumbnail(track as Track),
      durationMs: track.info.duration,
      sourceName: track.info.sourceName,
    });
  }
  if (tracks.length === 0) return fail(404, "Nothing could be read from that playlist. It may be private, empty or removed.");
  const name = normalizePlaylistName((result as { playlist?: { name?: string } | null }).playlist?.name ?? "");
  return { ok: true, playlist: { name, tracks, skipped: found.length - tracks.length } };
}

export type WebPlaylistSearchTrack = {
  encoded: string;
  title: string;
  author: string | null;
  uri: string | null;
  artworkUrl: string | null;
  durationMs: number;
  sourceName: string;
};

/** Search for tracks to build a playlist with — deliberately NOT tied to any guild's active
 *  player (unlike the guild music player's own search), since playlist management lives on the
 *  account page with no guild/voice context at all. Picks any connected Lavalink node directly. */
export async function searchForPlaylist(
  query: string,
): Promise<{ tracks: WebPlaylistSearchTrack[] } | { error: string; status: number }> {
  if (!isLavalinkConfigured()) return { error: "Music isn't configured on this bot yet.", status: 503 };
  const trimmed = query.trim();
  if (!trimmed) return { tracks: [] };

  const node = getLavalinkManager().nodeManager.leastUsedNodes()[0];
  if (!node) return { error: "No music node is connected right now.", status: 503 };

  try {
    const result = await node.search({ query: trimmed }, { id: "web" });
    if (result.loadType === "error" || result.loadType === "empty") return { tracks: [] };
    const resolved = result.tracks.filter((t): t is Track => !("resolve" in t));
    return {
      tracks: resolved.slice(0, 10).map((t) => ({
        encoded: t.encoded ?? "",
        title: t.info.title,
        author: t.info.author || null,
        uri: t.info.uri || null,
        artworkUrl: t.info.artworkUrl,
        durationMs: t.info.duration,
        sourceName: t.info.sourceName,
      })),
    };
  } catch (error) {
    log.error("Playlist search failed:", error);
    return { error: "Search failed.", status: 502 };
  }
}
