import { ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, SlashCommandBuilder, type GuildMember } from "discord.js";
import { QUARANTINE_EMOJIS as E } from "../../config/schemas/quarantine.js";
import { getGuildQuarantineDashboardUrl } from "../../core/docsUrl.js";
import type { EmbedTone } from "../../core/embeds.js";
import { resultEdit, resultReply, slashResultOptions } from "../../core/responses.js";
import { neutralizeMentions } from "../../core/templates.js";
import type { ContextMenuCommandDefinition, SlashCommandContext, SlashCommandDefinition } from "../../core/types.js";
import { PLUGIN, SOURCE_LABELS, STATUS_LABELS } from "./functions/config.js";
import { buildNewQuarantineModal, describeStart } from "./functions/interactions.js";
import { quarantineByHand } from "./functions/manual.js";
import { decideQuarantine } from "./functions/service.js";
import { getActiveQuarantine, listActiveQuarantines, listUserQuarantines } from "./functions/store.js";

const ago = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:R>`;
const LIST_LIMIT = 15;

async function answer(ctx: SlashCommandContext, title: string, body: string, tone: EmbedTone = "neutral", emoji: string = E.quarantine): Promise<void> {
  const options = slashResultOptions(ctx, { tone, emoji });
  if (ctx.interaction.deferred) await ctx.interaction.editReply(resultEdit(title, body, options));
  else await ctx.interaction.reply(resultReply(title, body, true, options));
}

async function add(ctx: SlashCommandContext): Promise<void> {
  const { interaction } = ctx;
  await interaction.deferReply({ ephemeral: true });
  const user = interaction.options.getUser("user", true);
  const result = await quarantineByHand(interaction.guild!, interaction.member as GuildMember, user, interaction.options.getString("reason", true));
  const { title, body, tone, emoji } = describeStart(result, user.id);
  await answer(ctx, title, body, tone, emoji);
}

async function release(ctx: SlashCommandContext): Promise<void> {
  const { interaction } = ctx;
  await interaction.deferReply({ ephemeral: true });
  const user = interaction.options.getUser("user", true);
  const record = getActiveQuarantine(interaction.guildId!, user.id);
  if (!record) return answer(ctx, "Not in quarantine", `<@${user.id}> isn't in quarantine.`, "warning", E.warning);
  const result = await decideQuarantine(interaction.guild!, record.id, { decision: "release", reviewerId: interaction.user.id, reason: interaction.options.getString("reason") });
  if (!result.ok) return answer(ctx, "Couldn't release them", result.error, "warning", E.warning);
  await answer(ctx, "Released", [`<@${user.id}> has their access back.`, ...result.notes].join("\n"), "success", E.release);
}

async function view(ctx: SlashCommandContext): Promise<void> {
  const guildId = ctx.interaction.guildId!;
  const user = ctx.interaction.options.getUser("user", true);
  const records = listUserQuarantines(guildId, user.id, 10);
  if (!records.length) return answer(ctx, "No quarantines", `<@${user.id}> has never been in quarantine here.`);
  const lines = records.map((record) => {
    const reviewer = record.reviewerId ? ` by <@${record.reviewerId}>` : "";
    return `**[#${record.id}](${getGuildQuarantineDashboardUrl(guildId, record.id)})** ${STATUS_LABELS[record.status]}${reviewer}, started ${ago(record.createdAt)}\n-# ${SOURCE_LABELS[record.source]}: ${neutralizeMentions(record.reason).slice(0, 150)}`;
  });
  await answer(ctx, `Quarantines for ${neutralizeMentions(user.username)}`, lines.join("\n"));
}

async function list(ctx: SlashCommandContext): Promise<void> {
  const guildId = ctx.interaction.guildId!;
  const records = listActiveQuarantines(guildId);
  if (!records.length) return answer(ctx, "Nobody in quarantine", "There's nobody waiting for a decision.");
  const lines = records.slice(0, LIST_LIMIT).map(
    (record) => `**[#${record.id}](${getGuildQuarantineDashboardUrl(guildId, record.id)})** <@${record.userId}> ${ago(record.createdAt)}${record.assigneeId ? `, with <@${record.assigneeId}>` : ""}\n-# ${neutralizeMentions(record.reason).slice(0, 120)}`,
  );
  if (records.length > LIST_LIMIT) lines.push(`and ${records.length - LIST_LIMIT} more on the [dashboard](${getGuildQuarantineDashboardUrl(guildId)})`);
  await answer(ctx, `${records.length} in quarantine`, lines.join("\n"));
}

const SUBCOMMANDS: Record<string, (ctx: SlashCommandContext) => Promise<void>> = { add, release, view, list };

export const quarantineCommands: SlashCommandDefinition[] = [
  {
    plugin: PLUGIN,
    permission: "can_view",
    subcommandPermissions: { add: "can_quarantine", release: "can_review", view: "can_view", list: "can_view" },
    data: new SlashCommandBuilder()
      .setName("quarantine")
      .setDescription("Hide the server from a member while staff review them")
      .addSubcommand((sub) =>
        sub
          .setName("add")
          .setDescription("Put a member in quarantine")
          .addUserOption((option) => option.setName("user").setDescription("Who to quarantine").setRequired(true))
          .addStringOption((option) => option.setName("reason").setDescription("Why (they can see this). Pick a saved reason or type your own").setRequired(true).setMaxLength(400).setAutocomplete(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("release")
          .setDescription("Let a member out and give their roles back")
          .addUserOption((option) => option.setName("user").setDescription("Who to release").setRequired(true))
          .addStringOption((option) => option.setName("reason").setDescription("A note for the record").setMaxLength(400)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("view")
          .setDescription("See a member's quarantines")
          .addUserOption((option) => option.setName("user").setDescription("Whose quarantines to see").setRequired(true)),
      )
      .addSubcommand((sub) => sub.setName("list").setDescription("See everyone in quarantine now")),
    execute: async (ctx) => SUBCOMMANDS[ctx.interaction.options.getSubcommand()]?.(ctx),
  },
];

export const quarantineContextMenus: ContextMenuCommandDefinition[] = [
  {
    plugin: PLUGIN,
    permission: "can_quarantine",
    discordPermissions: PermissionFlagsBits.ModerateMembers,
    data: new ContextMenuCommandBuilder().setName("Quarantine").setType(ApplicationCommandType.User).setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
    execute: async ({ interaction }) => {
      if (!interaction.isUserContextMenuCommand()) return;
      await interaction.showModal(buildNewQuarantineModal(interaction.targetUser.id, interaction.targetUser.username));
    },
  },
];
