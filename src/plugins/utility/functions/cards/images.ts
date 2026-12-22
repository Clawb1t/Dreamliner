import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

/**
 * Card pictures. The art in assets/planes/ is the finished card, so nothing is drawn on it: it's only
 * resized, since the originals are several megabytes each. File names never change what they show
 * (uploads are named after their contents), so a resized copy can be kept for good.
 */

const CARD_IMAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "assets", "planes");
const NAME = /^[\w.-]+\.(png|jpe?g|webp|gif)$/i;
const WIDTH = 640;
const MAX_CACHED = 200;

const cache = new Map<string, Promise<Buffer>>();

export function isCardImage(imageKey: unknown): imageKey is string {
  return typeof imageKey === "string" && NAME.test(imageKey) && !imageKey.includes("..") && existsSync(join(CARD_IMAGES_DIR, imageKey));
}

export function listCardImages(): string[] {
  return existsSync(CARD_IMAGES_DIR) ? readdirSync(CARD_IMAGES_DIR).filter((file) => NAME.test(file)) : [];
}

/** A card's picture as a WebP, 640 pixels wide, or null when there's no such file. */
export async function cardImage(imageKey: string): Promise<Buffer | null> {
  let image = cache.get(imageKey);
  if (!image) {
    if (!isCardImage(imageKey)) return null;
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    image = sharp(join(CARD_IMAGES_DIR, imageKey)).resize({ width: WIDTH, withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
    cache.set(imageKey, image);
  }
  try {
    return await image;
  } catch {
    cache.delete(imageKey);
    return null;
  }
}

/** Saves an uploaded picture and returns its file name. Throws when it isn't an image. */
export async function saveCardImage(upload: Buffer): Promise<string> {
  const png = await sharp(upload).rotate().resize({ width: 1600, height: 2400, fit: "inside", withoutEnlargement: true }).png().toBuffer();
  const imageKey = `u_${createHash("sha1").update(png).digest("hex").slice(0, 16)}.png`;
  await mkdir(CARD_IMAGES_DIR, { recursive: true });
  await writeFile(join(CARD_IMAGES_DIR, imageKey), png);
  return imageKey;
}
