import { and, asc, desc, eq, gt, isNotNull, notInArray, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import { altitudePlays, minigamePartyStats } from "../../../db/schema.js";
import { promptById, type Tier } from "./data.js";
import { PROMPTS_PER_DAY, ROUND_GRACE_MS, ROUND_SECONDS, TIERS, climbNumber, computeStats, feetFor, nextClimbAt, promptsForDay, type AltitudeStats } from "./game.js";
import { judgeAnswer, recordAnswer, rejectionText } from "./judge.js";

/*
 * A member's daily climb. A prompt's text is only revealed when the member opens it, and its clock
 * runs on the server from that moment, so refreshing or reopening doesn't buy time. A prompt with
 * no accepted answer by the deadline scores nothing.
 */

export type AltitudeRound = {
  promptId: string;
  openedAt: number;
  answer: string | null;
  key: string | null;
  tier: Tier | null;
  points: number;
};

export type PublicRound = {
  prompt: string;
  answer: string | null;
  tier: Tier | null;
  tierName: string | null;
  tierLine: string | null;
  points: number;
};

export type AltitudeState = {
  day: number;
  nextAt: number;
  total: number;
  rounds: PublicRound[];
  /** The prompt that's open right now, if any. */
  current: { index: number; prompt: string; deadline: number } | null;
  score: number;
  feet: number;
  finished: boolean;
  shared: boolean;
  /** The server's clock when this was made, so the page can line its timer up with the deadline. */
  now: number;
};

const deadlineOf = (r: AltitudeRound) => r.openedAt + ROUND_SECONDS * 1000;

function parseRounds(json: string): AltitudeRound[] {
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? (value as AltitudeRound[]) : [];
  } catch {
    return [];
  }
}

type Row = typeof altitudePlays.$inferSelect;

async function getRow(userId: string, day: number): Promise<Row | undefined> {
  return getDb().select().from(altitudePlays).where(and(eq(altitudePlays.userId, userId), eq(altitudePlays.day, day))).get();
}

/** Closes an open prompt whose time ran out (no answer, no points). Returns whether anything changed. */
function expireOpen(rounds: AltitudeRound[], now: number): boolean {
  const last = rounds.at(-1);
  if (last && last.answer === null && now > deadlineOf(last) + ROUND_GRACE_MS) {
    // An empty answer marks a prompt that ran out of time.
    last.answer = "";
    return true;
  }
  return false;
}

const isOpen = (r: AltitudeRound | undefined, now: number) => !!r && r.answer === null && now <= deadlineOf(r) + ROUND_GRACE_MS;

function toState(day: number, rounds: AltitudeRound[], row: Row | undefined, now: number): AltitudeState {
  const score = rounds.reduce((s, r) => s + r.points, 0);
  const finished = rounds.length >= PROMPTS_PER_DAY && !isOpen(rounds.at(-1), now);
  const last = rounds.at(-1);
  const open = isOpen(last, now) ? last! : null;
  return {
    day,
    nextAt: nextClimbAt(now),
    total: PROMPTS_PER_DAY,
    rounds: rounds
      .filter((r) => r !== open)
      .map((r) => ({
        prompt: promptById(r.promptId)?.text ?? "",
        answer: r.answer || null,
        tier: r.tier,
        tierName: r.tier ? TIERS[r.tier].name : null,
        tierLine: r.tier ? TIERS[r.tier].line : null,
        points: r.points,
      })),
    current: open ? { index: rounds.length - 1, prompt: promptById(open.promptId)?.text ?? "", deadline: deadlineOf(open) } : null,
    score,
    feet: feetFor(score),
    finished,
    shared: !!row?.sharedAt,
    now,
  };
}

async function save(userId: string, day: number, rounds: AltitudeRound[], row: Row | undefined, guildId: string | null, now: number): Promise<void> {
  const score = rounds.reduce((s, r) => s + r.points, 0);
  const finished = rounds.length >= PROMPTS_PER_DAY && !isOpen(rounds.at(-1), now);
  const values = { rounds: JSON.stringify(rounds), score, finishedAt: finished ? (row?.finishedAt ?? new Date(now)) : null, updatedAt: new Date(now) };
  if (row) {
    await getDb().update(altitudePlays).set(values).where(eq(altitudePlays.id, row.id));
  } else {
    await getDb()
      .insert(altitudePlays)
      .values({ userId, day, guildId, createdAt: new Date(now), ...values })
      .onConflictDoNothing();
  }
}

export async function getTodayState(userId: string, now = Date.now()): Promise<AltitudeState> {
  const day = climbNumber(now);
  const row = await getRow(userId, day);
  const rounds = row ? parseRounds(row.rounds) : [];
  if (expireOpen(rounds, now)) await save(userId, day, rounds, row, row?.guildId ?? null, now);
  return toState(day, rounds, row, now);
}

/** Opens the next prompt (or returns the one already open). */
export async function openNextPrompt(userId: string, guildId: string, now = Date.now()): Promise<{ ok: true; state: AltitudeState } | { ok: false; error: string }> {
  const day = climbNumber(now);
  const row = await getRow(userId, day);
  const rounds = row ? parseRounds(row.rounds) : [];
  expireOpen(rounds, now);
  if (isOpen(rounds.at(-1), now)) return { ok: true, state: toState(day, rounds, row, now) };
  if (rounds.length >= PROMPTS_PER_DAY) return { ok: false, error: "You've finished today's climb." };
  const prompt = promptsForDay(day)[rounds.length];
  if (!prompt) return { ok: false, error: "There's no prompt to open." };
  rounds.push({ promptId: prompt.id, openedAt: now, answer: null, key: null, tier: null, points: 0 });
  await save(userId, day, rounds, row, guildId, now);
  return { ok: true, state: toState(day, rounds, await getRow(userId, day), now) };
}

/** Answers the open prompt. A rejected answer can be replaced while the clock runs. */
export async function answerPrompt(
  userId: string,
  raw: string,
  now = Date.now(),
): Promise<{ ok: true; state: AltitudeState; round: PublicRound } | { ok: false; error: string; retry: boolean }> {
  const day = climbNumber(now);
  const row = await getRow(userId, day);
  if (!row) return { ok: false, error: "Open a prompt first.", retry: false };
  const rounds = parseRounds(row.rounds);
  const open = rounds.at(-1);
  if (!open || open.answer !== null) return { ok: false, error: "Open a prompt first.", retry: false };
  if (now > deadlineOf(open) + ROUND_GRACE_MS) {
    expireOpen(rounds, now);
    await save(userId, day, rounds, row, row.guildId, now);
    return { ok: false, error: "Time's up on that one.", retry: false };
  }
  const prompt = promptById(open.promptId);
  if (!prompt) return { ok: false, error: "That prompt isn't available any more.", retry: false };

  const verdict = await judgeAnswer(prompt, raw);
  if (!verdict.ok) return { ok: false, error: rejectionText(verdict.reason, raw), retry: true };

  // Re-read in case another tab answered while the judge was thinking.
  const fresh = await getRow(userId, day);
  const freshRounds = fresh ? parseRounds(fresh.rounds) : rounds;
  const target = freshRounds.at(-1);
  if (!target || target.promptId !== open.promptId || target.answer !== null) return { ok: false, error: "That prompt's already answered.", retry: false };

  target.answer = verdict.display;
  target.key = verdict.key;
  target.tier = verdict.tier;
  target.points = TIERS[verdict.tier].points;
  await save(userId, day, freshRounds, fresh, fresh?.guildId ?? null, now);
  await recordAnswer(prompt.id, verdict.key).catch(() => undefined);
  const state = toState(day, freshRounds, await getRow(userId, day), now);
  return { ok: true, state, round: state.rounds.at(-1)! };
}

export async function getStats(userId: string, now = Date.now()): Promise<AltitudeStats> {
  const rows = await getDb()
    .select({ day: altitudePlays.day, score: altitudePlays.score, finishedAt: altitudePlays.finishedAt, rounds: altitudePlays.rounds })
    .from(altitudePlays)
    .where(eq(altitudePlays.userId, userId))
    .orderBy(desc(altitudePlays.day))
    .limit(400)
    .all();
  return computeStats(
    rows.map((r) => ({
      day: r.day,
      score: r.score,
      finished: !!r.finishedAt,
      spaceCount: parseRounds(r.rounds).filter((x) => x.tier === "space").length,
    })),
    climbNumber(now),
  );
}

export async function markShared(userId: string, now = Date.now()): Promise<{ ok: true; rounds: AltitudeRound[]; score: number; day: number } | { ok: false; error: string }> {
  const day = climbNumber(now);
  const row = await getRow(userId, day);
  if (!row?.finishedAt) return { ok: false, error: "Finish today's climb first." };
  if (row.sharedAt) return { ok: false, error: "You've already shared today's climb." };
  await getDb().update(altitudePlays).set({ sharedAt: new Date(now) }).where(eq(altitudePlays.id, row.id));
  return { ok: true, rounds: parseRounds(row.rounds), score: row.score, day };
}

export async function unmarkShared(userId: string, day: number): Promise<void> {
  await getDb().update(altitudePlays).set({ sharedAt: null }).where(and(eq(altitudePlays.userId, userId), eq(altitudePlays.day, day)));
}

/** Today's finished climbs started in this server, highest first. Tiers only, never answers. */
export async function getTodayInGuild(guildId: string, limit = 25, now = Date.now()) {
  const rows = await getDb()
    .select({ userId: altitudePlays.userId, score: altitudePlays.score, rounds: altitudePlays.rounds })
    .from(altitudePlays)
    .where(and(eq(altitudePlays.guildId, guildId), eq(altitudePlays.day, climbNumber(now)), isNotNull(altitudePlays.finishedAt)))
    .orderBy(desc(altitudePlays.score))
    .limit(limit)
    .all();
  return rows.map((r) => ({ userId: r.userId, score: r.score, feet: feetFor(r.score), tiers: parseRounds(r.rounds).map((x) => x.tier) }));
}

/**
 * Today's global board: finished climbs from every server, highest first (earliest finish breaks a
 * tie). `hidden` members are skipped. Tiers only, never answers.
 */
export async function getTodayGlobal(hidden: ReadonlySet<string>, limit = 50, now = Date.now()) {
  const day = climbNumber(now);
  const rows = await getDb()
    .select({ userId: altitudePlays.userId, score: altitudePlays.score, rounds: altitudePlays.rounds, finishedAt: altitudePlays.finishedAt })
    .from(altitudePlays)
    .where(and(eq(altitudePlays.day, day), isNotNull(altitudePlays.finishedAt)))
    .orderBy(desc(altitudePlays.score), asc(altitudePlays.finishedAt))
    .limit(limit + Math.min(hidden.size, 200))
    .all();
  return rows
    .filter((r) => !hidden.has(r.userId))
    .slice(0, limit)
    .map((r) => ({ userId: r.userId, score: r.score, feet: feetFor(r.score), tiers: parseRounds(r.rounds).map((x) => x.tier) }));
}

/** A member's place on today's global board (hidden members don't count), and how many finished. */
export async function getTodayGlobalRank(userId: string, hidden: ReadonlySet<string>, now = Date.now()) {
  const day = climbNumber(now);
  const db = getDb();
  const finished = and(eq(altitudePlays.day, day), isNotNull(altitudePlays.finishedAt));
  const total = db.select({ n: sql<number>`count(*)` }).from(altitudePlays).where(finished).get()?.n ?? 0;
  const mine = await getRow(userId, day);
  if (!mine?.finishedAt) return { rank: null, total };
  // Ahead: a higher score, or the same score finished earlier. Counted in SQL, never loaded.
  const ahead = and(
    finished,
    sql`(${altitudePlays.score} > ${mine.score} or (${altitudePlays.score} = ${mine.score} and ${altitudePlays.finishedAt} < ${mine.finishedAt.getTime()}))`,
  );
  const ids = [...hidden].slice(0, 900);
  const count = db
    .select({ n: sql<number>`count(*)` })
    .from(altitudePlays)
    .where(ids.length ? and(ahead, notInArray(altitudePlays.userId, ids)) : ahead)
    .get()?.n ?? 0;
  return { rank: count + 1, total };
}

/** A server's Altitude party winners, all time. */
export async function getPartyBoard(guildId: string, limit = 25) {
  return getDb()
    .select({ userId: minigamePartyStats.userId, wins: minigamePartyStats.wins, played: minigamePartyStats.played })
    .from(minigamePartyStats)
    .where(and(eq(minigamePartyStats.guildId, guildId), eq(minigamePartyStats.game, "altitude-party"), gt(minigamePartyStats.played, 0)))
    .orderBy(desc(minigamePartyStats.wins), desc(minigamePartyStats.played))
    .limit(limit)
    .all();
}
