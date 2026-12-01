/**
 * Clips v2 video render: the participants' avatars on a calm, clip-tinted background, each
 * avatar lighting up (a soft ring and a slight scale) while that person speaks, and optional
 * captions along the bottom. Audio is mixed from the per-speaker stems, so every render
 * (first export, captions, trims, mutes, remove-me) works from the same untouched source.
 *
 * Every visual layer is a still PNG drawn once with @napi-rs/canvas: the background with every
 * avatar at rest, one "speaking" PNG per person and one PNG per caption. ffmpeg then overlays
 * the speaking and caption PNGs only during their intervals (`enable='between(t,a,b)+...'`).
 * The filter graph goes through `-filter_complex_script` because long clips produce
 * expressions far past the Windows command line limit.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvas, loadImage, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import { sanitizeCanvasText, truncateToFit } from "../../../core/canvasText.js";
import { cardFont } from "../../welcome_message/functions/cardFonts.js";
import { avatarCachePath, ensureDir, fileExists } from "./clipAssets.js";
import { runFfmpeg } from "./ffmpeg.js";
import { readFileSync } from "node:fs";
import type { TranscriptSegment } from "./clipEdit.js";

export const VIDEO_WIDTH = 1280;
export const VIDEO_HEIGHT = 720;
const FPS = 20;
/** Space kept clear at the bottom for captions. */
const CAPTION_BAND = 150;
/** Most avatars drawn; anyone past this is folded into a "+N" tile. */
const MAX_TILES = 12;

export type RenderSpeaker = {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  /** Audio file to mix in, or null when the speaker is muted or has no stem. */
  stemPath: string | null;
  /** Talk intervals on the video's timeline (already trimmed and shifted). */
  intervals: Array<{ startMs: number; endMs: number }>;
};

export type RenderJob = {
  guildId: string;
  clipId: string;
  seed: number;
  /** Where in the original window the video starts and ends. */
  rangeStartMs: number;
  rangeEndMs: number;
  speakers: RenderSpeaker[];
  /** Captions on the video's timeline, or null for none. */
  captions: TranscriptSegment[] | null;
  workDir: string;
  outputPath: string;
};

export type Tile = { cx: number; cy: number; d: number };

/** Avatar diameter and row split for `n` tiles, so 1 person is big and 12 still fit. */
export function layoutTiles(n: number, width = VIDEO_WIDTH, height = VIDEO_HEIGHT - CAPTION_BAND): Tile[] {
  if (n <= 0) return [];
  const rows = n <= 4 ? 1 : n <= 8 ? 2 : 3;
  const d = n === 1 ? 260 : n === 2 ? 220 : n <= 4 ? 190 : n <= 6 ? 170 : n <= 8 ? 150 : 120;
  const labelSpace = 44;
  const rowHeight = d + labelSpace + (rows === 3 ? 14 : 36);
  const perRow = Math.ceil(n / rows);
  const top = Math.max(24, (height - rows * rowHeight) / 2 + (rows === 3 ? 18 : 30));
  const tiles: Tile[] = [];
  for (let r = 0; r < rows; r++) {
    const inRow = Math.min(perRow, n - r * perRow);
    const gap = Math.min(80, (width - inRow * d) / (inRow + 1));
    const rowWidth = inRow * d + (inRow - 1) * gap;
    const left = (width - rowWidth) / 2;
    for (let i = 0; i < inRow; i++) {
      tiles.push({ cx: left + i * (d + gap) + d / 2, cy: top + r * rowHeight + d / 2, d });
    }
  }
  return tiles;
}

function hueFromSeed(seed: number): number {
  return seed % 360;
}

function drawBackground(ctx: SKRSContext2D, hue: number): void {
  const g = ctx.createLinearGradient(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  g.addColorStop(0, `hsl(${hue}, 28%, 8%)`);
  g.addColorStop(1, `hsl(${(hue + 40) % 360}, 32%, 13%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);

  const glow = ctx.createRadialGradient(VIDEO_WIDTH / 2, VIDEO_HEIGHT * 0.42, 40, VIDEO_WIDTH / 2, VIDEO_HEIGHT * 0.42, VIDEO_WIDTH * 0.6);
  glow.addColorStop(0, `hsla(${hue}, 45%, 30%, 0.35)`);
  glow.addColorStop(1, `hsla(${hue}, 45%, 30%, 0)`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);

  const vignette = ctx.createRadialGradient(VIDEO_WIDTH / 2, VIDEO_HEIGHT / 2, VIDEO_HEIGHT * 0.45, VIDEO_WIDTH / 2, VIDEO_HEIGHT / 2, VIDEO_WIDTH * 0.75);
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(1, "rgba(0,0,0,0.45)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
}

function initials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0] ?? "")
    .join("");
  return letters.toUpperCase() || "?";
}

function drawAvatar(ctx: SKRSContext2D, image: Image | null, name: string, cx: number, cy: number, d: number, hue: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, d / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (image) {
    ctx.drawImage(image, cx - d / 2, cy - d / 2, d, d);
  } else {
    ctx.fillStyle = `hsl(${hue}, 30%, 26%)`;
    ctx.fillRect(cx - d / 2, cy - d / 2, d, d);
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.font = cardFont(600, Math.round(d * 0.34));
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(sanitizeCanvasText(initials(name), ctx.font) || "?", cx, cy);
  }
  ctx.restore();
}

function drawLabel(ctx: SKRSContext2D, name: string, cx: number, y: number, maxWidth: number): void {
  ctx.font = cardFont(500, 22);
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(255,255,255,0.72)";
  const clean = sanitizeCanvasText(name, ctx.font) || "Unknown user";
  const text = truncateToFit(clean, (candidate) => ctx.measureText(candidate).width <= maxWidth);
  ctx.fillText(text, cx, y);
}

async function loadAvatar(guildId: string, clipId: string, userId: string): Promise<Image | null> {
  const path = avatarCachePath(guildId, clipId, userId);
  if (!fileExists(path)) return null;
  try {
    return await loadImage(readFileSync(path));
  } catch {
    return null;
  }
}

/** Fetches a participant's avatar into the clip's own folder (once), so later re-renders are
 *  quick and stay the same even if the person changes their avatar. Discord's CDN only. */
export async function cacheAvatar(guildId: string, clipId: string, userId: string, url: string | null): Promise<void> {
  if (!url) return;
  const path = avatarCachePath(guildId, clipId, userId);
  if (fileExists(path)) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" || !/^(cdn\.discordapp\.com|media\.discordapp\.net)$/.test(parsed.hostname)) return;
  try {
    const res = await fetch(parsed, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 4 * 1024 * 1024) return;
    ensureDir(join(path, ".."));
    writeFileSync(path, bytes);
  } catch {
    // No avatar: the render falls back to initials.
  }
}

function wrapCaption(ctx: SKRSContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const rest = lines.slice(maxLines - 1).join(" ");
  kept[maxLines - 1] = truncateToFit(rest, (c) => ctx.measureText(c).width <= maxWidth);
  return kept;
}

/** One caption as a transparent PNG sized to the text, plus where it sits on the frame. */
function renderCaptionPng(text: string): { png: Buffer; x: number; y: number } | null {
  const font = cardFont(600, 30);
  const probe = createCanvas(10, 10).getContext("2d");
  probe.font = font;
  const clean = sanitizeCanvasText(text, font);
  if (!clean) return null;
  const lines = wrapCaption(probe, clean, 1080, 2);
  const lineHeight = 40;
  const padX = 24;
  const padY = 14;
  const textWidth = Math.max(...lines.map((l) => probe.measureText(l).width));
  const w = Math.ceil(textWidth + padX * 2);
  const h = Math.ceil(lines.length * lineHeight + padY * 2);
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(0,0,0,0.58)";
  ctx.beginPath();
  ctx.roundRect(0, 0, w, h, 14);
  ctx.fill();
  ctx.font = font;
  ctx.fillStyle = "rgba(255,255,255,0.95)";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, w / 2, padY + lineHeight * i + lineHeight / 2));
  const x = Math.round((VIDEO_WIDTH - w) / 2);
  const y = Math.round(VIDEO_HEIGHT - 36 - h);
  return { png: canvas.toBuffer("image/png"), x, y };
}

/** `between(t,a,b)+...` for an overlay's enable option (seconds, 3 decimals). */
export function enableExpression(intervals: Array<{ startMs: number; endMs: number }>): string {
  return intervals.map((iv) => `between(t,${(iv.startMs / 1000).toFixed(3)},${(iv.endMs / 1000).toFixed(3)})`).join("+");
}

/** Renders the job to `outputPath` (an mp4). Throws on failure; the caller keeps the old file. */
export async function renderClipVideo(job: RenderJob): Promise<void> {
  const durationMs = job.rangeEndMs - job.rangeStartMs;
  const durationS = (durationMs / 1000).toFixed(3);
  const hue = hueFromSeed(job.seed);
  ensureDir(job.workDir);

  // ---- Stills ----
  const shown = job.speakers.length > MAX_TILES ? job.speakers.slice(0, MAX_TILES - 1) : job.speakers;
  const overflow = job.speakers.length - shown.length;
  const tiles = layoutTiles(shown.length + (overflow > 0 ? 1 : 0));
  const avatars = await Promise.all(shown.map((s) => loadAvatar(job.guildId, job.clipId, s.userId)));

  const bg = createCanvas(VIDEO_WIDTH, VIDEO_HEIGHT);
  const bgCtx = bg.getContext("2d");
  drawBackground(bgCtx, hue);
  shown.forEach((speaker, i) => {
    const tile = tiles[i]!;
    // A faint resting ring, so the avatar doesn't float.
    bgCtx.beginPath();
    bgCtx.arc(tile.cx, tile.cy, tile.d / 2 + 4, 0, Math.PI * 2);
    bgCtx.strokeStyle = "rgba(255,255,255,0.08)";
    bgCtx.lineWidth = 3;
    bgCtx.stroke();
    drawAvatar(bgCtx, avatars[i] ?? null, speaker.displayName, tile.cx, tile.cy, tile.d, hue);
    drawLabel(bgCtx, speaker.displayName, tile.cx, tile.cy + tile.d / 2 + 14, Math.max(tile.d + 40, 160));
  });
  if (overflow > 0) {
    const tile = tiles[tiles.length - 1]!;
    bgCtx.beginPath();
    bgCtx.arc(tile.cx, tile.cy, tile.d / 2, 0, Math.PI * 2);
    bgCtx.fillStyle = "rgba(255,255,255,0.08)";
    bgCtx.fill();
    bgCtx.font = cardFont(600, Math.round(tile.d * 0.3));
    bgCtx.fillStyle = "rgba(255,255,255,0.8)";
    bgCtx.textAlign = "center";
    bgCtx.textBaseline = "middle";
    bgCtx.fillText(`+${overflow}`, tile.cx, tile.cy);
  }
  const bgPath = join(job.workDir, "bg.png");
  writeFileSync(bgPath, bg.toBuffer("image/png"));

  type Layer = { path: string; x: number; y: number; enable: string };
  const layers: Layer[] = [];

  shown.forEach((speaker, i) => {
    if (speaker.intervals.length === 0) return;
    const tile = tiles[i]!;
    const scaled = Math.round(tile.d * 1.06);
    const pad = 22;
    const size = scaled + pad * 2;
    const canvas = createCanvas(size, size);
    const ctx = canvas.getContext("2d");
    const c = size / 2;
    // Soft glow, then the ring, then the slightly larger avatar on top.
    ctx.save();
    ctx.shadowColor = `hsla(${hue}, 80%, 65%, 0.75)`;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(c, c, scaled / 2 + 4, 0, Math.PI * 2);
    ctx.strokeStyle = `hsl(${hue}, 75%, 68%)`;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.restore();
    drawAvatar(ctx, avatars[i] ?? null, speaker.displayName, c, c, scaled, hue);
    const path = join(job.workDir, `speak-${i}.png`);
    writeFileSync(path, canvas.toBuffer("image/png"));
    layers.push({ path, x: Math.round(tile.cx - c), y: Math.round(tile.cy - c), enable: enableExpression(speaker.intervals) });
  });

  (job.captions ?? []).forEach((seg, i) => {
    if (seg.endMs <= 0 || seg.startMs >= durationMs) return;
    const rendered = renderCaptionPng(seg.text);
    if (!rendered) return;
    const path = join(job.workDir, `caption-${i}.png`);
    writeFileSync(path, rendered.png);
    layers.push({ path, x: rendered.x, y: rendered.y, enable: enableExpression([seg]) });
  });

  // ---- ffmpeg graph ----
  const args: string[] = ["-y", "-loop", "1", "-framerate", String(FPS), "-t", durationS, "-i", bgPath];
  for (const layer of layers) args.push("-i", layer.path);
  const audioInputs = job.speakers.filter((s) => s.stemPath);
  for (const speaker of audioInputs) args.push("-i", speaker.stemPath!);

  const graph: string[] = [];
  let last = "[0:v]";
  layers.forEach((layer, i) => {
    const out = `[v${i + 1}]`;
    graph.push(`${last}[${i + 1}:v]overlay=x=${layer.x}:y=${layer.y}:enable='${layer.enable}'${out}`);
    last = out;
  });
  graph.push(`${last}format=yuv420p[vout]`);

  const startS = (job.rangeStartMs / 1000).toFixed(3);
  const endS = (job.rangeEndMs / 1000).toFixed(3);
  const firstAudio = 1 + layers.length;
  if (audioInputs.length === 0) {
    graph.push(`anullsrc=r=48000:cl=mono,atrim=0:${durationS}[aout]`);
  } else {
    const labels = audioInputs.map((_, i) => {
      graph.push(`[${firstAudio + i}:a]atrim=start=${startS}:end=${endS},asetpts=PTS-STARTPTS,apad=whole_dur=${durationS}[a${i}]`);
      return `[a${i}]`;
    });
    graph.push(`${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0,alimiter=limit=0.95[aout]`);
  }

  const scriptPath = join(job.workDir, "graph.txt");
  writeFileSync(scriptPath, graph.join(";\n"));

  args.push(
    "-filter_complex_script", scriptPath,
    "-map", "[vout]",
    "-map", "[aout]",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-tune", "stillimage",
    "-crf", "21",
    "-pix_fmt", "yuv420p",
    "-r", String(FPS),
    "-g", String(FPS),
    "-c:a", "aac",
    "-b:a", "128k",
    "-ar", "48000",
    "-t", durationS,
    "-threads", "2",
    "-movflags", "+faststart",
    "-f", "mp4",
    job.outputPath,
  );

  await runFfmpeg(args, { timeoutMs: 10 * 60_000 });
}
