/**
 * The recording panel: while a voice channel is being recorded, a message in that voice
 * channel's own text chat with "Clip 30s / 1m / 2m / 5m" buttons (only lengths up to
 * clip_max_seconds) and "Stop recording". It changes to a short note when recording stops and is
 * removed when the bot leaves. A Clip button counts as /clip (can_clip), Stop as /clipping stop.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  type ButtonInteraction,
  type GuildMember,
} from "discord.js";
import { configManager } from "../../../config/manager.js";
import { zClippingConfig } from "../../../config/schemas/clipping.js";
import { buildResultEmbed } from "../../../core/embeds.js";
import { resolveEphemeral } from "../../../core/ephemeral.js";
import { getLogger } from "../../../core/logger.js";
import { hasPermission, resolveEffectivePluginConfig } from "../../../core/permissionRoles.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { containerEdit, containerReply, deferReplyOptions, guildResultOptions, resultReply } from "../../../core/responses.js";
import { translatorFor } from "../../../i18n/index.js";
import { exportClipAndReply, PANEL_CLIP_SECONDS, pluginNumber } from "./clipActions.js";
import { getSession, onClipSessionEvent, stopRecording, type ClipSession } from "./session.js";
import { suppressAutoRecord } from "./autoRecord.js";
import { pluginDisplayName } from "../../../core/helpCategories.js";

const log = getLogger("clipping");

export const CLIP_PANEL_PREFIX = "clippanel:";

const LENGTH_LABELS: Record<number, string> = { 30: "Clip 30s", 60: "Clip 1m", 120: "Clip 2m", 300: "Clip 5m" };

export function panelLengths(maxSeconds: number): number[] {
  return PANEL_CLIP_SECONDS.filter((s) => s <= maxSeconds);
}

function panelRow(maxSeconds: number): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  for (const seconds of panelLengths(maxSeconds)) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`${CLIP_PANEL_PREFIX}clip:${seconds}`).setStyle(ButtonStyle.Secondary).setLabel(LENGTH_LABELS[seconds] ?? `Clip ${seconds}s`),
    );
  }
  row.addComponents(new ButtonBuilder().setCustomId(`${CLIP_PANEL_PREFIX}stop`).setStyle(ButtonStyle.Danger).setLabel("Stop recording"));
  return row;
}

/** Who may stop a recording: whoever started it, anyone in its channel, or anyone who can move members. */
export function canStopRecording(session: ClipSession, member: GuildMember): boolean {
  return (
    session.startedBy === member.id ||
    member.voice.channelId === session.channelId ||
    member.permissions.has(PermissionFlagsBits.MoveMembers)
  );
}

async function postPanel(session: ClipSession): Promise<void> {
  const guildConfig = await configManager.getEffectiveConfig(session.guildId);
  const parsed = zClippingConfig.safeParse(guildConfig.plugins.clipping?.config ?? {});
  if (!parsed.success || !parsed.data.panel_enabled) return;
  const channel = session.channel;
  if (!channel.isTextBased() || !channel.isSendable()) return;

  const body = session.autoStarted
    ? `Recording **${channel.name}** automatically. Press a button to clip the last bit of the call.`
    : `Recording **${channel.name}**. Press a button to clip the last bit of the call.`;
  const payload = containerReply(
    buildResultEmbed("Recording", body, guildResultOptions(channel.client, guildConfig, { tone: "neutral", emoji: "<:icons_mic:1544417343252201552>" })),
    false,
    [panelRow(parsed.data.clip_max_seconds)],
  );

  // A resumed session reuses its panel if it's still there.
  if (session.panelMessageId) {
    const existing = await channel.messages.fetch(session.panelMessageId).catch(() => null);
    if (existing) {
      await existing.edit({ components: payload.components, flags: payload.flags, allowedMentions: payload.allowedMentions } as never).catch(() => null);
      return;
    }
  }
  const message = await channel
    .send({ components: payload.components, flags: payload.flags, allowedMentions: payload.allowedMentions } as never)
    .catch((err: unknown) => {
      log.warn(`Couldn't post the recording panel in guild ${session.guildId}:`, err);
      return null;
    });
  if (message) session.panelMessageId = message.id;
}

async function markPanelStopped(session: ClipSession): Promise<void> {
  if (!session.panelMessageId) return;
  const channel = session.channel;
  if (!channel.isTextBased()) return;
  const message = await channel.messages.fetch(session.panelMessageId).catch(() => null);
  if (!message) return;
  const guildConfig = await configManager.getEffectiveConfig(session.guildId);
  const payload = containerEdit(
    buildResultEmbed(
      "Recording stopped",
      "Recording stopped. Start again with /clipping start.",
      guildResultOptions(channel.client, guildConfig, { tone: "neutral", emoji: "<:icons_speakermute:1544417589592203375>" }),
    ),
  );
  await message.edit({ components: payload.components, flags: payload.flags, allowedMentions: payload.allowedMentions } as never).catch(() => null);
}

async function removePanel(session: ClipSession): Promise<void> {
  if (!session.panelMessageId) return;
  const channel = session.channel;
  const id = session.panelMessageId;
  session.panelMessageId = null;
  if (!channel.isTextBased()) return;
  const message = await channel.messages.fetch(id).catch(() => null);
  await message?.delete().catch(() => null);
}

let wired = false;
/** Hooks the panel to session start, stop and leave. Safe to call more than once. */
export function wireRecordingPanel(): void {
  if (wired) return;
  wired = true;
  onClipSessionEvent((session, event) => {
    const work = event === "started" || event === "resumed" ? postPanel(session) : event === "stopped" ? markPanelStopped(session) : removePanel(session);
    void work.catch((err) => log.warn(`Recording panel update failed (${event}) in guild ${session.guildId}:`, err));
  });
}

export async function handleClipPanelButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(CLIP_PANEL_PREFIX)) return false;
  if (!interaction.inCachedGuild()) return true;

  const { t } = await translatorFor(interaction.user.id);
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  const options = guildResultOptions(interaction.client, guildConfig);
  const ephemeral = resolveEphemeral(guildConfig);
  const member = interaction.member;

  if (!pluginEnabled(guildConfig, "clipping")) {
    await interaction.reply(
      resultReply(
        t("common.pluginDisabledTitle", "Plugin disabled"),
        t("common.pluginDisabledBody", "The **{plugin}** plugin is disabled for this server.", { plugin: pluginDisplayName("clipping") }),
        true,
        { ...options, tone: "error" },
      ),
    );
    return true;
  }

  const action = interaction.customId.slice(CLIP_PANEL_PREFIX.length);
  const session = getSession(interaction.guildId);

  if (action === "stop") {
    if (!(await hasPermission(interaction.guildId, "clipping", "can_record", member, guildConfig))) {
      await interaction.reply(resultReply(t("common.permissionDeniedTitle", "Permission denied"), t("common.noPermission", "You do not have permission to use this command."), true, { ...options, tone: "error" }));
      return true;
    }
    if (session && !canStopRecording(session, member)) {
      await interaction.reply(
        resultReply(
          t("clipping.stopTitle", "Stop recording"),
          t("clipping.stopNotYours", "Only the person who started this recording, or someone in its channel, can stop it."),
          true,
          { ...options, tone: "error" },
        ),
      );
      return true;
    }
    const channelId = session?.channelId;
    const result = stopRecording(interaction.guildId);
    if (!result.ok) {
      await interaction.reply(
        resultReply(t("clipping.stopTitle", "Stop recording"), t("clipping.notCurrentlyRecordingBody", "Nobody's recording in this server right now."), true, { ...options, tone: "warning" }),
      );
      return true;
    }
    if (channelId) suppressAutoRecord(interaction.guildId, channelId);
    await interaction.reply(
      resultReply(
        t("clipping.stopTitle", "Stop recording"),
        t(
          "clipping.stoppedBody",
          "Stopped recording. Dreamliner will stay in the voice channel for 15 minutes in case you want to start again, then leave on its own.",
        ),
        true,
        { ...options, emoji: "<:icons_speakermute:1544417589592203375>" },
      ),
    );
    return true;
  }

  const match = /^clip:(\d+)$/.exec(action);
  if (!match) return true;

  if (!(await hasPermission(interaction.guildId, "clipping", "can_clip", member, guildConfig))) {
    await interaction.reply(resultReply(t("common.permissionDeniedTitle", "Permission denied"), t("common.noPermission", "You do not have permission to use this command."), true, { ...options, tone: "error" }));
    return true;
  }
  if (!session || !session.recording || member.voice.channelId !== session.channelId) {
    await interaction.reply(
      resultReply(
        t("clipping.clipTitle", "Clip"),
        session?.recording
          ? t("clipping.joinToClipBody", "Join the voice channel being recorded to clip it.")
          : t("clipping.notRecordingBody", "Nobody's recording this voice channel. Start with /clipping start first."),
        true,
        { ...options, tone: "warning" },
      ),
    );
    return true;
  }

  const pluginConfig = await resolveEffectivePluginConfig(interaction.guildId, "clipping", member, guildConfig);
  const maxSeconds = pluginNumber(pluginConfig, "clip_max_seconds", 300);
  const windowSeconds = Math.min(Number(match[1]), maxSeconds);

  await interaction.deferReply(deferReplyOptions(ephemeral));
  await exportClipAndReply({
    interaction,
    guild: interaction.guild,
    session,
    ownerId: interaction.user.id,
    windowSeconds,
    pluginConfig,
    t,
    options,
  });
  return true;
}
