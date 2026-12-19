import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { setSiteAnalyticsTestDb } from "./db.js";
import { collect, pruneAnalytics, recordRefClick, resetCollectStateForTests, visitorHash, SESSION_GAP_MS } from "./collect.js";
import { isBotAgent, parseAgent } from "./agent.js";
import { normalisePath, referrerHost, sourceFor } from "./normalise.js";
import { cleanDestination, createRefLink, deleteRefLink, findRefLinkBySlug, RefLinkError, updateRefLink, INVITE_DESTINATION } from "./refLinks.js";
import { buildRealtime, buildRefLinksReport, buildReport, clampRange, cleanFilters } from "./report.js";

const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "drizzle", "migrations", "0185_site_analytics.sql");

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const DISCORDBOT = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-10T12:00:00Z");

let db: Database.Database;

function pageview(ip: string, path: string, at: number, extra: Record<string, unknown> = {}, ua = CHROME) {
  return collect({ kind: "pageview", ip, ua, path, ...extra }, at);
}

describe("site analytics", () => {
  before(() => {
    db = new Database(":memory:");
    db.exec(readFileSync(MIGRATION, "utf8"));
    setSiteAnalyticsTestDb(db);
  });
  after(() => {
    setSiteAnalyticsTestDb(null);
    db.close();
  });
  beforeEach(() => {
    for (const table of ["site_analytics_sessions", "site_analytics_events", "site_ref_links", "site_analytics_salts"]) db.exec(`DELETE FROM ${table}`);
    resetCollectStateForTests();
  });

  it("cleans paths: no queries, ids folded, no trailing slash, site paths only", () => {
    assert.equal(normalisePath("/dashboard/1533945408907251873?section=discadia#x"), "/dashboard/[id]");
    assert.equal(normalisePath("/clips/0123456789abcdef0123456789abcdef/"), "/clips/[id]");
    assert.equal(normalisePath("/"), "/");
    assert.equal(normalisePath("https://evil.example/x"), null);
    assert.equal(normalisePath("//evil.example"), null);
  });

  it("names sources and ignores the site's own pages as referrers", () => {
    assert.equal(referrerHost("https://www.google.co.uk/search?q=x"), "google.co.uk");
    assert.equal(sourceFor(null, "google.co.uk"), "Google");
    assert.equal(sourceFor(null, "discadia.com"), "Discadia");
    assert.equal(sourceFor("newsletter", "google.com"), "newsletter");
    assert.equal(sourceFor(null, null), "Direct");
    assert.equal(referrerHost("https://dreamliner.site/premium"), null);
    assert.equal(referrerHost("javascript:alert(1)"), null);
  });

  it("tells people from bots and reads the device", () => {
    assert.equal(isBotAgent(CHROME), false);
    assert.equal(isBotAgent(DISCORDBOT), true);
    assert.equal(isBotAgent("curl/8.0"), true);
    assert.deepEqual(parseAgent(IPHONE), { device: "Mobile", browser: "Safari", os: "iOS" });
    assert.deepEqual(parseAgent(CHROME), { device: "Desktop", browser: "Chrome", os: "Windows" });
  });

  it("hashes visitors with a salt that changes every day and keeps no old salts", () => {
    const a = visitorHash("1.2.3.4", CHROME, T0);
    assert.equal(visitorHash("1.2.3.4", CHROME, T0 + 1000), a);
    assert.notEqual(visitorHash("1.2.3.5", CHROME, T0), a);
    assert.notEqual(visitorHash("1.2.3.4", CHROME, T0 + DAY), a);
    visitorHash("1.2.3.4", CHROME, T0 + 3 * DAY);
    const days = (db.prepare("SELECT day FROM site_analytics_salts ORDER BY day").all() as Array<{ day: string }>).map((r) => r.day);
    assert.deepEqual(days, ["2026-12-13"]);
    // Nothing that could identify the visitor is stored.
    pageview("9.9.9.9", "/", T0 + 3 * DAY);
    const dump = JSON.stringify(db.prepare("SELECT * FROM site_analytics_sessions").all());
    assert.ok(!dump.includes("9.9.9.9") && !dump.includes("Chrome/131"));
  });

  it("groups pageviews into visits with a 30 minute gap, and skips bots and double reports", () => {
    assert.equal(pageview("1.1.1.1", "/", T0).ok, true);
    pageview("1.1.1.1", "/", T0 + 500); // a double render
    pageview("1.1.1.1", "/premium", T0 + 60_000);
    pageview("1.1.1.1", "/invite", T0 + 60_000 + SESSION_GAP_MS + 1);
    assert.deepEqual(collect({ kind: "pageview", ip: "1.1.1.1", ua: DISCORDBOT, path: "/" }, T0), { ok: true, ignored: "bot" });
    const visits = db.prepare("SELECT pageviews, entry_path, exit_path FROM site_analytics_sessions ORDER BY started_at").all();
    assert.deepEqual(visits, [
      { pageviews: 2, entry_path: "/", exit_path: "/premium" },
      { pageviews: 1, entry_path: "/invite", exit_path: "/invite" },
    ]);
  });

  it("only lets the visitor who made a pageview add time to it", () => {
    const view = pageview("1.1.1.1", "/", T0);
    assert.ok(view.ok && view.id);
    collect({ kind: "engage", ip: "2.2.2.2", ua: CHROME, eventId: view.id, durationMs: 50_000 }, T0 + 5000);
    collect({ kind: "engage", ip: "1.1.1.1", ua: CHROME, eventId: view.id, durationMs: 12_000 }, T0 + 5000);
    collect({ kind: "engage", ip: "1.1.1.1", ua: CHROME, eventId: view.id, durationMs: 99 * 60_000 }, T0 + 6000);
    const row = db.prepare("SELECT duration_ms FROM site_analytics_events WHERE id = ?").get(view.id) as { duration_ms: number };
    assert.equal(row.duration_ms, 30 * 60_000);
  });

  it("validates reference links and only sends them to pages on the site", () => {
    assert.equal(cleanDestination("/premium?plan=year"), "/premium?plan=year");
    assert.equal(cleanDestination(INVITE_DESTINATION), "@invite");
    assert.equal(cleanDestination(""), "/");
    assert.throws(() => cleanDestination("https://evil.example"), RefLinkError);
    assert.throws(() => cleanDestination("//evil.example"), RefLinkError);
    assert.throws(() => createRefLink({ slug: "Not OK!", label: "x" }, "1"), RefLinkError);
    createRefLink({ slug: "discadia", label: "Discadia", destination: "/invite" }, "1");
    assert.throws(() => createRefLink({ slug: "discadia", label: "Again" }, "1"), RefLinkError);
  });

  it("counts reference link clicks from people, credits the visit and that day's conversions", () => {
    const link = createRefLink({ slug: "discadia", label: "Discadia listing", partner: "Discadia", destination: "/invite" }, "1", T0);
    assert.equal(recordRefClick({ slug: "discadia", ip: "5.5.5.5", ua: DISCORDBOT }, T0)?.counted, false);
    assert.equal(recordRefClick({ slug: "nope", ip: "5.5.5.5", ua: CHROME }, T0), null);

    const click = recordRefClick({ slug: "discadia", ip: "5.5.5.5", ua: CHROME, referrer: "https://discadia.com/bots/x", country: "gb" }, T0);
    assert.equal(click?.counted, true);
    assert.equal(click?.link.destination, "/invite");
    pageview("5.5.5.5", "/invite", T0 + 1000, { ref: "discadia" });
    collect({ kind: "event", ip: "5.5.5.5", ua: CHROME, name: "invite", path: "/invite" }, T0 + 2000);
    // Back later the same day, without the link: still credited, and signs in.
    pageview("5.5.5.5", "/dashboard", T0 + 3 * 3_600_000);
    collect({ kind: "event", ip: "5.5.5.5", ua: CHROME, name: "signin", path: "/dashboard" }, T0 + 3 * 3_600_000 + 1000);
    collect({ kind: "event", ip: "5.5.5.5", ua: CHROME, name: "signin", path: "/dashboard" }, T0 + 3 * 3_600_000 + 2000);
    // Someone else, not from the link.
    pageview("6.6.6.6", "/", T0 + 5000);

    const report = buildReport({ from: T0 - DAY, to: T0 + DAY });
    const stats = report.refLinks.find((row) => row.id === link.id);
    assert.ok(stats);
    assert.equal(stats.clicks, 1);
    assert.equal(stats.visitors, 1);
    assert.equal(stats.visits, 2);
    assert.equal(stats.conversions.invite, 1);
    assert.equal(stats.conversions.signin, 1);
    assert.equal(stats.label, "Discadia listing");
    const source = db.prepare("SELECT source, country FROM site_analytics_sessions WHERE ref_link_id = ? ORDER BY started_at LIMIT 1").get(link.id);
    assert.deepEqual(source, { source: "Discadia", country: "GB" });

    const links = buildRefLinksReport(T0 - DAY, T0 + DAY);
    assert.equal(links[0]?.stats.clicks, 1);
    assert.equal(links[0]?.clicksByDay.reduce((a, b) => a + b, 0), 1);

    // An archived link stops working but keeps its history.
    updateRefLink(link.id, { archived: true });
    assert.equal(findRefLinkBySlug("discadia"), null);
    assert.equal(deleteRefLink(link.id), true);
    assert.equal(buildReport({ from: T0 - DAY, to: T0 + DAY }).refLinks[0]?.label, "Deleted link");
  });

  it("reports totals, the previous period, a series in local time and filtered breakdowns", () => {
    const yesterday = T0 - DAY;
    pageview("1.1.1.1", "/", yesterday);
    pageview("1.1.1.1", "/", T0, { referrer: "https://www.google.com/" });
    pageview("1.1.1.1", "/premium", T0 + 60_000);
    pageview("2.2.2.2", "/", T0 + 120_000, { utmSource: "newsletter", utmCampaign: "december" }, IPHONE);
    pageview("3.3.3.3", "/blog", T0 + 180_000, { country: "US" });

    const from = Date.parse("2026-12-10T00:00:00Z");
    const report = buildReport({ from, to: from + DAY, offsetMinutes: 60 });
    assert.equal(report.totals.visitors, 3);
    assert.equal(report.totals.visits, 3);
    assert.equal(report.totals.pageviews, 4);
    assert.ok(Math.abs(report.totals.bounceRate - 2 / 3) < 1e-9);
    assert.equal(report.previous.visits, 1);
    assert.equal(report.series.bucket, "hour");
    // 24 hours from UTC midnight in UTC+1 covers 25 local hour buckets (00:00 is 01:00 local).
    assert.equal(report.series.points.reduce((sum, p) => sum + p.pageviews, 0), 4);
    assert.deepEqual(report.breakdowns.sources.map((row) => row.key).sort(), ["Direct", "Google", "newsletter"]);
    assert.equal(report.breakdowns.campaigns[0]?.key, "december");
    assert.equal(report.pages[0]?.key, "/");

    const mobile = buildReport({ from, to: from + DAY, filters: cleanFilters({ device: "Mobile" }) });
    assert.equal(mobile.totals.visits, 1);
    const unknownCountry = buildReport({ from, to: from + DAY, filters: cleanFilters({ country: "" }) });
    assert.equal(unknownCountry.totals.visits, 2);
    const premium = buildReport({ from, to: from + DAY, filters: cleanFilters({ path: "/premium" }) });
    assert.equal(premium.totals.visits, 1);
    assert.equal(premium.totals.pageviews, 1);
  });

  it("breaks an event down by its properties", () => {
    pageview("1.1.1.1", "/", T0);
    collect({ kind: "event", ip: "1.1.1.1", ua: CHROME, name: "outbound", path: "/", props: { host: "discadia.com", bad: { x: 1 } } }, T0 + 10);
    collect({ kind: "event", ip: "1.1.1.1", ua: CHROME, name: "outbound", path: "/", props: { host: "discadia.com" } }, T0 + 20);
    assert.equal(collect({ kind: "event", ip: "1.1.1.1", ua: CHROME, name: "Bad Name", path: "/" }, T0).ok, false);
    const report = buildReport({ from: T0 - 1000, to: T0 + 60_000, filters: { event: "outbound" } });
    assert.deepEqual(report.eventProps, [{ prop: "host", value: "discadia.com", count: 2, visitors: 1 }]);
    assert.equal(report.events[0]?.key, "outbound");
  });

  it("shows who's on now and prunes old data", () => {
    pageview("1.1.1.1", "/", T0 - 60_000);
    pageview("2.2.2.2", "/blog", T0 - 10 * 60_000);
    const now = buildRealtime(T0);
    assert.equal(now.visitors, 1);
    assert.equal(now.perMinute.length, 30);
    assert.equal(now.perMinute.reduce((a, b) => a + b, 0), 2);

    pageview("9.9.9.9", "/", T0 - 500 * DAY);
    const removed = pruneAnalytics(T0);
    assert.deepEqual(removed, { events: 1, visits: 1 });
  });

  it("keeps report ranges sensible", () => {
    const now = T0;
    assert.deepEqual(clampRange("x", "y", now), { from: now - 30 * DAY, to: now });
    assert.equal(clampRange(1, now, now).from, now - 410 * DAY);
  });
});
