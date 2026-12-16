import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { guildLogEvents, guildStatsChannelDaily, guildStatsDaily } from "../../db/schema.js";
import { LOG_EVENT_META, isLogEventType, type LogEventType } from "../logging/events.js";

/** What happened in the server besides chat: the server log and the daily activity counts. */

/** "Members", "Channels", "Roles", "Dashboard" and so on: what a plan can ask to have searched. */
export const EVENT_GROUPS = [...new Set(Object.values(LOG_EVENT_META).map((meta) => meta.group))];

const MAX_ROWS = 8_000;
const MAX_EVENTS = 110;
const MAX_CHANNELS = 20;

export type FoundEvent = {
  id: string;
  type: LogEventType;
  text: string;
  /** Who did it, or who it's about when nobody else did it (a member joining). */
  byId: string | null;
  /** Whether somebody is known to have done it. */
  actorKnown: boolean;
  targetId: string | null;
  channelId: string | null;
  at: number;
  /** Repeats of the same thing are one entry. `firstAt` is the earliest. */
  times: number;
  firstAt: number;
};

export type EventSearch = {
  since: number;
  until: number;
  groups: readonly string[];
  peopleIds: readonly string[];
  keywords: readonly string[];
  /** Null for the whole server. */
  inChannel: ((channelId: string) => boolean) | null;
  canRead: (channelId: string) => boolean;
};

const clean = (text: string) =>
  text
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<t:(\d+)(?::\w)?>/g, (_, seconds: string) => `${new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`)
    .replace(/\(`\d{17,20}`\)/g, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Lines already covered by an entry's own time, people and channel. */
const COVERED = /^(Time|Member|Author|Channel|Account created|Joined server|Changed by|Updated by|Created by|Deleted by|Moderator|Actor|Source|Member count|Changes \(\d+\)):/;

/** One line saying what happened, from the same details the log channel post shows. */
export function eventText(summary: string, payload: string): string {
  let data: { information?: unknown; extra?: unknown } = {};
  try {
    data = JSON.parse(payload) as typeof data;
  } catch {
    // Older rows can have none; the summary still says what happened.
  }
  const lines = Array.isArray(data.information) ? data.information.filter((line): line is string => typeof line === "string").map(clean).filter((line) => !COVERED.test(line)) : [];
  if (typeof data.extra === "string") lines.push(clean(data.extra));
  return [clean(summary), ...lines].filter(Boolean).join(". ");
}

/** Each of these says something different, so they're never merged. */
const DISTINCT = /^(message_|case_|dashboard_|appeal)/;

export function searchEvents(guildId: string, search: EventSearch) {
  const types = (Object.keys(LOG_EVENT_META) as LogEventType[]).filter((type) => search.groups.includes(LOG_EVENT_META[type].group));
  if (!types.length) return { events: [], totals: [], truncated: false };
  const rows = getDb()
    .select()
    .from(guildLogEvents)
    .where(
      and(
        eq(guildLogEvents.guildId, guildId),
        gte(guildLogEvents.createdAt, new Date(search.since)),
        lte(guildLogEvents.createdAt, new Date(search.until)),
        inArray(guildLogEvents.eventType, types),
      ),
    )
    .orderBy(desc(guildLogEvents.createdAt))
    .limit(MAX_ROWS)
    .all();

  const totals = new Map<LogEventType, number>();
  const merged = new Map<string, FoundEvent & { weight: number }>();
  for (const row of rows) {
    if (!isLogEventType(row.eventType)) continue;
    if (row.channelId ? !search.canRead(row.channelId) || (search.inChannel && !search.inChannel(row.channelId)) : search.inChannel) continue;
    if (search.peopleIds.length && !search.peopleIds.some((id) => id === row.actorId || id === row.targetId)) continue;
    // Other people's investigations are theirs to see, the question included.
    if (row.payload.includes('"investigationId"')) continue;
    totals.set(row.eventType, (totals.get(row.eventType) ?? 0) + 1);
    const at = row.createdAt.getTime();
    const key = DISTINCT.test(row.eventType) ? row.id : [row.eventType, row.actorId, row.targetId, row.channelId, row.summary].join("|");
    const known = merged.get(key);
    if (known) {
      known.times += 1;
      known.firstAt = at;
      continue;
    }
    const text = eventText(row.summary, row.payload);
    const lower = text.toLowerCase();
    merged.set(key, {
      id: row.id,
      type: row.eventType,
      text,
      byId: row.actorId ?? row.targetId,
      actorKnown: row.actorId != null,
      targetId: row.actorId && row.targetId !== row.actorId ? row.targetId : null,
      channelId: row.channelId,
      at,
      times: 1,
      firstAt: at,
      weight: search.keywords.filter((word) => lower.includes(word)).length,
    });
  }
  const events = [...merged.values()]
    .sort((a, b) => b.weight - a.weight || b.at - a.at)
    .slice(0, MAX_EVENTS)
    .sort((a, b) => a.at - b.at)
    .map(({ weight: _, ...event }): FoundEvent => event);
  return {
    events,
    totals: [...totals].map(([type, count]) => ({ type, count })),
    truncated: rows.length >= MAX_ROWS || merged.size > MAX_EVENTS,
  };
}

/** One UTC day. Only `messages` is known for a single channel. */
export type DayActivity = { date: string; channelId: string | null; messages: number; joins: number; leaves: number; deletes: number; edits: number };
/** `previous` is the same length of time before. Null for a short period, where part days make it misleading. */
export type ChannelActivity = { channelId: string; messages: number; previous: number | null };

/** Days before the period are included too, so a change shows up against what was normal. */
const DAYS_BEFORE = 7;

const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function readActivity(guildId: string, since: number, until: number, channelIds: readonly string[], canRead: (channelId: string) => boolean) {
  const db = getDb();
  const [from, to] = [dateOf(since), dateOf(until)];
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const before = dateOf(Date.parse(from) - span * 86_400_000);
  const daysFrom = dateOf(Date.parse(from) - DAYS_BEFORE * 86_400_000);
  const t = guildStatsChannelDaily;

  const days: DayActivity[] = channelIds.length
    ? db
        .select()
        .from(t)
        .where(and(eq(t.guildId, guildId), inArray(t.channelId, [...channelIds]), gte(t.statDate, daysFrom), lte(t.statDate, to)))
        .orderBy(t.statDate)
        .limit(120)
        .all()
        .map((row) => ({ date: row.statDate, channelId: row.channelId, messages: row.messages, joins: 0, leaves: 0, deletes: 0, edits: 0 }))
    : db
        .select()
        .from(guildStatsDaily)
        .where(and(eq(guildStatsDaily.guildId, guildId), gte(guildStatsDaily.statDate, daysFrom), lte(guildStatsDaily.statDate, to)))
        .orderBy(guildStatsDaily.statDate)
        .all()
        .map((row) => ({ date: row.statDate, channelId: null, messages: row.messages, joins: row.joins, leaves: row.leaves, deletes: row.deletes, edits: row.edits }));

  const channels: ChannelActivity[] = db
    .select({
      channelId: t.channelId,
      messages: sql<number>`sum(case when ${t.statDate} >= ${from} then ${t.messages} else 0 end)`,
      previous: sql<number>`sum(case when ${t.statDate} < ${from} then ${t.messages} else 0 end)`,
    })
    .from(t)
    .where(and(eq(t.guildId, guildId), gte(t.statDate, before), lte(t.statDate, to), channelIds.length ? inArray(t.channelId, [...channelIds]) : undefined))
    .groupBy(t.channelId)
    .all()
    .filter((row) => canRead(row.channelId))
    .sort((a, b) => Math.max(b.messages, b.previous) - Math.max(a.messages, a.previous))
    .slice(0, MAX_CHANNELS)
    .map((row) => (span < 4 ? { ...row, previous: null } : row));
  return { days, channels };
}
