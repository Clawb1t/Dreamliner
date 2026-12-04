import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { wordlinerPlays } from "../../../db/schema.js";
import {
  MAX_GUESSES,
  answerFor,
  computeStats,
  isValidGuess,
  nextPuzzleAt,
  puzzleNumber,
  scoreGuess,
  type LetterScore,
  type WordlinerStats,
} from "./game.js";

/** What the Activity is told about a member's game: letters and scores, never the answer early. */
export type WordlinerState = {
  day: number;
  nextAt: number;
  rows: { word: string; scores: LetterScore[] }[];
  solved: boolean;
  finished: boolean;
  /** Only once the game is finished. */
  answer: string | null;
  shared: boolean;
};

type Row = typeof wordlinerPlays.$inferSelect;

function parseGuesses(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((w): w is string => typeof w === "string") : [];
  } catch {
    return [];
  }
}

function toState(day: number, row: Row | undefined): WordlinerState {
  const answer = answerFor(day);
  const words = row ? parseGuesses(row.guesses) : [];
  const finished = Boolean(row?.finishedAt);
  return {
    day,
    nextAt: nextPuzzleAt(),
    rows: words.map((word) => ({ word, scores: scoreGuess(word, answer) })),
    solved: Boolean(row?.solved),
    finished,
    answer: finished ? answer : null,
    shared: Boolean(row?.sharedAt),
  };
}

async function getRow(userId: string, day: number): Promise<Row | undefined> {
  return getDb()
    .select()
    .from(wordlinerPlays)
    .where(and(eq(wordlinerPlays.userId, userId), eq(wordlinerPlays.day, day)))
    .get();
}

export async function getTodayState(userId: string): Promise<WordlinerState> {
  const day = puzzleNumber();
  return toState(day, await getRow(userId, day));
}

export type GuessResult = { ok: true; state: WordlinerState } | { ok: false; error: string };

/** Adds a guess to today's puzzle. `guildId` is where the member is playing (kept on their first guess). */
export async function submitGuess(userId: string, rawGuess: string, guildId: string | null): Promise<GuessResult> {
  const guess = String(rawGuess ?? "").trim().toLowerCase();
  if (!/^[a-z]{5}$/.test(guess)) return { ok: false, error: "Guesses are five letters." };
  if (!isValidGuess(guess)) return { ok: false, error: "That isn't in the word list." };

  const day = puzzleNumber();
  const db = getDb();
  const now = new Date();
  const row = await getRow(userId, day);
  const words = row ? parseGuesses(row.guesses) : [];
  if (row?.finishedAt) return { ok: false, error: "You've finished today's puzzle. A new word arrives at midnight UTC." };
  if (words.length >= MAX_GUESSES) return { ok: false, error: "No guesses left today." };

  words.push(guess);
  const solved = guess === answerFor(day);
  const finished = solved || words.length >= MAX_GUESSES;
  const values = { guesses: JSON.stringify(words), solved, finishedAt: finished ? now : null, updatedAt: now };
  if (row) {
    // Only advance from the guesses this request saw, so two tabs can't both add a sixth guess.
    await db
      .update(wordlinerPlays)
      .set(values)
      .where(and(eq(wordlinerPlays.id, row.id), eq(wordlinerPlays.guesses, row.guesses)))
      .run();
  } else {
    await db
      .insert(wordlinerPlays)
      .values({ userId, day, guildId, createdAt: now, ...values })
      .onConflictDoNothing()
      .run();
  }
  return { ok: true, state: toState(day, await getRow(userId, day)) };
}

export async function getStats(userId: string): Promise<WordlinerStats> {
  const rows = await getDb()
    .select({ day: wordlinerPlays.day, solved: wordlinerPlays.solved, guesses: wordlinerPlays.guesses, finishedAt: wordlinerPlays.finishedAt })
    .from(wordlinerPlays)
    .where(eq(wordlinerPlays.userId, userId))
    .orderBy(desc(wordlinerPlays.day))
    .limit(1000)
    .all();
  return computeStats(
    rows.map((r) => ({ day: r.day, solved: r.solved, guessCount: parseGuesses(r.guesses).length, finished: Boolean(r.finishedAt) })),
    puzzleNumber(),
  );
}

/** Marks today's result as shared; false if it isn't finished or was already shared. */
export async function markShared(userId: string): Promise<{ ok: true; state: WordlinerState } | { ok: false; error: string }> {
  const day = puzzleNumber();
  const row = await getRow(userId, day);
  if (!row?.finishedAt) return { ok: false, error: "Finish today's puzzle first." };
  if (row.sharedAt) return { ok: false, error: "You've already shared today's result." };
  await getDb().update(wordlinerPlays).set({ sharedAt: new Date() }).where(eq(wordlinerPlays.id, row.id)).run();
  return { ok: true, state: toState(day, { ...row, sharedAt: new Date() }) };
}

/** Undoes markShared when the post didn't go out. */
export async function unmarkShared(userId: string): Promise<void> {
  await getDb()
    .update(wordlinerPlays)
    .set({ sharedAt: null })
    .where(and(eq(wordlinerPlays.userId, userId), eq(wordlinerPlays.day, puzzleNumber())))
    .run();
}

/** Today's finished games started in a server: scores only (no letters), for the "today here" list. */
export async function getTodayInGuild(guildId: string, limit = 25): Promise<{ userId: string; solved: boolean; scores: LetterScore[][] }[]> {
  const day = puzzleNumber();
  const answer = answerFor(day);
  const rows = await getDb()
    .select({ userId: wordlinerPlays.userId, solved: wordlinerPlays.solved, guesses: wordlinerPlays.guesses })
    .from(wordlinerPlays)
    .where(and(eq(wordlinerPlays.guildId, guildId), eq(wordlinerPlays.day, day), isNotNull(wordlinerPlays.finishedAt)))
    .orderBy(wordlinerPlays.finishedAt)
    .limit(limit)
    .all();
  return rows.map((r) => ({ userId: r.userId, solved: r.solved, scores: parseGuesses(r.guesses).map((w) => scoreGuess(w, answer)) }));
}
