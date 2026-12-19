import { createHash, randomBytes } from "node:crypto";
import { analyticsDb } from "./db.js";
import { isBotAgent, parseAgent } from "./agent.js";
import { EVENT_NAME, cleanCountry, cleanLabel, cleanProps, normalisePath, referrerHost, sourceFor } from "./normalise.js";
import { findRefLinkBySlug, type RefLink } from "./refLinks.js";
import { getLogger } from "../logger.js";

const log = getLogger("site-analytics");

/** A visit ends after this long without a pageview or event. */
export const SESSION_GAP_MS = 30 * 60_000;
/** How long raw visits and events are kept (about 13 months, so a year can be compared). */
export const RETENTION_DAYS = 400;
/** The longest time one pageview can count as engaged. */
const MAX_PAGE_MS = 30 * 60_000;

/** What the website forwards for each hit. `ip` and `ua` only make the visitor hash; neither is stored. */
export type CollectInput = {
  kind: "pageview" | "event" | "engage";
  ip: string;
  ua: string;
  country?: unknown;
  path?: unknown;
  referrer?: unknown;
  utmSource?: unknown;
  utmMedium?: unknown;
  utmCampaign?: unknown;
  /** A reference link slug from ?ref=, crediting the visit to it. */
  ref?: unknown;
  name?: unknown;
  props?: unknown;
  signedIn?: unknown;
  /** engage: the pageview id returned when it was recorded, and the time spent on it. */
  eventId?: unknown;
  durationMs?: unknown;
  /** The site's own host, so links between its pages aren't counted as referrals. */
  siteHost?: unknown;
};

export type CollectResult = { ok: true; id?: number; ignored?: string } | { ok: false; error: string };

// --- Visitor hash ---------------------------------------------------------------------------

const saltCache = new Map<string, string>();

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Today's random salt, made on first use; older days are deleted so yesterday's can't be reused. */
function saltFor(day: string): string {
  const cached = saltCache.get(day);
  if (cached) return cached;
  const db = analyticsDb();
  db.prepare("INSERT OR IGNORE INTO site_analytics_salts (day, salt) VALUES (?, ?)").run(day, randomBytes(32).toString("hex"));
  const row = db.prepare("SELECT salt FROM site_analytics_salts WHERE day = ?").get(day) as { salt: string };
  const yesterday = utcDay(Date.parse(`${day}T00:00:00Z`) - 86_400_000);
  db.prepare("DELETE FROM site_analytics_salts WHERE day < ?").run(yesterday);
  for (const key of saltCache.keys()) if (key < yesterday) saltCache.delete(key);
  saltCache.set(day, row.salt);
  return row.salt;
}

/** A visitor: their IP and browser hashed with today's salt. The same person tomorrow is someone new. */
export function visitorHash(ip: string, ua: string, now = Date.now()): string {
  return createHash("sha256").update(`${saltFor(utcDay(now))}|${ip}|${ua}`).digest("hex").slice(0, 24);
}

export function resetSaltCacheForTests(): void {
  saltCache.clear();
}

// --- Sessions -------------------------------------------------------------------------------

type SessionRow = { id: string; ref_link_id: number | null };

const refCache = new Map<string, { link: RefLink | null; at: number }>();

/** A live link by slug, remembered for a minute so ?ref= on every pageview costs nothing. */
function refLinkFor(slug: unknown, now: number): RefLink | null {
  if (typeof slug !== "string" || !slug.trim()) return null;
  const key = slug.trim().toLowerCase().slice(0, 40);
  const hit = refCache.get(key);
  if (hit && now - hit.at < 60_000) return hit.link;
  const link = findRefLinkBySlug(key);
  if (refCache.size > 500) refCache.clear();
  refCache.set(key, { link, at: now });
  return link;
}

/** Reference links were edited: forget the cached lookups. */
export function forgetRefLinkCache(): void {
  refCache.clear();
}

type Context = {
  visitor: string;
  now: number;
  path: string;
  host: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  ref: RefLink | null;
  country: string | null;
  ua: string;
  signedIn: boolean;
};

/**
 * The visitor's current visit, or a new one. A new visit records where it came from and what it
 * runs on. Without a link of its own it keeps the reference link of the visitor's earlier visit
 * that day, so a partner is credited when someone comes back later and signs in.
 */
function sessionFor(ctx: Context): string {
  const db = analyticsDb();
  const current = db
    .prepare("SELECT id, ref_link_id FROM site_analytics_sessions WHERE visitor = ? AND last_at >= ? ORDER BY last_at DESC LIMIT 1")
    .get(ctx.visitor, ctx.now - SESSION_GAP_MS) as SessionRow | undefined;
  if (current) {
    if (ctx.ref && current.ref_link_id === null) {
      db.prepare("UPDATE site_analytics_sessions SET ref_link_id = ? WHERE id = ?").run(ctx.ref.id, current.id);
    }
    return current.id;
  }

  let refId = ctx.ref?.id ?? null;
  if (refId === null) {
    const earlier = db
      .prepare("SELECT ref_link_id FROM site_analytics_sessions WHERE visitor = ? AND ref_link_id IS NOT NULL ORDER BY started_at DESC LIMIT 1")
      .get(ctx.visitor) as { ref_link_id: number } | undefined;
    refId = earlier?.ref_link_id ?? null;
  }
  const agent = parseAgent(ctx.ua);
  const id = randomBytes(12).toString("hex");
  db.prepare(
    `INSERT INTO site_analytics_sessions
      (id, visitor, started_at, last_at, pageviews, events, entry_path, exit_path, source, referrer, utm_source, utm_medium,
       utm_campaign, ref_link_id, country, device, browser, os, signed_in)
     VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    ctx.visitor,
    ctx.now,
    ctx.now,
    sourceFor(ctx.utmSource, ctx.host),
    ctx.host,
    ctx.utmSource,
    ctx.utmMedium,
    ctx.utmCampaign,
    refId,
    ctx.country,
    agent.device,
    agent.browser,
    agent.os,
    ctx.signedIn ? 1 : 0,
  );
  return id;
}

// --- Collecting -----------------------------------------------------------------------------

/** The last pageview per visit, so a page reported twice in a row (a double render) counts once. */
const lastPageview = new Map<string, { path: string; at: number; id: number }>();

function contextFrom(input: CollectInput, path: string, now: number): Context {
  const siteHost = typeof input.siteHost === "string" ? input.siteHost : null;
  return {
    visitor: visitorHash(input.ip, input.ua, now),
    now,
    path,
    host: referrerHost(input.referrer, siteHost),
    utmSource: cleanLabel(input.utmSource),
    utmMedium: cleanLabel(input.utmMedium),
    utmCampaign: cleanLabel(input.utmCampaign),
    ref: refLinkFor(input.ref, now),
    country: cleanCountry(input.country),
    ua: input.ua,
    signedIn: input.signedIn === true,
  };
}

/** Records one pageview, event or engagement ping from the website. */
export function collect(input: CollectInput, now = Date.now()): CollectResult {
  if (typeof input.ip !== "string" || typeof input.ua !== "string") return { ok: false, error: "Missing client details." };
  if (isBotAgent(input.ua)) return { ok: true, ignored: "bot" };
  maybePrune(now);
  const db = analyticsDb();

  if (input.kind === "engage") {
    const eventId = Number(input.eventId);
    const duration = Math.round(Number(input.durationMs));
    if (!Number.isSafeInteger(eventId) || eventId <= 0 || !Number.isFinite(duration) || duration <= 0) {
      return { ok: false, error: "Invalid engagement." };
    }
    const visitor = visitorHash(input.ip, input.ua, now);
    // Only the visitor who made the pageview can add time to it, and only for a couple of hours.
    const row = db
      .prepare("SELECT session_id FROM site_analytics_events WHERE id = ? AND visitor = ? AND name = 'pageview' AND ts >= ?")
      .get(eventId, visitor, now - 2 * 3_600_000) as { session_id: string } | undefined;
    if (!row) return { ok: true, ignored: "unknown pageview" };
    db.prepare("UPDATE site_analytics_events SET duration_ms = MAX(duration_ms, ?) WHERE id = ?").run(Math.min(duration, MAX_PAGE_MS), eventId);
    db.prepare("UPDATE site_analytics_sessions SET last_at = MAX(last_at, ?) WHERE id = ?").run(now, row.session_id);
    return { ok: true };
  }

  const path = normalisePath(input.path);
  if (!path) return { ok: false, error: "Invalid path." };

  if (input.kind === "pageview") {
    const ctx = contextFrom(input, path, now);
    const sessionId = sessionFor(ctx);
    const last = lastPageview.get(sessionId);
    if (last && last.path === path && now - last.at < 3_000) return { ok: true, id: last.id, ignored: "duplicate" };
    const result = db
      .prepare("INSERT INTO site_analytics_events (session_id, visitor, ts, name, path, duration_ms, props) VALUES (?, ?, ?, 'pageview', ?, 0, NULL)")
      .run(sessionId, ctx.visitor, now, path);
    db.prepare(
      `UPDATE site_analytics_sessions
       SET pageviews = pageviews + 1, last_at = MAX(last_at, ?), exit_path = ?, entry_path = COALESCE(entry_path, ?),
           signed_in = MAX(signed_in, ?)
       WHERE id = ?`,
    ).run(now, path, path, ctx.signedIn ? 1 : 0, sessionId);
    const id = Number(result.lastInsertRowid);
    if (lastPageview.size > 20_000) lastPageview.clear();
    lastPageview.set(sessionId, { path, at: now, id });
    return { ok: true, id };
  }

  if (input.kind === "event") {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!EVENT_NAME.test(name) || name === "pageview") return { ok: false, error: "Invalid event name." };
    const ctx = contextFrom(input, path, now);
    const sessionId = sessionFor(ctx);
    const props = cleanProps(input.props);
    const result = db
      .prepare("INSERT INTO site_analytics_events (session_id, visitor, ts, name, path, duration_ms, props) VALUES (?, ?, ?, ?, ?, 0, ?)")
      .run(sessionId, ctx.visitor, now, name, path, props ? JSON.stringify(props) : null);
    db.prepare(
      "UPDATE site_analytics_sessions SET events = events + 1, last_at = MAX(last_at, ?), signed_in = MAX(signed_in, ?) WHERE id = ?",
    ).run(now, ctx.signedIn || name === "signin" ? 1 : 0, sessionId);
    return { ok: true, id: Number(result.lastInsertRowid) };
  }

  return { ok: false, error: "Unknown kind." };
}

/**
 * Someone opened /r/<slug>: counts the click (people only, never link previews or crawlers) and
 * says where to send them. Null when there's no live link by that name.
 */
export function recordRefClick(
  input: { slug: unknown; ip: string; ua: string; country?: unknown; referrer?: unknown; siteHost?: unknown },
  now = Date.now(),
): { link: RefLink; counted: boolean } | null {
  const link = typeof input.slug === "string" ? findRefLinkBySlug(input.slug) : null;
  if (!link) return null;
  if (typeof input.ip !== "string" || typeof input.ua !== "string" || isBotAgent(input.ua)) return { link, counted: false };
  maybePrune(now);
  const path = `/r/${link.slug}`;
  const ctx = contextFrom({ kind: "event", ip: input.ip, ua: input.ua, country: input.country, referrer: input.referrer, siteHost: input.siteHost }, path, now);
  ctx.ref = link;
  const sessionId = sessionFor(ctx);
  const db = analyticsDb();
  db.prepare("INSERT INTO site_analytics_events (session_id, visitor, ts, name, path, duration_ms, props) VALUES (?, ?, ?, 'ref_click', ?, 0, ?)").run(
    sessionId,
    ctx.visitor,
    now,
    path,
    JSON.stringify({ link: link.slug }),
  );
  db.prepare("UPDATE site_analytics_sessions SET events = events + 1, last_at = MAX(last_at, ?) WHERE id = ?").run(now, sessionId);
  return { link, counted: true };
}

// --- Retention ------------------------------------------------------------------------------

let lastPrune = 0;

/** Drops visits and events older than RETENTION_DAYS. */
export function pruneAnalytics(now = Date.now()): { events: number; visits: number } {
  const cutoff = now - RETENTION_DAYS * 86_400_000;
  const db = analyticsDb();
  const events = db.prepare("DELETE FROM site_analytics_events WHERE ts < ?").run(cutoff).changes;
  const visits = db.prepare("DELETE FROM site_analytics_sessions WHERE last_at < ?").run(cutoff).changes;
  return { events, visits };
}

/** Every six hours, as hits come in. */
function maybePrune(now: number): void {
  if (now - lastPrune < 6 * 3_600_000) return;
  lastPrune = now;
  try {
    const { events, visits } = pruneAnalytics(now);
    if (events || visits) log.info(`[site-analytics] removed ${events} events and ${visits} visits older than ${RETENTION_DAYS} days.`);
  } catch (error) {
    log.warn("[site-analytics] prune failed:", error instanceof Error ? error.message : error);
  }
}

export function resetCollectStateForTests(): void {
  lastPrune = Number.MAX_SAFE_INTEGER;
  lastPageview.clear();
  refCache.clear();
  saltCache.clear();
}
