import { loadImageSafe } from "../../../core/safeImage.js";
import { DEFAULT_DATE_PREFS, formatDayMonth, formatShortDate, type DatePrefs } from "../../../core/dates/format.js";
import { isErasurePending } from "../../../core/dataDeletion/accountErasure.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, Path2D, type Canvas, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import type { Client, User } from "discord.js";
import { siteFont } from "../../welcome_message/functions/cardFonts.js";
import { canvasGlyphSupport, cleanCanvasName, firstGrapheme, stripUnsupportedGlyphs, truncateToFit } from "../../../core/canvasText.js";
import { colorMix, loadImageMaybeDataUri, roundRect, tintedImage } from "./charts.js";
import { getUserProfile } from "../../../bridge/userProfiles.js";
import { buildPublicProfileServers } from "../../../bridge/userPublicProfile.js";
import { dailyActivityFor, dailyVoiceFor, firstSeenFor, globalStatsFor, hourlyActivityFor } from "../../../core/privacy/crossServer.js";
import { canViewCrossServerData } from "../../../core/privacy/ghostMode.js";
import { filterBadgesForAccess } from "../../../core/privacy/policy.js";
import { getProgressionBadges, loadBadgeImage } from "../../../core/progressionBadges/index.js";
import { BADGES_SHOWN } from "../../../core/progressionBadges/index.js";
import { getLogger } from "../../../core/logger.js";

const profileLog = getLogger("profile-card");

/**
 * Resolves to `fallback` (and logs which step it was) if `work` hasn't settled within `ms`, so one
 * stalled network call (Discord's user fetch, a badge metric, an avatar download) can never leave
 * /profile "thinking" forever. The step keeps running in the background; its result is ignored.
 */
async function withTimeout<T>(step: string, ms: number, work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      profileLog.warn(`[profile] ${step} took over ${ms}ms; continuing without it`);
      resolve(fallback);
    }, ms);
  });
  try {
    return await Promise.race([work.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
import { hasTwemoji, twemojiImage } from "../../../core/twemoji.js";

const log = getLogger("stats");

/**
 * The /profile card, matching the profile page on the site (PublicProfile.tsx and
 * profileContainer.module.css): flat, in the dashboard's dark colours. The profile card is on the
 * left (banner, round avatar with its status dot, name with the badge box beside it, labelled
 * sections) and the page's pill tabs sit over the Overview tab's cards on the right. Their
 * banner, blurred, sits behind it all and fades out by halfway down. No glass, shadows or tint. Drawn in card units, then at 3x for a crisp image.
 */

const REM = 16;
const SITE = {
  canvas: "#0d0d10", // --dash-canvas (dark): the window, and anything nested in a card
  card: "#141417", // --surface (dark): the profile card, content cards and the open tab
  foreground: "#f4f4f5", // --foreground (dark)
  muted: "#9a9aa5", // --muted (dark)
  success: "#12c46a", // --dash-success
  danger: "#f87171", // --tone-danger (dark)
  defaultAccent: "#5662f5", // the site's fallback when no accent can be worked out
};

/** The site's own icons (components/icons/generated.tsx), on their 32x32 grid. */
const GLYPHS = {
  person: "M21.336 10.6746C21.336 13.6147 18.944 16.008 16.0027 16.008C13.0626 16.008 10.6693 13.6147 10.6693 10.6746C10.6693 7.73464 13.0613 5.34131 16.0027 5.34131C18.944 5.34131 21.336 7.73464 21.336 10.6746ZM5.33594 25.3413C5.33594 20.6307 9.7226 17.3413 16.0027 17.3413C22.284 17.3413 26.6693 20.6307 26.6693 25.3413V26.6747H5.33594V25.3413Z",
  trendingUp: "M21.3334 8L24.3867 11.0533L17.8801 17.56L12.5467 12.2267L2.66675 22.12L4.54675 24L12.5467 16L17.8801 21.3333L26.2801 12.9467L29.3334 16V8H21.3334Z",
  servers: "M6.99999 2.22681C5.85072 2.22681 4.74852 2.68335 3.93586 3.49601C3.1232 4.30867 2.66666 5.41087 2.66666 6.56014V9.89347C2.66666 12.2935 4.61332 14.2268 6.99999 14.2268H10.3333C12.7333 14.2268 14.6667 12.2801 14.6667 9.89347V6.56014C14.6667 4.16014 12.72 2.22681 10.3333 2.22681H6.99999ZM6.99999 16.8935C5.85072 16.8935 4.74852 17.35 3.93586 18.1627C3.1232 18.9753 2.66666 20.0775 2.66666 21.2268V24.5601C2.66666 26.9601 4.61332 28.8935 6.99999 28.8935H10.3333C12.7333 28.8935 14.6667 26.9468 14.6667 24.5601V21.2268C14.6667 18.8268 12.72 16.8935 10.3333 16.8935H6.99999ZM17.3333 6.56014C17.3333 4.16014 19.28 2.22681 21.6667 2.22681H25C27.4 2.22681 29.3333 4.17347 29.3333 6.56014V9.89347C29.3333 12.2935 27.3867 14.2268 25 14.2268H21.6667C20.5174 14.2268 19.4152 13.7703 18.6025 12.9576C17.7899 12.1449 17.3333 11.0427 17.3333 9.89347V6.56014ZM21.6667 16.8935C20.5174 16.8935 19.4152 17.35 18.6025 18.1627C17.7899 18.9753 17.3333 20.0775 17.3333 21.2268V24.5601C17.3333 26.9601 19.28 28.8935 21.6667 28.8935H25C27.4 28.8935 29.3333 26.9468 29.3333 24.5601V21.2268C29.3333 18.8268 27.3867 16.8935 25 16.8935H21.6667Z",
  discord: "M26.3099 6.48765C24.3551 5.57673 22.2947 4.93575 20.181 4.57141C19.8928 5.09912 19.6284 5.63946 19.3952 6.19244C17.1463 5.85307 14.8541 5.85307 12.6037 6.19244C12.3645 5.63946 12.1017 5.09912 11.8135 4.57765C9.69224 4.94215 7.63191 5.58297 5.67706 6.49405C1.79113 12.3183 0.742443 18.0043 1.26977 23.6023C3.54399 25.3049 6.08705 26.5992 8.79056 27.4286C9.39812 26.5992 9.93733 25.7135 10.3978 24.7897C9.51992 24.4568 8.66879 24.0484 7.85921 23.5583C8.07461 23.4014 8.28255 23.2442 8.48457 23.0682C13.2469 25.3427 18.752 25.3427 23.5157 23.0682C23.7178 23.2379 23.9258 23.4014 24.1338 23.5583C23.3257 24.0422 22.473 24.4568 21.5965 24.7897C22.0631 25.7135 22.5963 26.593 23.2024 27.4223C25.9059 26.593 28.449 25.2987 30.7232 23.5961H30.7306C31.3485 17.1121 29.676 11.4826 26.3099 6.48765ZM11.0633 20.158C9.59716 20.158 8.38951 18.7946 8.38951 17.136C8.38951 15.4774 9.56745 14.114 11.0633 14.114C12.5592 14.114 13.7594 15.4774 13.7356 17.136C13.7356 18.7946 12.5517 20.158 11.0633 20.158ZM20.9327 20.158C19.4665 20.158 18.2588 18.7946 18.2588 17.136C18.2588 15.4774 19.4427 14.114 20.9327 14.114C22.421 14.114 23.6287 15.4774 23.6049 17.136C23.6049 18.7946 22.421 20.158 20.9327 20.158Z",
} as const;

/** The Dreamliner logo beside the first-seen date (a 96px copy of the site's /logo.png). */
const LOGO_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "assets", "brand", "logo.png");
let logoImage: Promise<Image | null> | null = null;
function loadLogo(): Promise<Image | null> {
  logoImage ??= Promise.resolve()
    .then(() => loadImageSafe(readFileSync(LOGO_PATH)))
    .catch(() => null);
  return logoImage;
}

const ACTIVE_NOW_WINDOW_MS = 5 * 60 * 1000;

export type ProfileCardData = {
  /** The viewer's date order (core/dates): "21 Jan 2017" or "Jan 21, 2017". Default day first. */
  datePrefs?: DatePrefs;
  displayName: string;
  username: string;
  avatarURL: string | null;
  bannerURL: string | null;
  /** The profile accent (#hex or rgb()): the Premium bolt, the charts and the no-banner strip. */
  accent: string;
  /** Progression badge art in display order; `tint` recolors single-color art (the One bolt).
   *  Named ones are also listed on the Highlights card. */
  progressionIcons: Array<{
    image: Buffer;
    tint?: string;
    sizeRem: number;
    /** Badge key, e.g. "dreamliner_one". */
    id?: string;
    name?: string;
    tierName?: string | null;
    /** ISO time it was earned or assigned, when known. */
    since?: string | null;
  }>;
  /** Shown on the left, like the site's Bio section. */
  bio?: string | null;
  /** How many servers the profile page's Servers tab lists for this viewer: 0 hides the tab, null
   *  or absent leaves the count off. */
  publicServerCount?: number | null;
  lastActiveAt: Date | null;
  now?: Date;
  /** When the Discord account was created (public, from the user id). */
  accountCreatedAt?: Date | null;
  /** First UTC day Dreamliner saw them anywhere ("YYYY-MM-DD"), as this viewer may see it. */
  firstSeenAt?: string | null;
  /** ISO time they've had Premium since, from its progression badge. */
  oneSince?: string | null;
  /** The user's Discord avatar decoration (static PNG URL), drawn over the avatar. Null when they
   *  have none or turned it off in their profile settings. */
  avatarDecorationURL?: string | null;
  /** Cross-server numbers exactly as this viewer may see them. Absent: no stats cards. */
  stats?: ProfileStatsSummary | null;
};

/** "3h ago" style, same thresholds as the site's ProfileLastSeen. */
export function formatAgo(diffMs: number): string {
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

export function lastSeenLabel(lastActiveAt: Date | null, now: Date): { text: string; active: boolean } | null {
  if (!lastActiveAt) return null;
  const diffMs = Math.max(0, now.getTime() - lastActiveAt.getTime());
  const active = diffMs <= ACTIVE_NOW_WINDOW_MS;
  return { text: active ? "Active now" : `Last seen ${formatAgo(diffMs)}`, active };
}

/** The site's avatar accent: the most saturated color region of a 32x32 sample (same rules as
 *  dominantColorFromImageUrl on the website), or the fallback. */
export function dominantColor(image: Image | Canvas, fallback = SITE.defaultAccent): string {
  const sample = createCanvas(32, 32);
  const ctx = sample.getContext("2d");
  const cover = Math.max(32 / image.width, 32 / image.height);
  const w = image.width * cover;
  const h = image.height * cover;
  ctx.drawImage(image, (32 - w) / 2, (32 - h) / 2, w, h);
  const data = ctx.getImageData(0, 0, 32, 32).data;
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
    if (a < 200) continue;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max < 28 || min > 235) continue;
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.count++;
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
    } else buckets.set(key, { count: 1, r, g, b });
  }
  const total = [...buckets.values()].reduce((sum, bucket) => sum + bucket.count, 0);
  const minPresence = Math.max(2, Math.round(total * 0.01));
  type Bucket = { count: number; r: number; g: number; b: number };
  let best: Bucket | null = null;
  let bestSaturation = -1;
  let mostFrequent: Bucket | null = null;
  for (const bucket of buckets.values()) {
    if (!mostFrequent || bucket.count > mostFrequent.count) mostFrequent = bucket;
    if (bucket.count < minPresence) continue;
    const r = bucket.r / bucket.count;
    const g = bucket.g / bucket.count;
    const b = bucket.b / bucket.count;
    const max = Math.max(r, g, b);
    const saturation = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
    if (saturation > 0.15 && saturation > bestSaturation) {
      bestSaturation = saturation;
      best = bucket;
    }
  }
  const pick: Bucket | null = best ?? mostFrequent;
  if (!pick) return fallback;
  const hex = (value: number) => Math.round(value / pick.count).toString(16).padStart(2, "0");
  return `#${hex(pick.r)}${hex(pick.g)}${hex(pick.b)}`;
}

/** Any CSS color we produce (#hex or rgb()) as #rrggbb, for the color helpers. */
function toHex(color: string): string {
  const rgb = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color);
  if (!rgb) return color;
  return `#${[rgb[1], rgb[2], rgb[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
}

function ellipsize(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  return truncateToFit(text, (candidate) => ctx.measureText(candidate).width <= maxWidth);
}

/** "21 Jan 2017" or "Jan 21, 2017" (UTC, the viewer's order), the date style of Discord's "Member
 *  Since". Null for a missing/bad date. */
export function formatProfileDate(value: Date | string | null | undefined, prefs: DatePrefs = DEFAULT_DATE_PREFS): string | null {
  if (!value) return null;
  return formatShortDate(value, prefs) || null;
}

/** A Discord avatar decoration URL as a static PNG at `size` (passthrough=false: no animation). */
export function staticDecorationUrl(url: string | null | undefined, size = 240): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("size", String(size));
    parsed.searchParams.set("passthrough", "false");
    return parsed.toString();
  } catch {
    return null;
  }
}

/** How old a 00:00 UTC snapshot is, in whole hours: "as of 3h ago", or "as of less than 1h ago". */
export function snapshotAgeLabel(asOf: string | Date, now: Date): string {
  const at = typeof asOf === "string" ? new Date(asOf) : asOf;
  const hours = Math.floor(Math.max(0, now.getTime() - at.getTime()) / 3_600_000);
  return Number.isNaN(hours) || hours < 1 ? "as of less than 1h ago" : `as of ${hours}h ago`;
}

/** "45m", "3h 20m", "128h" (voice time on the Activity card). */
export function formatVoiceMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total}m`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return hours >= 100 || rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

export type ActivitySummary = {
  /** The last `window` days, oldest first. */
  days: number[];
  total: number;
  average: number;
  activeDays: number;
  best: number;
  /** Index of the best day in `days` (the latest one on a tie). */
  bestIndex: number;
  /** Whole-percent change on the `window` days before, when there are enough days and the
   *  earlier period had any messages. */
  changePct: number | null;
};

/** The Activity card's numbers from messages per day (oldest first). Null with under 2 days. */
export function summarizeActivity(daily: readonly number[], window: number): ActivitySummary | null {
  const days = daily.slice(-window);
  if (days.length < 2) return null;
  const total = days.reduce((sum, value) => sum + value, 0);
  let bestIndex = 0;
  for (const [index, value] of days.entries()) if (value >= days[bestIndex]!) bestIndex = index;
  const before = daily.length >= window * 2 ? daily.slice(-window * 2, -window) : null;
  const previous = before ? before.reduce((sum, value) => sum + value, 0) : 0;
  return {
    days,
    total,
    average: total / days.length,
    activeDays: days.filter((value) => value > 0).length,
    best: days[bestIndex]!,
    bestIndex,
    changePct: before && previous > 0 ? Math.round(((total - previous) / previous) * 100) : null,
  };
}

export type ProfileCardOptions = { width?: number; scale?: number };

const EMOJI_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

type TextRun = { text: string; emoji: boolean };

/** Splits text into emoji (drawn as bundled Twemoji, like the website) and plain runs. */
function textRuns(text: string): TextRun[] {
  const runs: TextRun[] = [];
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const emoji = EMOJI_GRAPHEME.test(segment) && hasTwemoji(segment);
    const last = runs[runs.length - 1];
    if (!emoji && last && !last.emoji) last.text += segment;
    else runs.push({ text: segment, emoji });
  }
  return runs;
}

const emojiSizeOf = (fontPx: number) => fontPx * 1.15;

/** Width of a line as drawTextWithEmoji draws it, in the context's current font. */
function measureTextWithEmoji(ctx: SKRSContext2D, text: string, fontPx: number): number {
  return textRuns(text).reduce((sum, run) => sum + (run.emoji ? emojiSizeOf(fontPx) + 1 : ctx.measureText(run.text).width), 0);
}

/** Draws a line vertically centred on `centerY`, emoji as Twemoji, in the context's font and fill. */
function drawTextWithEmoji(ctx: SKRSContext2D, text: string, x: number, centerY: number, fontPx: number): void {
  const size = emojiSizeOf(fontPx);
  const scale = Math.max(1, Math.abs(ctx.getTransform().a) || 1);
  let cursor = x;
  for (const run of textRuns(text)) {
    if (run.emoji) {
      const image = twemojiImage(run.text, size * scale);
      if (image) ctx.drawImage(image, cursor + 0.5, centerY - size / 2, size, size);
      cursor += size + 1;
    } else {
      ctx.fillText(run.text, cursor, centerY + 0.5);
      cursor += ctx.measureText(run.text).width;
    }
  }
}

/**
 * Wraps a bio into at most `maxLines` lines no wider than `maxWidth`: its own line breaks are kept,
 * words too long for a line are split, and a cut-off bio ends in "…".
 */
export function wrapBio(text: string, maxWidth: number, maxLines: number, widthOf: (line: string) => number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, "\n").trim().split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const joined = line ? `${line} ${word}` : word;
      if (widthOf(joined) <= maxWidth) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const { segment } of graphemeSegmenter.segment(word)) {
        if (line && widthOf(line + segment) > maxWidth) {
          lines.push(line);
          line = "";
        }
        line += segment;
      }
    }
    lines.push(line);
    if (lines.length > maxLines) break;
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = [...graphemeSegmenter.segment(kept[maxLines - 1]!)].map((part) => part.segment);
  while (last.length > 0 && widthOf(`${last.join("").trimEnd()}…`) > maxWidth) last.pop();
  kept[maxLines - 1] = `${last.join("").trimEnd()}…`;
  return kept;
}

/** A bio without the characters no font here can draw. Its line breaks and drawable emoji stay. */
function cleanBio(bio: string, isSupported: ReturnType<typeof canvasGlyphSupport>): string {
  const cleanWord = (word: string) =>
    textRuns(word)
      .map((run) => (run.emoji ? run.text : stripUnsupportedGlyphs(run.text, isSupported)))
      .join("");
  return bio
    .split(/\r\n?|\n/)
    .map((line) => line.split(/\s+/).map(cleanWord).filter(Boolean).join(" "))
    .join("\n")
    .trim();
}

/** One of the site's icons, `size` square, vertically centred on `centerY`. */
function drawGlyph(ctx: SKRSContext2D, glyph: keyof typeof GLYPHS, x: number, centerY: number, size: number, color: string): void {
  ctx.save();
  ctx.translate(x, centerY - size / 2);
  ctx.scale(size / 32, size / 32);
  ctx.fillStyle = color;
  ctx.fill(new Path2D(GLYPHS[glyph]));
  ctx.restore();
}

/** A small padlock glyph, for the Ghost Mode state of the stats card. */
function drawLockIcon(ctx: SKRSContext2D, x: number, centerY: number, size: number, color: string): void {
  const top = centerY - size / 2;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = size * 0.12;
  ctx.beginPath();
  ctx.arc(x + size / 2, top + size * 0.4, size * 0.24, Math.PI, 0);
  ctx.lineTo(x + size * 0.74, top + size * 0.5);
  ctx.moveTo(x + size * 0.26, top + size * 0.5);
  ctx.lineTo(x + size * 0.26, top + size * 0.4);
  ctx.stroke();
  roundRect(ctx, x + size * 0.14, top + size * 0.46, size * 0.72, size * 0.5, size * 0.12);
  ctx.fill();
  ctx.restore();
}

/**
 * The page's backdrop: the banner filling the top half, blurred, fading into the window colour.
 * Drawn at a quarter of the card's size, since the blur hides the difference and it's far quicker.
 * The fade matches .backdrop in the site's profileContainer.module.css.
 */
function blurredBackdrop(banner: Image, width: number, height: number): Canvas {
  const shrink = 4;
  const w = Math.ceil(width / shrink);
  const h = Math.ceil(height / shrink);
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  // Oversized, so the blur's soft edges stay outside.
  const bleed = 14;
  const cover = Math.max((w + bleed * 2) / banner.width, (h + bleed * 2) / banner.height);
  const bw = banner.width * cover;
  const bh = banner.height * cover;
  ctx.filter = "blur(7px) brightness(0.7)"; // dimmed so the tab labels read over a pale banner
  ctx.drawImage(banner, (w - bw) / 2, (h - bh) / 2, bw, bh);
  ctx.filter = "none";
  const fade = ctx.createLinearGradient(0, 0, 0, h);
  fade.addColorStop(0, "rgba(0, 0, 0, 0.62)");
  fade.addColorStop(0.35, "rgba(0, 0, 0, 0.5)");
  fade.addColorStop(0.72, "rgba(0, 0, 0, 0.2)");
  fade.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, w, h);
  return canvas;
}

export async function renderProfileCard(source: ProfileCardData, options: ProfileCardOptions = {}): Promise<Buffer> {
  // Characters no font here can draw would show as "No Glyph" boxes: leave them out. (The probe
  // ignores the size in the font string, so any size works.)
  const nameSize = 24; // the largest the display name is drawn; long names step down to fit
  const nameMinSize = 18;
  const nameGlyphs = canvasGlyphSupport(siteFont(750, nameSize));
  const textGlyphs = canvasGlyphSupport(siteFont(650, 16));
  const username = cleanCanvasName([source.username], textGlyphs, "user");
  const data: ProfileCardData = {
    ...source,
    displayName: cleanCanvasName([source.displayName, source.username], nameGlyphs, username),
    username,
    bio: source.bio ? cleanBio(source.bio, textGlyphs) : null,
    progressionIcons: source.progressionIcons.map((icon) => ({
      ...icon,
      name: icon.name ? stripUnsupportedGlyphs(icon.name, textGlyphs) : icon.name,
      tierName: icon.tierName ? stripUnsupportedGlyphs(icon.tierName, textGlyphs) : icon.tierName,
    })),
  };
  const width = options.width ?? 760;
  const scale = options.scale ?? 3;
  const now = data.now ?? new Date();
  const accent = toHex(data.accent);
  // The site's --pc-chart: the accent lifted toward the text colour, so a very dark or very light
  // one still reads. (#hex because colorMix returns rgb() and this gets mixed again.)
  const chart = toHex(colorMix(accent, 70, SITE.foreground));
  const measure = createCanvas(1, 1).getContext("2d");

  // --- Geometry (card units) ----------------------------------------------------------------
  const pad = 18; // window padding
  const gutter = 18; // between the profile card and the tab column
  const radius = 18; // the profile card and the content cards
  const panel = { x: pad, y: pad, w: Math.round((width - pad * 2 - gutter) * 0.4) };
  const inner = 17; // profile card padding
  const contentX = panel.x + inner;
  const contentW = panel.w - inner * 2;
  const bannerH = 100;
  const avatarSize = 86; // including its ring in the card's colour
  const avatarRing = 4;
  const avatarX = contentX;
  const avatarY = panel.y + bannerH - avatarSize / 2;
  const avatarCenter = { x: avatarX + avatarSize / 2, y: avatarY + avatarSize / 2 };
  const right = { x: panel.x + panel.w + gutter, w: 0 };
  right.w = width - pad - right.x;

  // --- Images -------------------------------------------------------------------------------
  const [avatar, banner, decoration, logo] = await Promise.all([
    data.avatarURL ? loadImageMaybeDataUri(data.avatarURL).catch(() => null) : Promise.resolve(null),
    data.bannerURL
      ? loadImageMaybeDataUri(data.bannerURL).catch((error: unknown) => {
          log.warn(`[profile card] banner failed to load:`, error);
          return null;
        })
      : Promise.resolve(null),
    // A missing or slow decoration just leaves it off.
    data.avatarDecorationURL
      ? withTimeout("avatar decoration", 4_000, loadImageMaybeDataUri(data.avatarDecorationURL), null)
      : Promise.resolve(null),
    data.firstSeenAt ? loadLogo() : Promise.resolve(null),
  ]);

  const icons: Array<{ draw: Image | Canvas; data: ProfileCardData["progressionIcons"][number] }> = [];
  for (const icon of data.progressionIcons) {
    try {
      const image = await loadImageSafe(icon.image);
      icons.push({ draw: icon.tint ? tintedImage(image, icon.tint, Math.ceil(28 * scale)) : image, data: icon });
    } catch {
      // unreadable art: leave that one off
    }
  }
  const oneIcon = icons.find((icon) => icon.data.id === "dreamliner_one") ?? null;

  // --- Left card layout -----------------------------------------------------------------------
  // The badge box beside the name: the first four, then a "+N" chip (the same as the site and the
  // leaderboard card).
  const badgeArt = 14;
  const badgeGap = 5.5;
  const badgePadX = 7;
  const badgeBoxH = 22;
  const moreFont = siteFont(750, 10);
  const shownBadges = icons.slice(0, BADGES_SHOWN);
  const hiddenBadges = icons.length - shownBadges.length;
  measure.font = moreFont;
  const moreW = hiddenBadges > 0 ? Math.max(20, measure.measureText(`+${hiddenBadges}`).width + 10) : 0;
  const badgeBoxW =
    icons.length > 0
      ? badgePadX * 2 + shownBadges.length * badgeArt + (shownBadges.length - 1) * badgeGap + (hiddenBadges > 0 ? badgeGap + moreW : 0)
      : 0;

  // The name steps down to share its line with the badges; if it still can't, the badges wrap onto
  // their own line under it and the name gets the full width.
  const nameBadgeGap = 9;
  const fitName = (room: number): number => {
    let size = nameSize;
    measure.font = siteFont(750, size);
    while (size > nameMinSize && measure.measureText(data.displayName).width > room) measure.font = siteFont(750, --size);
    return size;
  };
  const besideRoom = contentW - (badgeBoxW > 0 ? nameBadgeGap + badgeBoxW : 0);
  let nameFit = fitName(besideRoom);
  const badgesWrap = badgeBoxW > 0 && measure.measureText(data.displayName).width > besideRoom;
  if (badgesWrap) nameFit = fitName(contentW);
  const nameText = ellipsize(measure, data.displayName, contentW);
  const nameTextW = measure.measureText(nameText).width;

  let cursorY = avatarY + avatarSize + 8;
  const nameCenterY = cursorY + 14;
  cursorY += 28;
  const badgeBox = badgesWrap
    ? { x: contentX, y: cursorY + 6 }
    : { x: contentX + nameTextW + nameBadgeGap, y: nameCenterY - badgeBoxH / 2 + 1 };
  if (badgesWrap) cursorY += badgeBoxH + 9;
  const handleCenterY = cursorY + 9;
  cursorY += 18;

  // The avatar's status dot, like the site: green while active, grey otherwise. A picture has no
  // hover, so the time the site shows on hover sits beside the @username instead.
  const seen = lastSeenLabel(data.lastActiveAt, now);
  const handleFont = siteFont(650, 12);

  // Labelled sections, top to bottom.
  const labelFont = siteFont(750, 11.5);
  const rowFont = siteFont(650, 12.5);
  const bioFontPx = 12.5;
  const bioFont = siteFont(500, bioFontPx);
  const bioLineH = 18;
  const sectionLabelH = 14;
  const sectionLabelGap = 5;
  const sectionRowH = 20;
  const sectionGap = 15;
  type Section = { label: string; top: number; height: number; draw: (top: number) => void };
  const sections: Section[] = [];
  const addSection = (label: string, height: number, draw: Section["draw"]) => sections.push({ label, top: 0, height, draw });
  /** One line of a section; returns where it ends. */
  const rowText = (x: number, centerY: number, text: string) => {
    ctx.textBaseline = "middle";
    ctx.font = rowFont;
    ctx.fillStyle = SITE.foreground;
    const shown = ellipsize(ctx, text, contentX + contentW - x);
    ctx.fillText(shown, x, centerY + 0.5);
    ctx.textBaseline = "alphabetic";
    return x + ctx.measureText(shown).width;
  };

  if (data.bio) {
    measure.font = bioFont;
    const lines = wrapBio(data.bio, contentW, 5, (line) => measureTextWithEmoji(measure, line, bioFontPx));
    addSection("Bio", lines.length * bioLineH, (top) => {
      ctx.textBaseline = "middle";
      ctx.font = bioFont;
      ctx.fillStyle = SITE.foreground;
      for (const [index, line] of lines.entries()) drawTextWithEmoji(ctx, line, contentX, top + index * bioLineH + bioLineH / 2, bioFontPx);
      ctx.textBaseline = "alphabetic";
    });
  }

  // Like Discord's "Member Since": the Discord account, then when Dreamliner first saw them.
  const created = formatProfileDate(data.accountCreatedAt ?? null, data.datePrefs);
  const firstSeen = formatProfileDate(data.firstSeenAt ?? null, data.datePrefs);
  if (created || firstSeen) {
    addSection("Member since", sectionRowH, (top) => {
      const centerY = top + sectionRowH / 2;
      let x = contentX;
      if (created) {
        drawGlyph(ctx, "discord", x, centerY, 15, SITE.foreground);
        x = rowText(x + 20, centerY, created);
      }
      if (created && firstSeen) {
        ctx.fillStyle = SITE.muted;
        ctx.beginPath();
        ctx.arc(x + 9, centerY, 1.6, 0, Math.PI * 2);
        ctx.fill();
        x += 18;
      }
      if (firstSeen) {
        if (logo) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(x + 7, centerY, 7, 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(logo, x, centerY - 7, 14, 14);
          ctx.restore();
        }
        rowText(x + (logo ? 20 : 0), centerY, firstSeen);
      }
    });
  }
  const oneSince = formatProfileDate(data.oneSince ?? null, data.datePrefs);
  if (oneSince) {
    addSection("Premium", sectionRowH, (top) => {
      const centerY = top + sectionRowH / 2;
      if (oneIcon) ctx.drawImage(oneIcon.draw, contentX, centerY - 7, 14, 14);
      rowText(contentX + (oneIcon ? 20 : 0), centerY, `Subscribed since ${oneSince}`);
    });
  }

  cursorY += sections.length > 0 ? 16 : 0;
  for (const section of sections) {
    section.top = cursorY;
    cursorY += sectionLabelH + sectionLabelGap + section.height + sectionGap;
  }
  const leftBottom = cursorY - (sections.length > 0 ? sectionGap : 0) + inner;

  // --- Right column layout: the page's pill tabs, then stacked cards ---------------------------
  const tabsH = 30;
  const cardsTop = pad + tabsH + 11;
  const cardGap = 10;
  const cardPad = 15;
  const cardHeaderH = 60;
  type RightCard = { height: number; title: string; subtitle: string; draw: (top: number) => void };
  const cards: RightCard[] = [];
  const stats = data.stats ?? null;
  const count = (value: number) => value.toLocaleString("en-US");
  const cardContentW = right.w - cardPad * 2;

  /** A row of value-over-label stats. Columns are as wide as their content with the spare room
   *  shared out as even gaps; values shrink (then truncate) only if the row can't fit. */
  const drawTiles = (tiles: Array<{ value: string; label: string }>, x: number, top: number, w: number, maxSize: number, labelSize: number) => {
    const minGap = 14;
    let size = maxSize;
    const widthsAt = (px: number) =>
      tiles.map((tile) => {
        ctx.font = siteFont(750, px);
        const value = ctx.measureText(tile.value).width;
        ctx.font = siteFont(650, labelSize);
        return Math.max(value, ctx.measureText(tile.label).width);
      });
    let widths = widthsAt(size);
    const fits = (list: number[]) => list.reduce((sum, width) => sum + width, 0) + minGap * (list.length - 1) <= w;
    while (size > 12 && !fits(widths)) widths = widthsAt(--size);
    const colMax = (w - minGap * (tiles.length - 1)) / tiles.length;
    if (!fits(widths)) widths = widths.map((width) => Math.min(width, colMax));
    const gap = tiles.length > 1 ? (w - widths.reduce((sum, width) => sum + width, 0)) / (tiles.length - 1) : 0;
    const valueY = top + size / 2 + 1;
    const labelY = top + size + labelSize / 2 + 6;
    let cursor = x;
    for (const [index, tile] of tiles.entries()) {
      const colW = widths[index]!;
      ctx.textBaseline = "middle";
      ctx.font = siteFont(750, size);
      ctx.fillStyle = SITE.foreground;
      ctx.fillText(ellipsize(ctx, tile.value, colW), cursor, valueY);
      ctx.font = siteFont(650, labelSize);
      ctx.fillStyle = SITE.muted;
      ctx.fillText(ellipsize(ctx, tile.label, colW), cursor, labelY);
      ctx.textBaseline = "alphabetic";
      cursor += colW + gap;
    }
  };

  if (stats?.hidden) {
    cards.push({
      height: cardHeaderH + 22 + cardPad,
      title: "Stats",
      subtitle: "Ghost Mode is on",
      draw: (top) => {
        const centerY = top + cardHeaderH + 11;
        drawLockIcon(ctx, right.x + cardPad, centerY, 15, SITE.muted);
        ctx.font = siteFont(500, 12.5);
        ctx.fillStyle = SITE.muted;
        ctx.textBaseline = "middle";
        ctx.fillText(ellipsize(ctx, "Their activity across servers is private.", cardContentW - 23), right.x + cardPad + 23, centerY + 0.5);
        ctx.textBaseline = "alphabetic";
      },
    });
  } else if (stats) {
    const tiles: Array<{ value: string; label: string }> = [
      { value: count(stats.totalMessages), label: stats.totalMessages === 1 ? "Message" : "Messages" },
      { value: count(stats.serverCount), label: stats.serverCount === 1 ? "Server" : "Servers" },
      { value: stats.globalRank ? `#${count(stats.globalRank)}` : "Unranked", label: "Global rank" },
    ];
    const tileH = 44;
    cards.push({
      height: cardHeaderH + tileH + cardPad - 2,
      title: "Stats",
      subtitle: stats.asOf ? `Across every server, ${snapshotAgeLabel(stats.asOf, now)}` : "Across every server",
      draw: (top) => drawTiles(tiles, right.x + cardPad, top + cardHeaderH, cardContentW, 21, 11.5),
    });

    const activityStats = summarizeActivity(stats.daily ?? [], ACTIVITY_DAYS);
    if (activityStats) {
      const days = activityStats.days;
      const voiceMinutes = (stats.voiceDaily ?? []).slice(-ACTIVITY_DAYS).reduce((sum, value) => sum + value, 0);
      const hours = stats.hours?.length === 24 && stats.hours.some((value) => value > 0) ? stats.hours : null;
      const tilesH = 36;
      const chartHead = 14; // room above the bars for the best day's label
      const barsH = 58;
      const axisH = 16;
      const hoursBlockH = hours ? 14 + 6 + 15 + 14 : 0;
      const tiles: Array<{ value: string; label: string }> = [
        { value: count(activityStats.total), label: activityStats.total === 1 ? "Message" : "Messages" },
        { value: activityStats.average < 10 ? activityStats.average.toFixed(1) : count(Math.round(activityStats.average)), label: "Daily average" },
        { value: `${activityStats.activeDays}/${days.length}`, label: "Active days" },
        voiceMinutes > 0
          ? { value: formatVoiceMinutes(voiceMinutes), label: "In voice" }
          : { value: count(activityStats.best), label: "Best day" },
      ];
      cards.push({
        height: cardHeaderH + tilesH + 14 + chartHead + barsH + axisH + (hours ? 12 + hoursBlockH : 0) + cardPad - 4,
        title: "Activity",
        subtitle: `Last ${days.length} days across every server`,
        draw: (top) => {
          const x0 = right.x + cardPad;
          const rightEdge = x0 + cardContentW;

          // Trend against the period before, as a pill on the title line.
          if (activityStats.changePct !== null) {
            const pct = activityStats.changePct;
            const text = pct === 0 ? `Same as the previous ${days.length} days` : `${pct > 0 ? "+" : "-"}${Math.abs(pct)}% vs previous ${days.length} days`;
            ctx.font = siteFont(650, 11);
            const w = ctx.measureText(text).width + 18;
            const pillH = 20;
            const tone = pct > 0 ? SITE.success : pct < 0 ? SITE.danger : null;
            ctx.fillStyle = tone ? colorMix(tone, 18, SITE.card) : SITE.canvas;
            roundRect(ctx, rightEdge - w, top + 23 - pillH / 2, w, pillH, 999);
            ctx.fill();
            ctx.fillStyle = tone ? colorMix(tone, 70, SITE.foreground) : SITE.foreground;
            ctx.textBaseline = "middle";
            ctx.fillText(text, rightEdge - w + 9, top + 23.5);
            ctx.textBaseline = "alphabetic";
          }

          let y = top + cardHeaderH;
          drawTiles(tiles, x0, y, cardContentW, 17, 11);
          y += tilesH + 14;

          // Daily bars, the best day labelled.
          const barsTop = y + chartHead;
          const max = Math.max(1, activityStats.best);
          const gap = 3;
          const barW = (cardContentW - gap * (days.length - 1)) / days.length;
          const bestTop = colorMix(chart, 72, "#ffffff");
          const barTop = colorMix(chart, 85, SITE.card);
          const barBottom = colorMix(chart, 35, SITE.card);
          for (const [index, value] of days.entries()) {
            const bx = x0 + index * (barW + gap);
            if (value <= 0) {
              ctx.fillStyle = SITE.canvas;
              roundRect(ctx, bx, barsTop + barsH - 3, barW, 3, 1.5);
              ctx.fill();
              continue;
            }
            const h = Math.max(4, (value / max) * barsH);
            const isBest = index === activityStats.bestIndex;
            const gradient = ctx.createLinearGradient(0, barsTop + barsH - h, 0, barsTop + barsH);
            gradient.addColorStop(0, isBest ? bestTop : barTop);
            gradient.addColorStop(1, isBest ? chart : barBottom);
            ctx.fillStyle = gradient;
            roundRect(ctx, bx, barsTop + barsH - h, barW, h, Math.min(3, barW / 2));
            ctx.fill();
          }
          if (activityStats.best > 0) {
            const bx = x0 + activityStats.bestIndex * (barW + gap) + barW / 2;
            const h = barsH;
            ctx.font = siteFont(750, 10.5);
            ctx.fillStyle = SITE.foreground;
            ctx.textBaseline = "middle";
            const label = count(activityStats.best);
            const lw = ctx.measureText(label).width;
            ctx.fillText(label, Math.min(rightEdge - lw, Math.max(x0, bx - lw / 2)), barsTop + barsH - h - 8);
            ctx.textBaseline = "alphabetic";
          }

          // Dates under the bars.
          const endDate = new Date(now.getTime() - (stats.asOf ? 86_400_000 : 0));
          const dayLabel = (index: number) => {
            const date = new Date(endDate.getTime() - (days.length - 1 - index) * 86_400_000);
            return formatDayMonth(date, data.datePrefs ?? DEFAULT_DATE_PREFS);
          };
          const axisY = barsTop + barsH + 10;
          ctx.font = siteFont(500, 10.5);
          ctx.fillStyle = SITE.muted;
          ctx.textBaseline = "middle";
          ctx.fillText(dayLabel(0), x0, axisY);
          ctx.textAlign = "center";
          ctx.fillText(dayLabel(Math.floor(days.length / 2)), x0 + Math.floor(days.length / 2) * (barW + gap) + barW / 2, axisY);
          ctx.textAlign = "right";
          ctx.fillText(stats.asOf ? "Yesterday" : "Today", rightEdge, axisY);
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";

          // Active hours: a 24-cell heat strip (UTC).
          if (hours) {
            let hy = barsTop + barsH + axisH + 12;
            const peak = hours.indexOf(Math.max(...hours));
            ctx.textBaseline = "middle";
            ctx.font = siteFont(750, 10.5);
            ctx.fillStyle = SITE.muted;
            ctx.fillText("ACTIVE HOURS (UTC)", x0, hy + 7);
            ctx.textAlign = "right";
            ctx.font = siteFont(650, 11);
            ctx.fillStyle = SITE.foreground;
            ctx.fillText(`Busiest around ${String(peak).padStart(2, "0")}:00`, rightEdge, hy + 7);
            ctx.textAlign = "left";
            hy += 14 + 6;
            const hourMax = Math.max(1, ...hours);
            const cellGap = 3;
            const cellW = (cardContentW - cellGap * 23) / 24;
            for (const [hour, value] of hours.entries()) {
              const share = value / hourMax;
              ctx.fillStyle = value > 0 ? colorMix(chart, Math.round(18 + share * 82), SITE.canvas) : SITE.canvas;
              roundRect(ctx, x0 + hour * (cellW + cellGap), hy, cellW, 15, 3);
              ctx.fill();
            }
            hy += 15 + 8;
            ctx.font = siteFont(500, 10);
            ctx.fillStyle = SITE.muted;
            for (const hour of [0, 6, 12, 18]) {
              ctx.fillText(String(hour).padStart(2, "0"), x0 + hour * (cellW + cellGap), hy);
            }
            ctx.textAlign = "right";
            ctx.fillText("23", rightEdge, hy);
            ctx.textAlign = "left";
            ctx.textBaseline = "alphabetic";
          }
        },
      });
    }
  }

  // Highlights: progression badges by name and tier.
  const named = icons.filter((icon) => icon.data.name);
  if (named.length > 0) {
    // One row of up to three tiles; past that the third becomes "+N more".
    const maxTiles = 3;
    const shown = named.length > maxTiles ? named.slice(0, maxTiles - 1) : named;
    const extra = named.length - shown.length;
    const tileCount = shown.length + (extra > 0 ? 1 : 0);
    const tileH = 46;
    const tileGap = 8;
    cards.push({
      height: cardHeaderH + tileH + cardPad - 2,
      title: "Highlights",
      subtitle: named.length === 1 ? "1 progression badge" : `${named.length} progression badges`,
      draw: (top) => {
        // The "+N" tile is only as wide as its text; the badge tiles share the rest.
        ctx.font = siteFont(650, 12.5);
        const moreW = extra > 0 ? ctx.measureText(`+${extra}`).width + 28 : 0;
        const colW = (cardContentW - (extra > 0 ? moreW + tileGap : 0) - tileGap * (shown.length - 1)) / shown.length;
        for (let index = 0; index < tileCount; index++) {
          const x = right.x + cardPad + index * (colW + tileGap);
          const y = top + cardHeaderH;
          const w = index >= shown.length ? moreW : colW;
          ctx.fillStyle = SITE.canvas;
          roundRect(ctx, x, y, w, tileH, 13);
          ctx.fill();
          const centerY = y + tileH / 2;
          if (index >= shown.length) {
            ctx.font = siteFont(650, 12.5);
            ctx.fillStyle = SITE.muted;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(`+${extra}`, x + w / 2, centerY + 0.5);
            ctx.textAlign = "left";
            ctx.textBaseline = "alphabetic";
            continue;
          }
          const icon = shown[index]!;
          const art = 28;
          ctx.drawImage(icon.draw, x + 10, centerY - art / 2, art, art);
          const textX = x + 10 + art + 10;
          const textW = colW - (textX - x) - 10;
          const since = formatProfileDate(icon.data.since ?? null, data.datePrefs);
          const sub = icon.data.tierName ?? (since ? `Since ${since}` : null);
          ctx.textBaseline = "middle";
          ctx.font = siteFont(650, 12.5);
          ctx.fillStyle = SITE.foreground;
          ctx.fillText(ellipsize(ctx, icon.data.name!, textW), textX, sub ? centerY - 7 : centerY + 0.5);
          if (sub) {
            ctx.font = siteFont(500, 11);
            ctx.fillStyle = SITE.muted;
            ctx.fillText(ellipsize(ctx, sub, textW), textX, centerY + 9);
          }
          ctx.textBaseline = "alphabetic";
        }
      },
    });
  }

  if (cards.length === 0) {
    cards.push({ height: cardHeaderH + 6, title: "Overview", subtitle: "Nothing to show here yet", draw: () => undefined });
  }
  const rightBottom = cards.reduce((y, card) => y + card.height + cardGap, cardsTop) - cardGap + pad;

  // The profile card runs flush into the bottom edge, like the page's: only its top is rounded.
  const height = Math.round(Math.max(leftBottom, rightBottom, 380));

  const canvas = createCanvas(Math.round(width * scale), Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // --- The window and the profile card ----------------------------------------------------------
  roundRect(ctx, 0, 0, width, height, 22);
  ctx.clip();
  ctx.fillStyle = SITE.canvas;
  ctx.fillRect(0, 0, width, height);
  if (banner) ctx.drawImage(blurredBackdrop(banner, width, height / 2), 0, 0, width, height / 2);

  const panelH = height - panel.y + radius * 2;
  ctx.fillStyle = SITE.card;
  roundRect(ctx, panel.x, panel.y, panel.w, panelH, radius);
  ctx.fill();

  // Across its top: their Discord banner, else a plain wash of their accent colour.
  ctx.save();
  roundRect(ctx, panel.x, panel.y, panel.w, panelH, radius);
  ctx.clip();
  ctx.beginPath();
  ctx.rect(panel.x, panel.y, panel.w, bannerH);
  ctx.clip();
  ctx.fillStyle = colorMix(accent, 45, SITE.card);
  ctx.fillRect(panel.x, panel.y, panel.w, bannerH);
  if (banner) {
    const cover = Math.max(panel.w / banner.width, bannerH / banner.height);
    const w = banner.width * cover;
    const h = banner.height * cover;
    ctx.drawImage(banner, panel.x + (panel.w - w) / 2, panel.y + (bannerH - h) / 2, w, h);
  }
  ctx.restore();

  // --- Avatar: cut out of the banner by a ring in the card's colour ------------------------------
  const circle = (x: number, y: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };
  circle(avatarCenter.x, avatarCenter.y, avatarSize / 2, SITE.card);
  const faceR = avatarSize / 2 - avatarRing;
  if (avatar) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avatarCenter.x, avatarCenter.y, faceR, 0, Math.PI * 2);
    ctx.clip();
    const cover = Math.max((faceR * 2) / avatar.width, (faceR * 2) / avatar.height);
    const w = avatar.width * cover;
    const h = avatar.height * cover;
    ctx.drawImage(avatar, avatarCenter.x - w / 2, avatarCenter.y - h / 2, w, h);
    ctx.restore();
  } else {
    circle(avatarCenter.x, avatarCenter.y, faceR, SITE.canvas);
    ctx.fillStyle = SITE.muted;
    ctx.font = siteFont(750, 32);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((firstGrapheme(data.displayName) ?? "?").toUpperCase(), avatarCenter.x, avatarCenter.y + 1);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }
  // The Discord avatar decoration, centred over the avatar at Discord's 1.2x.
  if (decoration?.width && decoration.height) {
    const size = avatarSize * 1.2;
    const fit = Math.min(size / decoration.width, size / decoration.height);
    const w = decoration.width * fit;
    const h = decoration.height * fit;
    ctx.drawImage(decoration, avatarCenter.x - w / 2, avatarCenter.y - h / 2, w, h);
  }
  if (seen) {
    // On the avatar's edge at 45 degrees.
    const dot = { x: avatarX + avatarSize * 0.8536, y: avatarY + avatarSize * 0.8536 };
    circle(dot.x, dot.y, 10.2, SITE.card);
    circle(dot.x, dot.y, 6.8, seen.active ? SITE.success : SITE.muted);
  }

  // --- Name, badge box and @username ------------------------------------------------------------
  ctx.textBaseline = "middle";
  ctx.font = siteFont(750, nameFit);
  ctx.fillStyle = SITE.foreground;
  ctx.fillText(nameText, contentX, nameCenterY + 0.5);

  if (badgeBoxW > 0) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.18)"; // --badge-box-bg (dark)
    roundRect(ctx, badgeBox.x, badgeBox.y, badgeBoxW, badgeBoxH, 9);
    ctx.fill();
    const centerY = badgeBox.y + badgeBoxH / 2;
    let x = badgeBox.x + badgePadX;
    for (const icon of shownBadges) {
      // The Premium bolt is a little smaller than badge art, as on the site.
      const size = icon.data.id === "dreamliner_one" ? badgeArt - 2 : badgeArt;
      const fit = Math.min(size / icon.draw.width, size / icon.draw.height);
      const w = icon.draw.width * fit;
      const h = icon.draw.height * fit;
      ctx.drawImage(icon.draw, x + (badgeArt - w) / 2, centerY - h / 2, w, h);
      x += badgeArt + badgeGap;
    }
    if (hiddenBadges > 0) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
      roundRect(ctx, x, centerY - 7.5, moreW, 15, 999);
      ctx.fill();
      ctx.font = moreFont;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.fillText(`+${hiddenBadges}`, x + moreW / 2, centerY + 0.5);
      ctx.textAlign = "left";
    }
  }

  ctx.font = handleFont;
  ctx.fillStyle = SITE.muted;
  const seenText = seen ? ` • ${seen.text}` : "";
  const handle = ellipsize(ctx, `@${data.username}`, contentW - ctx.measureText(seenText).width);
  ctx.fillText(handle + seenText, contentX, handleCenterY + 0.5);
  ctx.textBaseline = "alphabetic";

  // --- Sections ---------------------------------------------------------------------------------
  for (const section of sections) {
    ctx.font = labelFont;
    ctx.fillStyle = SITE.foreground;
    ctx.textBaseline = "middle";
    ctx.fillText(section.label, contentX, section.top + sectionLabelH / 2);
    ctx.textBaseline = "alphabetic";
    section.draw(section.top + sectionLabelH + sectionLabelGap);
  }

  // --- Tabs: the profile page's pill buttons, Overview open -------------------------------------
  // Same rules as the page: Ghost Mode leaves only Overview, and no public servers hides Servers.
  const tabs: Array<{ label: string; glyph: keyof typeof GLYPHS }> = [{ label: "Overview", glyph: "person" }];
  if (!stats?.hidden) {
    tabs.push({ label: "Activity", glyph: "trendingUp" });
    const servers = data.publicServerCount;
    if (servers == null) tabs.push({ label: "Servers", glyph: "servers" });
    else if (servers > 0) tabs.push({ label: `${count(servers)} ${servers === 1 ? "Server" : "Servers"}`, glyph: "servers" });
  }
  let tabX = right.x;
  ctx.font = siteFont(650, 12.5);
  ctx.textBaseline = "middle";
  for (const [index, tab] of tabs.entries()) {
    const open = index === 0;
    const tabW = 12 + 13 + 6 + ctx.measureText(tab.label).width + 14;
    if (open) {
      ctx.fillStyle = SITE.card;
      roundRect(ctx, tabX, pad, tabW, tabsH, 999);
      ctx.fill();
    }
    // Over the blurred banner, grey labels would get lost.
    const color = open ? SITE.foreground : banner ? SITE.foreground : SITE.muted;
    drawGlyph(ctx, tab.glyph, tabX + 12, pad + tabsH / 2, 13, color);
    ctx.fillStyle = color;
    ctx.fillText(tab.label, tabX + 31, pad + tabsH / 2 + 0.5);
    tabX += tabW + 5;
  }
  ctx.textBaseline = "alphabetic";

  // --- Cards ------------------------------------------------------------------------------------
  let cardTop = cardsTop;
  for (const card of cards) {
    ctx.fillStyle = SITE.card;
    roundRect(ctx, right.x, cardTop, right.w, card.height, radius);
    ctx.fill();
    ctx.textBaseline = "middle";
    ctx.font = siteFont(750, 14.5);
    ctx.fillStyle = SITE.foreground;
    ctx.fillText(card.title, right.x + cardPad, cardTop + 23);
    ctx.font = siteFont(500, 11.5);
    ctx.fillStyle = SITE.muted;
    ctx.fillText(ellipsize(ctx, card.subtitle, cardContentW - 90), right.x + cardPad, cardTop + 41);
    ctx.textBaseline = "alphabetic";
    card.draw(cardTop);
    cardTop += card.height + cardGap;
  }

  return canvas.toBuffer("image/png");
}

export type ProfileStatsSummary = {
  /** Ghost Mode: the viewer may not see this user's activity across servers. */
  hidden?: boolean;
  totalMessages: number;
  serverCount: number;
  /** Null when they have no tracked messages yet. */
  globalRank: number | null;
  /** ISO time the numbers are from (00:00 UTC for other viewers); null or absent when live. */
  asOf?: string | null;
  /** Messages per day across every server, oldest first. Up to 2 x ACTIVITY_DAYS: the Activity
   *  card shows the last ACTIVITY_DAYS and compares them with the ones before. */
  daily?: number[];
  /** Voice minutes per day across every server, oldest first (the last ACTIVITY_DAYS). */
  voiceDaily?: number[];
  /** Lifetime messages per UTC hour (24 entries), for the active-hours strip. */
  hours?: number[];
};

/** Days the Activity card covers. */
export const ACTIVITY_DAYS = 30;

export type ProfileCardResult =
  | {
      ok: true;
      buffer: Buffer;
      displayName: string;
      stats: ProfileStatsSummary;
    }
  | { ok: false; reason: "private"; displayName: string };

/** Everything the site's profile hero shows, for one user, rendered as the /profile card. */
export async function renderUserProfileCard(
  client: Client,
  user: User,
  viewerId: string,
  datePrefs: DatePrefs = DEFAULT_DATE_PREFS,
): Promise<ProfileCardResult> {
  // Banners aren't on cached users: a forced fetch is needed to see one.
  const fetched = await withTimeout("user fetch", 4_000, client.users.fetch(user.id, { force: true }), user);
  const displayName = fetched.globalName ?? fetched.username;
  const [profile, progression, stats, activity, voice, hourly, firstSeen, servers] = await Promise.all([
    getUserProfile(user.id),
    withTimeout(
      "progression badges",
      5_000,
      getProgressionBadges(client, user.id).then((list) => filterBadgesForAccess(list, canViewCrossServerData(viewerId, user.id))),
      [],
    ),
    // Viewer-aware: live for yourself, a 00:00 UTC snapshot for others, nothing under Ghost Mode.
    Promise.resolve()
      .then(() => globalStatsFor(viewerId, user.id))
      .catch(() => null),
    // Same gate (each asks canViewCrossServerData itself): the Activity card (60 days, so the
    // last 30 can be compared with the 30 before), voice time, active hours and
    // the first day Dreamliner saw them.
    Promise.resolve()
      .then(() => dailyActivityFor(viewerId, user.id, ACTIVITY_DAYS * 2))
      .catch(() => null),
    Promise.resolve()
      .then(() => dailyVoiceFor(viewerId, user.id, ACTIVITY_DAYS))
      .catch(() => null),
    Promise.resolve()
      .then(() => hourlyActivityFor(viewerId, user.id))
      .catch(() => null),
    Promise.resolve()
      .then(() => firstSeenFor(viewerId, user.id))
      .catch(() => null),
    // The Servers tab's count: the same list the page shows this viewer.
    withTimeout(
      "public servers",
      3_000,
      Promise.resolve().then(() => buildPublicProfileServers(client, user.id, viewerId)),
      null,
    ),
  ]);
  // Same rule as the site: a private profile is only visible to its owner.
  if ((!profile.profileVisible || isErasurePending(user.id)) && viewerId !== user.id) return { ok: false, reason: "private", displayName };

  const avatarURL = fetched.displayAvatarURL({ size: 512, extension: "png" });
  let accent = profile.accentColor;
  if (!accent) {
    const avatar = await withTimeout("avatar colour", 4_000, loadImageMaybeDataUri(fetched.displayAvatarURL({ size: 128, extension: "png" })), null);
    accent = avatar ? dominantColor(avatar) : SITE.defaultAccent;
  }

  const progressionIcons: ProfileCardData["progressionIcons"] = [];
  for (const badge of progression) {
    const art = await withTimeout("badge art", 3_000, loadBadgeImage(badge.imageKey), null);
    if (!art) continue;
    // The site draws Premium as its own bolt glyph (0.8rem, accent colored) and every
    // other badge as its art at 13.2px (.lb-hero-name-row .progression-badge-img).
    const details = { id: badge.id, name: badge.name, tierName: badge.tierName, since: badge.since };
    progressionIcons.push(
      badge.id === "dreamliner_one"
        ? { image: art.buffer, tint: toHex(accent), sizeRem: 0.8, ...details }
        : { image: art.buffer, sizeRem: 13.2 / REM, ...details },
    );
  }

  const summary: ProfileStatsSummary =
    stats?.access === "hidden"
      ? { hidden: true, totalMessages: 0, serverCount: 0, globalRank: null }
      : {
          totalMessages: stats?.totalMessages ?? 0,
          serverCount: stats?.serverCount ?? 0,
          globalRank: stats?.globalRank ?? null,
          asOf: stats?.asOf ?? null,
          daily: activity && activity.access !== "hidden" ? activity.daily.map((day) => day.messages) : [],
          voiceDaily: voice && voice.access !== "hidden" ? voice.daily.map((day) => day.minutes) : [],
          hours: hourly && hourly.access !== "hidden" ? hourly.hours : [],
        };

  const cardData: ProfileCardData = {
    displayName,
    username: fetched.username,
    avatarURL,
    bannerURL: fetched.bannerURL({ size: 2048, extension: "png" }) ?? null,
    accent,
    progressionIcons,
    bio: profile.bio,
    publicServerCount: servers?.length ?? null,
    // Ghost Mode (for this viewer) leaves the status dot and last seen off.
    lastActiveAt: stats && stats.access !== "hidden" ? stats.lastActiveAt : null,
    accountCreatedAt: fetched.createdAt,
    // On unless they turned it off (the setting may not exist yet: absent counts as on).
    avatarDecorationURL:
      (profile as { showAvatarDecoration?: boolean }).showAvatarDecoration !== false ? staticDecorationUrl(fetched.avatarDecorationURL()) : null,
    // Gated by firstSeenFor itself (null under Ghost Mode).
    firstSeenAt: stats?.access === "hidden" ? null : firstSeen,
    // Built-in badge: kept under Ghost Mode by filterBadgesForAccess, like the bolt itself.
    oneSince: progression.find((badge) => badge.id === "dreamliner_one")?.since ?? null,
    stats: summary,
    now: new Date(),
    datePrefs,
  };
  const buffer = await renderProfileCard(cardData);
  return {
    ok: true,
    buffer,
    displayName,
    stats: summary,
  };
}

