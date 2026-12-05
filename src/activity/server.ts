import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "discord.js";
import { getLogger } from "../core/logger.js";
import { activityAuthConfigured, activityClientId, exchangeCode, userForToken, type ActivityUser } from "./auth.js";
import { getAvatar, getSession, getWordliner, getWordlinerToday, postWordlinerGuess, postWordlinerShare, type ApiResult } from "./api.js";
import { ACTIVITY_DIR, ACTIVITY_DIST, buildActivity } from "./build.js";
import { loadOrCreateSelfSigned } from "../bridge/tls.js";
import { attachRealtime } from "./realtime.js";
import { getAltitude, getAltitudeLeaderboard, getAltitudeToday, postAltitudeAnswer, postAltitudeOpen, postAltitudeShare } from "./altitudeApi.js";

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

/** Built files under /assets/: the bundle, its stylesheet, font files and the logo. Flat names only. */
const ASSET_TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  png: "image/png",
};
function assetFor(path: string): { file: string; type: string; immutable: boolean } | null {
  const m = /^\/assets\/([A-Za-z0-9_-]+(?:-[A-Z0-9]{8})?)\.(js|css|woff2|woff|png)$/.exec(path);
  if (!m) return null;
  return { file: join(ACTIVITY_DIST, `${m[1]}.${m[2]}`), type: ASSET_TYPES[m[2]], immutable: m[2] === "woff2" || m[2] === "woff" };
}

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

let indexHtml: string | null = null;

/** A short hash of a built file, added to its URL so no proxy or client can serve an old copy. */
async function version(name: string): Promise<string> {
  const data = await readFile(join(ACTIVITY_DIST, name)).catch(() => null);
  return data ? createHash("sha1").update(data).digest("hex").slice(0, 10) : String(Date.now());
}

async function serveIndex(res: http.ServerResponse): Promise<void> {
  if (!indexHtml) {
    const [js, css] = await Promise.all([version("main.js"), version("main.css")]);
    indexHtml = (await readFile(join(ACTIVITY_DIR, "index.html"), "utf8"))
      .replace("__DISCORD_CLIENT_ID__", activityClientId() ?? "")
      .replace('src="assets/main.js"', `src="assets/main.js?v=${js}"`)
      .replace('href="assets/main.css"', `href="assets/main.css?v=${css}"`);
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(indexHtml);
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
        if (method === "GET" && (path === "/" || path === "/index.html")) return await serveIndex(res);

        const asset = method === "GET" ? assetFor(path) : null;
        if (asset) {
          const data = await readFile(asset.file).catch(() => null);
          if (!data) return send(res, 404, { error: "Not found" });
          res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": asset.immutable ? "public, max-age=31536000, immutable" : "no-cache" });
          res.end(data);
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

        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const user: ActivityUser | null = token ? await userForToken(token) : null;
        if (!user) return send(res, 401, { error: "Sign in again: close the game and open it." });
        if (limited(`user:${user.id}`, 120)) return send(res, 429, { error: "Slow down a little." });

        let result: ApiResult;
        if (method === "GET" && path === "/api/session") result = await getSession(client, user, url.searchParams);
        else if (method === "GET" && path === "/api/wordliner") result = await getWordliner(client, user, url.searchParams);
        else if (method === "GET" && path === "/api/wordliner/today") result = await getWordlinerToday(client, user, url.searchParams);
        else if (method === "POST" && path === "/api/wordliner/guess") {
          if (limited(`guess:${user.id}`, 30)) return send(res, 429, { error: "Slow down a little." });
          result = await postWordlinerGuess(client, user, await readBody(req));
        } else if (method === "POST" && path === "/api/wordliner/share") {
          if (limited(`share:${user.id}`, 5)) return send(res, 429, { error: "Slow down a little." });
          result = await postWordlinerShare(client, user, await readBody(req));
        } else if (method === "GET" && path === "/api/altitude") result = await getAltitude(client, user, url.searchParams);
        else if (method === "GET" && path === "/api/altitude/today") result = await getAltitudeToday(client, user, url.searchParams);
        else if (method === "POST" && path === "/api/altitude/open") result = await postAltitudeOpen(client, user, await readBody(req));
        else if (method === "POST" && path === "/api/altitude/answer") {
          if (limited(`answer:${user.id}`, 40)) return send(res, 429, { error: "Slow down a little." });
          result = await postAltitudeAnswer(client, user, await readBody(req));
        } else if (method === "GET" && path === "/api/altitude/leaderboard") {
          result = await getAltitudeLeaderboard(client, user, url.searchParams);
        } else if (method === "POST" && path === "/api/altitude/share") {
          if (limited(`share:${user.id}`, 5)) return send(res, 429, { error: "Slow down a little." });
          result = await postAltitudeShare(client, user, await readBody(req));
        } else result = { status: 404, body: { error: "Not found" } };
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
