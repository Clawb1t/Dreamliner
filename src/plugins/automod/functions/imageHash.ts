import { loadImageSafe } from "../../../core/safeImage.js";
import { createCanvas } from "@napi-rs/canvas";

/**
 * 64-bit difference hash (dHash), returned as 16 lowercase hex chars.
 *
 * dHash resizes the image to 9x8 grayscale pixels and records, for each row, whether
 * each pixel is brighter than the one to its right (64 bits total). It's not a
 * cryptographic hash. It's a *perceptual* one: near-identical images (recompressed,
 * lightly cropped/resized, re-watermarked) land on hashes a small Hamming distance
 * apart, which is exactly what "the same scam template reposted again" looks like.
 * No native deps beyond @napi-rs/canvas, already a project dependency.
 */
export async function computeDHash(buffer: Buffer): Promise<string> {
  const image = await loadImageSafe(buffer);
  const width = 9;
  const height = 8;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);

  const gray: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    gray.push(0.299 * r + 0.587 * g + 0.114 * b);
  }

  let bits = 0n;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width - 1; col++) {
      const left = gray[row * width + col]!;
      const right = gray[row * width + col + 1]!;
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }

  return bits.toString(16).padStart(16, "0");
}

const PRINT_SIDE = 32;
const PRINT_BITS = 8;
/** Pictures with less contrast than this (blank, one flat colour) have nothing to recognise them by. */
const MIN_CONTRAST = 4;
const COSINES = Array.from({ length: PRINT_BITS }, (_, u) =>
  Float64Array.from({ length: PRINT_SIDE }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * PRINT_SIDE))),
);

/** Side of the greyscale square imagePrint reads. */
export const PRINT_INPUT = 256;

/**
 * 64-bit frequency fingerprint (pHash) of a greyscale 256x256 copy of a picture, or null when the
 * picture is too plain to recognise. It keeps the broad light and dark shapes and ignores detail, so
 * a resized or recompressed copy lands within about 4 of the original, where computeDHash above can
 * drift by 20 or more. computeDHash stays because the shared scam list's older entries only have that.
 */
export function imagePrint(grey: Uint8Array): string | null {
  const step = PRINT_INPUT / PRINT_SIDE;
  const small = new Float64Array(PRINT_SIDE * PRINT_SIDE);
  let sum = 0;
  let squares = 0;
  for (let y = 0; y < PRINT_INPUT; y++) {
    for (let x = 0; x < PRINT_INPUT; x++) {
      const value = grey[y * PRINT_INPUT + x]!;
      sum += value;
      squares += value * value;
      small[Math.floor(y / step) * PRINT_SIDE + Math.floor(x / step)]! += value;
    }
  }
  const count = PRINT_INPUT * PRINT_INPUT;
  if (Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2)) < MIN_CONTRAST) return null;

  const strengths: number[] = [];
  for (let v = 0; v < PRINT_BITS; v++) {
    for (let u = 0; u < PRINT_BITS; u++) {
      let strength = 0;
      for (let y = 0; y < PRINT_SIDE; y++) {
        for (let x = 0; x < PRINT_SIDE; x++) strength += small[y * PRINT_SIDE + x]! * COSINES[v]![y]! * COSINES[u]![x]!;
      }
      strengths.push(strength);
    }
  }
  // The first one is only the overall brightness, so it doesn't get a say in the midpoint.
  const middle = strengths.slice(1).sort((a, b) => a - b)[31]!;
  let bits = 0n;
  for (const strength of strengths) bits = (bits << 1n) | (strength > middle ? 1n : 0n);
  return bits.toString(16).padStart(16, "0");
}

/** Hamming distance between two 64-bit hex hashes (0 = identical, 64 = maximally different). */
export function hammingDistance(a: string, b: string): number {
  const av = BigInt(`0x${a}`);
  const bv = BigInt(`0x${b}`);
  let x = av ^ bv;
  let count = 0;
  while (x > 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

export function isValidPhash(value: string): boolean {
  return /^[0-9a-f]{16}$/i.test(value);
}
