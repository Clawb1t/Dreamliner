import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { hasPermission } from "../../../core/permissionRoles.js";
import { canModerateTarget } from "../functions/moderation.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { embedReply, resultReply, slashResultOptions, deferReplyOptions, replyOrEdit } from "../../../core/responses.js";
import { requireInfractionPermission } from "../functions/commandHelpers.js";
import {
  deleteInfraction,
  getInfraction,
  searchInfractions,
  updateInfractionDuration,
  updateInfractionReason,
} from "../functions/infractions.js";
import { buildInfractionEmbed, buildInfractionListEmbed } from "../functions/embeds.js";
import { parseDuration, formatDurationShort } from "../functions/duration.js";
import type { InfractionType } from "../../../config/schemas/infraction.js";
import { buildCaseDeleteLog, buildCaseUpdateLog } from "../../../core/logging/format.js";
import { sendModerationLog } from "../../../core/logging/send.js";

export const manageCommands: SlashCommandDefinition[] = [
  {
    plugin: "infractions",
    data: new SlashCommandBuilder()
      .setName("infraction")
      .setDescription("View and manage infractions")
      .addSubcommand((sub) =>
        sub
          .setName("view")
          .setDescription("View an infraction by ID")
          .addIntegerOption((o) => o.setName("id").setDescription("Infraction ID").setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("search")
          .setDescription("Search infractions by ID, user, mod, or reason")
          .addStringOption((o) => o.setName("query").setDescription("Search query (optional)"))
          .addStringOption((o) =>
            o
              .setName("type")
              .setDescription("Filter by infraction type")
              .addChoices(
                { name: "Warn", value: "warn" },
                { name: "Note", value: "note" },
                { name: "Mute", value: "mute" },
                { name: "Temp mute", value: "tempmute" },
                { name: "Unmute", value: "unmute" },
                { name: "Kick", value: "kick" },
                { name: "Ban", value: "ban" },
                { name: "Temp ban", value: "tempban" },
                { name: "Unban", value: "unban" },
                { name: "Softban", value: "softban" },
                { name: "Quarantine", value: "quarantine" },
              ),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("reason")
          .setDescription("Edit an infraction reason")
          .addIntegerOption((o) => o.setName("id").setDescription("Infraction ID").setRequired(true))
          .addStringOption((o) => o.setName("reason").setDescription("New reason: pick a saved one or type your own").setRequired(true).setAutocomplete(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("similar")
          .setDescription("See how similar cases were handled, before you decide")
          .addStringOption((o) => o.setName("reason").setDescription("What it's for").setRequired(true).setMaxLength(400).setAutocomplete(true))
          .addUserOption((o) => o.setName("user").setDescription("The member, to take their history into account")),
      )
      .addSubcommand((sub) =>
        sub
          .setName("duration")
          .setDescription("Edit an infraction duration")
          .addIntegerOption((o) => o.setName("id").setDescription("Infraction ID").setRequired(true))
          .addStringOption((o) => o.setName("duration").setDescription("New duration from creation (e.g. 2h)").setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("delete")
          .setDescription("Delete an infraction record")
          .addIntegerOption((o) => o.setName("id").setDescription("Infraction ID").setRequired(true)),
      ),
    execute: async (ctx) => {
      const sub = ctx.interaction.options.getSubcommand();
      const guildId = ctx.interaction.guildId!;

      if (sub === "view") {
        const auth = await requireInfractionPermission(ctx, "can_view");
        if (!auth) return;
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        const id = ctx.interaction.options.getInteger("id", true);
        const record = await getInfraction(guildId, id);
        if (!record) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.noInfractionFound", "No infraction #{id} found.", { id }), ctx.ephemeral, slashResultOptions(ctx)),
          );
          return;
        }
        const user = await ctx.client.users.fetch(record.userId).catch(() => null);
        const mod = await ctx.client.users.fetch(record.modId).catch(() => null);
        await replyOrEdit(
          ctx.interaction,
          embedReply(buildInfractionEmbed(record, ctx.client, { userTag: user?.tag, modTag: mod?.tag, emojis: ctx.guildConfig.emojis, t: ctx.t }), ctx.ephemeral),
        );
        return;
      }

      if (sub === "search") {
        const auth = await requireInfractionPermission(ctx, "can_view");
        if (!auth) return;
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        const query = ctx.interaction.options.getString("query") ?? "";
        const type = ctx.interaction.options.getString("type") ?? undefined;
        const records = await searchInfractions(guildId, query, 15, type);
        const baseTitle = ctx.t("infraction.infractionSearchTitle", "Infraction search");
        const title = `${baseTitle}${query ? `: ${query}` : ""}${type ? ` (${type})` : ""}`;
        await replyOrEdit(
          ctx.interaction,
          embedReply(buildInfractionListEmbed(records, title, ctx.client, ctx.guildConfig.emojis, ctx.t), ctx.ephemeral),
        );
        return;
      }

      if (sub === "similar") {
        const auth = await requireInfractionPermission(ctx, "can_view");
        if (!auth) return;
        // Always private: it's about what someone might be about to get.
        await ctx.interaction.deferReply(deferReplyOptions(true));
        const { similarReply } = await import("../../consistency/functions/lookup.js");
        const { title, body, tone } = await similarReply(ctx.client, guildId, ctx.interaction.options.getString("reason", true), ctx.interaction.options.getUser("user"));
        await replyOrEdit(ctx.interaction, resultReply(title, body, true, slashResultOptions(ctx, tone ? { tone } : { emoji: "<:icons_search:1544417406640726168>" })));
        return;
      }

      if (sub === "reason") {
        const auth = await requireInfractionPermission(ctx, "can_edit_reason");
        if (!auth) return;
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        const id = ctx.interaction.options.getInteger("id", true);
        const reason = ctx.interaction.options.getString("reason", true);
        const record = await getInfraction(guildId, id);
        if (!record) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.noInfractionFound", "No infraction #{id} found.", { id }), ctx.ephemeral, slashResultOptions(ctx)),
          );
          return;
        }
        // Nobody edits or deletes a case about themselves (the owner excepted).
        if (record.userId === ctx.interaction.user.id && ctx.interaction.guild!.ownerId !== ctx.interaction.user.id) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.cannotEditOwnCase", "You can't change a case about yourself."), true, slashResultOptions(ctx, { tone: "error" })),
          );
          return;
        }
        const reasonUpdateEmoji = "<:icons_pen:1544417369709871224>";
        await updateInfractionReason(guildId, id, reason);
        await sendModerationLog(
          ctx.client,
          ctx.guildConfig,
          buildCaseUpdateLog(
            id,
            record.type,
            { id: ctx.interaction.user.id, name: ctx.interaction.user.username, avatarUrl: ctx.interaction.user.displayAvatarURL({ size: 128 }) },
            `reason -> ${reason.slice(0, 200)}`,
          ),
          {
            guildId,
            eventType: "case_update",
            caseId: id,
            actorId: ctx.interaction.user.id,
            targetId: record.userId,
          },
        );
        await replyOrEdit(
          ctx.interaction,
          resultReply(
            ctx.t("infraction.infractionUpdatedTitle", "Infraction updated"),
            ctx.t("infraction.reasonUpdated", "Reason for #{id} updated.", { id }),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: reasonUpdateEmoji }),
          ),
        );
        return;
      }

      if (sub === "duration") {
        const auth = await requireInfractionPermission(ctx, "can_edit_duration");
        if (!auth) return;
        const id = ctx.interaction.options.getInteger("id", true);
        const durationStr = ctx.interaction.options.getString("duration", true);
        const durationMs = parseDuration(durationStr);
        if (!durationMs) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.invalidDurationTitle", "Invalid duration"), ctx.t("infraction.useDurationFormats", "Use formats like `30m`, `2h`, `1d`."), ctx.ephemeral, slashResultOptions(ctx)),
          );
          return;
        }

        const record = await getInfraction(guildId, id);
        if (!record) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.noInfractionFound", "No infraction #{id} found.", { id }), ctx.ephemeral, slashResultOptions(ctx)),
          );
          return;
        }
        // Changing a duration can lift a punishment (a past expiry unbans or unmutes on the next sweep),
        // so it needs the same power as the punishment itself, not just can_edit_duration.
        const denied = async (body: string) =>
          replyOrEdit(ctx.interaction, resultReply(ctx.t("common.permissionDeniedTitle", "Permission denied"), body, true, slashResultOptions(ctx, { tone: "error" })));
        const isBan = record.type === "ban" || record.type === "tempban";
        const isMute = record.type === "mute" || record.type === "tempmute";
        if (!isBan && !isMute) {
          await denied(ctx.t("infraction.durationOnlyTimed", "Only ban and mute cases have a duration."));
          return;
        }
        if (!record.active) {
          await denied(ctx.t("infraction.durationInactive", "That punishment has already ended or been lifted."));
          return;
        }
        const perms = auth.member.permissions;
        const flag = (name: string) => hasPermission(guildId, "infractions", name, auth.member, ctx.guildConfig);
        if (isBan && !(perms.has(PermissionFlagsBits.BanMembers) && (await flag("can_ban")) && (await flag("can_unban")))) {
          await denied(ctx.t("infraction.durationNeedsBan", "Changing a ban's duration needs Ban Members and permission to ban and unban."));
          return;
        }
        if (isMute) {
          if (!(perms.has(PermissionFlagsBits.ModerateMembers) && (await flag("can_mute")))) {
            await denied(ctx.t("infraction.durationNeedsMute", "Changing a mute's duration needs Moderate Members and permission to mute."));
            return;
          }
          const targetUser = await ctx.client.users.fetch(record.userId).catch(() => null);
          const targetMember = await ctx.interaction.guild!.members.fetch(record.userId).catch(() => null);
          const err = targetUser ? canModerateTarget(auth.member, targetMember, targetUser, ctx.interaction.guild!, ctx.t) : null;
          if (err) {
            await denied(err);
            return;
          }
        }
        if (isBan && record.userId === auth.member.id) {
          await denied(ctx.t("infraction.cannotModerateSelf", "You cannot moderate yourself."));
          return;
        }
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        let newType: InfractionType | undefined;
        if (record.type === "mute") newType = "tempmute";
        if (record.type === "ban") newType = "tempban";

        const expiresAt = await updateInfractionDuration(guildId, id, durationMs, newType);

        if (record.type === "mute" || record.type === "tempmute" || newType === "tempmute") {
          const { applyTimeout, clampTimeoutMs, DISCORD_TIMEOUT_MAX_MS } = await import("../functions/infractions.js");
          const remaining = expiresAt.getTime() - Date.now();
          if (remaining > 0 && remaining <= DISCORD_TIMEOUT_MAX_MS) {
            const member = await ctx.interaction.guild!.members.fetch(record.userId).catch(() => null);
            if (member) {
              await applyTimeout(member, clampTimeoutMs(remaining), `Infraction #${id} duration updated`).catch(() => null);
            }
          }
        }

        await sendModerationLog(
          ctx.client,
          ctx.guildConfig,
          buildCaseUpdateLog(
            id,
            record.type,
            { id: ctx.interaction.user.id, name: ctx.interaction.user.username, avatarUrl: ctx.interaction.user.displayAvatarURL({ size: 128 }) },
            `duration -> ${durationStr}`,
          ),
          {
            guildId,
            eventType: "case_update",
            caseId: id,
            actorId: ctx.interaction.user.id,
            targetId: record.userId,
          },
        );
        await replyOrEdit(
          ctx.interaction,
          resultReply(
            ctx.t("infraction.infractionUpdatedTitle", "Infraction updated"),
            ctx.t("infraction.durationUpdated", "Duration for #{id} set to **{duration}** (expires {expires}).", {
              id,
              duration: durationStr,
              expires: formatDurationShort(expiresAt.getTime() - Date.now()),
            }),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: "<:icons_clock:1544417185336664114>" }),
          ),
        );
        return;
      }

      if (sub === "delete") {
        const auth = await requireInfractionPermission(ctx, "can_delete");
        if (!auth) return;
        const id = ctx.interaction.options.getInteger("id", true);
        const record = await getInfraction(guildId, id);
        if (!record) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.noInfractionFound", "No infraction #{id} found.", { id }), ctx.ephemeral, slashResultOptions(ctx)),
          );
          return;
        }
        // Nobody edits or deletes a case about themselves (the owner excepted).
        if (record.userId === ctx.interaction.user.id && ctx.interaction.guild!.ownerId !== ctx.interaction.user.id) {
          await replyOrEdit(
            ctx.interaction,
            resultReply(ctx.t("infraction.infractionTitle", "Infraction"), ctx.t("infraction.cannotEditOwnCase", "You can't change a case about yourself."), true, slashResultOptions(ctx, { tone: "error" })),
          );
          return;
        }
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        await deleteInfraction(guildId, id);
        await sendModerationLog(
          ctx.client,
          ctx.guildConfig,
          buildCaseDeleteLog(id, {
            id: ctx.interaction.user.id,
            name: ctx.interaction.user.username,
            avatarUrl: ctx.interaction.user.displayAvatarURL({ size: 128 }),
          }),
          {
            guildId,
            eventType: "case_delete",
            caseId: id,
            actorId: ctx.interaction.user.id,
            targetId: record.userId,
          },
        );
        await replyOrEdit(
          ctx.interaction,
          resultReply(
            ctx.t("infraction.infractionDeletedTitle", "Infraction deleted"),
            ctx.t("infraction.infractionDeletedBody", "Infraction #{id} has been deleted.", { id }),
            ctx.ephemeral,
            slashResultOptions(ctx),
          ),
        );
      }
    },
  },
];
