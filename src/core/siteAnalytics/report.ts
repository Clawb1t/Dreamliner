import { analyticsDb } from "./db.js";
import { listRefLinks } from "./refLinks.js";

/**
 * Reports for the superuser Analytics page. Every figure is worked out from the raw visits and
 * events on request; the site's traffic is small enough for SQLite to do that quickly.
 *
 * A "visitor" is one daily hash (see collect.ts), so the same person on three days counts three
 * times in a week's figures. That's the price of not using cookies, and the page says so.
 */

/** Events that count as a conversion, in the order the page lists them. */
export const GOALS = ["signin", "invite", "premium_checkout"] as const;
export type Goal = (typeof GOALS)[number];

export type Filters = {
  path?: string;
  source?: string;
  referrer?: string;
  campaign?: string;
  country?: string;
  device?: string;
  browser?: string;
  os?: string;
  /** A reference link id. */
  ref?: number;
  /** Visits that include this event. */
  event?: string;
};

const TEXT_FILTERS = ["path", "source", "referrer", "campaign", "country", "device", "browser", "os", "event"] as const;

/** Only known keys, short strings. An empty string means "not set" (an unknown country...). */
export function cleanFilters(input: unknown): Filters {
  const out: Filters = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  const raw = input as Record<string, unknown>;
  for (const key of TEXT_FILTERS) {
    const value = raw[key];
    if (typeof value === "string" && value.length <= 200) out[key] = value;
  }
  const ref = Number(raw.ref);
  if (Number.isSafeInteger(ref) && ref > 0) out.ref = ref;
  return out;
}

const SESSION_COLUMN: Record<Exclude<keyof Filters, "path" | "event" | "ref">, string> = {
  source: "s.source",
  referrer: "s.referrer",
  campaign: "s.utm_campaign",
  country: "s.country",
  device: "s.device",
  browser: "s.browser",
  os: "s.os",
};

type Where = { sql: string; params: unknown[] };

/**
 * The filters as conditions on a visit (`s`). A page or event filter keeps visits that include
 * that page or event in the range; `pageLevel` instead leaves the page filter to the caller,
 * which matches pageviews (`e.path`) directly.
 */
function visitFilters(f: Filters, from: number, to: number, pageLevel = false): Where {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(SESSION_COLUMN) as Array<[keyof typeof SESSION_COLUMN, string]>) {
    const value = f[key];
    if (value === undefined) continue;
    if (value === "") parts.push(`${column} IS NULL`);
    else {
      parts.push(`${column} = ?`);
      params.push(value);
    }
  }
  if (f.ref !== undefined) {
    parts.push("s.ref_link_id = ?");
    params.push(f.ref);
  }
  if (f.path !== undefined && !pageLevel) {
    parts.push("s.id IN (SELECT session_id FROM site_analytics_events WHERE name = 'pageview' AND path = ? AND ts >= ? AND ts < ?)");
    params.push(f.path, from, to);
  }
  if (f.event !== undefined) {
    parts.push("s.id IN (SELECT session_id FROM site_analytics_events WHERE name = ? AND ts >= ? AND ts < ?)");
    params.push(f.event, from, to);
  }
  return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", params };
}

/** Visits that started in the range (and loaded at least one page, unless `anyVisit`). */
function visitsIn(f: Filters, from: number, to: number, anyVisit = false): Where {
  const where = visitFilters(f, from, to);
  return {
    sql: `s.started_at >= ? AND s.started_at < ?${anyVisit ? "" : " AND s.pageviews > 0"}${where.sql}`,
    params: [from, to, ...where.params],
  };
}

/** Pageviews (or other events) in the range, from visits matching the filters. */
function eventsIn(f: Filters, from: number, to: number, name: string | null = "pageview"): Where {
  const where = visitFilters(f, from, to, true);
  const parts = ["e.ts >= ?", "e.ts < ?"];
  const params: unknown[] = [from, to];
  if (name) {
    parts.push("e.name = ?");
    params.push(name);
  }
  if (f.path !== undefined && name === "pageview") {
    parts.push("e.path = ?");
    params.push(f.path);
  } else if (f.path !== undefined) {
    parts.push("s.id IN (SELECT session_id FROM site_analytics_events WHERE name = 'pageview' AND path = ? AND ts >= ? AND ts < ?)");
    params.push(f.path, from, to);
  }
  return { sql: `${parts.join(" AND ")}${where.sql}`, params: [...params, ...where.params] };
}

const EVENTS_JOIN = "site_analytics_events e JOIN site_analytics_sessions s ON s.id = e.session_id";

export type Totals = {
  visitors: number;
  visits: number;
  pageviews: number;
  /** Share of visits that saw one page, 0 to 1. */
  bounceRate: number;
  /** Average engaged time per visit. */
  avgVisitMs: number;
  pagesPerVisit: number;
  conversions: Record<Goal, { count: number; visitors: number }>;
};

function totals(f: Filters, from: number, to: number): Totals {
  const db = analyticsDb();
  const v = visitsIn(f, from, to);
  const visits = db
    .prepare(
      `SELECT COUNT(*) AS visits, COUNT(DISTINCT s.visitor) AS visitors,
              COALESCE(SUM(CASE WHEN s.pageviews = 1 THEN 1 ELSE 0 END), 0) AS bounces
       FROM site_analytics_sessions s WHERE ${v.sql}`,
    )
    .get(...v.params) as { visits: number; visitors: number; bounces: number };
  const engaged = db
    .prepare(
      `SELECT COALESCE(SUM(e.duration_ms), 0) AS ms FROM site_analytics_events e
       WHERE e.name = 'pageview' AND e.session_id IN (SELECT s.id FROM site_analytics_sessions s WHERE ${v.sql})`,
    )
    .get(...v.params) as { ms: number };
  const p = eventsIn(f, from, to);
  const pageviews = db.prepare(`SELECT COUNT(*) AS n FROM ${EVENTS_JOIN} WHERE ${p.sql}`).get(...p.params) as { n: number };
  const g = eventsIn(f, from, to, null);
  const goalRows = db
    .prepare(
      `SELECT e.name AS name, COUNT(*) AS count, COUNT(DISTINCT e.visitor) AS visitors FROM ${EVENTS_JOIN}
       WHERE ${g.sql} AND e.name IN (${GOALS.map(() => "?").join(", ")}) GROUP BY e.name`,
    )
    .all(...g.params, ...GOALS) as Array<{ name: Goal; count: number; visitors: number }>;
  const conversions = Object.fromEntries(GOALS.map((goal) => [goal, { count: 0, visitors: 0 }])) as Totals["conversions"];
  for (const row of goalRows) conversions[row.name] = { count: row.count, visitors: row.visitors };
  return {
    visitors: visits.visitors,
    visits: visits.visits,
    pageviews: pageviews.n,
    bounceRate: visits.visits ? visits.bounces / visits.visits : 0,
    avgVisitMs: visits.visits ? Math.round(engaged.ms / visits.visits) : 0,
    pagesPerVisit: visits.visits ? pageviews.n / visits.visits : 0,
    conversions,
  };
}

export type SeriesPoint = { t: number; visitors: number; visits: number; pageviews: number };

/**
 * Hourly for up to two days, else daily, in the viewer's timezone (`offsetMs` is local time
 * minus UTC). `t` is when the bucket starts, in UTC milliseconds.
 */
function series(f: Filters, from: number, to: number, offsetMs: number): { bucket: "hour" | "day"; points: SeriesPoint[] } {
  const hourly = to - from <= 2 * 86_400_000;
  const size = hourly ? 3_600_000 : 86_400_000;
  const db = analyticsDb();
  const v = visitsIn(f, from, to);
  const visitRows = db
    .prepare(
      `SELECT CAST((s.started_at + ?) / ? AS INTEGER) AS b, COUNT(*) AS visits, COUNT(DISTINCT s.visitor) AS visitors
       FROM site_analytics_sessions s WHERE ${v.sql} GROUP BY b`,
    )
    .all(offsetMs, size, ...v.params) as Array<{ b: number; visits: number; visitors: number }>;
  const p = eventsIn(f, from, to);
  const viewRows = db
    .prepare(`SELECT CAST((e.ts + ?) / ? AS INTEGER) AS b, COUNT(*) AS n FROM ${EVENTS_JOIN} WHERE ${p.sql} GROUP BY b`)
    .all(offsetMs, size, ...p.params) as Array<{ b: number; n: number }>;
  const visitsBy = new Map(visitRows.map((row) => [row.b, row]));
  const viewsBy = new Map(viewRows.map((row) => [row.b, row.n]));
  const first = Math.floor((from + offsetMs) / size);
  const last = Math.floor((to - 1 + offsetMs) / size);
  const points: SeriesPoint[] = [];
  for (let b = first; b <= last && points.length < 800; b++) {
    const row = visitsBy.get(b);
    points.push({ t: b * size - offsetMs, visitors: row?.visitors ?? 0, visits: row?.visits ?? 0, pageviews: viewsBy.get(b) ?? 0 });
  }
  return { bucket: hourly ? "hour" : "day", points };
}

export type BreakdownRow = { key: string | null; visitors: number; visits: number; bounceRate: number };
export type PageRow = { key: string; visitors: number; pageviews: number; avgTimeMs: number };
export type EventRow = { key: string; count: number; visitors: number };
export type PropRow = { prop: string; value: string; count: number; visitors: number };

const LIMIT = 50;

const BREAKDOWN_COLUMN = {
  sources: "s.source",
  referrers: "s.referrer",
  campaigns: "s.utm_campaign",
  mediums: "s.utm_medium",
  countries: "s.country",
  devices: "s.device",
  browsers: "s.browser",
  os: "s.os",
  entryPages: "s.entry_path",
  exitPages: "s.exit_path",
} as const;

function visitBreakdown(column: string, f: Filters, from: number, to: number, skipNull = false): BreakdownRow[] {
  const v = visitsIn(f, from, to);
  const rows = analyticsDb()
    .prepare(
      `SELECT ${column} AS key, COUNT(DISTINCT s.visitor) AS visitors, COUNT(*) AS visits,
              COALESCE(SUM(CASE WHEN s.pageviews = 1 THEN 1 ELSE 0 END), 0) AS bounces
       FROM site_analytics_sessions s WHERE ${v.sql}${skipNull ? ` AND ${column} IS NOT NULL` : ""}
       GROUP BY key ORDER BY visitors DESC, visits DESC LIMIT ${LIMIT}`,
    )
    .all(...v.params) as Array<{ key: string | null; visitors: number; visits: number; bounces: number }>;
  return rows.map((row) => ({ key: row.key, visitors: row.visitors, visits: row.visits, bounceRate: row.visits ? row.bounces / row.visits : 0 }));
}

function pages(f: Filters, from: number, to: number): PageRow[] {
  const p = eventsIn(f, from, to);
  return analyticsDb()
    .prepare(
      `SELECT e.path AS key, COUNT(DISTINCT e.visitor) AS visitors, COUNT(*) AS pageviews,
              COALESCE(AVG(CASE WHEN e.duration_ms > 0 THEN e.duration_ms END), 0) AS avgTimeMs
       FROM ${EVENTS_JOIN} WHERE ${p.sql} GROUP BY e.path ORDER BY visitors DESC, pageviews DESC LIMIT ${LIMIT}`,
    )
    .all(...p.params)
    .map((row) => {
      const r = row as PageRow;
      return { ...r, avgTimeMs: Math.round(r.avgTimeMs) };
    });
}

function events(f: Filters, from: number, to: number): EventRow[] {
  const g = eventsIn(f, from, to, null);
  return analyticsDb()
    .prepare(
      `SELECT e.name AS key, COUNT(*) AS count, COUNT(DISTINCT e.visitor) AS visitors FROM ${EVENTS_JOIN}
       WHERE ${g.sql} AND e.name != 'pageview' GROUP BY e.name ORDER BY count DESC LIMIT ${LIMIT}`,
    )
    .all(...g.params) as EventRow[];
}

/** For one event: how often each of its property values came up (outbound hosts, plans...). */
function eventProps(name: string, f: Filters, from: number, to: number): PropRow[] {
  const g = eventsIn(f, from, to, name);
  return analyticsDb()
    .prepare(
      `SELECT j.key AS prop, CAST(j.value AS TEXT) AS value, COUNT(*) AS count, COUNT(DISTINCT e.visitor) AS visitors
       FROM ${EVENTS_JOIN}, json_each(e.props) j
       WHERE ${g.sql} AND e.props IS NOT NULL GROUP BY j.key, j.value ORDER BY count DESC LIMIT ${LIMIT}`,
    )
    .all(...g.params) as PropRow[];
}

export type RefLinkStats = {
  id: number;
  clicks: number;
  visitors: number;
  visits: number;
  pageviews: number;
  conversions: Record<Goal, number>;
};

/** Per reference link: clicks, the visits credited to it and what those visitors went on to do. */
function refLinkStats(f: Filters, from: number, to: number): RefLinkStats[] {
  const db = analyticsDb();
  const v = visitsIn(f, from, to, true);
  const visitRows = db
    .prepare(
      `SELECT s.ref_link_id AS id, COUNT(DISTINCT s.visitor) AS visitors, COALESCE(SUM(CASE WHEN s.pageviews > 0 THEN 1 ELSE 0 END), 0) AS visits,
              COALESCE(SUM(s.pageviews), 0) AS pageviews
       FROM site_analytics_sessions s WHERE ${v.sql} AND s.ref_link_id IS NOT NULL GROUP BY s.ref_link_id`,
    )
    .all(...v.params) as Array<{ id: number; visitors: number; visits: number; pageviews: number }>;
  const g = eventsIn(f, from, to, null);
  const names = ["ref_click", ...GOALS];
  const eventRows = db
    .prepare(
      `SELECT s.ref_link_id AS id, e.name AS name, COUNT(*) AS count, COUNT(DISTINCT e.visitor) AS visitors FROM ${EVENTS_JOIN}
       WHERE ${g.sql} AND s.ref_link_id IS NOT NULL AND e.name IN (${names.map(() => "?").join(", ")}) GROUP BY s.ref_link_id, e.name`,
    )
    .all(...g.params, ...names) as Array<{ id: number; name: string; count: number; visitors: number }>;
  const byId = new Map<number, RefLinkStats>();
  const entry = (id: number) => {
    let stats = byId.get(id);
    if (!stats) {
      stats = { id, clicks: 0, visitors: 0, visits: 0, pageviews: 0, conversions: Object.fromEntries(GOALS.map((goal) => [goal, 0])) as Record<Goal, number> };
      byId.set(id, stats);
    }
    return stats;
  };
  for (const row of visitRows) Object.assign(entry(row.id), { visitors: row.visitors, visits: row.visits, pageviews: row.pageviews });
  for (const row of eventRows) {
    const stats = entry(row.id);
    if (row.name === "ref_click") stats.clicks = row.count;
    // A conversion is a visitor who did it, so signing in twice doesn't count twice.
    else stats.conversions[row.name as Goal] = row.visitors;
  }
  return [...byId.values()].sort((a, b) => b.visitors - a.visitors || b.clicks - a.clicks);
}

export type ReportInput = { from: number; to: number; offsetMinutes?: number; filters?: Filters };

export function clampRange(fromInput: unknown, toInput: unknown, now = Date.now()): { from: number; to: number } {
  let to = Number(toInput);
  let from = Number(fromInput);
  if (!Number.isFinite(to) || to <= 0 || to > now + 86_400_000) to = now;
  if (!Number.isFinite(from) || from <= 0 || from >= to) from = to - 30 * 86_400_000;
  // At most the retention window (and a little), so one request can't ask for decades.
  from = Math.max(from, to - 410 * 86_400_000);
  return { from: Math.floor(from), to: Math.floor(to) };
}

export function buildReport(input: ReportInput) {
  const f = input.filters ?? {};
  const { from, to } = input;
  const offsetMs = Math.max(-14 * 60, Math.min(14 * 60, Math.round(input.offsetMinutes ?? 0))) * 60_000;
  const length = to - from;
  const breakdowns = Object.fromEntries(
    Object.entries(BREAKDOWN_COLUMN).map(([name, column]) => [name, visitBreakdown(column, f, from, to, name === "referrers" || name === "campaigns" || name === "mediums")]),
  ) as Record<keyof typeof BREAKDOWN_COLUMN, BreakdownRow[]>;
  const links = new Map(listRefLinks().map((link) => [link.id, link]));
  return {
    range: { from, to },
    totals: totals(f, from, to),
    previous: totals(f, from - length, from),
    series: series(f, from, to, offsetMs),
    pages: pages(f, from, to),
    breakdowns,
    events: events(f, from, to),
    eventProps: f.event ? eventProps(f.event, f, from, to) : [],
    refLinks: refLinkStats(f, from, to).map((stats) => {
      const link = links.get(stats.id);
      return { ...stats, slug: link?.slug ?? null, label: link?.label ?? "Deleted link", partner: link?.partner ?? null };
    }),
  };
}

export type Report = ReturnType<typeof buildReport>;

/** Who's on the site right now: visits active in the last five minutes, pageviews per minute for half an hour. */
export function buildRealtime(now = Date.now()) {
  const db = analyticsDb();
  const since = now - 5 * 60_000;
  const visitors = db
    .prepare("SELECT COUNT(DISTINCT visitor) AS n FROM site_analytics_sessions WHERE last_at >= ? AND pageviews > 0")
    .get(since) as { n: number };
  const pagesNow = db
    .prepare(
      `SELECT exit_path AS key, COUNT(DISTINCT visitor) AS visitors FROM site_analytics_sessions
       WHERE last_at >= ? AND pageviews > 0 GROUP BY exit_path ORDER BY visitors DESC LIMIT 10`,
    )
    .all(since) as Array<{ key: string; visitors: number }>;
  const sources = db
    .prepare(
      `SELECT source AS key, COUNT(DISTINCT visitor) AS visitors FROM site_analytics_sessions
       WHERE last_at >= ? AND pageviews > 0 GROUP BY source ORDER BY visitors DESC LIMIT 10`,
    )
    .all(since) as Array<{ key: string; visitors: number }>;
  const minuteRows = db
    .prepare(
      "SELECT CAST((? - ts) / 60000 AS INTEGER) AS m, COUNT(*) AS n FROM site_analytics_events WHERE name = 'pageview' AND ts > ? GROUP BY m",
    )
    .all(now, now - 30 * 60_000) as Array<{ m: number; n: number }>;
  const byMinute = new Map(minuteRows.map((row) => [row.m, row.n]));
  // Oldest first: index 0 is 29 minutes ago, the last is this minute.
  const perMinute = Array.from({ length: 30 }, (_, i) => byMinute.get(29 - i) ?? 0);
  return { at: now, visitors: visitors.n, pages: pagesNow, sources, perMinute };
}

/** Daily clicks per reference link over the range, for the sparklines on the links page. */
export function refLinkClickSeries(from: number, to: number, offsetMinutes = 0): Record<number, number[]> {
  const size = 86_400_000;
  const offsetMs = Math.max(-14 * 60, Math.min(14 * 60, Math.round(offsetMinutes))) * 60_000;
  const rows = analyticsDb()
    .prepare(
      `SELECT s.ref_link_id AS id, CAST((e.ts + ?) / ? AS INTEGER) AS b, COUNT(*) AS n FROM ${EVENTS_JOIN}
       WHERE e.name = 'ref_click' AND e.ts >= ? AND e.ts < ? AND s.ref_link_id IS NOT NULL GROUP BY s.ref_link_id, b`,
    )
    .all(offsetMs, size, from, to) as Array<{ id: number; b: number; n: number }>;
  const first = Math.floor((from + offsetMs) / size);
  const days = Math.min(400, Math.floor((to - 1 + offsetMs) / size) - first + 1);
  const out: Record<number, number[]> = {};
  for (const row of rows) {
    const list = (out[row.id] ??= Array.from({ length: days }, () => 0));
    const index = row.b - first;
    if (index >= 0 && index < days) list[index] = row.n;
  }
  return out;
}

/** The links page: every link with its figures for the range. */
export function buildRefLinksReport(from: number, to: number, offsetMinutes = 0) {
  const stats = new Map(refLinkStats({}, from, to).map((row) => [row.id, row]));
  const spark = refLinkClickSeries(from, to, offsetMinutes);
  return listRefLinks().map((link) => ({
    ...link,
    stats: stats.get(link.id) ?? {
      id: link.id,
      clicks: 0,
      visitors: 0,
      visits: 0,
      pageviews: 0,
      conversions: Object.fromEntries(GOALS.map((goal) => [goal, 0])) as Record<Goal, number>,
    },
    clicksByDay: spark[link.id] ?? [],
  }));
}
