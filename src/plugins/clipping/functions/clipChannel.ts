/**
 * Posts new public clips in the server's clip channel (`clip_channel_id`, with
 * `post_public_clips` on): the video attached when it fits the server's upload limit, otherwise
 * a link to the clip page. The channel id comes from config, so it only resolves to a channel in
 * the clip's own server (fetchGuildTextChannel).
 */

import { AttachmentBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, GuildPremiumTier, type Client } from "discord.js";
import { and, asc, eq, isNull } from "drizzle-orm";
import { configManager } from "../../../config/manager.js";
import { zClippingConfig } from "../../../config/schemas/clipping.js";
import { getDb } from "../../../db/client.js";
import { voiceClipParticipants, voiceClips } from "../../../db/schema.js";
import { getClipUrl } from "../../../core/docsUrl.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { buildResultEmbed } from "../../../core/embeds.js";
import { containerReply, guildResultOptions } from "../../../core/responses.js";
import { getLogger } from "../../../core/logger.js";
import { clipVideoPath, fileExists } from "./clipAssets.js";

const log = getLogger("clipping");

/** Discord's upload limit by boost tier, less a little room for the request itself. */
export function uploadLimitBytes(tier: GuildPremiumTier): number {
  const mb = tier === GuildPremiumTier.Tier3 ? 100 : tier === GuildPremiumTier.Tier2 ? 50 : 10;
  return mb * 1024 * 1024 - 256 * 1024;
}

export function formatClipLength(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

export async function postClipToChannel(client: Client, clipId: string): Promise<void> {
  const db = getDb();
  const clip = (await db.select().from(voiceClips).where(and(eq(voiceClips.id, clipId), isNull(voiceClips.deletedAt))).limit(1).all())[0];
  if (!clip || clip.privacy !== "public") return;

  const guildConfig = await configManager.getEffectiveConfig(clip.guildId);
  if (!pluginEnabled(guildConfig, "clipping")) return;
  const parsed = zClippingConfig.safeParse(guildConfig.plugins.clipping?.config ?? {});
  if (!parsed.success || !parsed.data.clip_channel_id || !parsed.data.post_public_clips) return;

  const channel = await fetchGuildTextChannel(client, clip.guildId, parsed.data.clip_channel_id);
  if (!channel || !("guild" in channel) || !channel.guild) return;

  const participants = await db
    .select()
    .from(voiceClipParticipants)
    .where(and(eq(voiceClipParticipants.clipId, clipId), isNull(voiceClipParticipants.removedAt)))
    .orderBy(asc(voiceClipParticipants.id))
    .all();

  const names = participants.map((p) => `<@${p.userId}>`);
  const who = names.length > 8 ? `${names.slice(0, 8).join(", ")} and ${names.length - 8} more` : names.join(", ");
  const title = clip.title.trim() || "Voice clip";
  const details = [`**${title}**`, `${formatClipLength(clip.durationMs)}${who ? ` with ${who}` : ""}`].join("\n");

  const path = clipVideoPath(clip.guildId, clipId);
  const attach = fileExists(path) && clip.byteSize > 0 && clip.byteSize <= uploadLimitBytes(channel.guild.premiumTier);
  const options = guildResultOptions(client, guildConfig, {
    tone: "neutral",
    emoji: "<:icons_mic:1544417343252201552>",
    imageURL: attach ? "attachment://clip.mp4" : undefined,
  });
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open clip").setURL(getClipUrl(clipId)),
  );
  const payload = containerReply(buildResultEmbed(title, details, options), false, [row]);

  try {
    await channel.send({
      components: payload.components,
      flags: payload.flags,
      allowedMentions: { parse: [] },
      files: attach ? [new AttachmentBuilder(path, { name: "clip.mp4" })] : [],
    } as Parameters<typeof channel.send>[0]);
  } catch (err) {
    log.warn(`Couldn't post clip ${clipId} in the clip channel of guild ${clip.guildId}:`, err);
  }
}
