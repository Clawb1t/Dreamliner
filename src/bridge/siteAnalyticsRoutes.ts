import type http from "node:http";
import { getLogger } from "../core/logger.js";

/**
 * Bridge routes for the website's own analytics.
 *
 *   POST   /bridge/analytics/collect                 website server: a pageview, event or engagement ping
 *   POST   /bridge/analytics/ref                     website server: /r/<slug> opened; counts the click, returns where to go
 *   POST   /bridge/platform/analytics/report         superusers: the report for a range and filters
 *   GET    /bridge/platform/analytics/realtime       superusers: who's on the site now
 *   GET    /bridge/platform/analytics/links         superusers: reference links with their figures (?from=&to=&offset=)
 *   POST   /bridge/platform/analytics/links          superusers: create a link
 *   PUT    /bridge/platform/analytics/links/:id      superusers: edit, archive or restore a link
 *   DELETE /bridge/platform/analytics/links/:id      superusers: delete a link
 *
 * Collect and ref are only ever called by the website's server (the bridge secret), which adds
 * the visitor's IP, user agent and country; the IP and user agent only make the daily visitor
 * hash and are never stored. The website limits visitors per IP.
 */

export type SiteAnalyticsRouteDeps = {
  readBody(req: http.IncomingMessage): Promise<string>;
  sendJson(res: http.ServerResponse, status: number, body: unknown): void;
  isSuperuser(userId: string | null | undefined): boolean;
};

const log = getLogger("site-analytics");

async function readJson(req: http.IncomingMessage, deps: SiteAnalyticsRouteDeps): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse((await deps.readBody(req)) || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Handles the request if it's an analytics route. Returns false for anything else. */
export async function handleSiteAnalyticsRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: SiteAnalyticsRouteDeps,
): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? "GET";

  // --- From the website's server --------------------------------------------------------------
  if (path === "/bridge/analytics/collect" || path === "/bridge/analytics/ref") {
    if (method !== "POST") {
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const body = await readJson(req, deps);
    if (!body || typeof body.ip !== "string" || typeof body.ua !== "string") {
      deps.sendJson(res, 400, { error: "Invalid body" });
      return true;
    }
    const { collect, recordRefClick } = await import("../core/siteAnalytics/collect.js");
    try {
      if (path === "/bridge/analytics/collect") {
        const kind = body.kind === "pageview" || body.kind === "event" || body.kind === "engage" ? body.kind : null;
        if (!kind) {
          deps.sendJson(res, 400, { error: "Unknown kind" });
          return true;
        }
        const result = collect({ ...body, kind, ip: body.ip, ua: body.ua });
        deps.sendJson(res, result.ok ? 200 : 400, result);
        return true;
      }
      const result = recordRefClick({ slug: body.slug, ip: body.ip, ua: body.ua, country: body.country, referrer: body.referrer, siteHost: body.siteHost });
      if (!result) {
        deps.sendJson(res, 404, { error: "Link not found" });
        return true;
      }
      deps.sendJson(res, 200, { ok: true, slug: result.link.slug, destination: result.link.destination, counted: result.counted });
    } catch (error) {
      log.warn("[site-analytics] collect failed:", error instanceof Error ? error.message : error);
      deps.sendJson(res, 500, { error: "Couldn't record that." });
    }
    return true;
  }

  // --- Superusers -------------------------------------------------------------------------------
  if (!path.startsWith("/bridge/platform/analytics/")) return false;

  const body = method === "GET" || method === "DELETE" ? {} : await readJson(req, deps);
  if (!body) {
    deps.sendJson(res, 400, { error: "Invalid JSON body" });
    return true;
  }
  const actorId = (method === "GET" || method === "DELETE" ? url.searchParams.get("userId") : typeof body.userId === "string" ? body.userId : "")?.trim();
  if (!actorId || !deps.isSuperuser(actorId)) {
    deps.sendJson(res, 403, { error: "Platform access required." });
    return true;
  }

  const report = () => import("../core/siteAnalytics/report.js");
  const links = () => import("../core/siteAnalytics/refLinks.js");

  try {
    if (path === "/bridge/platform/analytics/report") {
      if (method !== "POST") {
        deps.sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      const { buildReport, clampRange, cleanFilters } = await report();
      const range = clampRange(body.from, body.to);
      deps.sendJson(res, 200, { ok: true, report: buildReport({ ...range, offsetMinutes: Number(body.offsetMinutes) || 0, filters: cleanFilters(body.filters) }) });
      return true;
    }

    if (path === "/bridge/platform/analytics/realtime") {
      if (method !== "GET") {
        deps.sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      const { buildRealtime } = await report();
      deps.sendJson(res, 200, { ok: true, realtime: buildRealtime() });
      return true;
    }

    if (path === "/bridge/platform/analytics/links") {
      if (method === "GET") {
        const { buildRefLinksReport, clampRange } = await report();
        const range = clampRange(url.searchParams.get("from"), url.searchParams.get("to"));
        deps.sendJson(res, 200, { ok: true, links: buildRefLinksReport(range.from, range.to, Number(url.searchParams.get("offset")) || 0), range });
        return true;
      }
      if (method === "POST") {
        const { createRefLink } = await links();
        const link = createRefLink(body, actorId);
        (await import("../core/siteAnalytics/collect.js")).forgetRefLinkCache();
        log.info(`[site-analytics] ${actorId} created reference link ${link.slug}.`);
        deps.sendJson(res, 200, { ok: true, link });
        return true;
      }
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }

    const idMatch = /^\/bridge\/platform\/analytics\/links\/(\d{1,9})$/.exec(path);
    if (idMatch) {
      const id = Number(idMatch[1]);
      const { deleteRefLink, updateRefLink } = await links();
      const { forgetRefLinkCache } = await import("../core/siteAnalytics/collect.js");
      if (method === "PUT") {
        const link = updateRefLink(id, body);
        forgetRefLinkCache();
        deps.sendJson(res, link ? 200 : 404, link ? { ok: true, link } : { error: "Link not found." });
        return true;
      }
      if (method === "DELETE") {
        const ok = deleteRefLink(id);
        forgetRefLinkCache();
        if (ok) log.info(`[site-analytics] ${actorId} deleted reference link ${id}.`);
        deps.sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Link not found." });
        return true;
      }
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }

    deps.sendJson(res, 404, { error: "Unknown analytics route" });
    return true;
  } catch (error) {
    const { RefLinkError } = await links();
    if (error instanceof RefLinkError) {
      deps.sendJson(res, error.status, { error: error.message });
      return true;
    }
    log.error("[site-analytics] request failed:", error);
    deps.sendJson(res, 500, { error: "Analytics request failed." });
    return true;
  }
}
