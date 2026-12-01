import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, Path2D, type SKRSContext2D } from "@napi-rs/canvas";

/**
 * The Dreamliner One gift card image, in the spirit of Discord's Nitro gift card: the website's One
 * gradient (deep navy, a blurple wash and a violet accent, as on the claim window's left pane), the
 * One bolt in a soft tile on the left, then the eyebrow, "Dreamliner One" and the length. Claimed,
 * used up, expired and withdrawn states are drawn in; the preview card carries a "Preview" tag.
 *
 * 550x180 logical at 2x (a 1100x360 PNG), rounded with a transparent outside. Flat colours, no
 * outlines. Everything but the claimed state is cached, since those cards are identical everywhere.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const FONT_DIR = join(ROOT, "assets", "fonts");

const W = 550;
const H = 180;
const SCALE = 2;
const RADIUS = 18;

/** FaBolt (Font Awesome 6), the website's IconZap: One's mark. viewBox 0 0 448 512. */
const BOLT_PATH =
  "M349.4 44.6c5.9-13.7 1.5-29.7-10.6-38.5s-28.6-8-39.9 1.8l-256 224c-10 8.8-13.6 22.9-8.9 35.3S50.7 288 64 288l111.5 0L98.6 467.4c-5.9 13.7-1.5 29.7 10.6 38.5s28.6 8 39.9-1.8l256-224c10-8.8 13.6-22.9 8.9-35.3s-16.6-20.7-30-20.7l-111.5 0L349.4 44.6z";
const BOLT_W = 448;
const BOLT_H = 512;

/** Deep navy base; the washes below are #5865f2 (blurple) and #8b5cf6 (violet). */
const NAVY = "#0c0f22";

export type GiftCardState =
  | { kind: "open" }
  | { kind: "claimed"; guildName: string; memberName: string; until: string | null }
  | { kind: "used_up" | "expired" | "revoked" };

export type GiftCardInput = { days: number | null; preview: boolean; state: GiftCardState };

let fontsReady = false;
let family: "Gift" | "sans-serif" = "sans-serif";

/** The same Plus Jakarta Sans faces the Hangar cards use. */
function ensureFonts(): void {
  if (fontsReady) return;
  fontsReady = true;
  const faces: [string, string][] = [
    ["PlusJakartaSans-750.ttf", "Gift Bold"],
    ["PlusJakartaSans-650.ttf", "Gift SemiBold"],
    ["PlusJakartaSans-500.ttf", "Gift"],
  ];
  let ok = false;
  for (const [file, face] of faces) {
    const path = join(FONT_DIR, file);
    if (!existsSync(path)) continue;
    try {
      GlobalFonts.registerFromPath(path, face);
      ok = true;
    } catch {
      /* fall back below */
    }
  }
  family = ok ? "Gift" : "sans-serif";
}

function font(weight: "bold" | "semi" | "regular", size: number): string {
  if (family === "sans-serif") return `${weight === "regular" ? "" : "bold "}${size}px sans-serif`;
  const face = weight === "bold" ? "Gift Bold" : weight === "semi" ? "Gift SemiBold" : "Gift";
  return `${size}px "${face}"`;
}

function roundRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Cuts `text` with an ellipsis so it fits `maxWidth` in the current font. */
function fit(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1 && ctx.measureText(`${chars.join("").trimEnd()}…`).width > maxWidth) chars.pop();
  return `${chars.join("").trimEnd()}…`;
}

function setSpacing(ctx: SKRSContext2D, px: number): void {
  // letterSpacing is newer canvas API; older builds just ignore it.
  (ctx as unknown as { letterSpacing?: string }).letterSpacing = `${px}px`;
}

export function giftLengthText(days: number | null): string {
  if (days === null) return "For good";
  return days === 1 ? "1 day" : `${days} days`;
}

/** "31 Dec 2026", in UTC so every viewer's image says the same. */
export function giftDateText(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function drawBackground(ctx: SKRSContext2D): void {
  roundRect(ctx, 0, 0, W, H, RADIUS);
  ctx.save();
  ctx.clip();
  ctx.fillStyle = NAVY;
  ctx.fillRect(0, 0, W, H);

  // Blurple wash from the top left (behind the bolt), fading out.
  const wash = ctx.createRadialGradient(90, -10, 0, 90, -10, 360);
  wash.addColorStop(0, "rgba(88, 101, 242, 0.62)");
  wash.addColorStop(0.55, "rgba(88, 101, 242, 0.18)");
  wash.addColorStop(1, "rgba(88, 101, 242, 0)");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, W, H);

  // Violet accent from the bottom right.
  const accent = ctx.createRadialGradient(W + 10, H + 20, 0, W + 10, H + 20, 300);
  accent.addColorStop(0, "rgba(139, 92, 246, 0.42)");
  accent.addColorStop(1, "rgba(139, 92, 246, 0)");
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

function drawBoltTile(ctx: SKRSContext2D, dim: boolean): void {
  const size = 128;
  const x = 26;
  const y = (H - size) / 2;
  ctx.save();
  ctx.globalAlpha = dim ? 0.55 : 1;
  roundRect(ctx, x, y, size, size, 28);
  ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
  ctx.fill();

  // Soft blurple glow behind the bolt.
  const cx = x + size / 2;
  const cy = y + size / 2;
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.55);
  glow.addColorStop(0, "rgba(88, 101, 242, 0.55)");
  glow.addColorStop(1, "rgba(88, 101, 242, 0)");
  ctx.fillStyle = glow;
  roundRect(ctx, x, y, size, size, 28);
  ctx.fill();

  const boltH = 66;
  const scale = boltH / BOLT_H;
  ctx.translate(cx - (BOLT_W * scale) / 2, cy - boltH / 2);
  ctx.scale(scale, scale);
  const bolt = new Path2D(BOLT_PATH);
  const fill = ctx.createLinearGradient(0, 0, BOLT_W, BOLT_H);
  fill.addColorStop(0, "#ffffff");
  fill.addColorStop(1, "#d9dcff");
  ctx.fillStyle = fill;
  ctx.fill(bolt);
  ctx.restore();
}

function drawPreviewTag(ctx: SKRSContext2D): void {
  ctx.save();
  ctx.font = font("semi", 11);
  setSpacing(ctx, 0.4);
  const label = "Preview";
  const w = ctx.measureText(label).width + 20;
  const h = 22;
  const x = W - 18 - w;
  const y = 16;
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
  ctx.fill();
  ctx.fillStyle = "#e6e8ff";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x + 10, y + h / 2 + 0.5);
  ctx.restore();
}

function drawStatusDot(ctx: SKRSContext2D, x: number, y: number, color: string): void {
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function draw(ctx: SKRSContext2D, input: GiftCardInput): void {
  const { state } = input;
  const done = state.kind === "used_up" || state.kind === "expired" || state.kind === "revoked";
  drawBackground(ctx);
  drawBoltTile(ctx, done);
  if (input.preview) drawPreviewTag(ctx);

  const left = 180;
  const maxWidth = W - left - 24;
  ctx.textBaseline = "alphabetic";

  ctx.font = font("semi", 11);
  setSpacing(ctx, 1.6);
  ctx.fillStyle = "#b8bdfa";
  ctx.fillText("A DREAMLINER ONE GIFT", left, 46);
  setSpacing(ctx, 0);

  ctx.font = font("bold", 31);
  ctx.fillStyle = done ? "rgba(255, 255, 255, 0.72)" : "#ffffff";
  ctx.fillText("Dreamliner One", left, 84);

  ctx.font = font("semi", 17);
  ctx.fillStyle = done ? "rgba(215, 218, 255, 0.6)" : "#d7daff";
  ctx.fillText(giftLengthText(input.days), left, 110);

  const statusY = 142;
  switch (state.kind) {
    case "open": {
      ctx.font = font("regular", 13);
      ctx.fillStyle = "rgba(222, 224, 255, 0.72)";
      ctx.fillText(fit(ctx, "A server manager can claim it for this server.", maxWidth), left, statusY);
      break;
    }
    case "claimed": {
      drawStatusDot(ctx, left + 4, statusY - 4.5, "#3ba55d");
      ctx.font = font("semi", 14);
      ctx.fillStyle = "#ffffff";
      const prefix = "Claimed for ";
      const prefixW = ctx.measureText(prefix).width;
      ctx.fillText(prefix, left + 14, statusY);
      ctx.font = font("bold", 14);
      ctx.fillText(fit(ctx, state.guildName, maxWidth - 14 - prefixW), left + 14 + prefixW, statusY);

      ctx.font = font("regular", 12);
      ctx.fillStyle = "rgba(222, 224, 255, 0.7)";
      const until = state.until ? `until ${giftDateText(state.until)}` : "for good";
      ctx.fillText(fit(ctx, `by ${state.memberName} · ${until}`, maxWidth - 14), left + 14, statusY + 19);
      break;
    }
    default: {
      const label = state.kind === "used_up" ? "Already claimed" : state.kind === "expired" ? "Expired" : "Withdrawn";
      drawStatusDot(ctx, left + 4, statusY - 4.5, "rgba(222, 224, 255, 0.45)");
      ctx.font = font("semi", 14);
      ctx.fillStyle = "rgba(222, 224, 255, 0.8)";
      ctx.fillText(label, left + 14, statusY);
      break;
    }
  }
}

/** Renders the card to PNG, uncached. */
export async function renderGiftCardUncached(input: GiftCardInput): Promise<Buffer> {
  ensureFonts();
  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  draw(ctx, input);
  return canvas.encode("png");
}

const cache = new Map<string, Promise<Buffer>>();
const CACHE_MAX = 40;

/** Cache key for every state but claimed (which names a server and member), or null. */
export function giftCardCacheKey(input: GiftCardInput): string | null {
  if (input.state.kind === "claimed") return null;
  return `${input.state.kind}:${input.days ?? "forever"}:${input.preview ? "p" : "r"}`;
}

/** The card PNG. Everything but claimed cards is cached by state, length and preview. */
export function renderGiftCard(input: GiftCardInput): Promise<Buffer> {
  const key = giftCardCacheKey(input);
  if (!key) return renderGiftCardUncached(input);
  let hit = cache.get(key);
  if (!hit) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    hit = renderGiftCardUncached(input);
    hit.catch(() => cache.delete(key));
    cache.set(key, hit);
  }
  return hit;
}
