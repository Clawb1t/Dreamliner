import { zAutomodRuleConfig } from "../config/schemas/automod.js";
import { getLogger } from "../core/logger.js";
import type { ImageAnalysis, ImageWants } from "../plugins/automod/functions/images/analyse.js";
import { judgeCode } from "../plugins/automod/functions/images/codes.js";
import {
  addGuildImage,
  closestGuildImage,
  GuildImageError,
  isAllowedImage,
  listGuildImages,
  MAX_GUILD_IMAGES,
  removeGuildImage,
  type GuildImage,
} from "../plugins/automod/functions/images/guildImages.js";
import { analyseBytes } from "../plugins/automod/functions/images/scan.js";
import { closestScamImageHash } from "../plugins/automod/functions/scamImageHashes.js";

/** Automod's Image scanning page: the server's own image lists, and its "Test an image" box. */

export { GuildImageError };
const log = getLogger("automod");
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

async function analyse(input: unknown, wants: ImageWants): Promise<ImageAnalysis> {
  if (typeof input !== "string" || !input) throw new GuildImageError("Choose an image first.");
  const bytes = Buffer.from(input.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, ""), "base64");
  if (!bytes.length) throw new GuildImageError("Choose an image first.");
  if (bytes.length > MAX_UPLOAD_BYTES) throw new GuildImageError("That image is too large (8 MB at most).");
  return analyseBytes(bytes, wants).catch((error: unknown) => {
    log.warn(`Couldn't read an image from the dashboard: ${error instanceof Error ? error.message : error}`);
    throw new GuildImageError("Could not read that as an image.");
  });
}

const publicImage = ({ id, kind, label, createdAt }: GuildImage) => ({ id, kind, label, createdAt: new Date(createdAt).toISOString() });

export function listWebAutomodImages(guildId: string) {
  return { images: listGuildImages(guildId).map(publicImage), max: MAX_GUILD_IMAGES };
}

export async function addWebAutomodImage(
  guildId: string,
  userId: string,
  input: { imageBase64?: unknown; label?: unknown; kind?: unknown },
): Promise<GuildImage> {
  const { phash } = await analyse(input.imageBase64, { codes: false, nudity: false });
  return addGuildImage(guildId, {
    phash,
    kind: input.kind === "allow" ? "allow" : "block",
    label: typeof input.label === "string" ? input.label : "",
    addedBy: userId,
  });
}

export function removeWebAutomodImage(guildId: string, id: string): boolean {
  return removeGuildImage(guildId, id);
}

/** Raw results for each check; the page compares them with the settings being edited. Nothing is kept. */
export async function testWebAutomodImage(guildId: string, image: unknown) {
  const result = await analyse(image, { codes: true, nudity: true });
  const rule = zAutomodRuleConfig.parse({ settings: { mode: "risky", invites: true } });
  const codes: { text: string; risk: string | null }[] = [];
  for (const text of result.codes ?? []) {
    const verdict = await judgeCode(text, rule, { rules: {} });
    codes.push({ text: text.slice(0, 200), risk: verdict ? verdict.reason : null });
  }
  const blocked = result.phash ? closestGuildImage(guildId, result.phash, "block") : null;
  const scam = await closestScamImageHash(result);
  return {
    nudity: result.nudity === null ? null : Math.round(result.nudity * 100),
    codes,
    blocked: blocked ? { label: blocked.image.label, distance: blocked.distance } : null,
    scam: scam ? { label: scam.entry.label, distance: scam.distance } : null,
    allowed: isAllowedImage(guildId, result.phash),
  };
}
