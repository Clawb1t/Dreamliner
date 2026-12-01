/**
 * The v1 trim: a stream-copy cut of an already exported mp4. Only used for clips made before
 * Clips v2, which have no stems to re-render from. New clips are rendered by render.ts and edited
 * non-destructively (clipRender.ts).
 */

import { spawn } from "node:child_process";
import { renameSync, statSync, unlinkSync } from "node:fs";
import ffmpegPath from "ffmpeg-static";
import { clipVideoPath } from "./clipAssets.js";

export type TrimResult = { ok: true; byteSize: number; durationMs: number } | { ok: false; error: string };

/** Cuts an already-exported clip down to [startMs, endMs) with a stream-copy (no re-encode —
 *  fast, and the only lossy part is landing on the nearest keyframe, which v1 exports kept
 *  within ~1s). Replaces the file in place; the caller is responsible for updating the clip's
 *  stored durationMs/byteSize with the returned values. */
export async function trimClipFile(guildId: string, clipId: string, startMs: number, endMs: number): Promise<TrimResult> {
  if (!(endMs > startMs)) return { ok: false, error: "End must be after start." };

  const existingPath = clipVideoPath(guildId, clipId);
  const tmpPath = `${existingPath}.trim.mp4`;
  const args = ["-y", "-ss", (startMs / 1000).toFixed(3), "-to", (endMs / 1000).toFixed(3), "-i", existingPath, "-c", "copy", tmpPath];

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath as unknown as string, args, { windowsHide: true });
      let stderr = "";
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      proc.once("error", reject);
      proc.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg trim exited with code ${code}: ${stderr.slice(-2000)}`));
      });
    });
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Nothing to clean up if ffmpeg never produced output.
    }
    return { ok: false, error: err instanceof Error ? err.message : "Trim failed." };
  }

  renameSync(tmpPath, existingPath);
  const byteSize = statSync(existingPath).size;
  return { ok: true, byteSize, durationMs: endMs - startMs };
}
