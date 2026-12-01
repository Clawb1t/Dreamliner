/**
 * The Clips v2 export pipeline, shared by /clip, the recording panel's Clip buttons and the
 * "Clip this call" context menu:
 *
 * 1. Each speaker's frames for the window are decoded on their own and saved as a stem
 *    (`<userId>.ogg`), with their talk intervals and waveform peaks.
 * 2. The clip row is saved and a first, caption-free render runs at the front of the queue.
 * 3. In the background: transcription, a second render with captions, then the server's clip
 *    channel post (if set up).
 *
 * Also here: removing a participant from a clip, and re-transcribing from the stems after that.
 */

import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Client, Guild } from "discord.js";
import { getDb } from "../../../db/client.js";
import { voiceClipParticipants, voiceClips } from "../../../db/schema.js";
import { getLogger } from "../../../core/logger.js";
import type { ClipSession } from "./session.js";
import type { OpusFrame } from "./buffer.js";
import { renderUserTrackMono } from "./mixer.js";
import {
  DEFAULT_INTERVAL_OPTIONS,
  MonoMixer,
  bucketPeaks,
  bufferToInt16,
  buildSpeechIntervals,
  frameLevels,
  type SpeechInterval,
} from "./audioAnalysis.js";
import { avatarCachePath, clipFolder, deleteClipAssets, ensureDir, fileExists, removeQuietly, speechPath, stemPath, waveformPath, writeJsonFile } from "./clipAssets.js";
import { decodeToMono, encodeStem } from "./ffmpeg.js";
import { cacheAvatar } from "./render.js";
import { parseTranscriptJson, readSpeech, readWaveform, requestClipRender, type StoredWaveform } from "./clipRender.js";
import { parseEdit, segmentOnlyFromHidden } from "./clipEdit.js";
import { transcribeMonoAudio } from "./transcribe.js";
import { isRecordingOptedOut } from "./optouts.js";
import { postClipToChannel } from "./clipChannel.js";

const log = getLogger("clipping");

const SAMPLE_RATE = 48000;
const LEVEL_FRAME_MS = 20;
export const WAVEFORM_BUCKET_MS = 50;
const TRANSCRIBE_RATE = 16000;

let botClient: Client | null = null;
export function setClippingClient(client: Client): void {
  botClient = client;
}

export type CreateClipResult =
  | { ok: true; clipId: string; windowSeconds: number }
  | { ok: false; reason: "nothing_captured" | "failed" };

function roundPeaks(peaks: number[]): number[] {
  return peaks.map((v) => Math.round(v * 10000) / 10000);
}

export async function createClipFromSession(params: {
  session: ClipSession;
  guild: Guild;
  ownerId: string;
  windowSeconds: number;
  retentionDays: number;
}): Promise<CreateClipResult> {
  const { session, guild, ownerId, windowSeconds, retentionDays } = params;
  const windowMs = windowSeconds * 1000;
  const windowStart = Date.now() - windowMs;

  const perUserFrames = new Map<string, OpusFrame[]>();
  for (const [userId, buffer] of session.buffers) {
    if (isRecordingOptedOut(userId)) continue;
    const frames = buffer.getFramesInWindow(windowMs, windowStart + windowMs);
    if (frames.length > 0) perUserFrames.set(userId, frames);
  }
  if (perUserFrames.size === 0) return { ok: false, reason: "nothing_captured" };

  const clipId = randomUUID();
  const totalSamples = Math.round((SAMPLE_RATE * windowMs) / 1000);
  const mixer = new MonoMixer(totalSamples);
  const speech: SpeechInterval[] = [];
  const lanes: StoredWaveform["lanes"] = [];
  const speakerIds: string[] = [];

  try {
    ensureDir(clipFolder(guild.id, clipId));
    // One speaker at a time, so only one decoded track is in memory at once.
    for (const [userId, frames] of perUserFrames) {
      const track = renderUserTrackMono(frames, windowStart, windowMs);
      const intervals = buildSpeechIntervals(frameLevels(track, SAMPLE_RATE, LEVEL_FRAME_MS), LEVEL_FRAME_MS, windowMs, DEFAULT_INTERVAL_OPTIONS);
      // Only Discord's trailing silence frames in the window: they didn't actually say anything.
      if (intervals.length === 0) continue;
      await encodeStem(track, stemPath(guild.id, clipId, userId));
      mixer.add(track);
      speakerIds.push(userId);
      for (const iv of intervals) speech.push({ userId, ...iv });
      lanes.push({ userId, peaks: roundPeaks(bucketPeaks(track, SAMPLE_RATE, WAVEFORM_BUCKET_MS, windowMs)) });
    }

    if (speakerIds.length === 0) {
      deleteClipAssets(guild.id, clipId);
      return { ok: false, reason: "nothing_captured" };
    }

    speech.sort((a, b) => a.startMs - b.startMs);
    writeJsonFile(speechPath(guild.id, clipId), speech);
    writeJsonFile(waveformPath(guild.id, clipId), { durationMs: windowMs, bucketsMs: WAVEFORM_BUCKET_MS, lanes } satisfies StoredWaveform);

    const participants = await Promise.all(
      speakerIds.map(async (userId) => {
        const member = await guild.members.fetch(userId).catch(() => null);
        const avatarUrl = member?.displayAvatarURL({ size: 256, extension: "png" }) ?? null;
        await cacheAvatar(guild.id, clipId, userId, avatarUrl);
        return {
          clipId,
          userId,
          displayName: member?.displayName ?? userId,
          username: member?.user.username ?? userId,
          avatarUrl,
          hasStem: true,
        };
      }),
    );

    const createdAt = new Date();
    const db = getDb();
    await db.insert(voiceClips).values({
      id: clipId,
      guildId: guild.id,
      channelId: session.channelId,
      ownerId,
      durationMs: windowMs,
      originalDurationMs: windowMs,
      fileName: `${clipId}.mp4`,
      byteSize: 0,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + retentionDays * 24 * 60 * 60 * 1000),
      renderState: "rendering",
      renderVersion: 0,
    });
    await db.insert(voiceClipParticipants).values(participants);

    const rendered = await requestClipRender(clipId, { priority: true });
    if (!rendered) {
      await db.delete(voiceClipParticipants).where(eq(voiceClipParticipants.clipId, clipId));
      await db.delete(voiceClips).where(eq(voiceClips.id, clipId));
      deleteClipAssets(guild.id, clipId);
      return { ok: false, reason: "failed" };
    }
  } catch (err) {
    log.error(`Clip export failed in guild ${guild.id}:`, err);
    const db = getDb();
    await db.delete(voiceClipParticipants).where(eq(voiceClipParticipants.clipId, clipId)).catch(() => null);
    await db.delete(voiceClips).where(eq(voiceClips.id, clipId)).catch(() => null);
    deleteClipAssets(guild.id, clipId);
    return { ok: false, reason: "failed" };
  }

  const mixed = mixer.finish();
  void finishClipInBackground(clipId, mixed).catch((err) => log.error(`Background work failed for clip ${clipId}:`, err));
  return { ok: true, clipId, windowSeconds };
}

/** Transcribe, re-render with captions, then post in the clip channel. Never throws upward. */
async function finishClipInBackground(clipId: string, mixed: Int16Array): Promise<void> {
  const segments = await transcribeMonoAudio(mixed, SAMPLE_RATE);
  if (segments) {
    const db = getDb();
    const clip = (await db.select({ id: voiceClips.id }).from(voiceClips).where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt))).limit(1).all())[0];
    if (!clip) return;
    await db.update(voiceClips).set({ transcript: JSON.stringify(segments) }).where(eq(voiceClips.id, clipId));
    await requestClipRender(clipId);
  }
  if (botClient) await postClipToChannel(botClient, clipId);
}

/** Decodes the remaining stems, mixes them and transcribes again (after someone removed
 *  themselves, so their words leave the transcript too). */
export async function retranscribeFromStems(clipId: string): Promise<void> {
  const db = getDb();
  const clip = (await db.select().from(voiceClips).where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt))).limit(1).all())[0];
  if (!clip || clip.originalDurationMs == null) return;
  const participants = await db
    .select()
    .from(voiceClipParticipants)
    .where(and(eq(voiceClipParticipants.clipId, clipId), isNull(voiceClipParticipants.removedAt)))
    .all();

  const totalSamples = Math.round((TRANSCRIBE_RATE * clip.originalDurationMs) / 1000);
  const mixer = new MonoMixer(totalSamples);
  let any = false;
  for (const p of participants) {
    const path = stemPath(clip.guildId, clipId, p.userId);
    if (!p.hasStem || !fileExists(path)) continue;
    try {
      mixer.add(bufferToInt16(await decodeToMono(path, TRANSCRIBE_RATE)));
      any = true;
    } catch (err) {
      log.warn(`Couldn't decode stem ${p.userId} of clip ${clipId}:`, err);
    }
  }
  const segments = any ? await transcribeMonoAudio(mixer.finish(), TRANSCRIBE_RATE) : null;
  await db.update(voiceClips).set({ transcript: segments ? JSON.stringify(segments) : null }).where(eq(voiceClips.id, clipId));
  await requestClipRender(clipId);
}

/**
 * Takes one participant's voice out of a clip: marks them removed, deletes their stem, drops
 * their talk intervals and waveform lane, hides transcript lines only they spoke, takes them out
 * of the mute list, then re-renders and re-transcribes without them.
 */
export async function removeParticipantFromClip(clipId: string, userId: string): Promise<void> {
  const db = getDb();
  const clip = (await db.select().from(voiceClips).where(eq(voiceClips.id, clipId)).limit(1).all())[0];
  if (!clip) return;

  await db
    .update(voiceClipParticipants)
    .set({ removedAt: new Date(), hasStem: false })
    .where(and(eq(voiceClipParticipants.clipId, clipId), eq(voiceClipParticipants.userId, userId)));

  removeQuietly(stemPath(clip.guildId, clipId, userId));
  removeQuietly(avatarCachePath(clip.guildId, clipId, userId));

  const speech = readSpeech(clip.guildId, clipId);
  writeJsonFile(
    speechPath(clip.guildId, clipId),
    speech.filter((iv) => iv.userId !== userId),
  );
  const waveform = readWaveform(clip.guildId, clipId);
  if (waveform) {
    writeJsonFile(waveformPath(clip.guildId, clipId), { ...waveform, lanes: waveform.lanes.filter((l) => l.userId !== userId) });
  }

  const patch: Partial<typeof voiceClips.$inferInsert> = {};
  const transcript = parseTranscriptJson(clip.transcript);
  if (transcript) {
    const hidden = new Set([userId]);
    patch.transcript = JSON.stringify(transcript.filter((seg) => !segmentOnlyFromHidden(seg, speech, hidden)));
  }
  const edit = parseEdit(clip.editJson);
  if (edit && edit.mutedUserIds.includes(userId)) {
    patch.editJson = JSON.stringify({ ...edit, mutedUserIds: edit.mutedUserIds.filter((id) => id !== userId) });
  }
  if (Object.keys(patch).length > 0) await db.update(voiceClips).set(patch).where(eq(voiceClips.id, clipId));

  void requestClipRender(clipId);
  void retranscribeFromStems(clipId).catch((err) => log.error(`Re-transcription failed for clip ${clipId}:`, err));
}
