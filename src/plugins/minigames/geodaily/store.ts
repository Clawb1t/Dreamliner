import { and, asc, desc, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { geodailyPlays } from "../../../db/schema.js";
import { resolveCountry } from "./countries.js";
import {
  MAX_SCORE,
  PROMPTS_PER_DAY,
  applyGuess,
  clueFor,
  computeStats,
  deadlineOf,
  expireRound,
  geoNumber,
  isRoundOpen,
  nextGeoAt,
  promptsForDay,
  publicRound,
  type GeoRound,
  type GeoStats,
  type GuessHint,
  type PublicRound,
} from "./game.js";

/*
 * A member's daily Geodaily. A prompt's clue is only sent when the member opens it, and its clock
 * runs on the server from then on, so reopening the game doesn't buy time.
 */

export type GeoState = {
  day: number;
  nextAt: number;
  total: number;
  maxScore: number;
  rounds: PublicRound[];
  /** The prompt that's open right now, if any. */
  current: (PublicRound & { index: number; deadline: number }) | null;
  score: number;
  finished: boolean;
  shared: boolean;
  now: number;
};

type Row = typeof geodailyPlays.$inferSelect;

function parseRounds(json: string): GeoRound[] {
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? (value as GeoRound[]) : [];
  } catch {
    return [];
  }
}

async function getRow(userId: string, day: number): Promise<Row | undefined> {
  return getDb().select().from(geodailyPlays).where(and(eq(geodailyPlays.userId, userId), eq(geodailyPlays.day, day))).get();
}

const scoreOf = (rounds: GeoRound[]) => rounds.reduce((s, r) => s + r.points, 0);
const finishedOf = (rounds: GeoRound[], now: number) => rounds.length >= PROMPTS_PER_DAY && !isRoundOpen(rounds.at(-1), now);

function toState(day: number, rounds: GeoRound[], row: Row | undefined, now: number): GeoState {
  const last = rounds.at(-1);
  const open = isRoundOpen(last, now) ? last! : null;
  return {
    day,
    nextAt: nextGeoAt(now),
    total: PROMPTS_PER_DAY,
    maxScore: MAX_SCORE,
    rounds: rounds.filter((r) => r !== open).map((r) => publicRound(r, now)),
    current: open ? { ...publicRound(open, now), index: rounds.length - 1, deadline: deadlineOf(open) } : null,
    score: scoreOf(rounds),
    finished: finishedOf(rounds, now),
    shared: !!row?.sharedAt,
    now,
  };
}

async function save(userId: string, day: number, rounds: GeoRound[], row: Row | undefined, guildId: string | null, now: number): Promise<void> {
  const finished = finishedOf(rounds, now);
  const values = { rounds: JSON.stringify(rounds), score: scoreOf(rounds), finishedAt: finished ? (row?.finishedAt ?? new Date(now)) : null, updatedAt: new Date(now) };
  if (row) await getDb().update(geodailyPlays).set(values).where(eq(geodailyPlays.id, row.id));
  else await getDb().insert(geodailyPlays).values({ userId, day, guildId, createdAt: new Date(now), ...values }).onConflictDoNothing();
}

export async function getTodayState(userId: string, now = Date.now()): Promise<GeoState> {
  const day = geoNumber(now);
  const row = await getRow(userId, day);
  const rounds = row ? parseRounds(row.rounds) : [];
  if (expireRound(rounds.at(-1), now)) await save(userId, day, rounds, row, row?.guildId ?? null, now);
  return toState(day, rounds, row, now);
}

/** Opens the next prompt (or returns the one already open). */
export async function openNextPrompt(userId: string, guildId: string, now = Date.now()): Promise<{ ok: true; state: GeoState } | { ok: false; error: string }> {
  const day = geoNumber(now);
  const row = await getRow(userId, day);
  const rounds = row ? parseRounds(row.rounds) : [];
  expireRound(rounds.at(-1), now);
  if (isRoundOpen(rounds.at(-1), now)) return { ok: true, state: toState(day, rounds, row, now) };
  if (rounds.length >= PROMPTS_PER_DAY) return { ok: false, error: "You've finished today's Geodaily." };
  const pick = promptsForDay(day)[rounds.length];
  if (!pick) return { ok: false, error: "There's no prompt to open." };
  // Built once now, so a missing clue fails here rather than mid-round.
  clueFor(pick);
  rounds.push({ code: pick.code, kind: pick.kind, openedAt: now, guesses: [], solved: false, points: 0, closedAt: null });
  await save(userId, day, rounds, row, guildId, now);
  return { ok: true, state: toState(day, rounds, await getRow(userId, day), now) };
}

/** Guesses the open prompt. An unknown name or a repeat doesn't use a guess. */
export async function guessPrompt(
  userId: string,
  raw: string,
  now = Date.now(),
): Promise<{ ok: true; state: GeoState; hint: GuessHint; round: PublicRound } | { ok: false; error: string; retry: boolean }> {
  const day = geoNumber(now);
  const row = await getRow(userId, day);
  const rounds = row ? parseRounds(row.rounds) : [];
  const open = rounds.at(-1);
  if (!row || !open || open.closedAt !== null) return { ok: false, error: "Open a prompt first.", retry: false };
  if (expireRound(open, now)) {
    await save(userId, day, rounds, row, row.guildId, now);
    return { ok: false, error: "Time's up on that one.", retry: false };
  }
  const result = applyGuess(open, resolveCountry(raw), now);
  if (!result.ok) return result;
  await save(userId, day, rounds, row, row.guildId, now);
  return { ok: true, state: toState(day, rounds, await getRow(userId, day), now), hint: result.hint, round: publicRound(open, now) };
}

export async function getStats(userId: string, now = Date.now()): Promise<GeoStats> {
  const rows = await getDb()
    .select({ day: geodailyPlays.day, score: geodailyPlays.score, finishedAt: geodailyPlays.finishedAt, rounds: geodailyPlays.rounds })
    .from(geodailyPlays)
    .where(eq(geodailyPlays.userId, userId))
    .orderBy(desc(geodailyPlays.day))
    .limit(400)
    .all();
  return computeStats(
    rows.map((r) => {
      const rounds = parseRounds(r.rounds);
      return {
        day: r.day,
        score: r.score,
        finished: !!r.finishedAt,
        solvedAll: rounds.length >= PROMPTS_PER_DAY && rounds.every((x) => x.solved),
        firstTry: rounds.filter((x) => x.solved && x.guesses.length === 1).length,
      };
    }),
    geoNumber(now),
  );
}

export async function markShared(userId: string, now = Date.now()): Promise<{ ok: true; rounds: GeoRound[]; score: number; day: number } | { ok: false; error: string }> {
  const day = geoNumber(now);
  const row = await getRow(userId, day);
  if (!row?.finishedAt) return { ok: false, error: "Finish today's Geodaily first." };
  if (row.sharedAt) return { ok: false, error: "You've already shared today's Geodaily." };
  await getDb().update(geodailyPlays).set({ sharedAt: new Date(now) }).where(eq(geodailyPlays.id, row.id));
  return { ok: true, rounds: parseRounds(row.rounds), score: row.score, day };
}

export async function unmarkShared(userId: string, day: number): Promise<void> {
  await getDb().update(geodailyPlays).set({ sharedAt: null }).where(and(eq(geodailyPlays.userId, userId), eq(geodailyPlays.day, day)));
}

/** A finished day's result squares, never the answers. */
const resultOf = (rounds: GeoRound[]) => rounds.map((x) => ({ solved: x.solved, guesses: x.guesses.length }));

/** Today's finished sets started in this server, highest first. */
export async function getTodayInGuild(guildId: string, limit = 25, now = Date.now()) {
  const rows = await getDb()
    .select({ userId: geodailyPlays.userId, score: geodailyPlays.score, rounds: geodailyPlays.rounds })
    .from(geodailyPlays)
    .where(and(eq(geodailyPlays.guildId, guildId), eq(geodailyPlays.day, geoNumber(now)), isNotNull(geodailyPlays.finishedAt)))
    .orderBy(desc(geodailyPlays.score), asc(geodailyPlays.finishedAt))
    .limit(limit)
    .all();
  return rows.map((r) => ({ userId: r.userId, score: r.score, results: resultOf(parseRounds(r.rounds)) }));
}

/** Today's global board: every server, highest first, earliest finish breaking a tie. */
export async function getTodayGlobal(hidden: ReadonlySet<string>, limit = 50, now = Date.now()) {
  const rows = await getDb()
    .select({ userId: geodailyPlays.userId, score: geodailyPlays.score, rounds: geodailyPlays.rounds })
    .from(geodailyPlays)
    .where(and(eq(geodailyPlays.day, geoNumber(now)), isNotNull(geodailyPlays.finishedAt)))
    .orderBy(desc(geodailyPlays.score), asc(geodailyPlays.finishedAt))
    .limit(limit + Math.min(hidden.size, 200))
    .all();
  return rows
    .filter((r) => !hidden.has(r.userId))
    .slice(0, limit)
    .map((r) => ({ userId: r.userId, score: r.score, results: resultOf(parseRounds(r.rounds)) }));
}

/** A member's place on today's global board (hidden members don't count), and how many finished. */
export async function getTodayGlobalRank(userId: string, hidden: ReadonlySet<string>, now = Date.now()) {
  const day = geoNumber(now);
  const db = getDb();
  const finished = and(eq(geodailyPlays.day, day), isNotNull(geodailyPlays.finishedAt));
  const total = db.select({ n: sql<number>`count(*)` }).from(geodailyPlays).where(finished).get()?.n ?? 0;
  const mine = await getRow(userId, day);
  if (!mine?.finishedAt) return { rank: null, total };
  const ahead = and(
    finished,
    sql`(${geodailyPlays.score} > ${mine.score} or (${geodailyPlays.score} = ${mine.score} and ${geodailyPlays.finishedAt} < ${mine.finishedAt.getTime()}))`,
  );
  const ids = [...hidden].slice(0, 900);
  const count =
    db
      .select({ n: sql<number>`count(*)` })
      .from(geodailyPlays)
      .where(ids.length ? and(ahead, notInArray(geodailyPlays.userId, ids)) : ahead)
      .get()?.n ?? 0;
  return { rank: count + 1, total };
}
