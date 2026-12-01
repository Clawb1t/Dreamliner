/**
 * Renders (and re-renders) a clip's video from its stems, through the shared render queue.
 * Every render reads the clip's newest state from the DB when it starts: edit settings, who's
 * removed or muted, and the transcript (for captions). The new video is written beside the old
 * one and swapped in with a rename, so media requests keep getting the previous file until the
 * new one is complete.
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { statSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "../../../db/client.js";
import { voiceClipParticipants, voiceClips } from "../../../db/schema.js";
import { getLogger } from "../../../core/logger.js";
import type { SpeechInterval } from "./audioAnalysis.js";
import {
  clearDownloadCache,
  clipVideoPath,
  ensureDir,
  fileExists,
  readJsonFile,
  removeQuietly,
  replaceFile,
  speechPath,
  stemPath,
  waveformPath,
  workDir,
} from "./clipAssets.js";
import { effectiveRange, intervalsForVideo, parseEdit, transcriptForVideo, type TranscriptSegment } from "./clipEdit.js";
import { renderClipVideo, type RenderSpeaker } from "./render.js";
import { KeyedRenderQueue } from "./renderQueue.js";

const log = getLogger("clipping");

export type StoredWaveform = { durationMs: number; bucketsMs: number; lanes: Array<{ userId: string; peaks: number[] }> };

export function hashSeed(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (Math.imul(h, 31) + value.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function readSpeech(guildId: string, clipId: string): SpeechInterval[] {
  const value = readJsonFile<SpeechInterval[]>(speechPath(guildId, clipId));
  return Array.isArray(value) ? value : [];
}

export function readWaveform(guildId: string, clipId: string): StoredWaveform | null {
  const value = readJsonFile<StoredWaveform>(waveformPath(guildId, clipId));
  return value && Array.isArray(value.lanes) ? value : null;
}

export function parseTranscriptJson(raw: string | null | undefined): TranscriptSegment[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as TranscriptSegment[]) : null;
  } catch {
    return null;
  }
}

async function performRender(clipId: string): Promise<void> {
  const db = getDb();
  const clip = (await db.select().from(voiceClips).where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt))).limit(1).all())[0];
  if (!clip) return;
  if (clip.originalDurationMs == null) {
    // A v1 clip has no stems to render from; nothing to do but settle its state.
    await db.update(voiceClips).set({ renderState: "ready" }).where(eq(voiceClips.id, clipId));
    return;
  }

  const participants = await db
    .select()
    .from(voiceClipParticipants)
    .where(and(eq(voiceClipParticipants.clipId, clipId), isNull(voiceClipParticipants.removedAt)))
    .orderBy(asc(voiceClipParticipants.id))
    .all();

  const edit = parseEdit(clip.editJson);
  const range = effectiveRange(edit, clip.originalDurationMs);
  const muted = new Set(edit?.mutedUserIds ?? []);
  const present = new Set(participants.map((p) => p.userId));
  const speech = readSpeech(clip.guildId, clipId).filter((iv) => present.has(iv.userId));

  const speakers: RenderSpeaker[] = participants.map((p) => {
    const stem = stemPath(clip.guildId, clipId, p.userId);
    const isMuted = muted.has(p.userId);
    return {
      userId: p.userId,
      displayName: p.displayName,
      avatarUrl: p.avatarUrl,
      stemPath: p.hasStem && !isMuted && fileExists(stem) ? stem : null,
      intervals: isMuted
        ? []
        : intervalsForVideo(
            speech.filter((iv) => iv.userId === p.userId),
            range,
          ),
    };
  });

  const transcript = parseTranscriptJson(clip.transcript);
  const captions = transcript ? transcriptForVideo(transcript, { range, speech, hiddenUserIds: muted }) : null;

  const scratch = join(workDir(clip.guildId, clipId), `r${Date.now()}`);
  ensureDir(scratch);
  const tmpOut = join(scratch, "out.mp4");
  try {
    const started = Date.now();
    await renderClipVideo({
      guildId: clip.guildId,
      clipId,
      seed: hashSeed(clipId),
      rangeStartMs: range.startMs,
      rangeEndMs: range.endMs,
      speakers,
      captions,
      workDir: scratch,
      outputPath: tmpOut,
    });
    const finalPath = clipVideoPath(clip.guildId, clipId);
    await replaceFile(tmpOut, finalPath);
    clearDownloadCache(clip.guildId, clipId);
    const byteSize = statSync(finalPath).size;

    // The clip may have been deleted while it rendered; don't resurrect anything then.
    const stillThere = (await db.select({ id: voiceClips.id }).from(voiceClips).where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt))).limit(1).all())[0];
    if (!stillThere) {
      removeQuietly(finalPath);
      return;
    }
    await db
      .update(voiceClips)
      .set({
        renderState: queue.hasPendingRerun(clipId) ? "rendering" : "ready",
        renderVersion: sql`${voiceClips.renderVersion} + 1`,
        byteSize,
        durationMs: range.endMs - range.startMs,
        captionsRendered: Boolean(captions && captions.length > 0),
        fileName: `${clipId}.mp4`,
      })
      .where(eq(voiceClips.id, clipId));
    log.info(`Rendered clip ${clipId} in ${Date.now() - started}ms (${speakers.length} speaker(s), ${captions?.length ?? 0} caption(s)).`);
  } catch (err) {
    log.error(`Render failed for clip ${clipId}:`, err);
    await db
      .update(voiceClips)
      .set({ renderState: queue.hasPendingRerun(clipId) ? "rendering" : "failed" })
      .where(eq(voiceClips.id, clipId))
      .catch(() => null);
    throw err;
  } finally {
    // One clip never renders twice at once (the queue is keyed), so the whole scratch folder can go.
    removeQuietly(workDir(clip.guildId, clipId));
  }
}

const queue = new KeyedRenderQueue(performRender);

/**
 * Marks the clip as rendering and queues a render. Resolves true once a render that includes
 * every change made before this call has finished, false if it failed.
 */
export async function requestClipRender(clipId: string, options: { priority?: boolean } = {}): Promise<boolean> {
  await getDb().update(voiceClips).set({ renderState: "rendering" }).where(eq(voiceClips.id, clipId));
  return queue.request(clipId, options);
}

/** After a restart, renders that were cut off are started again. */
export async function resumeInterruptedRenders(): Promise<void> {
  const rows = await getDb()
    .select({ id: voiceClips.id })
    .from(voiceClips)
    .where(and(eq(voiceClips.renderState, "rendering"), isNull(voiceClips.deletedAt)))
    .all();
  for (const row of rows) void requestClipRender(row.id);
  if (rows.length > 0) log.info(`Resuming ${rows.length} interrupted clip render(s).`);
}
