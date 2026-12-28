import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";
import type http from "node:http";
import { ACTIVITY_DIR, ACTIVITY_DIST } from "./build.js";

/*
 * The Activity page's files, held in memory once built: each one hashed (for its ETag and the
 * ?v= stamp in index.html) and, for text, compressed with Brotli and gzip ahead of time.
 */

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  png: "image/png",
  html: "text/html; charset=utf-8",
};
const COMPRESSIBLE = new Set(["js", "css", "html"]);

type Asset = { type: string; raw: Buffer; br: Buffer | null; gzip: Buffer | null; etag: string; version: string };

const assets = new Map<string, Asset>();
let index: Asset | null = null;

function makeAsset(name: string, raw: Buffer): Asset {
  const ext = name.slice(name.lastIndexOf(".") + 1);
  const version = createHash("sha1").update(raw).digest("hex").slice(0, 10);
  const compress = COMPRESSIBLE.has(ext) && raw.length > 512;
  return {
    type: TYPES[ext] ?? "application/octet-stream",
    raw,
    br: compress ? brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length } }) : null,
    gzip: compress ? gzipSync(raw, { level: 9 }) : null,
    etag: `"${version}"`,
    version,
  };
}

/** Loads the built page into memory. Call after buildActivity(). */
export async function loadAssets(clientId: string): Promise<void> {
  assets.clear();
  for (const name of await readdir(ACTIVITY_DIST)) {
    if (!/^[A-Za-z0-9_.-]+\.(js|css|woff2|woff|png)$/.test(name)) continue;
    assets.set(name, makeAsset(name, await readFile(join(ACTIVITY_DIST, name))));
  }
  const js = assets.get("main.js");
  const css = assets.get("main.css");
  const playerJs = assets.get("player.js");
  const playerCss = assets.get("player.css");
  if (!js || !css) throw new Error("The Activity build is missing main.js or main.css");
  if (!playerJs || !playerCss) throw new Error("The Activity's music player is missing: run `npm run build:player` and commit activity/player");
  // Preload the Latin cuts of the two fonts so text doesn't wait for the stylesheet to be parsed.
  const preloads = [...assets.keys()]
    .filter((n) => /^(plus-jakarta-sans|jetbrains-mono)-latin-wght-normal-[A-Z0-9]+\.woff2$/.test(n))
    .map((n) => `<link rel="preload" href="assets/${n}" as="font" type="font/woff2" crossorigin />`)
    .join("\n    ");
  const html = (await readFile(join(ACTIVITY_DIR, "index.html"), "utf8"))
    .replace("__DISCORD_CLIENT_ID__", clientId)
    .replace('<link rel="stylesheet" href="assets/player.css" />', `${preloads}\n    <link rel="stylesheet" href="assets/player.css?v=${playerCss.version}" />`)
    .replace('href="assets/main.css"', `href="assets/main.css?v=${css.version}"`)
    .replaceAll("assets/player.js", `assets/player.js?v=${playerJs.version}`)
    .replace('src="assets/main.js"', `src="assets/main.js?v=${js.version}"`);
  index = makeAsset("index.html", Buffer.from(html, "utf8"));
}

function pick(asset: Asset, req: http.IncomingMessage): { body: Buffer; encoding: string | null } {
  const accept = String(req.headers["accept-encoding"] ?? "");
  if (asset.br && /\bbr\b/.test(accept)) return { body: asset.br, encoding: "br" };
  if (asset.gzip && /\bgzip\b/.test(accept)) return { body: asset.gzip, encoding: "gzip" };
  return { body: asset.raw, encoding: null };
}

function write(req: http.IncomingMessage, res: http.ServerResponse, asset: Asset, cache: string): void {
  const headers: Record<string, string> = { "Content-Type": asset.type, "Cache-Control": cache, ETag: asset.etag, Vary: "Accept-Encoding" };
  if (req.headers["if-none-match"] === asset.etag) {
    res.writeHead(304, headers).end();
    return;
  }
  const { body, encoding } = pick(asset, req);
  if (encoding) headers["Content-Encoding"] = encoding;
  headers["Content-Length"] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}

/** Serves "/" (never cached, so a new build is picked up at once). */
export function serveIndex(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!index) return false;
  write(req, res, index, "no-cache");
  return true;
}

/**
 * Serves /assets/<name>. Fonts carry a hash in their name and main.js/main.css a ?v= hash in the
 * page, so a request with the current hash can be cached for good.
 */
export function serveAsset(req: http.IncomingMessage, res: http.ServerResponse, path: string, query: URLSearchParams): boolean {
  const m = /^\/assets\/([A-Za-z0-9_.-]+)$/.exec(path);
  const asset = m ? assets.get(m[1]) : undefined;
  if (!asset) return false;
  const hashedName = /-[A-Z0-9]{8}\.(woff2?|png)$/.test(m![1]);
  const stamped = query.get("v") === asset.version;
  write(req, res, asset, hashedName || stamped ? "public, max-age=31536000, immutable" : "no-cache");
  return true;
}
