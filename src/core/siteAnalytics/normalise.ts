/**
 * Cleaning what the website sends before it's stored: paths without ids or queries, a referrer
 * reduced to its host, a readable source name, and bounded event names and properties.
 */

/** Hosts that are Dreamliner itself: a referrer from one of these isn't a traffic source. */
export const SITE_HOSTS = new Set(["dreamliner.site", "www.dreamliner.site", "localhost", "127.0.0.1"]);

const SNOWFLAKE = /\/\d{15,22}(?=\/|$)/g;
const LONG_ID = /\/[a-f0-9]{24,}(?=\/|$)/gi;

/**
 * A page path for reports: no query or fragment, Discord ids (servers, users, messages) and
 * long hex ids folded to "[id]" so a page is counted as one page, at most 200 characters.
 */
export function normalisePath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let path = input.trim();
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  path = path.split(/[?#]/)[0] ?? "/";
  path = path.replace(SNOWFLAKE, "/[id]").replace(LONG_ID, "/[id]");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path.slice(0, 200) || "/";
}

/** The referring site's host, lower case without "www.", or null for none, ourselves or junk. */
export function referrerHost(input: unknown, siteHost?: string | null): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  let host: string;
  try {
    const url = new URL(input.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "android-app:") return null;
    host = url.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (SITE_HOSTS.has(host) || (siteHost && host === siteHost.toLowerCase())) return null;
  host = host.replace(/^www\./, "");
  return host.slice(0, 120) || null;
}

/** Well-known referrers by host pattern, so "l.facebook.com" and "m.facebook.com" are one source. */
const KNOWN_SOURCES: Array<[RegExp, string]> = [
  [/(^|\.)google\./, "Google"],
  [/(^|\.)bing\.com$/, "Bing"],
  [/(^|\.)duckduckgo\.com$/, "DuckDuckGo"],
  [/(^|\.)yahoo\./, "Yahoo"],
  [/(^|\.)yandex\./, "Yandex"],
  [/(^|\.)baidu\.com$/, "Baidu"],
  [/(^|\.)ecosia\.org$/, "Ecosia"],
  [/(^|\.)brave\.com$/, "Brave Search"],
  [/(^|\.)(discord\.com|discordapp\.com|discord\.gg)$/, "Discord"],
  [/(^|\.)(t\.co|twitter\.com|x\.com)$/, "X"],
  [/(^|\.)reddit\.com$/, "Reddit"],
  [/(^|\.)(youtube\.com|youtu\.be)$/, "YouTube"],
  [/(^|\.)(facebook\.com|fb\.com)$/, "Facebook"],
  [/(^|\.)instagram\.com$/, "Instagram"],
  [/(^|\.)tiktok\.com$/, "TikTok"],
  [/(^|\.)linkedin\.com$/, "LinkedIn"],
  [/(^|\.)bsky\.app$/, "Bluesky"],
  [/(^|\.)github\.com$/, "GitHub"],
  [/(^|\.)top\.gg$/, "Top.gg"],
  [/(^|\.)discadia\.com$/, "Discadia"],
  [/(^|\.)disboard\.org$/, "Disboard"],
  [/(^|\.)discord\.me$/, "Discord.me"],
  [/(^|\.)discordbotlist\.com$/, "Discord Bot List"],
  [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$/, "ChatGPT"],
  [/(^|\.)perplexity\.ai$/, "Perplexity"],
];

/** The source a visit is credited to: its utm_source, else a named referrer, else "Direct". */
export function sourceFor(utmSource: string | null, host: string | null): string {
  if (utmSource) return utmSource;
  if (!host) return "Direct";
  for (const [pattern, name] of KNOWN_SOURCES) if (pattern.test(host)) return name;
  return host;
}

/** A utm_* value or similar label: trimmed, at most 80 characters, or null. */
export function cleanLabel(input: unknown, max = 80): string | null {
  if (typeof input !== "string") return null;
  const value = input.trim().replace(/[\u0000-\u001f]/g, "");
  return value ? value.slice(0, max) : null;
}

export const EVENT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PROP_KEY = /^[a-z][a-z0-9_]{0,29}$/;

/** Up to 8 flat properties: short strings, numbers or booleans. Anything else is dropped. */
export function cleanProps(input: unknown): Record<string, string | number | boolean> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (Object.keys(out).length >= 8) break;
    if (!PROP_KEY.test(key)) continue;
    if (typeof value === "string") out[key] = value.trim().slice(0, 100);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** A two-letter country code (Vercel and Cloudflare's geo headers), or null. */
export function cleanCountry(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== "XX" && code !== "T1" ? code : null;
}
