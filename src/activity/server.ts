import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import type { Client } from "discord.js";
import { getLogger } from "../core/logger.js";
import { activityAuthConfigured, activityClientId, exchangeCode, userForToken, type ActivityUser } from "./auth.js";
import { coreRoutes, getAvatar, wordlinerRoutes } from "./api.js";
import { altitudeRoutes } from "./altitudeApi.js";
import { flagSvg, geodailyRoutes } from "./geodailyApi.js";
import { partyRoutes } from "./partyApi.js";
import { buildActivity } from "./build.js";
import { loadAssets, serveAsset, serveIndex } from "./assets.js";
import { routeTable } from "./routes.js";
import { loadOrCreateSelfSigned } from "../bridge/tls.js";
import { attachRealtime } from "./realtime.js";

/*
 * The Discord Activity server (docs/minigames.md): serves the minigames page Discord loads inside
 * the app, and its game API, on ACTIVITY_PORT. Put a public HTTPS hostname in front of it (Cloudflare
 * proxy, reverse proxy or tunnel) and set that as the Activity's URL mapping in the Developer Portal.
 * ACTIVITY_TLS=on serves HTTPS with a self-signed certificate kept in data/activity-tls/, for a proxy
 * that connects over HTTPS without checking the certificate (Cloudflare "Full"). Discord proxies
 * every request through <app-id>.discordsays.com, sometimes with a "/.proxy" prefix, which is
 * stripped here. Only started when ACTIVITY_PORT is set.
 */

const log = getLogger("activity");

const MAX_BODY = 4 * 1024;

/** Requests per key per minute, in a sliding minute bucket. */
const buckets = new Map<string, { count: number; resetAt: number }>();
function limited(key: string, perMinute: number): boolean {
  const now = Date.now();
  if (buckets.size > 20_000) for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  b.count++;
  return b.count > perMinute;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

function clientIp(req: http.IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

/** Every game's API routes. A new game adds its list here. */
const ROUTES = routeTable(coreRoutes, wordlinerRoutes, altitudeRoutes, geodailyRoutes, partyRoutes);

export async function startActivityServer(client: Client): Promise<void> {
  const port = Number(process.env.ACTIVITY_PORT);
  if (!process.env.ACTIVITY_PORT || !Number.isInteger(port) || port <= 0) return;
  if (!activityAuthConfigured()) {
    log.warn("ACTIVITY_PORT is set but DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET aren't, so the Activity server isn't starting.");
    return;
  }
  try {
    await buildActivity();
    await loadAssets(activityClientId() ?? "");
  } catch (error) {
    log.error("Couldn't build the Activity page:", error);
    return;
  }

  const tls = /^(1|on|true|yes)$/i.test(process.env.ACTIVITY_TLS?.trim() ?? "") ? loadOrCreateSelfSigned(join(process.cwd(), "data", "activity-tls")) : null;
  const handler: http.RequestListener = (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://activity.local");
      const path = url.pathname.replace(/^\/\.proxy(?=\/)/, "");
      const method = req.method ?? "GET";
      const ip = clientIp(req);
      try {
        const read = method === "GET" || method === "HEAD";
        if (read && (path === "/" || path === "/index.html") && serveIndex(req, res)) return;
        if (read && path.startsWith("/assets/")) {
          if (!serveAsset(req, res, path, url.searchParams)) send(res, 404, { error: "Not found" });
          return;
        }

        if (!path.startsWith("/api/")) return send(res, 404, { error: "Not found" });
        if (limited(`ip:${ip}`, 240)) return send(res, 429, { error: "Slow down a little." });

        if (method === "POST" && path === "/api/token") {
          if (limited(`token:${ip}`, 20)) return send(res, 429, { error: "Too many sign-ins. Wait a minute." });
          const body = await readBody(req);
          const code = typeof body.code === "string" ? body.code.slice(0, 200) : "";
          if (!code) return send(res, 400, { error: "Missing code." });
          const result = await exchangeCode(code);
          return "error" in result ? send(res, 401, result) : send(res, 200, { access_token: result.accessToken });
        }

        // The page reports where it failed to start, so it shows up in the bot log (no secrets sent).
        if (method === "POST" && path === "/api/client-error") {
          if (limited(`clienterr:${ip}`, 10)) {
            res.writeHead(204).end();
            return;
          }
          const body = await readBody(req);
          const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").slice(0, 300) : "");
          log.warn(`Activity page failed at "${clean(body.step)}": ${clean(body.message)}`);
          res.writeHead(204).end();
          return;
        }

        const avatarMatch = /^\/api\/avatar\/(\d{17,20})$/.exec(path);
        if (method === "GET" && avatarMatch) {
          const avatar = await getAvatar(client, avatarMatch[1]);
          if (avatar.status !== 200 || !avatar.data) return send(res, avatar.status, { error: "No avatar." });
          res.writeHead(200, { "Content-Type": avatar.type ?? "image/png", "Cache-Control": "public, max-age=3600" });
          res.end(avatar.data);
          return;
        }

        const flagMatch = /^\/api\/geodaily\/flag\/([A-Za-z]{2})$/.exec(path);
        if (method === "GET" && flagMatch) {
          const svg = flagSvg(flagMatch[1]);
          if (!svg) return send(res, 404, { error: "No flag." });
          res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "Content-Length": svg.length });
          res.end(svg);
          return;
        }

        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const user: ActivityUser | null = token ? await userForToken(token) : null;
        if (!user) return send(res, 401, { error: "Sign in again: close the game and open it." });
        if (limited(`user:${user.id}`, 120)) return send(res, 429, { error: "Slow down a little." });

        const route = ROUTES.get(`${method} ${path}`);
        if (!route) return send(res, 404, { error: "Not found" });
        if (route.limit && limited(`${route.limit.key}:${user.id}`, route.limit.perMinute)) return send(res, 429, { error: "Slow down a little." });
        const body = method === "POST" ? await readBody(req) : {};
        const result = await route.run({ client, user, query: url.searchParams, body });
        if (result.status >= 400 && path === "/api/session") {
          log.info(`Activity session refused for ${user.id} (${result.status}): ${JSON.stringify(result.body)}`);
        }
        send(res, result.status, result.body);
      } catch (error) {
        log.error(`Request error (${method} ${path}):`, error);
        if (!res.headersSent) send(res, error instanceof Error && error.message === "too large" ? 413 : 500, { error: "Something went wrong." });
      }
    })();
  };
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
  attachRealtime(server, client);
  server.headersTimeout = 30_000;
  server.requestTimeout = 20_000;
  server.on("error", (error) => log.error(`Activity server error on port ${port}:`, error));
  server.listen(port, "0.0.0.0", () => log.success(`Activity server listening on ${tls ? "https" : "http"}://0.0.0.0:${port}`));
}
