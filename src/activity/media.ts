import { getSiteUrl } from "../core/docsUrl.js";
import { readRadioArtwork, readRadioIcon } from "../bridge/webRadio.js";

/*
 * Pictures for the Activity. Discord only lets the page load from its own address, so artwork,
 * avatars and server icons come through here. Only picture hosts the player really uses are
 * fetched (a queued track's artwork address comes from whoever queued it), never a redirect,
 * never anything but a bitmap image, and nothing is written to disk.
 */

/** Exact hosts, or a leading dot for any subdomain. */
const HOSTS = [
  "cdn.discordapp.com",
  "media.discordapp.net",
  ".ytimg.com",
  ".ggpht.com",
  ".googleusercontent.com",
  ".scdn.co",
  ".spotifycdn.com",
  ".sndcdn.com",
  ".mzstatic.com",
  ".dzcdn.net",
  ".bcbits.com",
  ".vimeocdn.com",
  "static-cdn.jtvnw.net",
];
const TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
const MAX_BYTES = 4 * 1024 * 1024;
const CACHE_BYTES = 48 * 1024 * 1024;
const CACHE_MS = 60 * 60_000;

export type Picture = { type: string; data: Buffer };

/** The address to fetch, or null if it isn't a picture host the player uses. */
export function allowedPictureUrl(raw: string): URL | null {
  if (!raw || raw.length > 1000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  return HOSTS.some((h) => (h.startsWith(".") ? host.endsWith(h) : host === h)) ? url : null;
}

const cache = new Map<string, { at: number; picture: Picture }>();
let cachedBytes = 0;
const inFlight = new Map<string, Promise<Picture | null>>();

function drop(key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  cachedBytes -= entry.picture.data.length;
  cache.delete(key);
}

function remember(key: string, picture: Picture): void {
  drop(key);
  cache.set(key, { at: Date.now(), picture });
  cachedBytes += picture.data.length;
  for (const oldest of cache.keys()) {
    if (cachedBytes <= CACHE_BYTES) break;
    drop(oldest);
  }
}

async function download(url: URL): Promise<Picture | null> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!res?.ok || !res.body) return null;
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!TYPES.has(type) || Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) {
    await res.body.cancel().catch(() => undefined);
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_BYTES) return null;
      chunks.push(chunk);
    }
  } catch {
    return null;
  }
  return { type, data: Buffer.concat(chunks) };
}

/** A picture from an allowed host, remembered for an hour. */
export async function getPicture(raw: string): Promise<Picture | null> {
  const url = allowedPictureUrl(raw);
  if (!url) return null;
  const key = url.href;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.picture;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = download(url)
    .then((picture) => {
      if (picture) remember(key, picture);
      return picture;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

const RADIO_MEDIA = /^\/api\/radios\/([a-z0-9]{8,32})\/media\/(?:icon|artwork\/([a-z0-9]{8,32}))$/;

/** A station's own icon or song artwork, at the same path the website serves it from. */
export async function getRadioPicture(path: string): Promise<Picture | null> {
  const match = RADIO_MEDIA.exec(path);
  if (!match) return null;
  const data = match[2] ? await readRadioArtwork(match[1]!, match[2]) : await readRadioIcon(match[1]!);
  return data ? { type: "image/png", data } : null;
}

/** The website's address, for links the Activity opens in the browser. */
export const activitySiteUrl = (): string => getSiteUrl();
