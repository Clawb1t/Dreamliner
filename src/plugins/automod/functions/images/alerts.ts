import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Guild,
  type Message,
  type MessageCreateOptions,
  type User,
} from "discord.js";
import type { AutomodConfig, AutomodRuleConfig } from "../../../../config/schemas/automod.js";
import { fetchGuildTextChannel } from "../../../../core/guildChannel.js";
import { buildLogPayload } from "../../../../core/logging/container.js";
import { LOG_EMOJI } from "../../../../core/logging/emojis.js";
import { getLogger } from "../../../../core/logger.js";
import { resultReply } from "../../../../core/responses.js";
import { AUTOMOD_RULE_META } from "../../catalog.js";
import { boolSetting, type AutomodHit } from "../detectors/types.js";
import { addGuildImage, GuildImageError } from "./guildImages.js";

/**
 * Staff alerts for image hits: a post in the server's alert channel saying who, where, what was
 * found and what Automod did, with buttons to delete the message, block the picture for good, or
 * mark it as fine. The picture itself is never reposted.
 */

const log = getLogger("automod");
export const IMAGE_ALERT_PREFIX = "amimg:";

const SOURCE_LABEL = { upload: "Uploaded image", sticker: "Sticker", link: "Link preview", avatar: "Profile picture, on joining" } as const;

export function imageAlertButtons(input: {
  phash: string | null;
  /** The message, unless it was a profile picture. */
  message: { channelId: string; id: string } | null;
  deleted: boolean;
  blocked: boolean;
}): ActionRowBuilder<ButtonBuilder> | null {
  const row = new ActionRowBuilder<ButtonBuilder>();
  const id = (action: string) => `${IMAGE_ALERT_PREFIX}${action}:${input.phash ?? "-"}:${input.message?.channelId ?? "0"}:${input.message?.id ?? "0"}`;
  if (input.message && !input.deleted) row.addComponents(new ButtonBuilder().setCustomId(id("delete")).setLabel("Delete message").setStyle(ButtonStyle.Danger));
  if (input.phash) {
    if (!input.blocked) row.addComponents(new ButtonBuilder().setCustomId(id("block")).setLabel("Block this image").setStyle(ButtonStyle.Secondary));
    row.addComponents(new ButtonBuilder().setCustomId(id("allow")).setLabel("It's fine, allow it").setStyle(ButtonStyle.Secondary));
  }
  return row.components.length ? row : null;
}

export async function sendImageAlert(input: {
  guild: Guild;
  user: User;
  /** Left out for a joining member's profile picture. */
  message?: Message;
  config: AutomodConfig;
  rule: AutomodRuleConfig;
  hit: AutomodHit;
  outcome: { action: string; deleted: boolean };
}): Promise<void> {
  const { guild, user, message, config, rule, hit, outcome } = input;
  const { alert_channel_id, alert_role_id } = config.image_scanning;
  if (!alert_channel_id || !hit.image || !boolSetting(rule, "alert_staff", true)) return;
  const channel = await fetchGuildTextChannel(guild.client, guild.id, alert_channel_id);
  if (!channel) return;

  const ruleName = AUTOMOD_RULE_META.find((meta) => meta.id === hit.ruleId)?.name ?? hit.ruleId;
  const payload = buildLogPayload({
    title: `${LOG_EMOJI.modModerate} ${hit.reason}`,
    // Never the profile picture that was just caught.
    avatarUrl: hit.image.source === "avatar" ? user.defaultAvatarURL : user.displayAvatarURL({ size: 128 }),
    information: [
      `Member: <@${user.id}> (\`${user.id}\`)`,
      ...(message ? [`Channel: <#${message.channel.id}>`] : []),
      `Check: **${ruleName}**`,
      ...(hit.detail ? [`Result: **${hit.detail}**`] : []),
      `Found in: **${SOURCE_LABEL[hit.image.source]}**`,
      `Automod did: **${outcome.action}**`,
    ],
    buttons: !message || outcome.deleted
      ? undefined
      : [{ label: "Jump to message", url: message.url, style: "link", emoji: "<:icons_link:1544417328597434500>" }],
  });
  const buttons = imageAlertButtons({
    phash: hit.image.phash,
    message: message ? { channelId: message.channel.id, id: message.id } : null,
    deleted: outcome.deleted,
    blocked: hit.ruleId === "image_blocked",
  });
  const role = alert_role_id && guild.roles.cache.has(alert_role_id) ? alert_role_id : null;
  const components = [
    ...(role ? [{ type: ComponentType.TextDisplay as const, content: `<@&${role}>` }] : []),
    ...(payload.components ?? []),
    ...(buttons ? [buttons.toJSON()] : []),
  ];
  await channel
    .send({ ...payload, components, allowedMentions: { parse: [], roles: role ? [role] : [] } } as MessageCreateOptions)
    .catch((error: unknown) =>
      log.warn(`Couldn't post an image alert in guild ${guild.id}: ${error instanceof Error ? error.message : error}`),
    );
}

export async function handleImageAlertButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(IMAGE_ALERT_PREFIX) || !interaction.inCachedGuild()) return false;
  const [action, phash, channelId, messageId] = interaction.customId.slice(IMAGE_ALERT_PREFIX.length).split(":");
  const { guild, member, user } = interaction;

  if (action === "delete") {
    const channel = await fetchGuildTextChannel(interaction.client, guild.id, channelId);
    if (!channel || !("permissionsFor" in channel) || !channel.permissionsFor(member).has(PermissionFlagsBits.ManageMessages)) {
      await interaction.reply(resultReply("Can't delete that", "You need Manage Messages in that channel.", true, { tone: "error" }));
      return true;
    }
    const target = await channel.messages.fetch(messageId ?? "").catch(() => null);
    const deleted = target
      ? await target.delete().then(
          () => true,
          () => false,
        )
      : true;
    await interaction.reply(
      deleted
        ? resultReply(target ? "Message deleted" : "Already gone", target ? "The message has been deleted." : "That message isn't there any more.", true)
        : resultReply("Couldn't delete it", "Dreamliner needs Manage Messages in that channel.", true, { tone: "error" }),
    );
    return true;
  }

  if (action === "block" || action === "allow") {
    // These change the server's Automod lists, so they need what the dashboard needs.
    if (!member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply(resultReply("Not allowed", "You need Manage Server to change this server's image lists.", true, { tone: "error" }));
      return true;
    }
    try {
      const label = `From an alert, ${new Date().toISOString().slice(0, 10)}`;
      addGuildImage(guild.id, { phash: phash ?? "", kind: action, label, addedBy: user.id });
    } catch (error) {
      if (!(error instanceof GuildImageError)) throw error;
      await interaction.reply(resultReply("Nothing changed", error.message, true));
      return true;
    }
    await interaction.reply(
      action === "block"
        ? resultReply("Image blocked", "Automod's Blocked images check will catch reposts of it. Make sure that check is turned on.", true)
        : resultReply("Image allowed", "Image scanning will leave this picture alone in this server.", true),
    );
    return true;
  }
  return false;
}
