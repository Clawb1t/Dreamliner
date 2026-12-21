import type { GuildMember } from "discord.js";
import { IMAGE_RULE_IDS, type AutomodConfig, type AutomodRuleConfig } from "../../../../config/schemas/automod.js";
import { closestScamImageHash } from "../scamImageHashes.js";
import { closestGuildImage, isAllowedImage } from "../images/guildImages.js";
import { judgeCode } from "../images/codes.js";
import { scanImages, type ScannedImage } from "../images/scan.js";
import { avatarImage, messageImages } from "../images/sources.js";
import { isRuleIgnored } from "../ignores.js";
import { boolSetting, numSetting, type AutomodHit, type AutomodMessageContext, type Detector } from "./types.js";

/**
 * Image scanning. Four rules share one look at each image: the server's own blocked images, known
 * scam images, QR codes and nudity. The first rule to run does the downloading for all of them, and
 * only images from a channel and member those rules apply to are ever downloaded. The same checks can
 * look at the profile pictures of people joining (detectAvatar).
 */

export type ImageRuleId = (typeof IMAGE_RULE_IDS)[number];

export const DEFAULT_NUDITY_SCORE = 80;

/** How sure (0 to 100) the nudity check has to be, after the sensitivity setting. Mirrored on the site. */
export function nudityThreshold(rule: Pick<AutomodRuleConfig, "settings" | "sensitivity">): number {
  const raw = rule.settings.min_score;
  const base = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_NUDITY_SCORE;
  const shift = rule.sensitivity === "lenient" ? 10 : rule.sensitivity === "strict" ? -20 : 0;
  return Math.min(99, Math.max(30, Math.round(base + shift)));
}

/** Age-restricted channels are meant for this, so the nudity check leaves them alone unless told otherwise. */
function isAgeRestricted(channel: AutomodMessageContext["message"]["channel"]): boolean {
  if (channel.isThread?.()) return channel.parent !== null && "nsfw" in channel.parent && channel.parent.nsfw === true;
  return "nsfw" in channel && channel.nsfw === true;
}

/** The image rules that are on and apply to this member and channel. */
export function activeImageRules(ctx: AutomodMessageContext): Set<ImageRuleId> {
  const active = new Set<ImageRuleId>();
  for (const id of IMAGE_RULE_IDS) {
    const rule = ctx.config.rules[id];
    if (!rule?.enabled || isRuleIgnored(ctx.member, rule, ctx.message.channel)) continue;
    if (id === "image_nudity" && boolSetting(rule, "skip_age_restricted", true) && isAgeRestricted(ctx.message.channel)) continue;
    active.add(id);
  }
  return active;
}

async function scan(ctx: AutomodMessageContext): Promise<ScannedImage[]> {
  const guildId = ctx.message.guild?.id;
  const active = activeImageRules(ctx);
  if (!guildId || !active.size) return [];
  const { scan_stickers, scan_links } = ctx.config.image_scanning;
  const images = messageImages(ctx.message, { stickers: scan_stickers, links: scan_links, only: ctx.onlyLinkPreviews ? "link" : undefined });
  if (!images.length) return [];
  const out: ScannedImage[] = [];
  for await (const image of scanImages(guildId, images, { codes: active.has("image_qr"), nudity: active.has("image_nudity") })) {
    if (!isAllowedImage(guildId, image.phash)) out.push(image);
  }
  return out;
}

/** The message's images, looked at once and shared by every image rule. */
function scanned(ctx: AutomodMessageContext): Promise<ScannedImage[]> {
  return ((ctx.cache ??= {}).images ??= scan(ctx));
}

type Finding = { reason: string; detail?: string };
type Check = (image: ScannedImage, rule: AutomodRuleConfig, config: AutomodConfig, guildId: string) => Finding | null | Promise<Finding | null>;

async function judge(ruleId: ImageRuleId, image: ScannedImage, rule: AutomodRuleConfig, config: AutomodConfig, guildId: string): Promise<AutomodHit | null> {
  const found = await CHECKS[ruleId](image, rule, config, guildId);
  return found && { ruleId, ...found, image: { phash: image.phash, source: image.source } };
}

const detector = (ruleId: ImageRuleId): Detector => async (ctx, rule) => {
  if (ctx.kind !== "message" || !ctx.message.guild || !activeImageRules(ctx).has(ruleId)) return null;
  for (const image of await scanned(ctx)) {
    const hit = await judge(ruleId, image, rule, ctx.config, ctx.message.guild.id);
    if (hit) return hit;
  }
  return null;
};

const maxDistance = (rule: AutomodRuleConfig) => Math.min(20, Math.max(0, numSetting(rule, "phash_max_distance", 5)));

const checkBlocked: Check = (image, rule, _config, guildId) => {
  const closest = image.phash ? closestGuildImage(guildId, image.phash, "block") : null;
  if (!closest || closest.distance > maxDistance(rule)) return null;
  return { reason: "Blocked image", detail: closest.image.label || undefined };
};

const checkScam: Check = async (image, rule) => {
  const closest = await closestScamImageHash(image);
  if (!closest || closest.distance > maxDistance(rule)) return null;
  return { reason: "Known scam image", detail: closest.entry.label || undefined };
};

const checkQrCode: Check = async (image, rule, config) => {
  for (const text of image.codes ?? []) {
    const verdict = await judgeCode(text, rule, config);
    if (verdict) return verdict;
  }
  return null;
};

const checkNudity: Check = (image, rule) => {
  const score = image.nudity === null ? null : Math.round(image.nudity * 100);
  if (score === null || score < nudityThreshold(rule)) return null;
  return { reason: "Nudity in an image", detail: `${score}% likely` };
};

const CHECKS: Record<ImageRuleId, Check> = {
  image_blocked: checkBlocked,
  image_scan: checkScam,
  image_qr: checkQrCode,
  image_nudity: checkNudity,
};

export const detectBlockedImage = detector("image_blocked");
export const detectScamImage = detector("image_scan");
export const detectQrCode = detector("image_qr");
export const detectNudity = detector("image_nudity");

/** Runs whichever image checks are on over the profile picture of someone who just joined. */
export async function detectAvatar(member: GuildMember, config: AutomodConfig): Promise<AutomodHit | null> {
  if (!config.image_scanning.scan_avatars) return null;
  const active = IMAGE_RULE_IDS.filter((id) => config.rules[id]?.enabled && !isRuleIgnored(member, config.rules[id]));
  const picture = active.length ? avatarImage(member.user) : null;
  if (!picture) return null;
  const guildId = member.guild.id;
  for await (const image of scanImages(guildId, [picture], { codes: active.includes("image_qr"), nudity: active.includes("image_nudity") })) {
    if (isAllowedImage(guildId, image.phash)) continue;
    for (const id of active) {
      const hit = await judge(id, image, config.rules[id]!, config, guildId);
      if (hit) return hit;
    }
  }
  return null;
}
