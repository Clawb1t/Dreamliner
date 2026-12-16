import type { Guild } from "discord.js";
import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { configManager } from "../config/manager.js";
import { APPEALABLE_TYPES } from "../config/schemas/appeals.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { getPluginSettings } from "../core/permissionRoles.js";
import { listHiddenFromLeaderboards } from "../core/privacy/ghostMode.js";
import { getDb } from "../db/client.js";
import { appeals, automodHits, communityHealthDaily, guildStatsDaily, incidentSignals, modCases } from "../db/schema.js";
import { parseAutomodConfig } from "../plugins/automod/functions/migrate.js";
import { dateRangeInclusive } from "../plugins/stats/functions/daily.js";
import {
  STEADY_MESSAGES,
  groupRaids,
  hostileCount,
  offenderPoints,
  scoreHealth,
  type HealthTotals,
  type RaidEvent,
} from "../plugins/stats/functions/health/score.js";
import { flushCommunityHealth } from "../plugins/stats/functions/health/tally.js";
import { pickResolved } from "./leaderboards.js";
import { shownIdentity } from "./identityStore.js";
import { addDays, minusOneYear, spanDays, type WebStatsRangeQuery } from "./webStatsRange.js";

/**
 * The dashboard's Community Health page: the index and its parts for a date range, the period
 * before it, a daily trend, and the members and channels behind the numbers. One server's own data
 * only, for people who can manage it (the route checks).
 *
 * Offenders are moderation data, like cases and Watchdog, so Ghost Mode doesn't hide anyone from
 * their own server's staff here. The kindest members list is a leaderboard, so there it does.
 */

/** Each point on the trend covers this many days, so one bad evening doesn't swing the line. */
const TREND_DAYS = 7;
/** Channels are ranked as if they had at least this many messages, so one insult in a dead channel doesn't top the list. */
const CHANNEL_STEADY_MESSAGES = 50;
/** Below this a member has one isolated message or case, which isn't a pattern. */
const OFFENDER_MIN_POINTS = 4;
const PEOPLE_LIMIT = 15;
const PEOPLE_CANDIDATES = 40;

const EMPTY: HealthTotals = { scanned: 0, insults: 0, slurs: 0, threats: 0, harassment: 0, kind: 0 };

const startOf = (date: string) => new Date(`${date}T00:00:00.000Z`);
const endOf = (date: string) => startOf(addDays(date, 1));
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

type DayRow = HealthTotals & { date: string; messages: number; raids: number; actions: number };

function add(into: HealthTotals, row: HealthTotals): void {
  for (const key of Object.keys(EMPTY) as Array<keyof HealthTotals>) into[key] += row[key];
}

function loadRaids(guildId: string, from: string, to: string) {
  const db = getDb();
  const events: RaidEvent[] = [
    ...db
      .select({ at: automodHits.createdAt, userId: automodHits.userId })
      .from(automodHits)
      .where(and(eq(automodHits.guildId, guildId), eq(automodHits.ruleId, "raid"), gte(automodHits.createdAt, startOf(from)), lt(automodHits.createdAt, endOf(to))))
      .all()
      .map((row) => ({ at: row.at.getTime(), userId: row.userId })),
    ...db
      .select({ at: incidentSignals.createdAt })
      .from(incidentSignals)
      .where(
        and(
          eq(incidentSignals.guildId, guildId),
          inArray(incidentSignals.source, ["raid", "invite_raid"]),
          gte(incidentSignals.createdAt, startOf(from)),
          lt(incidentSignals.createdAt, endOf(to)),
        ),
      )
      .all()
      .map((row) => ({ at: row.at.getTime(), userId: null })),
  ];
  return groupRaids(events);
}

/** Warnings, mutes, kicks and bans in the range, minus any overturned on appeal. */
function loadActions(guildId: string, from: string, to: string) {
  return getDb()
    .select({ userId: modCases.userId, date: sql<string>`date(${modCases.createdAt}, 'unixepoch')`, count: sql<number>`count(*)` })
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        inArray(modCases.type, [...APPEALABLE_TYPES]),
        gte(modCases.createdAt, startOf(from)),
        lt(modCases.createdAt, endOf(to)),
        sql`not exists (select 1 from ${appeals} where ${appeals.guildId} = ${modCases.guildId} and ${appeals.caseId} = ${modCases.id} and ${appeals.reversed} = 1)`,
      ),
    )
    .groupBy(modCases.userId, sql`date(${modCases.createdAt}, 'unixepoch')`)
    .all();
}

function loadPeriod(guildId: string, from: string, to: string) {
  const db = getDb();
  const tone = new Map(
    db
      .select()
      .from(communityHealthDaily)
      .where(
        and(
          eq(communityHealthDaily.guildId, guildId),
          eq(communityHealthDaily.entityType, "guild"),
          gte(communityHealthDaily.statDate, from),
          lte(communityHealthDaily.statDate, to),
        ),
      )
      .all()
      .map((row) => [row.statDate, row]),
  );
  const messages = new Map(
    db
      .select({ date: guildStatsDaily.statDate, messages: guildStatsDaily.messages })
      .from(guildStatsDaily)
      .where(and(eq(guildStatsDaily.guildId, guildId), gte(guildStatsDaily.statDate, from), lte(guildStatsDaily.statDate, to)))
      .all()
      .map((row) => [row.date, row.messages]),
  );
  const raids = loadRaids(guildId, from, to);
  const actions = loadActions(guildId, from, to);
  const raidsByDay = new Map<string, number>();
  for (const raid of raids) raidsByDay.set(isoDay(raid.startedAt), (raidsByDay.get(isoDay(raid.startedAt)) ?? 0) + 1);
  const actionsByDay = new Map<string, number>();
  for (const row of actions) actionsByDay.set(row.date, (actionsByDay.get(row.date) ?? 0) + Number(row.count));

  const days: DayRow[] = dateRangeInclusive(from, to).map((date) => {
    const row = tone.get(date);
    return {
      date,
      scanned: row?.scanned ?? 0,
      insults: row?.insults ?? 0,
      slurs: row?.slurs ?? 0,
      threats: row?.threats ?? 0,
      harassment: row?.harassment ?? 0,
      kind: row?.kind ?? 0,
      messages: messages.get(date) ?? 0,
      raids: raidsByDay.get(date) ?? 0,
      actions: actionsByDay.get(date) ?? 0,
    };
  });
  return { days, raids, actions };
}

type Tracked = { raidsTracked: boolean; actionsTracked: boolean };

function scoreDays(days: readonly DayRow[], tracked: Tracked) {
  const tone = { ...EMPTY };
  let messages = 0;
  let raids = 0;
  let actions = 0;
  for (const day of days) {
    add(tone, day);
    // Stored messages can reach back past the day Stats started counting.
    messages += Math.max(day.messages, day.scanned);
    raids += day.raids;
    actions += day.actions;
  }
  return { tone, raids, actions, messages, ...scoreHealth({ tone, raids, actions, messages, spanDays: days.length, ...tracked }) };
}

/** What this server has switched on that the index can measure with. */
async function trackedSources(guildId: string) {
  const config = await configManager.getEffectiveConfig(guildId);
  const automodOn = config.plugins.automod?.enabled === true;
  const automodRaid = automodOn && parseAutomodConfig(getPluginSettings(config, "automod")).rules.raid?.enabled === true;
  const inviteRaid = (getPluginSettings(config, "invite_tracker") as { raid?: { enabled?: boolean; report_incidents?: boolean } }).raid;
  return {
    stats: pluginEnabled(config, "stats"),
    raids:
      automodRaid ||
      (pluginEnabled(config, "invite_tracker") &&
        inviteRaid?.enabled === true &&
        inviteRaid.report_incidents !== false &&
        pluginEnabled(config, "incident_response")),
    actions: automodOn || pluginEnabled(config, "infractions"),
  };
}

async function people<T extends { userId: string }>(guild: Guild, rows: readonly T[], hidden: ReadonlySet<string>) {
  const { picked } = await pickResolved(
    guild.client,
    rows.map((row) => ({ userId: row.userId, count: 0 })),
    PEOPLE_LIMIT,
    { fetch: true, deadline: Date.now() + 2500 },
    hidden,
  );
  const byId = new Map(rows.map((row) => [row.userId, row]));
  return picked.map(({ userId, identity }) => {
    const member = guild.members.cache.get(userId);
    const shown = shownIdentity(identity, member?.displayName)!;
    const { userId: _userId, ...rest } = byId.get(userId)!;
    return { id: userId, name: shown.name, username: shown.username, avatar: shown.avatar, ...rest };
  });
}

function entityTotals(guildId: string, type: "user" | "channel", from: string, to: string) {
  const total = (column: (typeof communityHealthDaily)["scanned" | "insults" | "slurs" | "threats" | "harassment" | "targeted" | "kind"]) =>
    sql<number>`coalesce(sum(${column}), 0)`;
  return getDb()
    .select({
      id: communityHealthDaily.entityId,
      scanned: total(communityHealthDaily.scanned),
      insults: total(communityHealthDaily.insults),
      slurs: total(communityHealthDaily.slurs),
      threats: total(communityHealthDaily.threats),
      harassment: total(communityHealthDaily.harassment),
      targeted: total(communityHealthDaily.targeted),
      kind: total(communityHealthDaily.kind),
    })
    .from(communityHealthDaily)
    .where(
      and(
        eq(communityHealthDaily.guildId, guildId),
        eq(communityHealthDaily.entityType, type),
        gte(communityHealthDaily.statDate, from),
        lte(communityHealthDaily.statDate, to),
      ),
    )
    .groupBy(communityHealthDaily.entityId)
    .all();
}

export async function buildWebCommunityHealth(guild: Guild, query: WebStatsRangeQuery) {
  flushCommunityHealth();
  const { from, to } = query;
  const span = spanDays(from, to);
  const sources = await trackedSources(guild.id);

  // Fetched with a week's lead-in, so the first trend points cover as many days as the last.
  const period = loadPeriod(guild.id, addDays(from, -(TREND_DAYS - 1)), to);
  const days = period.days.slice(TREND_DAYS - 1);
  const raids = period.raids.filter((raid) => isoDay(raid.startedAt) >= from);
  const tracked: Tracked = {
    raidsTracked: sources.raids || raids.length > 0,
    actionsTracked: sources.actions || days.some((day) => day.actions > 0),
  };
  const now = scoreDays(days, tracked);

  // The comparison the page picked, or simply the period before.
  const previousFrom = query.compare === "year" ? minusOneYear(from) : addDays(from, -span);
  const previousTo = query.compare === "year" ? minusOneYear(to) : addDays(from, -1);
  const before = scoreDays(loadPeriod(guild.id, previousFrom, previousTo).days, tracked);
  const beforePart = new Map(before.parts.map((part) => [part.id, part.score]));

  const trackingSince = getDb()
    .select({ first: sql<string | null>`min(${communityHealthDaily.statDate})` })
    .from(communityHealthDaily)
    .where(and(eq(communityHealthDaily.guildId, guild.id), eq(communityHealthDaily.entityType, "guild")))
    .get()?.first ?? null;

  const actionsByUser = new Map<string, number>();
  for (const row of period.actions) {
    if (row.date >= from) actionsByUser.set(row.userId, (actionsByUser.get(row.userId) ?? 0) + Number(row.count));
  }
  const members = new Map(entityTotals(guild.id, "user", from, to).map((row) => [row.id, row]));
  const offenderRows = [...new Set([...members.keys(), ...actionsByUser.keys()])]
    .map((userId) => {
      const row = members.get(userId);
      const counts = {
        insults: row?.insults ?? 0,
        slurs: row?.slurs ?? 0,
        threats: row?.threats ?? 0,
        harassment: row?.harassment ?? 0,
        actions: actionsByUser.get(userId) ?? 0,
      };
      return { userId, ...counts, hostile: hostileCount(counts), points: offenderPoints(counts) };
    })
    .filter((row) => row.points >= OFFENDER_MIN_POINTS)
    .sort((a, b) => b.points - a.points || a.userId.localeCompare(b.userId));
  const byCount = (key: "targeted" | "kind") =>
    [...members.values()]
      .filter((row) => row[key] >= 2)
      .sort((a, b) => b[key] - a[key] || a.id.localeCompare(b.id))
      .slice(0, PEOPLE_CANDIDATES)
      .map((row) => ({ userId: row.id, count: row[key] }));

  const nobody = new Set<string>();
  const [offenders, targeted, kindest] = await Promise.all([
    people(guild, offenderRows.slice(0, PEOPLE_CANDIDATES), nobody),
    people(guild, byCount("targeted"), nobody),
    people(guild, byCount("kind"), listHiddenFromLeaderboards()),
  ]);

  const channels = entityTotals(guild.id, "channel", from, to)
    .filter((row) => hostileCount(row) > 0)
    .map((row) => {
      const channel = guild.channels.cache.get(row.id);
      return {
        id: row.id,
        name: channel && "name" in channel && channel.name ? `#${channel.name}` : "#deleted-channel",
        scanned: row.scanned,
        hostile: hostileCount(row),
        perThousand: Number(((hostileCount(row) / row.scanned) * 1000).toFixed(1)),
      };
    })
    .sort((a, b) => b.hostile / Math.max(b.scanned, CHANNEL_STEADY_MESSAGES) - a.hostile / Math.max(a.scanned, CHANNEL_STEADY_MESSAGES))
    .slice(0, PEOPLE_LIMIT);

  return {
    from,
    to,
    enabled: sources.stats,
    trackingSince,
    steadyAt: STEADY_MESSAGES,
    score: now.score,
    band: now.band,
    parts: now.parts.map((part) => ({ ...part, previous: beforePart.get(part.id) ?? null })),
    totals: { ...now.tone, raids: now.raids, actions: now.actions, messages: now.messages },
    previous: {
      from: previousFrom,
      to: previousTo,
      score: before.score,
      totals: { ...before.tone, raids: before.raids, actions: before.actions, messages: before.messages },
    },
    trendDays: TREND_DAYS,
    days: days.map((day, i) => ({
      ...day,
      score: scoreDays(period.days.slice(i, i + TREND_DAYS), tracked).score,
    })),
    raids: raids
      .slice(-10)
      .reverse()
      .map((raid) => ({ startedAt: new Date(raid.startedAt).toISOString(), members: raid.members })),
    offenders,
    targeted,
    kindest,
    channels,
  };
}
