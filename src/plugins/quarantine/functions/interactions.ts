import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type GuildMember,
  type ModalSubmitInteraction,
} from "discord.js";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { QUARANTINE_EMOJIS as E, type QuarantineConfig, type QuarantineDecision } from "../../../config/schemas/quarantine.js";
import { actorFromMember } from "../../../core/actorPermissions.js";
import type { EmbedTone } from "../../../core/embeds.js";
import { hasPermission } from "../../../core/permissionRoles.js";
import { guildResultOptions, resultEdit, resultReply } from "../../../core/responses.js";
import {
  FIELD_DELETE,
  FIELD_DURATION,
  FIELD_TEXT,
  parseQuarantineId,
  quarantineModalId,
  quarantineNewModalId,
  type QuarantineAction,
} from "../constants.js";
import { durationMs, isQuarantineEnabled, loadQuarantineConfig, PLUGIN, STATUS_LABELS } from "./config.js";
import { quarantineByHand } from "./manual.js";
import { addNote, assignQuarantine, decideQuarantine, decisionProblem, extendQuarantine, messageMember, type StartResult } from "./service.js";
import { getQuarantine, type QuarantineRecord } from "./store.js";

type Interaction = ButtonInteraction | ModalSubmitInteraction;
type Ctx = { guildConfig: GuildConfig; config: QuarantineConfig; member: GuildMember };

const isDecision = (action: QuarantineAction): action is QuarantineDecision => ["release", "timeout", "kick", "softban", "ban"].includes(action);

async function reply(interaction: Interaction, guildConfig: GuildConfig, title: string, body: string, tone: EmbedTone, emoji?: string): Promise<void> {
  const options = guildResultOptions(interaction.client, guildConfig, { tone, ...(emoji ? { emoji } : {}) });
  if (interaction.deferred || interaction.replied) await interaction.editReply(resultEdit(title, body, options));
  else await interaction.reply(resultReply(title, body, true, options));
}

async function resolveContext(interaction: Interaction, permission: "can_review" | "can_quarantine"): Promise<Ctx | null> {
  if (!interaction.inCachedGuild()) return null;
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  if (!isQuarantineEnabled(guildConfig)) {
    await reply(interaction, guildConfig, "Quarantine is off", "Quarantine is turned off for this server.", "warning");
    return null;
  }
  const member = interaction.member;
  if (!(await hasPermission(interaction.guildId, PLUGIN, permission, member, guildConfig))) {
    await reply(interaction, guildConfig, "No permission", permission === "can_review" ? "You don't have permission to review quarantines." : "You don't have permission to quarantine members.", "error");
    return null;
  }
  return { guildConfig, config: loadQuarantineConfig(guildConfig), member };
}

function textInput(label: string, options: { required: boolean; max?: number; placeholder?: string; short?: boolean }): LabelBuilder {
  const input = new TextInputBuilder()
    .setCustomId(FIELD_TEXT)
    .setStyle(options.short ? TextInputStyle.Short : TextInputStyle.Paragraph)
    .setRequired(options.required)
    .setMaxLength(options.max ?? 400);
  if (options.placeholder) input.setPlaceholder(options.placeholder);
  return new LabelBuilder().setLabel(label).setTextInputComponent(input);
}

function durationInput(label: string, value: string): LabelBuilder {
  return new LabelBuilder()
    .setLabel(label)
    .setDescription("A number and a unit, like 30m, 12h or 3d.")
    .setTextInputComponent(new TextInputBuilder().setCustomId(FIELD_DURATION).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(8).setValue(value));
}

export function buildModal(action: Exclude<QuarantineAction, "assign">, record: QuarantineRecord, config: QuarantineConfig): ModalBuilder {
  const who = record.username || "them";
  const titles: Record<typeof action, string> = {
    release: `Release ${who}`,
    timeout: `Time out and release ${who}`,
    kick: `Kick ${who}`,
    softban: `Softban ${who}`,
    ban: `Ban ${who}`,
    message: `Message ${who}`,
    note: `Note on quarantine #${record.id}`,
    extend: `More time for quarantine #${record.id}`,
  };
  const modal = new ModalBuilder().setCustomId(quarantineModalId(action, record.id)).setTitle(titles[action].slice(0, 45));
  if (action === "message") return modal.addLabelComponents(textInput("Your message", { required: true, max: 1500, placeholder: "They see this as a message from staff." }));
  if (action === "note") return modal.addLabelComponents(textInput("Staff note (they never see it)", { required: true, max: 1000 }));
  if (action === "extend") return modal.addLabelComponents(durationInput("How much longer", "1d"));
  if (action === "release") return modal.addLabelComponents(textInput("Note (optional, can go in their DM)", { required: false }));
  if (action === "timeout") return modal.addLabelComponents(durationInput("Time out for", "1h"), textInput("Reason (optional)", { required: false }));
  modal.addLabelComponents(textInput(config.review.require_reason ? "Reason" : "Reason (optional)", { required: config.review.require_reason, placeholder: record.reason.slice(0, 100) }));
  if (action === "kick") return modal;
  const days = action === "softban" ? ["1", "3", "7"] : ["0", "1", "3", "7"];
  return modal.addLabelComponents(
    new LabelBuilder().setLabel("Delete their messages").setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId(FIELD_DELETE).addOptions(
        days.map((value) => ({ value, label: value === "0" ? "Keep them" : value === "1" ? "Last day" : `Last ${value} days`, default: value === days[0] })),
      ),
    ),
  );
}

export function buildNewQuarantineModal(userId: string, username: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(quarantineNewModalId(userId))
    .setTitle(`Quarantine ${username}`.slice(0, 45))
    .addLabelComponents(textInput("Reason (they can see it)", { required: true }));
}

export async function handleQuarantineButton(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = parseQuarantineId(interaction.customId);
  if (!parsed || parsed.kind !== "button") return false;
  const ctx = await resolveContext(interaction, "can_review");
  if (!ctx) return true;
  const record = getQuarantine(interaction.guildId!, parsed.id);
  if (!record) {
    await reply(interaction, ctx.guildConfig, "Not found", "That quarantine no longer exists.", "warning");
    return true;
  }
  if (parsed.action === "assign") {
    await interaction.deferUpdate();
    const result = await assignQuarantine(interaction.guild!, parsed.id, interaction.user.id);
    if (!result.ok) await interaction.followUp(resultReply("Couldn't do that", result.error, true, guildResultOptions(interaction.client, ctx.guildConfig, { tone: "warning" })));
    return true;
  }
  // Said now, not after they've filled in a form.
  const problem =
    record.status !== "active" && parsed.action !== "note"
      ? "That one has already been decided."
      : isDecision(parsed.action)
        ? decisionProblem(interaction.guild!, ctx.config, record, actorFromMember(ctx.member), parsed.action)
        : null;
  if (problem) {
    await reply(interaction, ctx.guildConfig, "Couldn't do that", problem, "warning");
    return true;
  }
  await interaction.showModal(buildModal(parsed.action, record, ctx.config));
  return true;
}

/** The reply after someone is quarantined by hand, from the command, the menu item or the form. */
export function describeStart(result: StartResult, userId: string): { title: string; body: string; tone: EmbedTone; emoji: string } {
  if (!result.ok) return { title: "Couldn't quarantine them", body: result.error, tone: "warning", emoji: E.warning };
  const { record } = result;
  if (result.already) return { title: "Already in quarantine", body: `<@${userId}> is already in quarantine **#${record.id}**. I added your reason to it.`, tone: "neutral", emoji: E.quarantine };
  const lines = [`<@${userId}> can't see the rest of the server any more. This is quarantine **#${record.id}**.`];
  if (record.channelId) lines.push(`Their channel: <#${record.channelId}>`);
  if (record.reviewMessageId) lines.push(`Review: https://discord.com/channels/${record.guildId}/${record.reviewChannelId}/${record.reviewMessageId}`);
  lines.push(...result.notes.map((note) => `${E.warning} ${note}`));
  return { title: "Quarantined", body: lines.join("\n"), tone: "success", emoji: E.quarantine };
}

export async function handleQuarantineModal(interaction: ModalSubmitInteraction): Promise<boolean> {
  const parsed = parseQuarantineId(interaction.customId);
  if (!parsed || parsed.kind === "button") return false;
  const ctx = await resolveContext(interaction, parsed.kind === "new" ? "can_quarantine" : "can_review");
  if (!ctx) return true;
  await interaction.deferReply({ ephemeral: true });
  const guild = interaction.guild!;
  const { guildConfig } = ctx;
  const text = interaction.fields.fields.has(FIELD_TEXT) ? interaction.fields.getTextInputValue(FIELD_TEXT).trim() : "";

  if (parsed.kind === "new") {
    const user = await interaction.client.users.fetch(parsed.userId).catch(() => null);
    const result: StartResult = user ? await quarantineByHand(guild, ctx.member, user, text) : { ok: false, code: "failed", error: "I couldn't find that account." };
    const { title, body, tone, emoji } = describeStart(result, parsed.userId);
    await reply(interaction, guildConfig, title, body, tone, emoji);
    return true;
  }

  const { action, id } = parsed;
  const actorId = interaction.user.id;
  if (!isDecision(action)) {
    const result =
      action === "note" ? await addNote(guild, id, actorId, text)
      : action === "message" ? await messageMember(guild, id, actorId, text)
      : await extendQuarantine(guild, id, actorId, durationMs(interaction.fields.getTextInputValue(FIELD_DURATION)));
    if (!result.ok) await reply(interaction, guildConfig, "Couldn't do that", result.error, "warning");
    else if (action === "note") await reply(interaction, guildConfig, "Note added", "Only staff can see it.", "neutral", E.note);
    else if (action === "message") await reply(interaction, guildConfig, "Message sent", result.notes.join("\n") || "They can read it in their channel.", "neutral", E.message);
    else await reply(interaction, guildConfig, "More time given", `It's now decided automatically <t:${Math.floor(result.record.expiresAt!.getTime() / 1000)}:R>.`, "neutral", E.pending);
    return true;
  }

  const timeoutMs = action === "timeout" ? durationMs(interaction.fields.getTextInputValue(FIELD_DURATION)) : 0;
  if (action === "timeout" && !timeoutMs) {
    await reply(interaction, guildConfig, "Couldn't do that", "Write the length as a number and a unit, like 30m, 12h or 3d.", "warning");
    return true;
  }
  const days = interaction.fields.fields.has(FIELD_DELETE) ? Number(interaction.fields.getStringSelectValues(FIELD_DELETE)[0]) : undefined;
  const result = await decideQuarantine(guild, id, { decision: action, reviewerId: actorId, reason: text || null, timeoutMs, deleteMessageDays: days });
  if (!result.ok) await reply(interaction, guildConfig, "Couldn't do that", result.error, "warning");
  else {
    const body = [`<@${result.record.userId}>'s quarantine **#${id}** is finished.`, ...result.notes].join("\n");
    await reply(interaction, guildConfig, STATUS_LABELS[result.record.status], body, "success", E[action]);
  }
  return true;
}
