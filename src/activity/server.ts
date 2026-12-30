import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import type { Client } from "discord.js";
import { getLogger } from "../core/logger.js";
import { activityAuthConfigured, activityClientId, exchangeCode, userForToken, type ActivityUser } from "./auth.js";
import { handleApi } from "./api.js";
import { buildActivity } from "./build.js";
import { loadAssets, serveAsset, serveIndex } from "./assets.js";
import { getPicture, getRadioPicture, type Picture } from "./media.js";
import { receiveDirect } from "../plugins/connections/functions/http.js";
import { loadOrCreateSelfSigned } from "../bridge/tls.js";

/*
 * The Discord Activity server (docs/activity.md): serves the full-screen music player Discord loads
 * inside the app, and its API, on ACTIVITY_PORT. Put a public HTTPS hostname in front of it (Cloudflare
 * proxy, reverse proxy or tunnel) and set that as the Activity's URL mapping in the Developer Portal.
 * ACTIVITY_TLS=on serves HTTPS with a self-signed certificate kept in data/activity-tls/, for a proxy
 * that connects over HTTPS without checking the certificate (Cloudflare "Full"). Discord proxies
 * every request through <app-id>.discordsays.com, sometimes with a "/.proxy" prefix, which is
 * stripped here. Only started when ACTIVITY_PORT is set.
 */

const log = getLogger("activity");

/** A queued track carries its encoded Lavalink data, so this is roomier than most APIs. */
const MAX_BODY = 32 * 1024;
/** A new playlist arrives whole, with every one of its tracks. */
const MAX_PLAYLIST_BODY = 1024 * 1024;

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

function sendPicture(res: http.ServerResponse, picture: Picture | null): void {
  if (!picture) return send(res, 404, { error: "No picture." });
  res.writeHead(200, {
    "Content-Type": picture.type,
    "Cache-Control": "public, max-age=86400",
    "Content-Security-Policy": "default-src 'none'",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": picture.data.length,
  });
  res.end(picture.data);
}

function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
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

        // Connections, when CONNECTIONS_BASE_URL sends them straight here instead of through the website.
        if (path.startsWith("/in/")) {
          if (!(await receiveDirect(client, req, res, url, ip))) send(res, 404, { error: "Not found" });
          return;
        }
        if (!path.startsWith("/api/")) return send(res, 404, { error: "Not found" });
        // Pictures have their own limit: a queue or history page asks for a lot of artwork at once.
        // They need no sign-in because an <img> can't send one; nothing private is served here.
        if (method === "GET" && (path === "/api/picture" || path.startsWith("/api/radios/"))) {
          if (limited(`picture:${ip}`, 900)) return send(res, 429, { error: "Slow down a little." });
          return sendPicture(res, path === "/api/picture" ? await getPicture(url.searchParams.get("url") ?? "") : await getRadioPicture(path));
        }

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

        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const user: ActivityUser | null = token ? await userForToken(token) : null;
        if (!user) return send(res, 401, { error: "Sign in again: close the player and open it." });
        if (limited(`user:${user.id}`, 120)) return send(res, 429, { error: "Slow down a little." });

        const result = await handleApi({
          client,
          user,
          method,
          path,
          query: url.searchParams,
          readBody: () => readBody(req, method === "POST" && path === "/api/playlists" ? MAX_PLAYLIST_BODY : MAX_BODY),
          limited: (key, perMinute) => limited(`${key}:${user.id}`, perMinute),
        });
        if (result.status >= 400 && path === "/api/session") {
          log.info(`Activity session refused for ${user.id} (${result.status}): ${JSON.stringify(result.body)}`);
        }
        send(res, result.status, result.body);
      } catch (error) {
        // Never the rest of a connection's address: it's a secret.
        log.error(`Request error (${method} ${path.startsWith("/in/") ? "/in/…" : path}):`, error);
        if (!res.headersSent) send(res, error instanceof Error && error.message === "too large" ? 413 : 500, { error: "Something went wrong." });
      }
    })();
  };
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
  server.headersTimeout = 30_000;
  server.requestTimeout = 20_000;
  server.on("error", (error) => log.error(`Activity server error on port ${port}:`, error));
  server.listen(port, "0.0.0.0", () => log.success(`Activity server listening on ${tls ? "https" : "http"}://0.0.0.0:${port}`));
}
