/**
 * Where a clip's files live on disk (Clips v2):
 *
 *   data/guild-assets/<guild>/clips/<clipId>.mp4          the current video (swapped atomically)
 *   data/guild-assets/<guild>/clips/<clipId>/<userId>.ogg one Opus stem per speaker
 *   data/guild-assets/<guild>/clips/<clipId>/speech.json  talk intervals [{userId, startMs, endMs}]
 *   data/guild-assets/<guild>/clips/<clipId>/waveform.json per-speaker peaks for the editor
 *   data/guild-assets/<guild>/clips/<clipId>/avatars/     cached avatars for renders
 *   data/guild-assets/<guild>/clips/<clipId>/downloads/   mp3 / zip downloads, cleared on every render
 *   data/guild-assets/<guild>/clips/<clipId>/work/        scratch files for a render in progress
 *
 * The mp4 keeps its v1 path so clips made before v2 still play.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const ASSETS_ROOT = join(ROOT, "data", "guild-assets");

const SNOWFLAKE = /^\d{15,25}$/;
const CLIP_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function safeClipId(id: string): string {
  if (!CLIP_ID.test(id)) throw new Error("Invalid clip id");
  return id;
}

function safeSnowflake(id: string): string {
  if (!SNOWFLAKE.test(id)) throw new Error("Invalid id");
  return id;
}

export function clipsRoot(guildId: string): string {
  return join(ASSETS_ROOT, safeSnowflake(guildId), "clips");
}

export function clipVideoPath(guildId: string, clipId: string): string {
  return join(clipsRoot(guildId), `${safeClipId(clipId)}.mp4`);
}

export function clipFolder(guildId: string, clipId: string): string {
  return join(clipsRoot(guildId), safeClipId(clipId));
}

export function stemPath(guildId: string, clipId: string, userId: string): string {
  return join(clipFolder(guildId, clipId), `${safeSnowflake(userId)}.ogg`);
}

export function speechPath(guildId: string, clipId: string): string {
  return join(clipFolder(guildId, clipId), "speech.json");
}

export function waveformPath(guildId: string, clipId: string): string {
  return join(clipFolder(guildId, clipId), "waveform.json");
}

export function avatarCachePath(guildId: string, clipId: string, userId: string): string {
  return join(clipFolder(guildId, clipId), "avatars", `${safeSnowflake(userId)}.png`);
}

export function downloadsDir(guildId: string, clipId: string): string {
  return join(clipFolder(guildId, clipId), "downloads");
}

export function workDir(guildId: string, clipId: string): string {
  return join(clipFolder(guildId, clipId), "work");
}

export function ensureDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Writes through a temp file and a rename so a reader never sees half a file. */
export function writeJsonFile(path: string, value: unknown): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

/**
 * Moves `from` over `to`. On Windows a rename onto a file someone is still streaming fails with
 * EPERM/EBUSY, so it retries for a little while before giving up.
 */
export async function replaceFile(from: string, to: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

export function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Already gone, or locked: the retention sweep tries again later.
  }
}

/** Download caches are only valid for one render; every new render clears them. */
export function clearDownloadCache(guildId: string, clipId: string): void {
  removeQuietly(downloadsDir(guildId, clipId));
}

/** Deletes everything a clip has on disk: the video, stems, speech, waveform, caches and scratch. */
export function deleteClipAssets(guildId: string, clipId: string): void {
  try {
    unlinkSync(clipVideoPath(guildId, clipId));
  } catch {
    // No video (never exported, or already removed).
  }
  removeQuietly(clipFolder(guildId, clipId));
}

export function fileExists(path: string): boolean {
  return existsSync(path);
}
