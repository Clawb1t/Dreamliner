import { ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, SlashCommandBuilder, type GuildMember } from "discord.js";
import type { ContextMenuCommandDefinition, SlashCommandDefinition } from "../../core/types.js";
import { requirePluginPermission } from "../../core/pluginCommand.js";
import { deferReplyOptions, guildResultOptions, resultReply, resultEdit, slashResultOptions } from "../../core/responses.js";
import { getClipsGalleryUrl, siteLinkRow } from "../../core/docsUrl.js";
import { resolveEphemeral } from "../../core/ephemeral.js";
import { resolveEffectivePluginConfig } from "../../core/permissionRoles.js";
import { CLIP_DURATION_CHOICES_SECONDS } from "../../config/schemas/clipping.js";
import { getSession, startClipping, stopRecording } from "./functions/session.js";
import { blockedByMessage } from "../../core/voiceSessionRegistry.js";
import { exportClipAndReply, pluginNumber } from "./functions/clipActions.js";
import { canStopRecording } from "./functions/panel.js";
import { suppressAutoRecord } from "./functions/autoRecord.js";

const DURATION_LABELS: Record<number, string> = {
  30: "30 seconds",
  60: "1 minute",
  120: "2 minutes",
  240: "4 minutes",
  300: "5 minutes",
};

// Derived from the same constant the config schema's clip_max_seconds is built from, so the
// command's choices and the config's allowed ceiling can never drift apart.
const TIME_CHOICES = CLIP_DURATION_CHOICES_SECONDS.map((seconds) => ({
  name: DURATION_LABELS[seconds] ?? `${seconds} seconds`,
  value: String(seconds),
}));

export const clippingCommands: SlashCommandDefinition[] = [
  {
    plugin: "clipping",
    data: new SlashCommandBuilder()
      .setName("clipping")
      .setDescription("Record and manage voice channel clips")
      .addSubcommand((sub) => sub.setName("start").setDescription("Start recording this voice channel"))
      .addSubcommand((sub) => sub.setName("stop").setDescription("Stop recording, but keep the bot in the voice channel"))
      .addSubcommand((sub) => sub.setName("clips").setDescription("Get a link to your Dreamliner Clips page")),
    execute: async (ctx) => {
      const { interaction } = ctx;
      const sub = interaction.options.getSubcommand(true);

      if (sub === "start") {
        const auth = await requirePluginPermission(ctx, "clipping", "can_record");
        if (!auth) return;

        const member = auth.member as GuildMember;
        const channel = member.voice.channel;
        if (!channel) {
          await interaction.reply(
            resultReply(
              ctx.t("clipping.startTitle", "Start recording"),
              ctx.t("clipping.notInVoiceBody", "You need to be in a voice channel to start recording."),
              ctx.ephemeral,
              slashResultOptions(ctx, { tone: "warning" }),
            ),
          );
          return;
        }

        const me = channel.guild.members.me;
        if (me && !channel.permissionsFor(me).has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
          await interaction.reply(
            resultReply(
              ctx.t("clipping.startTitle", "Start recording"),
              ctx.t(
                "clipping.missingVoicePermsBody",
                "I need **Connect** and **Speak** permissions in **{channel}** to record there.",
                { channel: channel.name },
              ),
              ctx.ephemeral,
              slashResultOptions(ctx, { tone: "error" }),
            ),
          );
          return;
        }

        // Joining voice can take several seconds (or the full 15s connect timeout on failure) —
        // reply now so the interaction token doesn't expire before we know the outcome.
        await interaction.deferReply(deferReplyOptions(ctx.ephemeral));

        const maxBufferSeconds = pluginNumber(auth.pluginConfig, "clip_max_seconds", 300);
        const result = await startClipping(channel, interaction.user.id, maxBufferSeconds);

        if (!result.ok) {
          const body =
            result.reason === "busy_elsewhere"
              ? ctx.t("clipping.busyElsewhereBody", "Already recording in another voice channel in this server.")
              : result.reason === "blocked_by_other"
                ? blockedByMessage("clipping", result.ownedBy)
                : ctx.t(
                    "clipping.joinFailedBody",
                    "Couldn't join that voice channel. Make sure I have **Connect** and **Speak** permissions there and try again.",
                  );
          await interaction.editReply(
            resultEdit(ctx.t("clipping.startTitle", "Start recording"), body, slashResultOptions(ctx, { tone: "error" })),
          );
          return;
        }

        const body = result.resumed
          ? ctx.t("clipping.resumedBody", "Resumed recording **{channel}**. Use /clip any time to export the last bit of it.", {
              channel: channel.name,
            })
          : ctx.t("clipping.startedBody", "Now recording **{channel}**. Use /clip any time to export the last bit of it.", {
              channel: channel.name,
            });
        await interaction.editReply(
          resultEdit(
            ctx.t("clipping.startTitle", "Start recording"),
            body,
            slashResultOptions(ctx, { tone: "success", emoji: "<:icons_mic:1544417343252201552>" }),
          ),
        );
        return;
      }

      if (sub === "stop") {
        const auth = await requirePluginPermission(ctx, "clipping", "can_record");
        if (!auth) return;
        // Only whoever started it, someone in that voice channel, or someone who can move members.
        const session = getSession(interaction.guildId!);
        const member = auth.member;
        if (session && !canStopRecording(session, member)) {
          await interaction.reply(
            resultReply(
              ctx.t("clipping.stopTitle", "Stop recording"),
              ctx.t("clipping.stopNotYours", "Only the person who started this recording, or someone in its channel, can stop it."),
              true,
              slashResultOptions(ctx, { tone: "error" }),
            ),
          );
          return;
        }

        const result = stopRecording(interaction.guildId!);
        if (result.ok && session) suppressAutoRecord(interaction.guildId!, session.channelId);
        if (!result.ok) {
          await interaction.reply(
            resultReply(
              ctx.t("clipping.stopTitle", "Stop recording"),
              ctx.t("clipping.notCurrentlyRecordingBody", "Nobody's recording in this server right now."),
              ctx.ephemeral,
              slashResultOptions(ctx, { tone: "warning" }),
            ),
          );
          return;
        }

        await interaction.reply(
          resultReply(
            ctx.t("clipping.stopTitle", "Stop recording"),
            ctx.t(
              "clipping.stoppedBody",
              "Stopped recording. Dreamliner will stay in the voice channel for 15 minutes in case you want to start again, then leave on its own.",
            ),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: "<:icons_speakermute:1544417589592203375>" }),
          ),
        );
        return;
      }

      if (sub === "clips") {
        await interaction.reply(
          resultReply(
            ctx.t("clipping.clipsTitle", "Dreamliner Clips"),
            ctx.t("clipping.clipsBody", "See every clip you've captured, and every clip you appear in."),
            ctx.ephemeral,
            slashResultOptions(ctx),
            [siteLinkRow({ label: ctx.t("clipping.openClipsLabel", "Open Dreamliner Clips"), url: getClipsGalleryUrl() })],
          ),
        );
      }
    },
  },
  {
    plugin: "clipping",
    permission: "can_clip",
    data: new SlashCommandBuilder()
      .setName("clip")
      .setDescription("Export a clip of recent voice activity")
      .addStringOption((o) =>
        o.setName("time").setDescription("How much of the recent recording to capture (default: 30 seconds)").addChoices(...TIME_CHOICES),
      ),
    execute: async (ctx) => {
      const auth = await requirePluginPermission(ctx, "clipping", "can_clip");
      if (!auth) return;

      const { interaction } = ctx;
      const member = auth.member as GuildMember;
      const channel = member.voice.channel;
      if (!channel) {
        await interaction.reply(
          resultReply(
            ctx.t("clipping.clipTitle", "Clip"),
            ctx.t("clipping.notInVoiceBody", "You need to be in a voice channel to start recording."),
            ctx.ephemeral,
            slashResultOptions(ctx, { tone: "warning" }),
          ),
        );
        return;
      }

      const session = getSession(interaction.guildId!);
      if (!session || session.channelId !== channel.id || !session.recording) {
        await interaction.reply(
          resultReply(
            ctx.t("clipping.clipTitle", "Clip"),
            ctx.t("clipping.notRecordingBody", "Nobody's recording this voice channel. Start with /clipping start first."),
            ctx.ephemeral,
            slashResultOptions(ctx, { tone: "warning" }),
          ),
        );
        return;
      }

      const maxBufferSeconds = pluginNumber(auth.pluginConfig, "clip_max_seconds", 300);
      const requestedSeconds = Number(interaction.options.getString("time") ?? "30");
      const windowSeconds = Math.min(requestedSeconds, maxBufferSeconds);
      await interaction.deferReply(deferReplyOptions(ctx.ephemeral));
      await exportClipAndReply({
        interaction,
        guild: channel.guild,
        session,
        ownerId: interaction.user.id,
        windowSeconds,
        pluginConfig: auth.pluginConfig,
        t: ctx.t,
        options: slashResultOptions(ctx),
      });
    },
  },
];

/**
 * "Clip this call": right-click a member, get the default length (30 seconds, capped at
 * clip_max_seconds) of the voice channel they're in. Same rules as /clip (can_clip, and that
 * channel must be the one being recorded).
 */
export const clippingContextMenus: ContextMenuCommandDefinition[] = [
  {
    plugin: "clipping",
    permission: "can_clip",
    data: new ContextMenuCommandBuilder().setName("Clip this call").setType(ApplicationCommandType.User),
    execute: async (ctx) => {
      const { interaction, guildConfig, t } = ctx;
      if (!interaction.isUserContextMenuCommand() || !interaction.inCachedGuild()) return;
      const options = guildResultOptions(ctx.client, guildConfig);
      const ephemeral = resolveEphemeral(guildConfig);

      const target = interaction.targetMember ?? (await interaction.guild.members.fetch(interaction.targetId).catch(() => null));
      const channel = target?.voice.channel ?? null;
      const session = getSession(interaction.guildId);
      if (!channel || !session || !session.recording || session.channelId !== channel.id) {
        await interaction.reply(
          resultReply(
            t("clipping.clipTitle", "Clip"),
            channel
              ? t("clipping.notRecordingThatBody", "Nobody's recording **{channel}** right now.", { channel: channel.name })
              : t("clipping.targetNotInVoiceBody", "**{user}** isn't in a voice channel.", { user: target?.displayName ?? interaction.targetUser.username }),
            true,
            { ...options, tone: "warning" },
          ),
        );
        return;
      }

      const pluginConfig = await resolveEffectivePluginConfig(interaction.guildId, "clipping", interaction.member, guildConfig);
      const maxSeconds = pluginNumber(pluginConfig, "clip_max_seconds", 300);
      await interaction.deferReply(deferReplyOptions(ephemeral));
      await exportClipAndReply({
        interaction,
        guild: interaction.guild,
        session,
        ownerId: interaction.user.id,
        windowSeconds: Math.min(30, maxSeconds),
        pluginConfig,
        t,
        options,
      });
    },
  },
];
