/**
 * Server listening history for the music web player: one row per real song a server played,
 * written when it starts (trackStart). Kept to the newest HISTORY_KEEP_PER_GUILD rows per guild,
 * pruned on insert. Radio station entries are never recorded.
 *
 * trackStart can fire more than once for the same play (a station replacing its own queued entry,
 * a session resumed after a restart, a failed track retried), so a start is skipped when the
 * server's last recorded song is the same track and started within that track's own length. A
 * track looping on repeat starts again once its length has passed, so it counts again.
 *
 * Requester fields are personal data: exported with the user's data and set to NULL on erase
 * (the song stays in the server's history, just without who asked for it).
 */
import type { Client } from "discord.js";
import type { Track } from "lavalink-client";
import { and, count, desc, eq, notInArray } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { musicHistory } from "../../../db/schema.js";
import { getLogger } from "../../../core/logger.js";
import { dedupeWindowMs } from "../../../core/wrapped/musicPlays.js";
import { radioTag } from "../radio/tags.js";

const log = getLogger("music");

export const HISTORY_KEEP_PER_GUILD = 100;
export const HISTORY_PAGE_LIMIT = 50;
/** Lavalink encoded tracks are a few hundred bytes; anything far larger isn't worth keeping. */
const MAX_ENCODED_LENGTH = 16_000;

export type MusicHistoryRequester = {
  id: string;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
};

export type MusicHistoryInput = {
  guildId: string;
  encoded: string;
  title: string;
  author: string | null;
  uri: string | null;
  artworkUrl: string | null;
  durationMs: number;
  sourceName: string;
  isStream?: boolean;
  requester: MusicHistoryRequester | null;
};

export type MusicHistoryRow = typeof musicHistory.$inferSelect;

/** Same track for dedupe purposes: the encoded track, or its uri when both have one. */
function sameTrack(row: Pick<MusicHistoryRow, "encoded" | "uri">, input: Pick<MusicHistoryInput, "encoded" | "uri">): boolean {
  if (row.encoded === input.encoded) return true;
  return Boolean(row.uri && input.uri && row.uri === input.uri);
}

/** Records one song start unless it's a repeat of the server's last one. Returns whether a row
 *  was written. Never throws. */
export function recordMusicHistory(input: MusicHistoryInput, now = Date.now()): boolean {
  try {
    if (!input.guildId || !input.encoded || !input.title) return false;
    if (input.encoded.length > MAX_ENCODED_LENGTH) return false;
    const db = getDb();
    const last = db
      .select()
      .from(musicHistory)
      .where(eq(musicHistory.guildId, input.guildId))
      .orderBy(desc(musicHistory.playedAt), desc(musicHistory.id))
      .limit(1)
      .get();
    if (last && sameTrack(last, input)) {
      const elapsed = now - last.playedAt;
      if (elapsed >= 0 && elapsed < dedupeWindowMs(last.durationMs || input.durationMs, input.isStream)) return false;
    }

    db.transaction((tx) => {
      tx.insert(musicHistory)
        .values({
          guildId: input.guildId,
          encoded: input.encoded,
          title: input.title.slice(0, 300),
          author: input.author?.slice(0, 200) || null,
          uri: input.uri?.slice(0, 500) || null,
          artworkUrl: input.artworkUrl?.slice(0, 500) || null,
          durationMs: input.isStream ? 0 : Math.max(0, Math.round(input.durationMs || 0)),
          sourceName: (input.sourceName || "http").slice(0, 40),
          requesterId: input.requester?.id ?? null,
          requesterUsername: input.requester?.username?.slice(0, 100) ?? null,
          requesterDisplayName: input.requester?.displayName?.slice(0, 100) ?? null,
          requesterAvatarUrl: input.requester?.avatarUrl?.slice(0, 500) ?? null,
          playedAt: now,
        })
        .run();

      // Prune: everything but the guild's newest HISTORY_KEEP_PER_GUILD rows.
      const keep = tx
        .select({ id: musicHistory.id })
        .from(musicHistory)
        .where(eq(musicHistory.guildId, input.guildId))
        .orderBy(desc(musicHistory.playedAt), desc(musicHistory.id))
        .limit(HISTORY_KEEP_PER_GUILD);
      tx.delete(musicHistory)
        .where(and(eq(musicHistory.guildId, input.guildId), notInArray(musicHistory.id, keep)))
        .run();
    });
    return true;
  } catch (error) {
    log.warn(`Failed to record music history: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

/** A guild's history, newest first. */
export function listMusicHistory(guildId: string, limit = HISTORY_PAGE_LIMIT): MusicHistoryRow[] {
  return getDb()
    .select()
    .from(musicHistory)
    .where(eq(musicHistory.guildId, guildId))
    .orderBy(desc(musicHistory.playedAt), desc(musicHistory.id))
    .limit(Math.max(1, Math.min(HISTORY_PAGE_LIMIT, limit)))
    .all();
}

/** Songs this user requested, across servers (user data export). The encoded track is left out:
 *  it's an opaque player blob, not information about the user. */
export function exportUserMusicHistory(userId: string) {
  return getDb()
    .select({
      guildId: musicHistory.guildId,
      title: musicHistory.title,
      author: musicHistory.author,
      uri: musicHistory.uri,
      sourceName: musicHistory.sourceName,
      requesterUsername: musicHistory.requesterUsername,
      requesterDisplayName: musicHistory.requesterDisplayName,
      requesterAvatarUrl: musicHistory.requesterAvatarUrl,
      playedAt: musicHistory.playedAt,
    })
    .from(musicHistory)
    .where(eq(musicHistory.requesterId, userId))
    .all();
}

export function countUserMusicHistory(userId: string): number {
  const row = getDb().select({ total: count() }).from(musicHistory).where(eq(musicHistory.requesterId, userId)).get();
  return Number(row?.total ?? 0);
}

/** Erase: removes who requested each song, keeping the song in the server's history. */
export function anonymiseUserMusicHistory(userId: string): number {
  return getDb()
    .update(musicHistory)
    .set({ requesterId: null, requesterUsername: null, requesterDisplayName: null, requesterAvatarUrl: null })
    .where(eq(musicHistory.requesterId, userId))
    .run().changes;
}

/** trackStart glue: records a real song (never a radio entry) with who asked for it. Autoplay
 *  picks and bot-queued tracks are recorded with no requester, since no member asked for them. */
export async function recordTrackStartHistory(client: Client, guildId: string, track: Track): Promise<boolean> {
  const userData = track.userData as { radio?: unknown; autoplay?: number } | undefined;
  if (userData?.radio || radioTag(track)) return false;
  if (!track.encoded || !track.info?.title) return false;

  const rawId = (track.requester as { id?: string } | undefined)?.id;
  const requesterId = rawId && rawId !== client.user?.id && !userData?.autoplay ? rawId : null;
  let requester: MusicHistoryRequester | null = null;
  if (requesterId) {
    const guild = client.guilds.cache.get(guildId);
    const member = (await guild?.members.fetch(requesterId).catch(() => null)) ?? null;
    const user = member?.user ?? (await client.users.fetch(requesterId).catch(() => null));
    requester = {
      id: requesterId,
      username: user?.username ?? null,
      displayName: member?.displayName ?? user?.globalName ?? user?.username ?? null,
      avatarUrl: (member ?? user)?.displayAvatarURL({ size: 128 }) ?? null,
    };
  }

  return recordMusicHistory({
    guildId,
    encoded: track.encoded,
    title: track.info.title,
    author: track.info.author || null,
    uri: track.info.uri || null,
    artworkUrl: track.info.artworkUrl || null,
    durationMs: track.info.duration ?? 0,
    sourceName: track.info.sourceName || "http",
    isStream: Boolean(track.info.isStream),
    requester,
  });
}
