import type { Guild } from "discord.js";
import { and, eq } from "drizzle-orm";
import { zImageDailySend, type ImageDailySend, type ImageSource } from "../config/schemas/images.js";
import { getDb } from "../db/client.js";
import { imageDailySends } from "../db/schema.js";
import { postDailySend } from "../plugins/images/functions/daily.js";
import { renderDailyPost, type DailyPost } from "../plugins/images/functions/dailyMessage.js";
import { fetchImages, type ImageResult } from "../plugins/images/functions/sources.js";
import { SlidingWindowLimiter } from "./rateLimit.js";

/** Sample images are shared by every preview, so typing in the editor never calls the image sites. */
const SAMPLE_TTL_MS = 30 * 60_000;
const samples = new Map<ImageSource, { at: number; images: ImageResult[] }>();
/** "Show another image" does call them, so it's limited per person. */
const freshLimit = new SlidingWindowLimiter(20, 60_000);

async function sampleImages(source: ImageSource, count: number, fresh: boolean): Promise<ImageResult[]> {
  const hit = samples.get(source);
  if (!fresh && hit && hit.images.length >= count && Date.now() - hit.at < SAMPLE_TTL_MS) return hit.images.slice(0, count);
  try {
    const images = await fetchImages(source, count);
    // A source can hand out the same picture twice; top up from the last sample instead of asking again.
    const all = [...images, ...(hit?.images ?? [])].filter((image, i, list) => list.findIndex((other) => other.url === image.url) === i);
    samples.set(source, { at: Date.now(), images: all.slice(0, 8) });
    return all.slice(0, count);
  } catch {
    return hit?.images.slice(0, count) ?? [];
  }
}

function readSend(value: unknown): ImageDailySend {
  const parsed = zImageDailySend.safeParse(value);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Those settings aren't valid.");
  return parsed.data;
}

/** The number the next post will have. */
function nextCount(guildId: string, sendId: number): number {
  const row = getDb()
    .select({ sentCount: imageDailySends.sentCount })
    .from(imageDailySends)
    .where(and(eq(imageDailySends.guildId, guildId), eq(imageDailySends.sendId, sendId)))
    .get();
  return (row?.sentCount ?? 0) + 1;
}

/** The post exactly as it would be built now, for the dashboard to draw. */
export async function previewDailyImage(guild: Guild, userId: string, body: { send?: unknown; fresh?: unknown }): Promise<{ post: DailyPost }> {
  const send = readSend(body.send);
  const fresh = body.fresh === true && freshLimit.take(userId).ok;
  const images = await sampleImages(send.source, send.message.image_count, fresh);
  return {
    post: renderDailyPost(send, images, {
      guild,
      channelId: send.channel_id || undefined,
      count: nextCount(guild.id, send.id),
      now: new Date(),
    }),
  };
}

/** Posts one to its channel now. It isn't counted and doesn't replace today's post. */
export async function testDailyImage(guild: Guild, body: { send?: unknown }): Promise<{ ok: boolean; detail: string }> {
  try {
    const send = readSend(body.send);
    if (!send.channel_id) return { ok: false, detail: "Pick a channel first." };
    const { channelName, usedCustomSender } = await postDailySend(guild, send, nextCount(guild.id, send.id), { test: true });
    const note = send.message.sender.enabled && !usedCustomSender ? " It was posted as Dreamliner, because the custom name needs Manage Webhooks." : "";
    return { ok: true, detail: `Posted in #${channelName}, without pings or a thread.${note}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "The test couldn't be posted." };
  }
}
