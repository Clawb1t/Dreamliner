import type { Client, Guild } from "discord.js";
import { configManager } from "../config/manager.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { listMemberGuilds } from "../bridge/memberGuilds.js";
import { MUSIC_API_READS, MUSIC_API_WRITES, readMusicApi, writeMusicApi } from "../bridge/musicApi.js";
import { fetchMemberCached } from "../bridge/people.js";
import { getActiveUserMusicSession } from "../bridge/webMusic.js";
import {
  addWebPlaylistTrack,
  createWebPlaylist,
  deleteWebPlaylist,
  getWebPlaylist,
  getWebSharedPlaylist,
  importWebPlaylist,
  listWebPlaylists,
  removeWebPlaylistTrack,
  renameWebPlaylist,
  reorderWebPlaylist,
  searchForPlaylist,
  shareWebPlaylist,
  type WebPlaylistTrackInput,
} from "../bridge/webPlaylists.js";
import type { ActivityUser } from "./auth.js";
import { findLyrics, rememberedLyrics } from "./lyrics.js";
import { activitySiteUrl } from "./media.js";

/*
 * The Activity's music API. The page runs the website's own player, so these are the website's
 * paths with the same answers (`/api/guilds/<id>/music/...`, `/api/playlists`, ...). Every call is
 * made by a signed-in Discord user (auth.ts) and every server call checks they're a member there.
 */

export type ApiResult = { status: number; body: unknown };
export type ApiRequest = {
  client: Client;
  user: ActivityUser;
  method: string;
  path: string;
  query: URLSearchParams;
  /** Reads the JSON body ({} when there isn't one). */
  readBody: () => Promise<Record<string, unknown>>;
  /** True once this member has gone over `perMinute` for `key`. */
  limited: (key: string, perMinute: number) => boolean;
};

const ok = (body: unknown): ApiResult => ({ status: 200, body });
const fail = (status: number, error: string): ApiResult => ({ status, body: { error } });
const SLOW_DOWN = fail(429, "Slow down a little.");
const SNOWFLAKE = /^\d{17,20}$/;

async function memberGuild(client: Client, userId: string, guildId: string): Promise<{ guild: Guild } | { result: ApiResult }> {
  const guild = SNOWFLAKE.test(guildId) ? client.guilds.cache.get(guildId) : undefined;
  if (!guild) return { result: fail(404, "Dreamliner isn't in this server.") };
  // Remembered for a short while: the player asks for its state every few seconds.
  if (!(await fetchMemberCached(guild, userId))) return { result: fail(403, "You need to be a member of this server.") };
  return { guild };
}

/** GET /api/session: who's here, and whether this server has music turned on. */
async function getSession({ client, user, query }: ApiRequest): Promise<ApiResult> {
  const access = await memberGuild(client, user.id, query.get("guildId") ?? "");
  if ("result" in access) return access.result;
  const { guild } = access;
  if (!pluginEnabled(await configManager.getEffectiveConfig(guild.id), "music")) return fail(403, "Music is turned off in this server.");
  const member = await fetchMemberCached(guild, user.id);
  return ok({
    user: {
      id: user.id,
      name: member?.displayName || user.globalName || user.username,
      avatar: member?.displayAvatarURL({ extension: "png", size: 128 }) ?? null,
    },
    guild: { id: guild.id, name: guild.name },
    siteUrl: activitySiteUrl(),
  });
}

/** GET /api/music/lyrics?title=&artist=&duration= */
async function getLyrics({ query, limited }: ApiRequest): Promise<ApiResult> {
  const title = (query.get("title") ?? "").trim().slice(0, 200);
  const artist = (query.get("artist") ?? "").trim().slice(0, 120);
  const raw = Number(query.get("duration"));
  const duration = Number.isFinite(raw) && raw > 0 && raw < 3600 ? Math.round(raw) : null;
  if (!title) return fail(400, "title is required");
  const remembered = rememberedLyrics(title, artist, duration);
  if (remembered) return ok(remembered);
  if (limited("lyrics", 30)) return fail(429, "Too many lyric lookups. Try again in a moment.");
  return ok(await findLyrics(title, artist, duration));
}

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value ? value.slice(0, max) : null);

function playlistTrack(raw: unknown): WebPlaylistTrackInput | null {
  const track = raw as Record<string, unknown> | null | undefined;
  const title = text(track?.title, 300);
  if (!track || !title) return null;
  return {
    encoded: text(track.encoded, 8000),
    title,
    author: text(track.author, 300),
    uri: text(track.uri, 1000),
    artworkUrl: text(track.artworkUrl, 1000),
    durationMs: Number.isFinite(track.durationMs) ? Math.max(0, Number(track.durationMs)) : 0,
  };
}

/** More tracks than a playlist can hold, so asking for too many still gets the bot's own message. */
const MAX_SENT_TRACKS = 500;

const PLAYLIST_PATH = /^\/api\/playlists(?:\/([^/]+)(?:\/(tracks|order|share)(?:\/(\d{1,12}))?)?)?$/;
const SHARED_PATH = /^\/api\/playlist-links\/([\w-]{1,64})$/;

/** `/api/playlists...`: the member's own saved playlists. Always theirs, because the owner is whoever signed in. */
async function handlePlaylists(request: ApiRequest, match: RegExpExecArray): Promise<ApiResult> {
  const { method, user, query, limited, readBody } = request;
  let name = "";
  try {
    name = decodeURIComponent(match[1] ?? "");
  } catch {
    return fail(400, "Bad playlist name");
  }
  const [, , part, trackId] = match;
  const tracks = part === "tracks";
  const done = (result: { ok: true; playlist?: unknown } | { ok: false; status: number; error: string }): ApiResult =>
    result.ok ? ok("playlist" in result ? { playlist: result.playlist } : { ok: true }) : fail(result.status, result.error);

  if (method === "GET") {
    if (part) return fail(404, "Not found");
    if (!name) return ok({ playlists: await listWebPlaylists(user.id) });
    if (name === "search" && query.has("q")) {
      if (limited("search", 40)) return SLOW_DOWN;
      const found = await searchForPlaylist((query.get("q") ?? "").slice(0, 500));
      return "error" in found ? fail(found.status, found.error) : ok(found);
    }
    const playlist = await getWebPlaylist(user.id, name);
    return playlist ? ok({ playlist }) : fail(404, "Playlist not found.");
  }

  if (limited("playlist", 30)) return SLOW_DOWN;
  if (part === "order" || part === "share") {
    if (trackId) return fail(404, "Not found");
    if (part === "order") return method === "PUT" ? done(await reorderWebPlaylist(user.id, name, (await readBody()).trackIds)) : fail(404, "Not found");
    if (method !== "PUT" && method !== "DELETE") return fail(404, "Not found");
    const shared = await shareWebPlaylist(user.id, name, method === "PUT");
    return shared.ok ? ok({ shareCode: shared.shareCode }) : fail(shared.status, shared.error);
  }
  if (method === "POST" && !name) {
    const body = await readBody();
    const sent = Array.isArray(body.tracks) ? body.tracks.slice(0, MAX_SENT_TRACKS) : [];
    return done(await createWebPlaylist(user.id, text(body.name, 200) ?? "", sent.map(playlistTrack).filter((t) => t !== null)));
  }
  if (method === "POST" && tracks && !trackId) {
    const track = playlistTrack((await readBody()).track);
    return track ? done(await addWebPlaylistTrack(user.id, name, track)) : fail(400, "track is required");
  }
  if (method === "PATCH" && name && !part) return done(await renameWebPlaylist(user.id, name, text((await readBody()).name, 200) ?? ""));
  if (method === "DELETE" && name && !part) return done(await deleteWebPlaylist(user.id, name));
  if (method === "DELETE" && trackId) return done(await removeWebPlaylistTrack(user.id, name, Number(trackId)));
  return fail(404, "Not found");
}

const MUSIC_PATH = /^\/api\/guilds\/(\d{17,20})\/music(?:\/([a-z/]+))?$/;

/** Answers one API call. */
export async function handleApi(request: ApiRequest): Promise<ApiResult> {
  const { client, user, method, path, query, limited } = request;
  const read = method === "GET";

  const music = MUSIC_PATH.exec(path);
  if (music) {
    const action = music[2] ?? "";
    const known: readonly string[] = read ? MUSIC_API_READS : MUSIC_API_WRITES;
    if ((!read && method !== "POST") || !known.includes(action)) return fail(404, "Not found");
    if (action === "search" && limited("search", 40)) return SLOW_DOWN;
    if (!read && limited("control", 60)) return SLOW_DOWN;
    const access = await memberGuild(client, user.id, music[1]!);
    if ("result" in access) return access.result;
    if (!read) return writeMusicApi(access.guild, user.id, action, await request.readBody());
    const result = await readMusicApi(access.guild, user.id, action, query);
    // The website adds this so its player can tell an older bot from an empty history.
    return action === "history" && result.status === 200 ? ok({ available: true, ...(result.body as object) }) : result;
  }

  const playlists = PLAYLIST_PATH.exec(path);
  if (playlists) return handlePlaylists(request, playlists);

  const shared = SHARED_PATH.exec(path);
  if (shared && read) {
    if (limited("search", 40)) return SLOW_DOWN;
    const playlist = await getWebSharedPlaylist(shared[1]!);
    return playlist ? ok({ playlist }) : fail(404, "This link doesn't work any more.");
  }
  if (path === "/api/playlist-import" && method === "POST") {
    if (limited("import", 6)) return SLOW_DOWN;
    const result = await importWebPlaylist(text((await request.readBody()).url, 500) ?? "");
    return result.ok ? ok({ playlist: result.playlist }) : fail(result.status, result.error);
  }

  if (read) {
    switch (path) {
      case "/api/session":
        return getSession(request);
      case "/api/music/servers":
        return ok({ servers: await listMemberGuilds(client, user.id) });
      case "/api/music/active":
        return ok(await getActiveUserMusicSession(client, user.id));
      case "/api/music/lyrics":
        return getLyrics(request);
    }
  }

  return fail(404, "Not found");
}
