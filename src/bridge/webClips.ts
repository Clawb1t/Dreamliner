/**
 * Voice clips bridge — unlike most of dashboardBridge.ts's guild-config routes, clips are owned
 * by an individual user, not a guild, so every function here does its own real ownership/privacy
 * check (resolveClipAccess) rather than trusting a path segment the way e.g.
 * /bridge/users/:userId/profile does. Audio content is more sensitive than the resources that
 * thinner convention was built for.
 *
 * Clips v2 (docs/clips-v2.md) adds edits, remove-me, waveforms, downloads, reactions, views,
 * favourites, collections, transcript search and the recording opt-out.
 */

import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync, type ReadStream } from "node:fs";
import { join } from "node:path";
import { and, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { configManager } from "../config/manager.js";
import { zClippingConfig } from "../config/schemas/clipping.js";
import { voiceClips, voiceClipParticipants } from "../db/schema.js";
import { hashClipPassword, verifyClipPasswordHash } from "../plugins/clipping/functions/clipPassword.js";
import { trimClipFile } from "../plugins/clipping/functions/export.js";
import { clipVideoPath, deleteClipAssets, downloadsDir, ensureDir, replaceFile, stemPath } from "../plugins/clipping/functions/clipAssets.js";
import {
  effectiveRange,
  matchTranscript,
  parseEdit,
  transcriptForVideo,
  validateClipEdit,
  type ClipEdit,
  type TranscriptSegment as EditTranscriptSegment,
} from "../plugins/clipping/functions/clipEdit.js";
import { combinePeaks, normalisePeakLanes, type SpeechInterval } from "../plugins/clipping/functions/audioAnalysis.js";
import { parseTranscriptJson, readSpeech, readWaveform, requestClipRender } from "../plugins/clipping/functions/clipRender.js";
import { removeParticipantFromClip } from "../plugins/clipping/functions/createClip.js";
import { runFfmpeg } from "../plugins/clipping/functions/ffmpeg.js";
import { buildZip } from "../plugins/clipping/functions/zip.js";
import { isRecordingOptedOut, setRecordingOptOut } from "../plugins/clipping/functions/optouts.js";
import {
  collectionClipIds,
  createCollection,
  deleteClipSocialRows,
  deleteCollection,
  favouriteClipIds,
  favouritedSet,
  getCollection,
  listCollections,
  myReactionsFor,
  normaliseReactionEmoji,
  reactionCountsFor,
  recordClipView,
  renameCollection,
  setClipFavourite,
  setCollectionItem,
  toggleClipReaction,
  type CollectionRow,
} from "../plugins/clipping/functions/social.js";

export type BridgeResult<T> = ({ ok: true } & T) | { ok: false; status: number; error: string };

export type ClipPrivacy = "public" | "password" | "private";
export type RenderState = "ready" | "rendering" | "failed";

export type ClipParticipantOut = {
  userId: string;
  displayName: string;
  username: string;
  avatarUrl: string | null;
};

export type ClipSummary = {
  id: string;
  guildId: string;
  title: string;
  durationMs: number;
  privacy: ClipPrivacy;
  createdAt: string;
  ownerId: string;
  /** Capped to a handful — enough for an overlapping-avatar-stack preview, not the full roster. */
  participants: ClipParticipantOut[];
  participantCount: number;
  renderVersion: number;
  renderState: RenderState;
  viewCount: number;
  reactionCounts: Record<string, number>;
  /** Whether the viewer starred this clip (false for anonymous viewers). */
  favourited: boolean;
  captionsRendered: boolean;
};

export type TranscriptSegment = { startMs: number; endMs: number; text: string };

export type ClipSpeaker = { userId: string; displayName: string; avatarUrl: string | null; hasStem: boolean; muted: boolean };

export type ClipDetail = ClipSummary & {
  channelId: string;
  byteSize: number;
  keepForever: boolean;
  expiresAt: string | null;
  editedAt: string | null;
  canEdit: boolean;
  /** On the current video's timeline (trim applied, muted speakers' lines hidden). Null if
   *  transcription is unconfigured, still running, or failed — never blocks anything. */
  transcript: TranscriptSegment[] | null;
  /** Edit settings on the original window's timeline, or null for the original. */
  edit: ClipEdit | null;
  /** Length of the captured window; durationMs is the current (edited) length. Null on v1 clips. */
  originalDurationMs: number | null;
  speakers: ClipSpeaker[];
  /** Talk intervals on the original window's timeline. */
  speech: SpeechInterval[];
  myReactions: string[];
  canRemoveSelf: boolean;
  isParticipant: boolean;
};

type ClipRow = typeof voiceClips.$inferSelect;
type ParticipantRow = typeof voiceClipParticipants.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Loading and access
// ---------------------------------------------------------------------------------------------

async function loadClip(clipId: string): Promise<ClipRow | null> {
  const rows = await getDb()
    .select()
    .from(voiceClips)
    .where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt)))
    .limit(1)
    .all();
  return rows[0] ?? null;
}

/** Participants still in the clip (removed ones never appear anywhere). */
async function loadParticipants(clipId: string): Promise<ParticipantRow[]> {
  return getDb()
    .select()
    .from(voiceClipParticipants)
    .where(and(eq(voiceClipParticipants.clipId, clipId), isNull(voiceClipParticipants.removedAt)))
    .orderBy(voiceClipParticipants.id)
    .all();
}

/** One batched query for every clip's participants instead of N+1 per-clip lookups. */
async function loadParticipantsForClips(clipIds: string[]): Promise<Map<string, ParticipantRow[]>> {
  const byClip = new Map<string, ParticipantRow[]>();
  if (clipIds.length === 0) return byClip;

  const rows = await getDb()
    .select()
    .from(voiceClipParticipants)
    .where(and(inArray(voiceClipParticipants.clipId, clipIds), isNull(voiceClipParticipants.removedAt)))
    .orderBy(voiceClipParticipants.id)
    .all();
  for (const row of rows) {
    const list = byClip.get(row.clipId);
    if (list) list.push(row);
    else byClip.set(row.clipId, [row]);
  }
  return byClip;
}

export type ClipRelation = "owner" | "participant" | null;

/** "owner" and "participant" always see everything; anyone else is gated by `privacy`. */
function relationOf(clip: ClipRow, participants: ParticipantRow[], viewerId: string | null): ClipRelation {
  if (!viewerId) return null;
  if (clip.ownerId === viewerId) return "owner";
  if (participants.some((p) => p.userId === viewerId)) return "participant";
  return null;
}

export type ClipAccess = { relation: ClipRelation; canView: boolean; requiresPassword: boolean };

/**
 * Who the viewer is to this clip and whether they may see it. Private clips are only for the
 * owner and participants; password clips also for anyone whose password proof the website
 * checked (`passwordVerified`); public clips for everyone.
 */
export function resolveClipAccess(clip: ClipRow, participants: ParticipantRow[], viewerId: string | null, passwordVerified: boolean): ClipAccess {
  const relation = relationOf(clip, participants, viewerId);
  if (relation) return { relation, canView: true, requiresPassword: false };
  if (clip.privacy === "private") return { relation, canView: false, requiresPassword: false };
  if (clip.privacy === "password" && !passwordVerified) return { relation, canView: false, requiresPassword: true };
  return { relation, canView: true, requiresPassword: false };
}

type Accessible = { clip: ClipRow; participants: ParticipantRow[]; access: ClipAccess };

/** Loads a clip the viewer can see, or the right error (private clips look like they don't exist). */
async function loadAccessibleClip(
  clipId: string,
  viewerId: string | null,
  passwordVerified: boolean,
): Promise<({ ok: true } & Accessible) | { ok: false; status: number; error: string }> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  const participants = await loadParticipants(clipId);
  const access = resolveClipAccess(clip, participants, viewerId, passwordVerified);
  if (!access.canView) {
    if (access.requiresPassword) return { ok: false, status: 403, error: "Password required." };
    return { ok: false, status: 404, error: "Clip not found." };
  }
  return { ok: true, clip, participants, access };
}

/** In a listing (favourites, collections) there's no password proof, so a password clip is
 *  listed for whoever saved it, but its media and detail still need the proof. */
function listable(clip: ClipRow, participants: ParticipantRow[], viewerId: string): boolean {
  return clip.privacy !== "private" || relationOf(clip, participants, viewerId) !== null;
}

// ---------------------------------------------------------------------------------------------
// Shaping
// ---------------------------------------------------------------------------------------------

const SUMMARY_PARTICIPANT_CAP = 5;

function participantOut(p: ParticipantRow): ClipParticipantOut {
  return { userId: p.userId, displayName: p.displayName, username: p.username, avatarUrl: p.avatarUrl };
}

function toSummary(
  clip: ClipRow,
  participants: ParticipantRow[],
  extras: { reactionCounts: Record<string, number>; favourited: boolean },
): ClipSummary {
  return {
    id: clip.id,
    guildId: clip.guildId,
    title: clip.title,
    durationMs: clip.durationMs,
    privacy: clip.privacy as ClipPrivacy,
    createdAt: clip.createdAt.toISOString(),
    ownerId: clip.ownerId,
    participants: participants.slice(0, SUMMARY_PARTICIPANT_CAP).map(participantOut),
    participantCount: participants.length,
    renderVersion: clip.renderVersion,
    renderState: clip.renderState as RenderState,
    viewCount: clip.viewCount,
    reactionCounts: extras.reactionCounts,
    favourited: extras.favourited,
    captionsRendered: clip.captionsRendered,
  };
}

/** Summaries for many clips with three batched queries (participants, reactions, favourites). */
async function summarise(clips: ClipRow[], viewerId: string | null, participantsByClip?: Map<string, ParticipantRow[]>): Promise<ClipSummary[]> {
  const ids = clips.map((c) => c.id);
  const participants = participantsByClip ?? (await loadParticipantsForClips(ids));
  const reactions = reactionCountsFor(ids);
  const favourites = favouritedSet(viewerId, ids);
  return clips.map((clip) =>
    toSummary(clip, participants.get(clip.id) ?? [], {
      reactionCounts: reactions.get(clip.id) ?? {},
      favourited: favourites.has(clip.id),
    }),
  );
}

/** The transcript as the current video shows it (see ClipDetail.transcript). */
function videoTranscript(clip: ClipRow, participants: ParticipantRow[]): TranscriptSegment[] | null {
  const transcript = parseTranscriptJson(clip.transcript) as EditTranscriptSegment[] | null;
  if (!transcript) return null;
  if (clip.originalDurationMs == null) return transcript; // v1: never edited from stems
  const edit = parseEdit(clip.editJson);
  const present = new Set(participants.map((p) => p.userId));
  const speech = readSpeech(clip.guildId, clip.id).filter((iv) => present.has(iv.userId));
  return transcriptForVideo(transcript, {
    range: effectiveRange(edit, clip.originalDurationMs),
    speech,
    hiddenUserIds: new Set(edit?.mutedUserIds ?? []),
  });
}

function toDetail(clip: ClipRow, participants: ParticipantRow[], viewerId: string | null, relation: ClipRelation): ClipDetail {
  const summary = toSummary(clip, participants, {
    reactionCounts: reactionCountsFor([clip.id]).get(clip.id) ?? {},
    favourited: favouritedSet(viewerId, [clip.id]).has(clip.id),
  });
  const edit = parseEdit(clip.editJson);
  const muted = new Set(edit?.mutedUserIds ?? []);
  const present = new Set(participants.map((p) => p.userId));
  const isV2 = clip.originalDurationMs != null;
  return {
    ...summary,
    // The full roster here, not the summary's capped preview.
    participants: participants.map(participantOut),
    channelId: clip.channelId,
    byteSize: clip.byteSize,
    keepForever: clip.keepForever,
    expiresAt: clip.expiresAt?.toISOString() ?? null,
    editedAt: clip.editedAt?.toISOString() ?? null,
    canEdit: relation === "owner",
    transcript: videoTranscript(clip, participants),
    edit,
    originalDurationMs: clip.originalDurationMs ?? null,
    speakers: participants.map((p) => ({
      userId: p.userId,
      displayName: p.displayName,
      avatarUrl: p.avatarUrl,
      hasStem: p.hasStem,
      muted: muted.has(p.userId),
    })),
    speech: isV2 ? readSpeech(clip.guildId, clip.id).filter((iv) => present.has(iv.userId)) : [],
    myReactions: viewerId ? myReactionsFor(clip.id, viewerId) : [],
    // Removing yourself re-renders from stems, so only v2 clips offer it.
    canRemoveSelf: relation === "participant" && isV2,
    isParticipant: present.has(viewerId ?? ""),
  };
}

async function reloadDetail(clipId: string, viewerId: string): Promise<BridgeResult<{ clip: ClipDetail }>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  const participants = await loadParticipants(clipId);
  return { ok: true, clip: toDetail(clip, participants, viewerId, relationOf(clip, participants, viewerId)) };
}

// ---------------------------------------------------------------------------------------------
// Gallery, explore, detail
// ---------------------------------------------------------------------------------------------

export async function listClipsGallery(userId: string): Promise<BridgeResult<{ mine: ClipSummary[]; appearIn: ClipSummary[] }>> {
  const db = getDb();
  const mineRows = await db
    .select()
    .from(voiceClips)
    .where(and(eq(voiceClips.ownerId, userId), isNull(voiceClips.deletedAt)))
    .orderBy(desc(voiceClips.createdAt))
    .all();

  const appearInRows = await db
    .select({ clip: voiceClips })
    .from(voiceClipParticipants)
    .innerJoin(voiceClips, eq(voiceClipParticipants.clipId, voiceClips.id))
    .where(
      and(
        eq(voiceClipParticipants.userId, userId),
        isNull(voiceClipParticipants.removedAt),
        ne(voiceClips.ownerId, userId),
        isNull(voiceClips.deletedAt),
      ),
    )
    .orderBy(desc(voiceClips.createdAt))
    .all();

  const all = [...mineRows, ...appearInRows.map((r) => r.clip)];
  const summaries = await summarise(all, userId);
  return { ok: true, mine: summaries.slice(0, mineRows.length), appearIn: summaries.slice(mineRows.length) };
}

const EXPLORE_CLIP_LIMIT = 30;

/** Public clips captured in one server, newest first — the "Explore" feed on the website. Unlike
 *  listClipsGallery above, this isn't scoped to a viewer's own clips; the bridge route calling
 *  this already checked the requester is a member of `guildId` before we get here, and privacy is
 *  still enforced here too (only "public" rows) so a caller can't widen it by skipping that route. */
export async function listGuildPublicClips(guildId: string, viewerId: string | null = null): Promise<BridgeResult<{ clips: ClipSummary[] }>> {
  const db = getDb();
  const rows = await db
    .select()
    .from(voiceClips)
    .where(and(eq(voiceClips.guildId, guildId), eq(voiceClips.privacy, "public"), isNull(voiceClips.deletedAt)))
    .orderBy(desc(voiceClips.createdAt))
    .limit(EXPLORE_CLIP_LIMIT)
    .all();
  return { ok: true, clips: await summarise(rows, viewerId) };
}

export type GetClipResult =
  | { ok: true; clip: ClipDetail }
  | { ok: true; requiresPassword: true; clipId: string }
  | { ok: false; status: number; error: string };

/** `passwordVerified` is supplied by the website after it has itself checked the viewer's signed
 *  proof cookie for this clip — the bridge still owns the actual password hash comparison (in
 *  verifyClipPassword below), it just doesn't re-derive the cookie's HMAC itself, the same split
 *  of responsibility the rest of the bridge already uses for session/identity trust. */
export async function getClip(clipId: string, viewerId: string | null, passwordVerified = false): Promise<GetClipResult> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };

  const participants = await loadParticipants(clipId);
  const access = resolveClipAccess(clip, participants, viewerId, passwordVerified);
  if (!access.canView) {
    if (access.requiresPassword) return { ok: true, requiresPassword: true, clipId: clip.id };
    return { ok: false, status: 404, error: "Clip not found." };
  }
  return { ok: true, clip: toDetail(clip, participants, viewerId, access.relation) };
}

// ---------------------------------------------------------------------------------------------
// Owner edits (metadata, edit settings, reset, delete)
// ---------------------------------------------------------------------------------------------

export type UpdateClipInput = {
  title?: string;
  trimStartMs?: number;
  trimEndMs?: number;
  privacy?: ClipPrivacy;
  password?: string;
  keepForever?: boolean;
};

const VALID_PRIVACY: ClipPrivacy[] = ["public", "password", "private"];

async function getClipRetentionDays(guildId: string): Promise<number> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  const parsed = zClippingConfig.safeParse(guildConfig.plugins.clipping?.config ?? {});
  return parsed.success ? parsed.data.retention_days : 30;
}

function stemSpeakerIds(participants: ParticipantRow[]): string[] {
  return participants.filter((p) => p.hasStem).map((p) => p.userId);
}

export async function updateClip(clipId: string, userId: string, input: UpdateClipInput): Promise<BridgeResult<{ clip: ClipDetail }>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.ownerId !== userId) return { ok: false, status: 403, error: "Only the clip's owner can edit it." };

  const db = getDb();
  const patch: Partial<ClipRow> = { editedAt: new Date() };
  let rerender = false;

  if (typeof input.title === "string") {
    patch.title = input.title.trim().slice(0, 100);
  }

  if (input.privacy !== undefined) {
    if (!VALID_PRIVACY.includes(input.privacy)) return { ok: false, status: 400, error: "Invalid privacy mode." };
    patch.privacy = input.privacy;
    if (input.privacy === "password") {
      if (input.password) {
        patch.passwordHash = await hashClipPassword(input.password);
      } else if (!clip.passwordHash) {
        // Leaving the password blank keeps the current one — only a clip without one needs it.
        return { ok: false, status: 400, error: "A password is required for password-protected clips." };
      }
    } else {
      patch.passwordHash = null;
    }
  } else if (input.password) {
    // Rotating the password without changing privacy mode away from "password".
    patch.passwordHash = await hashClipPassword(input.password);
  }

  if (typeof input.keepForever === "boolean") {
    patch.keepForever = input.keepForever;
    if (input.keepForever) {
      patch.expiresAt = null;
    } else if (clip.keepForever || !clip.expiresAt) {
      // Turning keep-forever off restores the guild's normal retention, counted from createdAt
      // (editing never extends retention on its own) — or from now if that's already passed.
      const retentionMs = (await getClipRetentionDays(clip.guildId)) * 24 * 60 * 60 * 1000;
      const fromCreated = clip.createdAt.getTime() + retentionMs;
      patch.expiresAt = new Date(fromCreated > Date.now() ? fromCreated : Date.now() + retentionMs);
    }
  }

  if (typeof input.trimStartMs === "number" || typeof input.trimEndMs === "number") {
    if (clip.originalDurationMs != null) {
      // v2: a trim here is an edit setting on the original window (non-destructive), keeping mutes.
      const participants = await loadParticipants(clipId);
      const current = parseEdit(clip.editJson);
      const validated = validateClipEdit(
        { trimStartMs: input.trimStartMs ?? current?.trimStartMs, trimEndMs: input.trimEndMs ?? current?.trimEndMs, mutedUserIds: current?.mutedUserIds },
        { originalDurationMs: clip.originalDurationMs, speakerIds: stemSpeakerIds(participants) },
      );
      if (!validated.ok) return { ok: false, status: 400, error: validated.error };
      patch.editJson = validated.edit ? JSON.stringify(validated.edit) : null;
      patch.renderState = "rendering";
      rerender = true;
    } else {
      // v1 clips have no stems: the old stream-copy trim of the file itself.
      const startMs = input.trimStartMs ?? 0;
      const endMs = input.trimEndMs ?? clip.durationMs;
      const trimmed = await trimClipFile(clip.guildId, clip.id, startMs, endMs);
      if (!trimmed.ok) return { ok: false, status: 400, error: trimmed.error };
      patch.durationMs = trimmed.durationMs;
      patch.byteSize = trimmed.byteSize;
      patch.renderVersion = clip.renderVersion + 1;
    }
  }

  await db.update(voiceClips).set(patch).where(eq(voiceClips.id, clipId));
  if (rerender) void requestClipRender(clipId);
  return reloadDetail(clipId, userId);
}

export type EditClipInput = { trimStartMs?: unknown; trimEndMs?: unknown; mutedUserIds?: unknown };

/** POST /clips/:id/edit — owner only; saves edit settings and starts a re-render from stems. */
export async function editClip(clipId: string, userId: string, input: EditClipInput): Promise<BridgeResult<{ clip: ClipDetail }>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.ownerId !== userId) return { ok: false, status: 403, error: "Only the clip's owner can edit it." };
  if (clip.originalDurationMs == null) return { ok: false, status: 409, error: "This clip was made before editing was available." };

  const participants = await loadParticipants(clipId);
  const validated = validateClipEdit(input, { originalDurationMs: clip.originalDurationMs, speakerIds: stemSpeakerIds(participants) });
  if (!validated.ok) return { ok: false, status: 400, error: validated.error };

  await getDb()
    .update(voiceClips)
    .set({ editJson: validated.edit ? JSON.stringify(validated.edit) : null, editedAt: new Date(), renderState: "rendering" })
    .where(eq(voiceClips.id, clipId));
  void requestClipRender(clipId);
  return reloadDetail(clipId, userId);
}

/** POST /clips/:id/edit/reset — owner only; back to the original window, re-rendered. */
export async function resetClipEdit(clipId: string, userId: string): Promise<BridgeResult<{ clip: ClipDetail }>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.ownerId !== userId) return { ok: false, status: 403, error: "Only the clip's owner can edit it." };
  if (clip.originalDurationMs == null) return { ok: false, status: 409, error: "This clip was made before editing was available." };

  await getDb().update(voiceClips).set({ editJson: null, editedAt: new Date(), renderState: "rendering" }).where(eq(voiceClips.id, clipId));
  void requestClipRender(clipId);
  return reloadDetail(clipId, userId);
}

/** POST /clips/:id/remove-me — a participant (not the owner) takes their voice out. */
export async function removeMeFromClip(clipId: string, userId: string): Promise<BridgeResult<object>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  const participants = await loadParticipants(clipId);
  if (clip.ownerId === userId) return { ok: false, status: 400, error: "You own this clip. Delete it or mute yourself instead." };
  if (!participants.some((p) => p.userId === userId)) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.originalDurationMs == null) return { ok: false, status: 409, error: "This clip was made before removing yourself was available." };

  await getDb().update(voiceClips).set({ renderState: "rendering" }).where(eq(voiceClips.id, clipId));
  await removeParticipantFromClip(clipId, userId);
  return { ok: true };
}

export async function deleteClip(clipId: string, userId: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.ownerId !== userId) return { ok: false, status: 403, error: "Only the clip's owner can delete it." };

  deleteClipAssets(clip.guildId, clip.id);
  deleteClipSocialRows(clip.id);
  const db = getDb();
  await db.delete(voiceClipParticipants).where(eq(voiceClipParticipants.clipId, clipId));
  await db.delete(voiceClips).where(eq(voiceClips.id, clipId));
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Media, waveform, downloads
// ---------------------------------------------------------------------------------------------

export type ByteRange = { start: number; end: number };
export type GetClipMediaResult =
  | { ok: true; buffer: Buffer; contentType: string; totalSize: number; range: ByteRange | null }
  | { ok: false; status: number; error: string };

/** Serves the current video. While a re-render runs this is still the previous file (the new one
 *  only replaces it once complete). Ranges are read from disk, not the whole file. */
export async function getClipMedia(
  clipId: string,
  viewerId: string | null,
  passwordVerified = false,
  range?: ByteRange,
): Promise<GetClipMediaResult> {
  const loaded = await loadAccessibleClip(clipId, viewerId, passwordVerified);
  if (!loaded.ok) return loaded;
  const { clip } = loaded;

  const path = clipVideoPath(clip.guildId, clip.id);
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { ok: false, status: 404, error: "Clip file not found." };
  }

  if (range) {
    const end = Math.min(range.end, size - 1);
    const start = Math.max(0, Math.min(range.start, end));
    const length = end - start + 1;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    return { ok: true, buffer, contentType: "video/mp4", totalSize: size, range: { start, end } };
  }
  const full = readFileSync(path);
  return { ok: true, buffer: full, contentType: "video/mp4", totalSize: full.length, range: null };
}

export const WAVEFORM_BUCKET_MS = 50;
export type ClipWaveform = { durationMs: number; bucketsMs: number; peaks: number[]; lanes: Array<{ userId: string; peaks: number[] }> };

/** Peaks for the whole original window (so the trim UI can show everything), per speaker and mixed. */
export async function getClipWaveform(clipId: string, viewerId: string | null, passwordVerified = false): Promise<BridgeResult<ClipWaveform>> {
  const loaded = await loadAccessibleClip(clipId, viewerId, passwordVerified);
  if (!loaded.ok) return loaded;
  const { clip, participants } = loaded;
  if (clip.originalDurationMs == null) return { ok: false, status: 409, error: "This clip was made before waveforms were available." };

  const stored = readWaveform(clip.guildId, clip.id);
  const durationMs = clip.originalDurationMs;
  const bucketsMs = stored?.bucketsMs ?? WAVEFORM_BUCKET_MS;
  const count = Math.ceil(durationMs / bucketsMs);
  const present = new Set(participants.map((p) => p.userId));
  const rawLanes = (stored?.lanes ?? []).filter((l) => present.has(l.userId));
  const normalised = normalisePeakLanes(rawLanes.map((l) => l.peaks));
  const lanes = rawLanes.map((l, i) => ({ userId: l.userId, peaks: normalised[i]! }));
  return { ok: true, durationMs, bucketsMs, peaks: combinePeaks(normalised, count), lanes };
}

export type ClipDownloadFormat = "mp4" | "mp3" | "stems" | "stem";
export type ClipDownload = { path: string; contentType: string; fileName: string; size: number };

function downloadBaseName(clip: ClipRow): string {
  const base = (clip.title.trim() || `clip-${clip.id.slice(0, 8)}`).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  return base.slice(0, 80) || "clip";
}

/** Builds a download cache file once even if several requests ask for it at the same time. */
const building = new Map<string, Promise<void>>();
async function buildOnce(path: string, build: (tmp: string) => Promise<void>): Promise<void> {
  if (existsSync(path)) return;
  let pending = building.get(path);
  if (!pending) {
    pending = (async () => {
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      await build(tmp);
      await replaceFile(tmp, path);
    })().finally(() => building.delete(path));
    building.set(path, pending);
  }
  await pending;
}

/** Files for GET /clips/:id/download. Stems are owner only. Caches live until the next render. */
export async function getClipDownload(
  clipId: string,
  viewerId: string | null,
  passwordVerified: boolean,
  format: string,
  stemUserId: string | null,
): Promise<BridgeResult<{ download: ClipDownload }>> {
  const loaded = await loadAccessibleClip(clipId, viewerId, passwordVerified);
  if (!loaded.ok) return loaded;
  const { clip, participants, access } = loaded;
  const video = clipVideoPath(clip.guildId, clip.id);
  const base = downloadBaseName(clip);

  if (format === "mp4") {
    if (!existsSync(video)) return { ok: false, status: 404, error: "Clip file not found." };
    return { ok: true, download: { path: video, contentType: "video/mp4", fileName: `${base}.mp4`, size: statSync(video).size } };
  }

  if (format === "mp3") {
    if (!existsSync(video)) return { ok: false, status: 404, error: "Clip file not found." };
    const out = join(ensureDir(downloadsDir(clip.guildId, clip.id)), `audio-v${clip.renderVersion}.mp3`);
    await buildOnce(out, (tmp) => runFfmpeg(["-y", "-i", video, "-vn", "-c:a", "libmp3lame", "-b:a", "160k", "-f", "mp3", tmp], { timeoutMs: 120_000 }).then(() => undefined));
    return { ok: true, download: { path: out, contentType: "audio/mpeg", fileName: `${base}.mp3`, size: statSync(out).size } };
  }

  if (format === "stems" || format === "stem") {
    if (access.relation !== "owner") return { ok: false, status: 403, error: "Only the clip's owner can download each speaker's audio." };
    if (clip.originalDurationMs == null) return { ok: false, status: 409, error: "This clip was made before per-speaker audio was saved." };
    const withStems = participants.filter((p) => p.hasStem && existsSync(stemPath(clip.guildId, clip.id, p.userId)));

    if (format === "stem") {
      const p = withStems.find((s) => s.userId === stemUserId);
      if (!p) return { ok: false, status: 404, error: "That person has no audio in this clip." };
      const path = stemPath(clip.guildId, clip.id, p.userId);
      return { ok: true, download: { path, contentType: "audio/ogg", fileName: `${base} - ${safeName(p.displayName)}.ogg`, size: statSync(path).size } };
    }

    if (withStems.length === 0) return { ok: false, status: 404, error: "This clip has no per-speaker audio left." };
    const out = join(ensureDir(downloadsDir(clip.guildId, clip.id)), `stems-v${clip.renderVersion}.zip`);
    await buildOnce(out, async (tmp) => {
      const used = new Set<string>();
      const entries = withStems.map((p) => {
        let name = `${safeName(p.displayName)}.ogg`;
        if (used.has(name)) name = `${safeName(p.displayName)}-${p.userId}.ogg`;
        used.add(name);
        return { name, data: readFileSync(stemPath(clip.guildId, clip.id, p.userId)) };
      });
      writeFileSync(tmp, buildZip(entries));
    });
    return { ok: true, download: { path: out, contentType: "application/zip", fileName: `${base} - stems.zip`, size: statSync(out).size } };
  }

  return { ok: false, status: 400, error: "format must be mp4, mp3, stems or stem." };
}

function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "speaker";
}

/** `attachment; filename="ascii"; filename*=UTF-8''encoded` */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export function openDownloadStream(download: ClipDownload): ReadStream {
  return createReadStream(download.path);
}

// ---------------------------------------------------------------------------------------------
// Reactions, views, favourites
// ---------------------------------------------------------------------------------------------

export async function toggleReaction(
  clipId: string,
  userId: string,
  rawEmoji: unknown,
  passwordVerified = false,
): Promise<BridgeResult<{ reactionCounts: Record<string, number>; myReactions: string[] }>> {
  const emoji = normaliseReactionEmoji(rawEmoji);
  if (!emoji) return { ok: false, status: 400, error: "That reaction isn't available." };
  const loaded = await loadAccessibleClip(clipId, userId, passwordVerified);
  if (!loaded.ok) return loaded;
  return { ok: true, ...toggleClipReaction(clipId, userId, emoji) };
}

export async function countView(clipId: string, viewerKey: unknown): Promise<BridgeResult<{ viewCount: number }>> {
  if (typeof viewerKey !== "string" || viewerKey.length < 1 || viewerKey.length > 200) {
    return { ok: false, status: 400, error: "viewerKey is required." };
  }
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  return { ok: true, viewCount: recordClipView(clipId, viewerKey).viewCount };
}

export async function setFavourite(
  clipId: string,
  userId: string,
  favourite: boolean,
  passwordVerified = false,
): Promise<BridgeResult<{ favourited: boolean }>> {
  if (favourite) {
    const loaded = await loadAccessibleClip(clipId, userId, passwordVerified);
    if (!loaded.ok) return loaded;
  }
  // Un-starring is always allowed, even if the clip has since become private.
  setClipFavourite(userId, clipId, favourite);
  return { ok: true, favourited: favourite };
}

/** Clips by id in the given order, keeping only those `viewerId` may list. */
async function listableClips(ids: string[], viewerId: string): Promise<{ clips: ClipRow[]; participants: Map<string, ParticipantRow[]> }> {
  if (ids.length === 0) return { clips: [], participants: new Map() };
  const rows = await getDb()
    .select()
    .from(voiceClips)
    .where(and(inArray(voiceClips.id, ids), isNull(voiceClips.deletedAt)))
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const participants = await loadParticipantsForClips(rows.map((r) => r.id));
  const clips = ids
    .map((id) => byId.get(id))
    .filter((c): c is ClipRow => Boolean(c))
    .filter((c) => listable(c, participants.get(c.id) ?? [], viewerId));
  return { clips, participants };
}

export async function listFavourites(userId: string): Promise<BridgeResult<{ clips: ClipSummary[] }>> {
  const { clips, participants } = await listableClips(favouriteClipIds(userId), userId);
  return { ok: true, clips: await summarise(clips, userId, participants) };
}

// ---------------------------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------------------------

export type CollectionOut = { id: string; name: string; count: number; coverClipIds: string[]; updatedAt: string };

function collectionOut(row: CollectionRow, visibleIds: string[]): CollectionOut {
  return { id: row.id, name: row.name, count: visibleIds.length, coverClipIds: visibleIds.slice(0, 4), updatedAt: row.updatedAt.toISOString() };
}

export async function listClipCollections(userId: string): Promise<BridgeResult<{ collections: CollectionOut[] }>> {
  const rows = listCollections(userId);
  const idsByCollection = new Map(rows.map((r) => [r.id, collectionClipIds(r.id)]));
  const allIds = [...new Set([...idsByCollection.values()].flat())];
  const { clips } = await listableClips(allIds, userId);
  const visible = new Set(clips.map((c) => c.id));
  return {
    ok: true,
    collections: rows.map((r) => collectionOut(r, (idsByCollection.get(r.id) ?? []).filter((id) => visible.has(id)))),
  };
}

export async function createClipCollection(userId: string, name: unknown): Promise<BridgeResult<{ collection: CollectionOut }>> {
  const result = createCollection(userId, name);
  if (!result.ok) return result;
  return { ok: true, collection: collectionOut(result.collection, []) };
}

export async function renameClipCollection(userId: string, collectionId: string, name: unknown): Promise<BridgeResult<{ collection: CollectionOut }>> {
  const result = renameCollection(userId, collectionId, name);
  if (!result.ok) return result;
  const { clips } = await listableClips(collectionClipIds(collectionId), userId);
  return { ok: true, collection: collectionOut(result.collection, clips.map((c) => c.id)) };
}

export async function deleteClipCollection(userId: string, collectionId: string): Promise<BridgeResult<object>> {
  return deleteCollection(userId, collectionId) ? { ok: true } : { ok: false, status: 404, error: "Collection not found." };
}

export async function getClipCollection(userId: string, collectionId: string): Promise<BridgeResult<{ collection: CollectionOut; clips: ClipSummary[] }>> {
  const row = getCollection(userId, collectionId);
  if (!row) return { ok: false, status: 404, error: "Collection not found." };
  const { clips, participants } = await listableClips(collectionClipIds(collectionId), userId);
  return { ok: true, collection: collectionOut(row, clips.map((c) => c.id)), clips: await summarise(clips, userId, participants) };
}

export async function setClipCollectionItem(
  userId: string,
  collectionId: string,
  clipId: unknown,
  add: boolean,
  passwordVerified = false,
): Promise<BridgeResult<{ collection: CollectionOut }>> {
  if (typeof clipId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(clipId)) return { ok: false, status: 400, error: "clipId is required." };
  if (!getCollection(userId, collectionId)) return { ok: false, status: 404, error: "Collection not found." };
  if (add) {
    const loaded = await loadAccessibleClip(clipId, userId, passwordVerified);
    if (!loaded.ok) return loaded;
  }
  const result = setCollectionItem(userId, collectionId, clipId, add);
  if (!result.ok) return result;
  const row = getCollection(userId, collectionId)!;
  const { clips } = await listableClips(collectionClipIds(collectionId), userId);
  return { ok: true, collection: collectionOut(row, clips.map((c) => c.id)) };
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

const SEARCH_RESULT_LIMIT = 50;
const SEARCH_SCAN_LIMIT = 2000;

export type ClipSearchResult = { clip: ClipSummary; matches: TranscriptSegment[] };

/** Clips the user owns or appears in (not removed), newest first, by what was said. Match times
 *  are on the current video's timeline, like ClipDetail.transcript. */
export async function searchClips(userId: string, rawQuery: unknown): Promise<BridgeResult<{ results: ClipSearchResult[] }>> {
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (query.length < 2 || query.length > 100) return { ok: false, status: 400, error: "Search for 2 to 100 characters." };

  const db = getDb();
  const appearIn = db
    .select({ clipId: voiceClipParticipants.clipId })
    .from(voiceClipParticipants)
    .where(and(eq(voiceClipParticipants.userId, userId), isNull(voiceClipParticipants.removedAt)));
  const candidates = await db
    .select()
    .from(voiceClips)
    .where(and(isNull(voiceClips.deletedAt), isNotNull(voiceClips.transcript), or(eq(voiceClips.ownerId, userId), inArray(voiceClips.id, appearIn))))
    .orderBy(desc(voiceClips.createdAt))
    .limit(SEARCH_SCAN_LIMIT)
    .all();

  const participants = await loadParticipantsForClips(candidates.map((c) => c.id));
  const hits: Array<{ clip: ClipRow; matches: TranscriptSegment[] }> = [];
  for (const clip of candidates) {
    const transcript = videoTranscript(clip, participants.get(clip.id) ?? []);
    if (!transcript) continue;
    const matches = matchTranscript(transcript, query);
    if (matches.length > 0) hits.push({ clip, matches: matches.slice(0, 20) });
    if (hits.length >= SEARCH_RESULT_LIMIT) break;
  }
  const summaries = await summarise(
    hits.map((h) => h.clip),
    userId,
    participants,
  );
  return { ok: true, results: hits.map((h, i) => ({ clip: summaries[i]!, matches: h.matches })) };
}

// ---------------------------------------------------------------------------------------------
// Recording opt-out
// ---------------------------------------------------------------------------------------------

export function getRecordingOptOut(userId: string): { ok: true; optedOut: boolean } {
  return { ok: true, optedOut: isRecordingOptedOut(userId) };
}

/** Takes effect on live sessions immediately (their buffered audio is dropped too). */
export function putRecordingOptOut(userId: string, optedOut: boolean): { ok: true; optedOut: boolean } {
  setRecordingOptOut(userId, optedOut);
  return { ok: true, optedOut };
}

export async function verifyClipPassword(clipId: string, password: string): Promise<BridgeResult<{ valid: boolean }>> {
  const clip = await loadClip(clipId);
  if (!clip) return { ok: false, status: 404, error: "Clip not found." };
  if (clip.privacy !== "password" || !clip.passwordHash) return { ok: true, valid: true }; // not actually gated
  const valid = await verifyClipPasswordHash(password, clip.passwordHash);
  return { ok: true, valid };
}
