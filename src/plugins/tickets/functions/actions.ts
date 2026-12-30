import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Client,
  type Guild,
  type GuildMember,
} from "discord.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { TicketCategory, TicketPanel, TicketsConfig, TicketStatus } from "../../../config/schemas/tickets.js";
import { TICKET_STATUS_LABELS } from "../../../config/schemas/tickets.js";
import {
  buildTicketAssignLog,
  buildTicketClaimLog,
  buildTicketCloseLog,
  buildTicketOpenLog,
  buildTicketStatusLog,
} from "../../../core/logging/format.js";
import { sendModerationLog } from "../../../core/logging/send.js";
import { defaultTranslator, type Translator } from "../../../i18n/index.js";
import { containerReply } from "../../../core/responses.js";
import { ticketClaimId, ticketCloseId, ticketDeleteId, ticketMemberContextId, ticketUnclaimId } from "../constants.js";
import { getGuildTicketsDashboardUrl, getIdentityCardUrl } from "../../../core/docsUrl.js";
import { isBlacklisted } from "./blacklist.js";
import { checkPassportRequirement } from "../../../core/verifiedOnly.js";
import { aiHandlesCategory, onTicketMessage, startTicketAi } from "./ai/responder.js";
import { learnFromClosedTicket } from "./ai/learn.js";
import {
  addMemberOverwrite,
  archiveContainer,
  createTicketContainer,
  removeMemberOverwrite,
  restoreContainerAccess,
  syncTicketStatusToChannel,
} from "./channels.js";
import { buildTicketClaimedEmbed, buildTicketClosedEmbed, buildTicketOpenedEmbed } from "./embeds.js";
import { buildTranscript, dmTranscript, postTranscriptLog, saveTranscript } from "./transcripts.js";
import {
  addMember,
  claimTicket,
  closeTicket as closeTicketRow,
  countOpenTicketsForUser,
  createTicket,
  getTicket,
  nextTicketNumber,
  removeMember,
  reopenTicket as reopenTicketRow,
  setSubStatus,
  touchActivity,
  touchStaffReply,
  unclaimTicket,
  type TicketFormAnswer,
  type TicketRecord,
} from "./tickets.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import { baseEmbed, setEmbedAuthor } from "../../../core/embeds.js";
import { getLogger } from "../../../core/logger.js";

const log = getLogger("tickets");

export type CreateTicketResult = { ticket: TicketRecord } | { error: string };

/** Action row attached to a freshly-opened ticket's welcome message. With `links`, it also carries the
 *  staff-only Member context button and links to the ticket on the dashboard and the opener's identity card. */
export function ticketActionRow(
  ticketId: number,
  claimed: boolean,
  t: Translator = defaultTranslator,
  links?: { guildId: string; openerId: string },
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (!claimed) {
    row.addComponents(new ButtonBuilder().setCustomId(ticketClaimId(ticketId)).setLabel(t("tickets.button.claim", "Claim")).setStyle(ButtonStyle.Primary));
  } else {
    row.addComponents(new ButtonBuilder().setCustomId(ticketUnclaimId(ticketId)).setLabel(t("tickets.button.unclaim", "Unclaim")).setStyle(ButtonStyle.Secondary));
  }
  row.addComponents(new ButtonBuilder().setCustomId(ticketCloseId(ticketId)).setLabel(t("tickets.button.close", "Close")).setStyle(ButtonStyle.Danger));
  if (links) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(ticketMemberContextId(ticketId))
        .setLabel(t("tickets.button.memberContext", "Member context"))
        .setStyle(ButtonStyle.Secondary)
        .setEmoji("<:icons_Person:1544417372260278353>"),
      new ButtonBuilder()
        .setLabel(t("tickets.button.openOnDashboard", "Open on dashboard"))
        .setStyle(ButtonStyle.Link)
        .setURL(getGuildTicketsDashboardUrl(links.guildId, ticketId))
        .setEmoji("<:icons_link:1544417328597434500>"),
      new ButtonBuilder()
        .setLabel(t("tickets.button.identityCard", "Identity card"))
        .setStyle(ButtonStyle.Link)
        .setURL(getIdentityCardUrl(links.guildId, links.openerId))
        .setEmoji("<:icons_id:1544417556868104274>"),
    );
  }
  return row;
}

/** Action row attached to a just-closed ticket's message, letting staff clean up the channel. */
export function ticketClosedActionRow(ticketId: number, t: Translator = defaultTranslator): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(ticketDeleteId(ticketId)).setLabel(t("tickets.button.deleteTicket", "Delete ticket")).setStyle(ButtonStyle.Danger),
  );
}

export async function createTicketForMember(opts: {
  client: Client;
  guild: Guild;
  member: GuildMember;
  panel: TicketPanel;
  category: TicketCategory;
  guildConfig: GuildConfig;
  pluginConfig: TicketsConfig;
  formResponses?: TicketFormAnswer[];
  t?: Translator;
}): Promise<CreateTicketResult> {
  const { client, guild, member, panel, category, guildConfig, pluginConfig, formResponses, t = defaultTranslator } = opts;

  const blocked = await isBlacklisted(guild.id, member);
  if (blocked) {
    return {
      error: pluginConfig.blacklist_notify
        ? blocked.reason
          ? t("tickets.actions.blockedWithReason", "You are blocked from opening tickets in this server: {reason}", { reason: blocked.reason })
          : t("tickets.actions.blockedNoReason", "You are blocked from opening tickets in this server.")
        : t("tickets.actions.blocked", "You cannot open a ticket right now."),
    };
  }

  const passport = await checkPassportRequirement(member, pluginConfig.require_passport, t);
  if (!passport.ok) return { error: passport.message };

  const categoryLimit = category.max_open_per_user;
  if (categoryLimit === 0) {
    return { error: t("tickets.actions.categoryClosed", "This ticket category is not accepting new tickets right now.") };
  }
  const limit = categoryLimit ?? pluginConfig.max_open_tickets_per_user;
  const openCount = await countOpenTicketsForUser(guild.id, member.id);
  if (openCount >= limit) {
    return {
      error: t(
        "tickets.actions.openLimitReached",
        "You already have {count} open ticket(s) (max {max}).",
        { count: openCount, max: limit },
      ),
    };
  }

  const number = await nextTicketNumber(guild.id);
  const staffRoleIds = pluginConfig.staff_role_ids;
  const created = await createTicketContainer(guild, category, member, number, staffRoleIds);
  if (!created.ok) {
    const problem = created.problem;
    if (problem?.code === "missing") {
      return {
        error: t(
          "tickets.actions.threadChannelMissing",
          "The channel for this ticket category no longer exists. Ask a server admin to pick a new thread channel on the dashboard.",
        ),
      };
    }
    if (problem?.code === "not_text") {
      return {
        error: t(
          "tickets.actions.threadChannelNotText",
          "#{channel} isn't a text channel, so private ticket threads can't be created there. Ask a server admin to pick a text channel on the dashboard.",
          { channel: problem.channelName },
        ),
      };
    }
    if (problem?.code === "missing_permissions") {
      return {
        error: t(
          "tickets.actions.threadChannelPermissions",
          "Dreamliner is missing {permissions} in #{channel}, so it can't create your ticket thread. Ask a server admin to fix the channel's permissions.",
          { permissions: problem.missing.join(", "), channel: problem.channelName },
        ),
      };
    }
    return { error: t("tickets.actions.channelCreateFailed", "Could not create the ticket channel. Check the category's channel configuration.") };
  }
  const container = created.container;

  const ticket = await createTicket({
    guildId: guild.id,
    panelId: panel.id,
    categoryId: category.id,
    channelId: container.channelId,
    threadId: container.threadId,
    mode: container.mode,
    openerId: member.id,
    number,
    formResponses: formResponses ?? [],
  });

  const target = container.threadId ?? container.channelId;
  const channel = await fetchGuildChannel(client, guild.id, target);
  if (channel?.isTextBased() && "send" in channel) {
    // Notify the opener and any ping roles once (so they get a Discord notification),
    // then delete that message immediately — the notification already fired, but the
    // ticket channel doesn't keep a bare mention message cluttering its history, and
    // the persistent welcome embed below never re-pings on scroll-back/re-render.
    // When the AI Responder takes the ticket, staff ping roles are held back until it hands over.
    const aiFirst = aiHandlesCategory(pluginConfig.ai_responder, category.id);
    const pingTargets = [
      `<@${member.id}>`,
      ...(aiFirst ? [] : category.ping_role_ids.filter(Boolean).map((id) => `<@&${id}>`)),
    ];
    const pingMsg = await channel.send(pingTargets.join(" ")).catch(() => null);
    await pingMsg?.delete().catch(() => null);

    const embed = buildTicketOpenedEmbed(ticket, category, guild, client, guildConfig.emojis, t);
    await channel
      .send(containerReply(embed, false, [ticketActionRow(ticket.id, false, t, { guildId: guild.id, openerId: member.id })]))
      .catch(() => null);

    if (aiFirst) {
      // Not awaited: the member shouldn't wait on the AI to see their new ticket.
      void startTicketAi({ client, guild, guildConfig, pluginConfig, ticket, category }, member).catch(() => null);
    }
  }

  await sendModerationLog(
    client,
    guildConfig,
    buildTicketOpenLog({
      ticketNumber: ticket.number,
      opener: { id: member.id, name: member.user.username, avatarUrl: member.user.displayAvatarURL({ size: 128 }) },
      category: category.label,
      channel: { id: container.channelId },
    }),
    {
      guildId: guild.id,
      eventType: "ticket_open",
      actorId: member.id,
      channelId: container.channelId,
      payload: { ticketId: ticket.id },
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );

  return { ticket };
}

export async function performClaim(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  staffId: string,
): Promise<void> {
  await claimTicket(ticket.guildId, ticket.id, staffId);
  await sendModerationLog(
    client,
    guildConfig,
    buildTicketClaimLog({
      ticketNumber: ticket.number,
      staff: { id: staffId },
      channel: { id: ticket.channelId },
    }),
    {
      guildId: ticket.guildId,
      eventType: "ticket_claim",
      actorId: staffId,
      channelId: ticket.channelId,
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );
}

export async function performUnclaim(ticket: TicketRecord): Promise<void> {
  await unclaimTicket(ticket.guildId, ticket.id);
}

/** Assigns a ticket to a specific staff member on someone else's behalf (as opposed to
 * `/ticket claim`, which is always self-assignment). Uses the same `claimedBy` field —
 * assignment and claiming are the same underlying concept, just who initiated it differs. */
export async function performAssign(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  assigneeId: string,
  actorId: string,
): Promise<void> {
  await claimTicket(ticket.guildId, ticket.id, assigneeId);
  await sendModerationLog(
    client,
    guildConfig,
    buildTicketAssignLog({
      ticketNumber: ticket.number,
      assignee: { id: assigneeId },
      actor: { id: actorId },
      channel: { id: ticket.channelId },
      assigned: true,
    }),
    {
      guildId: ticket.guildId,
      eventType: "ticket_assign",
      actorId,
      targetId: assigneeId,
      channelId: ticket.channelId,
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );
}

export async function performUnassign(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  actorId: string,
): Promise<void> {
  const previousAssignee = ticket.claimedBy;
  await unclaimTicket(ticket.guildId, ticket.id);
  if (!previousAssignee) return;
  await sendModerationLog(
    client,
    guildConfig,
    buildTicketAssignLog({
      ticketNumber: ticket.number,
      assignee: { id: previousAssignee },
      actor: { id: actorId },
      channel: { id: ticket.channelId },
      assigned: false,
    }),
    {
      guildId: ticket.guildId,
      eventType: "ticket_assign",
      actorId,
      targetId: previousAssignee,
      channelId: ticket.channelId,
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );
}

/** Sets a ticket's work-in-progress status (Awaiting Response, On Hold, ...), independent of
 * open/closed. Passing "open" clears it back to no special status. */
export async function performSetStatus(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  status: TicketStatus,
  actorId: string,
): Promise<void> {
  await setSubStatus(ticket.guildId, ticket.id, status === "open" ? null : status);
  await sendModerationLog(
    client,
    guildConfig,
    buildTicketStatusLog({
      ticketNumber: ticket.number,
      status: TICKET_STATUS_LABELS[status],
      actor: { id: actorId },
      channel: { id: ticket.channelId },
    }),
    {
      guildId: ticket.guildId,
      eventType: "ticket_status",
      actorId,
      channelId: ticket.channelId,
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );
  if (pluginConfig.sync_status_to_topic) {
    const guild = client.guilds.cache.get(ticket.guildId);
    if (guild) await syncTicketStatusToChannel(guild, ticket, status);
  }
}

export async function performClose(
  client: Client,
  guild: Guild,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  category: TicketCategory | undefined,
  ticket: TicketRecord,
  actorId: string,
  reason?: string | null,
  t: Translator = defaultTranslator,
): Promise<{ transcriptId: string | null }> {
  // Last line of defence (callers check too): closing twice would re-save the transcript,
  // re-DM the opener and re-log. Re-read so a double click that raced past the caller's check stops here.
  const current = await getTicket(ticket.guildId, ticket.id);
  if (!current || current.status === "closed") return { transcriptId: null };
  const targetId = ticket.threadId ?? ticket.channelId;
  const channel = await fetchGuildChannel(client, ticket.guildId, targetId);

  let transcriptId: string | null = null;
  if (channel?.isTextBased()) {
    const messages = await buildTranscript(channel).catch(() => []);
    const channelName = "name" in channel && typeof channel.name === "string" ? channel.name : null;
    transcriptId = await saveTranscript(ticket.guildId, ticket.id, messages, channelName).catch(() => null);
  }
  if (transcriptId) void learnFromClosedTicket(client, ticket.guildId, ticket.id);

  const closedAt = await closeTicketRow(ticket.guildId, ticket.id, actorId, reason ?? null);
  // `ticket` was fetched before the close landed, so its closedAt is still null — build an
  // up-to-date record for everything below (embeds, transcript log/DM) instead of re-fetching.
  const closedTicket: TicketRecord = {
    ...ticket,
    status: "closed",
    closedAt,
    closedBy: actorId,
    closeReason: reason ?? null,
  };

  if (channel?.isTextBased() && "send" in channel) {
    const embed = buildTicketClosedEmbed(closedTicket, actorId, reason, client, guildConfig.emojis, t);
    await channel.send(containerReply(embed, false, [ticketClosedActionRow(ticket.id, t)])).catch(() => null);
  }

  const transcriptChannelId = category?.transcript_channel_id || pluginConfig.default_transcript_channel_id;
  if (transcriptId && transcriptChannelId) {
    await postTranscriptLog(client, transcriptChannelId, closedTicket, transcriptId, t).catch(() => null);
  }

  if (transcriptId && pluginConfig.dm_transcript_on_close) {
    const opener = await client.users.fetch(ticket.openerId).catch(() => null);
    if (opener) await dmTranscript(opener, closedTicket, transcriptId, t).catch(() => null);
  }

  // `feedback_enabled` (category override, else pluginConfig.feedback_enabled) reserves a spot for
  // a future "rate this ticket" DM; not wired up yet — dm_transcript_on_close covers the transcript DM.
  // Team Control (when on, with feedback.after_ticket) DMs the opener a rating for the staff member
  // who handled it and stores the score on the ticket's rating_score.
  void import("../../team_control/functions/feedback.js")
    .then(({ sendTicketRatingPrompt }) => sendTicketRatingPrompt(client, guild, closedTicket))
    .catch(() => null);

  await archiveContainer(guild, closedTicket);

  await sendModerationLog(
    client,
    guildConfig,
    buildTicketCloseLog({
      ticketNumber: ticket.number,
      actor: { id: actorId },
      channel: { id: ticket.channelId },
      reason,
    }),
    {
      guildId: ticket.guildId,
      eventType: "ticket_close",
      actorId,
      payload: { ticketId: ticket.id },
      channelId: ticket.channelId,
      caseLogOverride: pluginConfig.log_channel_id,
    },
  );

  return { transcriptId };
}

export async function performAddMember(guild: Guild, ticket: TicketRecord, userId: string): Promise<TicketRecord | null> {
  const updated = await addMember(ticket.guildId, ticket.id, userId);
  if (updated) await addMemberOverwrite(guild, ticket, userId);
  return updated;
}

export async function performRemoveMember(guild: Guild, ticket: TicketRecord, userId: string): Promise<TicketRecord | null> {
  const updated = await removeMember(ticket.guildId, ticket.id, userId);
  if (updated) await removeMemberOverwrite(guild, ticket, userId);
  return updated;
}

export async function bumpActivity(guildId: string, channelId: string): Promise<void> {
  await touchActivity(guildId, channelId);
}

/** Whether a member may close a ticket, given the category's `close_permission` policy. */
export function canCloseTicket(closePermission: string, isOpenerAllowed: boolean, isStaffAllowed: boolean): boolean {
  if (closePermission === "opener") return isOpenerAllowed;
  if (closePermission === "staff") return isStaffAllowed;
  return isOpenerAllowed || isStaffAllowed;
}

/**
 * What every human message in an open ticket sets off: the activity / staff-reply clocks (SLA
 * ladder, first response time), the AI Responder stepping back for staff, and automatic status
 * updates. Shared by the MessageCreate handler and replies sent from the dashboard, so both
 * behave the same. `containerId` is the channel (or thread) the message was posted in.
 */
export async function recordTicketMessage(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  containerId: string,
  authorId: string,
  isStaff: boolean,
): Promise<void> {
  if (isStaff) {
    await touchStaffReply(ticket.guildId, containerId, authorId).catch(() => null);
  } else {
    await touchActivity(ticket.guildId, containerId).catch(() => null);
  }

  // AI Responder: a member message gets an AI reply; a staff reply means staff took over.
  if (pluginConfig.ai_responder.enabled) onTicketMessage(client, ticket, authorId, isStaff);

  if (pluginConfig.auto_status_updates) {
    const nextStatus = isStaff ? "awaiting_response" : "in_progress";
    if (ticket.subStatus !== nextStatus) {
      await performSetStatus(client, guildConfig, pluginConfig, ticket, nextStatus, authorId).catch((err) => {
        log.error("Auto status update failed:", err);
      });
    }
  }
}

/** Longest reply the dashboard can post (Discord allows 2000 characters, the header takes the rest). */
export const WEB_REPLY_MAX_LENGTH = 1800;

/** A dashboard reply as posted in the ticket: a small header naming the staff member, then their text. */
export function formatWebReply(staffName: string, text: string, t: Translator = defaultTranslator): string {
  const name = staffName.replace(/[*_`~|\\<>@#]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "Staff";
  const header = t("tickets.webReply.header", "-# <:icons_reply:1544417399879770265> **{name}** replied from the dashboard", { name });
  return `${header}\n${text.trim().slice(0, WEB_REPLY_MAX_LENGTH)}`;
}

/**
 * Posts a staff reply into an open ticket from the dashboard. Nobody is pinged. Afterwards it
 * counts exactly like a staff message sent in Discord (first response, SLA reset, AI hand-off,
 * automatic status).
 */
export async function performWebReply(
  client: Client,
  guildConfig: GuildConfig,
  pluginConfig: TicketsConfig,
  ticket: TicketRecord,
  staffId: string,
  staffName: string,
  text: string,
  t: Translator = defaultTranslator,
): Promise<{ messageId: string } | { error: string }> {
  if (ticket.status === "closed") return { error: "This ticket is closed. Reopen it to reply." };
  const body = text.trim();
  if (!body) return { error: "Write a message first." };
  if (body.length > WEB_REPLY_MAX_LENGTH) return { error: `Replies can be up to ${WEB_REPLY_MAX_LENGTH} characters.` };
  const containerId = ticket.threadId ?? ticket.channelId;
  const channel = await fetchGuildChannel(client, ticket.guildId, containerId);
  if (!channel?.isTextBased() || !("send" in channel)) return { error: "The ticket's channel can't be reached. It may have been deleted." };
  const sent = await channel
    .send({ content: formatWebReply(staffName, body, t), allowedMentions: { parse: [] } })
    .catch(() => null);
  if (!sent) return { error: "Dreamliner couldn't post in the ticket's channel. Check its permissions there." };
  await recordTicketMessage(client, guildConfig, pluginConfig, ticket, containerId, staffId, true);
  return { messageId: sent.id };
}

/**
 * Reopens a closed ticket: the row goes back to open, the opener and added members get their
 * access back (thread unlocked and unarchived), and a note is posted in the ticket.
 */
export async function performReopen(
  client: Client,
  guild: Guild,
  ticket: TicketRecord,
  actorId: string,
  t: Translator = defaultTranslator,
): Promise<{ ok: true } | { error: string }> {
  const current = await getTicket(ticket.guildId, ticket.id);
  if (!current) return { error: "Ticket not found" };
  if (current.status !== "closed") return { error: "This ticket is already open." };
  const containerId = current.threadId ?? current.channelId;
  const channel = await fetchGuildChannel(client, ticket.guildId, containerId);
  if (!channel) return { error: "The ticket's channel was deleted, so it can't be reopened." };
  await reopenTicketRow(ticket.guildId, ticket.id);
  await restoreContainerAccess(guild, current);
  if (channel.isTextBased() && "send" in channel) {
    const embed = setEmbedAuthor(baseEmbed(), t("tickets.reopen.title", "Ticket reopened"), client, { tone: "success" });
    embed.setDescription(t("tickets.reopen.body", "<@{actor}> reopened ticket #{number}.", { actor: actorId, number: current.number }));
    await channel.send(containerReply(embed)).catch(() => null);
  }
  return { ok: true };
}

export { buildTicketClaimedEmbed };
