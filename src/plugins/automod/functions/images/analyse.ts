import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import type { InferenceSession } from "onnxruntime-node";
import { offloaded } from "../../../../core/offload.js";
import { loadImageSafe } from "../../../../core/safeImage.js";
import { computeDHash, imagePrint, PRINT_INPUT } from "../imageHash.js";

/**
 * Looks at one image and reports what's in it: its fingerprint, any QR code, and how likely it is to
 * be nudity. Runs on its own worker thread (decoding and the model would freeze the bot for a tenth
 * of a second per image), and the worker stops after ten quiet minutes, giving its memory back.
 * Nothing is saved, and nothing leaves the bot.
 */

export type ImageWants = { codes: boolean; nudity: boolean };
export type ImageAnalysis = {
  /** 64-bit perceptual fingerprint (imagePrint), or null when the picture is too plain for one. */
  phash: string | null;
  /** The older fingerprint (computeDHash), which the shared scam list's first entries were made with. */
  dhash: string | null;
  /** What the QR codes in the image say. Null when it wasn't asked for. */
  codes: string[] | null;
  /** 0 to 1. Null when it wasn't asked for, or the image is too small to judge. */
  nudity: number | null;
};

const MODEL_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "assets", "models", "nsfw-image-detection", "model.onnx");
const MODEL_SIDE = 384;
/** Larger than any phone camera, and small enough to shrink without much memory. */
const MAX_PIXELS = 110_000_000;
const MAX_CODE_SIDE = 1400;
/** Moments of an animated image to look at, spread across it. */
const MAX_FRAMES = 4;
const MAX_FRAME_INDEX = 300;
/** Model runs per image (frames, and parts of very long images). */
const MAX_LOOKS = 6;
const MIN_SIDE_TO_JUDGE = 48;

let session: Promise<InferenceSession> | null = null;

function loadModel(): Promise<InferenceSession> {
  session ??= (async () => {
    const ort = await import("onnxruntime-node");
    return ort.InferenceSession.create(await readFile(MODEL_PATH), {
      executionProviders: ["cpu"],
      // One thread: this shouldn't compete with the rest of the bot for the processor.
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
    });
  })();
  session.catch(() => {
    session = null;
  });
  return session;
}

async function loadSharp() {
  const { default: sharp } = await import("sharp");
  sharp.concurrency(1);
  sharp.cache(false);
  return sharp;
}

type Region = { left: number; top: number; width: number; height: number };

/** The whole picture, plus overlapping squares along it when it's very long (squashing hides detail). */
export function regionsToCheck(width: number, height: number): (Region | null)[] {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (short < MIN_SIDE_TO_JUDGE || long / short < 1.9) return [null];
  const count = Math.min(4, Math.ceil(long / short));
  const step = (long - short) / (count - 1);
  const squares = Array.from({ length: count }, (_, i): Region => {
    const offset = Math.round(i * step);
    return width >= height ? { left: offset, top: 0, width: short, height: short } : { left: 0, top: offset, width: short, height: short };
  });
  return [null, ...squares];
}

/** Which frames of an animation to look at: the first, the last, and evenly between. */
export function framesToCheck(pages: number): number[] {
  const last = Math.min(pages, MAX_FRAME_INDEX) - 1;
  if (last <= 0) return [0];
  const count = Math.min(MAX_FRAMES, last + 1);
  return [...new Set(Array.from({ length: count }, (_, i) => Math.round((i * last) / (count - 1))))];
}

async function scoreNudity(rgb: Buffer): Promise<number> {
  const ort = await import("onnxruntime-node");
  const model = await loadModel();
  const size = MODEL_SIDE * MODEL_SIDE;
  const input = new Float32Array(size * 3);
  for (let i = 0; i < size; i++) {
    for (let c = 0; c < 3; c++) input[c * size + i] = rgb[i * 3 + c]! / 127.5 - 1;
  }
  const result = await model.run({ input: new ort.Tensor("float32", input, [1, 3, MODEL_SIDE, MODEL_SIDE]) });
  const [nsfw, safe] = result.logits!.data as Float32Array;
  return 1 / (1 + Math.exp(safe! - nsfw!));
}

/** One flat colour: nothing to see, but the model reads a blank skin tone as a coin toss. */
export function isBlank(rgb: Uint8Array): boolean {
  let sum = 0;
  let squares = 0;
  const count = rgb.length / 3;
  for (let i = 1; i < rgb.length; i += 3) {
    sum += rgb[i]!;
    squares += rgb[i]! ** 2;
  }
  return squares / count - (sum / count) ** 2 < 16;
}

async function analyseImageImpl(bytes: Uint8Array, wants: ImageWants): Promise<ImageAnalysis> {
  let buffer: Buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sharp = await loadSharp();
  const options = { limitInputPixels: MAX_PIXELS, failOn: "none" as const };
  let meta = await sharp(buffer, options).metadata().catch(() => null);
  if (!meta) {
    // Formats sharp doesn't read (BMP): decode with the canvas library, then carry on as a PNG.
    const image = await loadImageSafe(buffer);
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    buffer = canvas.toBuffer("image/png");
    meta = await sharp(buffer, options).metadata();
  }
  if (meta.format === "svg" || meta.format === "pdf") throw new Error("Not a picture.");

  const out: ImageAnalysis = { phash: null, dhash: null, codes: wants.codes ? [] : null, nudity: null };

  const grey = await sharp(buffer, options)
    .resize(PRINT_INPUT, PRINT_INPUT, { fit: "fill", kernel: "mitchell", fastShrinkOnLoad: false })
    .flatten({ background: "#ffffff" })
    .greyscale()
    .raw()
    .toBuffer();
  out.phash = imagePrint(grey);
  // Made exactly as the scam list's older entries were, from the original where it's safe to decode.
  out.dhash = await computeDHash(buffer).catch(async () =>
    computeDHash(await sharp(buffer, options).resize(2000, 2000, { fit: "inside", withoutEnlargement: true }).png().toBuffer()).catch(() => null),
  );

  const width = meta.width ?? 0;
  const height = meta.pageHeight ?? meta.height ?? 0;
  let looks = 0;
  for (const page of framesToCheck(meta.pages ?? 1)) {
    const frame = () => sharp(buffer, { ...options, page }).autoOrient();

    if (out.codes) {
      const { default: jsQR } = await import("jsqr");
      const decode = ((jsQR as unknown as { default?: typeof jsQR }).default ?? jsQR) as unknown as (
        data: Uint8ClampedArray,
        width: number,
        height: number,
      ) => { data: string } | null;
      const { data, info } = await frame()
        .flatten({ background: "#ffffff" })
        .toColourspace("srgb")
        .resize(MAX_CODE_SIDE, MAX_CODE_SIDE, { fit: "inside", withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const code = decode(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
      const text = code?.data.trim();
      if (text && !out.codes.includes(text)) out.codes.push(text.slice(0, 1000));
    }

    if (wants.nudity && Math.min(width, height) >= MIN_SIDE_TO_JUDGE) {
      // Photos can carry a rotation; the regions are measured on the picture as it's shown.
      const turned = meta.autoOrient?.width && !(meta.pages && meta.pages > 1) ? meta.autoOrient : { width, height };
      for (const region of regionsToCheck(turned.width, turned.height)) {
        if (looks >= MAX_LOOKS || (out.nudity ?? 0) >= 0.98) break;
        looks += 1;
        let picture = frame();
        if (region) picture = picture.extract(region);
        const rgb = await picture
          .flatten({ background: "#ffffff" })
          .toColourspace("srgb")
          .resize(MODEL_SIDE, MODEL_SIDE, { fit: "fill", kernel: "cubic" })
          .raw()
          .toBuffer();
        out.nudity = Math.max(out.nudity ?? 0, isBlank(rgb) ? 0 : await scoreNudity(rgb));
      }
    }
  }
  return out;
}

export const analyseImage = offloaded("plugins/automod/functions/images/analyse", "analyseImage", analyseImageImpl, {
  timeoutMs: 25_000,
  mainThreadFallback: false,
  stopOnTimeout: true,
  pool: { name: "images", size: 1, idleMs: 10 * 60_000 },
});
