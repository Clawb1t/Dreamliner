import { and, asc, count, desc, eq, gt, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { appeals, automodHits, logMessages, modCases } from "../../db/schema.js";
import { readTone } from "../../plugins/stats/functions/health/tone.js";
import { readActivity, searchEvents, type ChannelActivity, type DayActivity, type FoundEvent } from "./activity.js";
import type { LogEventType } from "../logging/events.js";

/**
 * The search half of an investigation: plain queries and scoring, no AI. Autopilot decides what to
 * look for and judges what comes back; it never queries anything itself.
 */

/** Stored messages are kept this long, so nothing can be looked up further back. */
export const LOG_DAYS = 42;
const BATCH = 1_000;
/** Most messages read in one investigation, so a huge server can't stall the bot. */
const MAX_SCANNED = 250_000;
const MAX_CANDIDATES = 140;
const MAX_PER_AUTHOR = 30;
/** A topic search that finds fewer than this is topped up with an even spread of other messages. */
const ENOUGH_MATCHES = 60;
/** A message this soon after another, in the same channel, may be an answer to it. */
const NEARBY_MS = 4 * 60_000;

const DISCORD_EPOCH = 1_420_070_400_000n;
export const snowflakeAt = (ms: number) => String((BigInt(Math.max(Number(DISCORD_EPOCH), Math.floor(ms))) - DISCORD_EPOCH) << 22n);
export const snowflakeTime = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

/**
 * How messages are picked. "hostile": insults, slurs and threats. "keywords": what mentions the
 * topic. "everything": all of it, or an even spread when there's too much to read. "none": the
 * question isn't about what was said.
 */
export type MessageSearch = "hostile" | "keywords" | "everything" | "none";

export type SearchPlan = {
  messages: MessageSearch;
  /** Who it happened to. */
  targetIds: string[];
  /** Who is suspected of doing it. */
  suspectIds: string[];
  since: number;
  until: number;
  keywords: string[];
  /** Channels it's limited to. Null for the whole server. */
  inChannel: ((channelId: string) => boolean) | null;
  channelIds: string[];
  /** Every case in the period, rather than only those of the people found. */
  cases: boolean;
  eventGroups: string[];
  activity: boolean;
};

export type FoundMessage = {
  messageId: string;
  channelId: string;
  authorId: string;
  authorName: string;
  content: string;
  sentAt: number;
  weight: number;
  /** What somebody else (the person asked about, in a hostility search) had just said there. */
  before: string | null;
};
export type FoundCase = { id: number; userId: string; modId: string; type: string; reason: string | null; createdAt: number; overturned: boolean };
export type FoundHits = { userId: string; rules: Array<{ ruleId: string; count: number }> };
export type Found = {
  messages: FoundMessage[];
  cases: FoundCase[];
  hits: FoundHits[];
  events: FoundEvent[];
  days: DayActivity[];
  channels: ChannelActivity[];
  /** Exact counts for the whole period, however few records are listed. */
  totals: {
    cases: Array<{ type: string; modId: string; count: number }>;
    automod: Array<{ ruleId: string; count: number }>;
    events: Array<{ type: LogEventType; count: number }>;
  };
  scanned: number;
  /** Messages that fit the search, of which `messages` holds the ones that were read. */
  matched: number;
  /** How many of `messages` are there for context, because few matched. */
  sampled: number;
  channelsSearched: number;
  channelsSkipped: number;
  truncated: boolean;
};

/** How strongly one message bears on the question. 0 leaves it out. `names` is lowercase. */
export function weigh(row: { authorId: string; content: string }, plan: Pick<SearchPlan, "messages" | "targetIds" | "suspectIds" | "keywords">, names: readonly string[], nearby: boolean): number {
  const text = row.content.toLowerCase();
  const isSuspect = plan.suspectIds.includes(row.authorId);
  const mentions =
    plan.targetIds.some((id) => text.includes(`<@${id}>`) || text.includes(`<@!${id}>`)) || names.some((name) => text.includes(name));

  // Only what's aimed at the person asked about, or said by a named suspect, is about the question.
  if (plan.targetIds.length && !mentions && !nearby && !isSuspect) return 0;
  if (!plan.targetIds.length && plan.suspectIds.length && !isSuspect) return 0;

  if (plan.messages !== "hostile") {
    if (plan.messages === "everything") return 1;
    const matches = plan.keywords.filter((phrase) => phrase.split(" ").every((word) => text.includes(word))).length;
    return matches ? matches * 3 + (mentions ? 2 : 0) : 0;
  }

  const tone = readTone(row.content, mentions || nearby);
  let weight = tone.hostile === "threat" ? 8 : tone.hostile === "slur" ? 6 : tone.hostile === "insult" ? 4 : 0;
  if (tone.aimed) weight += 1;
  if (plan.keywords.some((word) => text.includes(word))) weight += 3;
  if (mentions) weight += 2;
  else if (nearby && weight > 0) weight += 1;
  if (isSuspect) weight += 1;
  return weight;
}

/** Keeps the strongest messages without letting one loud member crowd everyone else out. */
export function pickCandidates<T extends { authorId: string; weight: number; sentAt: number }>(found: readonly T[], perAuthorMax = MAX_PER_AUTHOR): T[] {
  const perAuthor = new Map<string, number>();
  return [...found]
    .sort((a, b) => b.weight - a.weight || b.sentAt - a.sentAt)
    .filter((message) => {
      const used = perAuthor.get(message.authorId) ?? 0;
      perAuthor.set(message.authorId, used + 1);
      return used < perAuthorMax;
    })
    .slice(0, MAX_CANDIDATES)
    .sort((a, b) => a.sentAt - b.sentAt);
}

/** At most `max` items, evenly spread, keeping their order. */
export const spread = <T>(items: readonly T[], max: number): T[] =>
  items.length <= max ? [...items] : Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]!);

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

async function searchMessages(guildId: string, plan: SearchPlan, names: readonly string[], canRead: (channelId: string) => boolean) {
  const db = getDb();
  const since = snowflakeAt(plan.since);
  const until = snowflakeAt(plan.until);
  const hostile = plan.messages === "hostile";
  // Nobody is being judged by how much they said, so a topic search isn't rationed per person
  // unless it's open to everyone.
  const perAuthor = hostile || !plan.suspectIds.length ? MAX_PER_AUTHOR : MAX_CANDIDATES;
  const channels = db
    .select({ id: logMessages.channelId, latest: sql<string>`max(${logMessages.messageId})` })
    .from(logMessages)
    .where(and(eq(logMessages.guildId, guildId), gte(logMessages.messageId, since), lt(logMessages.messageId, until)))
    .groupBy(logMessages.channelId)
    .all()
    .filter((channel) => !plan.inChannel || plan.inChannel(channel.id))
    .sort((a, b) => (a.latest < b.latest ? 1 : -1));
  const readable = channels.filter((channel) => canRead(channel.id));

  let found: FoundMessage[] = [];
  let others: FoundMessage[] = [];
  let scanned = 0;
  let matched = 0;
  let channelsSearched = 0;
  for (const { id: channelId } of readable) {
    if (scanned >= MAX_SCANNED) break;
    channelsSearched += 1;
    let after = since;
    let target: { at: number; content: string } | null = null;
    let last: { at: number; content: string; authorId: string } | null = null;
    while (scanned < MAX_SCANNED) {
      const rows = db
        .select()
        .from(logMessages)
        .where(and(eq(logMessages.guildId, guildId), eq(logMessages.channelId, channelId), gt(logMessages.messageId, after), lt(logMessages.messageId, until)))
        .orderBy(asc(logMessages.messageId))
        .limit(BATCH)
        .all();
      for (const row of rows) {
        const sentAt = snowflakeTime(row.messageId);
        if (plan.targetIds.includes(row.authorId)) {
          target = { at: sentAt, content: row.content };
          if (hostile) continue;
        }
        if (!row.content.trim()) continue;
        const prior: typeof last = last;
        last = { at: sentAt, content: row.content, authorId: row.authorId };
        const nearby: boolean = target != null && sentAt - target.at <= NEARBY_MS;
        const weight = weigh(row, plan, names, nearby);
        if (weight <= 0 && (plan.messages !== "keywords" || (plan.suspectIds.length > 0 && !plan.suspectIds.includes(row.authorId)))) continue;
        if (weight > 0) matched += 1;
        const replied = hostile ? (nearby ? target : null) : plan.messages === "keywords" && prior && prior.authorId !== row.authorId && sentAt - prior.at <= NEARBY_MS ? prior : null;
        (weight > 0 ? found : others).push({
          messageId: row.messageId,
          channelId,
          authorId: row.authorId,
          authorName: row.authorName,
          content: row.content,
          sentAt,
          weight,
          before: replied?.content.trim() || null,
        });
      }
      scanned += rows.length;
      if (others.length > BATCH * 2) others = spread(others, BATCH);
      if (plan.messages !== "everything" && found.length > MAX_CANDIDATES * 20) found = pickCandidates(found, perAuthor);
      await breathe();
      if (rows.length < BATCH) break;
      after = rows.at(-1)!.messageId;
    }
  }
  const context = matched < ENOUGH_MATCHES ? spread(others, ENOUGH_MATCHES - matched) : [];
  return {
    messages: plan.messages === "everything" ? spread(found.sort((a, b) => a.sentAt - b.sentAt), MAX_CANDIDATES) : [...pickCandidates(found, perAuthor), ...context].sort((a, b) => a.sentAt - b.sentAt),
    scanned,
    matched,
    sampled: context.length,
    channelsSearched,
    channelsSkipped: channels.length - readable.length,
    truncated: scanned >= MAX_SCANNED,
  };
}

const NO_MESSAGES = { messages: [], scanned: 0, matched: 0, sampled: 0, channelsSearched: 0, channelsSkipped: 0, truncated: false };

export async function gather(guildId: string, plan: SearchPlan, names: readonly string[], canRead: (channelId: string) => boolean): Promise<Found> {
  const db = getDb();
  const search = plan.messages === "none" ? NO_MESSAGES : await searchMessages(guildId, plan, names, canRead);
  const asked = [...plan.targetIds, ...plan.suspectIds];
  const events = searchEvents(guildId, { since: plan.since, until: plan.until, groups: plan.eventGroups, peopleIds: asked, keywords: plan.keywords, inChannel: plan.inChannel, canRead });
  const activity = plan.activity ? readActivity(guildId, plan.since, plan.until, plan.channelIds, canRead) : { days: [], channels: [] };

  // Whose cases matter: everyone's, or only those of the people who were asked about or found.
  const people = asked.length || !plan.cases ? [...new Set([...asked, ...(plan.messages === "hostile" ? search.messages.map((m) => m.authorId) : [])])] : null;
  const found: Found = {
    ...search,
    ...activity,
    cases: [],
    hits: [],
    events: events.events,
    totals: { cases: [], automod: [], events: events.totals },
    truncated: search.truncated || events.truncated,
  };
  if (people && !people.length) return found;

  const [since, until] = [new Date(plan.since), new Date(plan.until)];
  const overturned = sql<number>`exists (select 1 from ${appeals} where ${appeals.guildId} = ${modCases.guildId} and ${appeals.caseId} = ${modCases.id} and ${appeals.reversed} = 1)`;
  const inCases = and(
    eq(modCases.guildId, guildId),
    gte(modCases.createdAt, since),
    lte(modCases.createdAt, until),
    people ? (plan.cases ? or(inArray(modCases.userId, people), inArray(modCases.modId, people)) : inArray(modCases.userId, people)) : undefined,
    // A case overturned on appeal isn't evidence against anyone.
    plan.cases ? undefined : sql`not ${overturned}`,
  );
  found.cases = db
    .select({ id: modCases.id, userId: modCases.userId, modId: modCases.modId, type: modCases.type, reason: modCases.reason, createdAt: modCases.createdAt, overturned })
    .from(modCases)
    .where(inCases)
    .orderBy(desc(modCases.createdAt))
    .limit(80)
    .all()
    .reverse()
    .map((row) => ({ ...row, createdAt: row.createdAt.getTime(), overturned: Boolean(row.overturned) }));
  if (plan.cases) {
    found.totals.cases = db.select({ type: modCases.type, modId: modCases.modId, count: count() }).from(modCases).where(inCases).groupBy(modCases.type, modCases.modId).orderBy(desc(count())).limit(60).all();
  }

  const hits = new Map<string, FoundHits>();
  const rules = new Map<string, number>();
  for (const row of db
    .select({ userId: automodHits.userId, ruleId: automodHits.ruleId, channelId: automodHits.channelId, count: count() })
    .from(automodHits)
    .where(and(eq(automodHits.guildId, guildId), people ? inArray(automodHits.userId, people) : undefined, gte(automodHits.createdAt, since), lte(automodHits.createdAt, until)))
    .groupBy(automodHits.userId, automodHits.ruleId, automodHits.channelId)
    .all()) {
    if (plan.inChannel && !(row.channelId && plan.inChannel(row.channelId))) continue;
    rules.set(row.ruleId, (rules.get(row.ruleId) ?? 0) + row.count);
    const entry = hits.get(row.userId) ?? { userId: row.userId, rules: [] };
    const rule = entry.rules.find((r) => r.ruleId === row.ruleId);
    if (rule) rule.count += row.count;
    else entry.rules.push({ ruleId: row.ruleId, count: row.count });
    hits.set(row.userId, entry);
  }
  const hitCount = (entry: FoundHits) => entry.rules.reduce((sum, rule) => sum + rule.count, 0);
  found.hits = [...hits.values()].sort((a, b) => hitCount(b) - hitCount(a)).slice(0, 40);
  found.totals.automod = [...rules].map(([ruleId, n]) => ({ ruleId, count: n })).sort((a, b) => b.count - a.count);
  return found;
}
