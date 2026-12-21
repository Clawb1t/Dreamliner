import { createHash } from "node:crypto";
import { fetchImageBuffer } from "../../../../core/imageFetch.js";
import { getLogger } from "../../../../core/logger.js";
import { analyseImage, type ImageAnalysis, type ImageWants } from "./analyse.js";
import { MAX_IMAGE_BYTES, type MessageImage } from "./sources.js";

/**
 * Downloads and checks images for the image rules. One picture is only ever downloaded and looked at
 * once per message however many rules want it, a picture seen recently is remembered by its contents
 * (reposts cost nothing), and the queue is capped so a flood of images can't pile up in memory.
 */

const log = getLogger("automod");
const CONCURRENT = 2;
const MAX_QUEUED = 120;
const MAX_QUEUED_PER_GUILD = 30;
const REMEMBER = 400;

export type ScannedImage = MessageImage & ImageAnalysis;

const remembered = new Map<string, ImageAnalysis>();
const waiting: (() => void)[] = [];
let active = 0;
let queued = 0;
const queuedByGuild = new Map<string, number>();
let lastFullWarning = 0;

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  else active += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next(); // Hands this slot straight over.
    else active -= 1;
  }
}

const covers = (known: ImageAnalysis, wants: ImageWants) => (!wants.codes || known.codes !== null) && (!wants.nudity || known.nudity !== null);

/** Checks an image that's already been downloaded, remembering the answer. */
export async function analyseBytes(bytes: Buffer, wants: ImageWants): Promise<ImageAnalysis> {
  const key = createHash("sha1").update(bytes).digest("base64");
  const known = remembered.get(key);
  if (known && covers(known, wants)) {
    remembered.delete(key);
    remembered.set(key, known);
    return known;
  }
  const missing = { codes: wants.codes && !known?.codes, nudity: wants.nudity && (known?.nudity ?? null) === null };
  const fresh = await analyseImage(bytes, missing);
  const merged: ImageAnalysis = {
    phash: fresh.phash,
    dhash: fresh.dhash,
    codes: fresh.codes ?? known?.codes ?? null,
    nudity: fresh.nudity ?? known?.nudity ?? null,
  };
  remembered.set(key, merged);
  if (remembered.size > REMEMBER) remembered.delete(remembered.keys().next().value!);
  return merged;
}

/** Looks at each image in turn. One that can't be fetched or read is skipped, never an error. */
export async function* scanImages(guildId: string, images: MessageImage[], wants: ImageWants): AsyncGenerator<ScannedImage> {
  const mine = queuedByGuild.get(guildId) ?? 0;
  const room = Math.min(MAX_QUEUED - queued, MAX_QUEUED_PER_GUILD - mine, images.length);
  if (room < images.length && Date.now() - lastFullWarning > 60_000) {
    lastFullWarning = Date.now();
    log.warn(`Image scanning is behind, so some images in guild ${guildId} weren't checked (${queued} waiting).`);
  }
  if (room <= 0) return;
  let left = room;
  queued += room;
  queuedByGuild.set(guildId, mine + room);
  const release = (count: number) => {
    left -= count;
    queued -= count;
    const now = (queuedByGuild.get(guildId) ?? count) - count;
    if (now > 0) queuedByGuild.set(guildId, now);
    else queuedByGuild.delete(guildId);
  };
  try {
    for (const image of images.slice(0, room)) {
      const result = await slot(async () => {
        const bytes = await fetchImageBuffer(image.url, { maxBytes: MAX_IMAGE_BYTES, timeoutMs: 12_000 });
        if (!bytes) return null;
        return analyseBytes(bytes, wants).catch((error: unknown) => {
          log.warn(`Couldn't check an image in guild ${guildId}: ${error instanceof Error ? error.message : error}`);
          return null;
        });
      });
      release(1);
      if (result) yield { ...image, ...result };
    }
  } finally {
    if (left > 0) release(left);
  }
}
