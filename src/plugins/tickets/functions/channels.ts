import {
  ChannelType,
  PermissionFlagsBits,
  type Guild,
  type GuildMember,
  type PermissionsString,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import {
  TICKET_STATUS_LABELS,
  type TicketCategory,
  type TicketPanel,
  type TicketsConfig,
  type TicketStatus,
} from "../../../config/schemas/tickets.js";
import { permissionLabel } from "../../../core/actorPermissions.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import type { TicketRecord } from "./tickets.js";

const VIEW = PermissionFlagsBits.ViewChannel;
const SEND = PermissionFlagsBits.SendMessages;
const READ = PermissionFlagsBits.ReadMessageHistory;
const ATTACH = PermissionFlagsBits.AttachFiles;

export type TicketContainer = {
  channelId: string;
  threadId: string | null;
  mode: "channel" | "thread";
};

function renderName(pattern: string, vars: { number: number; username: string; category: string }): string {
  return pattern
    .replace(/\{number\}/g, String(vars.number))
    .replace(/\{username\}/g, vars.username)
    .replace(/\{category\}/g, vars.category)
    .slice(0, 90)
    .toLowerCase()
    .replace(/\s+/g, "-");
}

/** What Dreamliner needs in the text channel a category's private ticket threads are created in. */
export const THREAD_CHANNEL_PERMISSIONS = ["ViewChannel", "CreatePrivateThreads", "SendMessagesInThreads", "ManageThreads"] as const;

export type ThreadChannelProblem =
  | { code: "missing" }
  | { code: "not_text"; channelName: string }
  | { code: "missing_permissions"; channelName: string; missing: string[] };

export type ThreadChannelCheck = { ok: true; channel: TextChannel } | { ok: false; problem: ThreadChannelProblem };

type PermissionsLike = { missing(perms: readonly PermissionsString[]): PermissionsString[] } | null;
type CheckableChannel = { type: ChannelType; name?: string; permissionsFor?: (member: GuildMember) => PermissionsLike };

/**
 * Checks a channel picked as `thread_channel_id`: it must be a plain text channel (private threads
 * can't be made in announcement or forum channels) where Dreamliner has THREAD_CHANNEL_PERMISSIONS.
 * `channel` must already be scoped to the guild (fetchGuildChannel), so null also covers ids from
 * another server.
 */
export function checkThreadChannel(channel: CheckableChannel | null, me: GuildMember | null): ThreadChannelCheck {
  if (!channel) return { ok: false, problem: { code: "missing" } };
  const channelName = channel.name ?? "unknown";
  if (channel.type !== ChannelType.GuildText) return { ok: false, problem: { code: "not_text", channelName } };
  const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
  const missing = perms ? perms.missing(THREAD_CHANNEL_PERMISSIONS) : [...THREAD_CHANNEL_PERMISSIONS];
  if (missing.length) return { ok: false, problem: { code: "missing_permissions", channelName, missing: missing.map(permissionLabel) } };
  return { ok: true, channel: channel as unknown as TextChannel };
}

/** A readable sentence for a thread channel problem (dashboard errors and the Discord fallback text). */
export function threadChannelProblemMessage(problem: ThreadChannelProblem): string {
  switch (problem.code) {
    case "missing":
      return "The thread channel for this ticket category no longer exists in this server. Pick another text channel on the dashboard.";
    case "not_text":
      return `#${problem.channelName} isn't a text channel. Private ticket threads can only be created in a text channel.`;
    case "missing_permissions":
      return `Dreamliner is missing ${joinList(problem.missing)} in #${problem.channelName}, so it can't create private ticket threads there.`;
  }
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Checks a category's `thread_channel_id` in the live guild. Only meaningful when one is set. */
export async function resolveThreadChannel(guild: Guild, threadChannelId: string): Promise<ThreadChannelCheck> {
  const channel = await fetchGuildChannel(guild.client, guild.id, threadChannelId);
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  return checkThreadChannel(channel as CheckableChannel | null, me);
}

/** Thread-mode categories that name a thread channel, with where they sit. */
export function threadChannelEntries(config: Pick<TicketsConfig, "panels"> | null | undefined): Array<{ panel: TicketPanel; category: TicketCategory; channelId: string }> {
  const out: Array<{ panel: TicketPanel; category: TicketCategory; channelId: string }> = [];
  for (const panel of config?.panels ?? []) {
    for (const category of panel.categories ?? []) {
      const channelId = category.mode === "thread" ? category.thread_channel_id?.trim() : "";
      if (channelId) out.push({ panel, category, channelId });
    }
  }
  return out;
}

/**
 * Problems with thread channels a dashboard save newly points a category at (ones that weren't
 * already saved for that category), so a channel whose permissions later change never blocks
 * unrelated saves. Every entry is checked when `previous` is null.
 */
export async function newThreadChannelProblems(
  guild: Guild,
  next: Pick<TicketsConfig, "panels"> | null | undefined,
  previous: Pick<TicketsConfig, "panels"> | null | undefined,
): Promise<string[]> {
  const before = new Set(threadChannelEntries(previous).map((e) => `${e.category.id}:${e.channelId}`));
  const problems: string[] = [];
  for (const entry of threadChannelEntries(next)) {
    if (before.has(`${entry.category.id}:${entry.channelId}`)) continue;
    const check = await resolveThreadChannel(guild, entry.channelId);
    if (!check.ok) problems.push(`${entry.category.label.trim() || "Untitled category"}: ${threadChannelProblemMessage(check.problem)}`);
  }
  return problems;
}

/** Every problem with the thread channels in one panel, for refusing to post it. */
export async function panelThreadChannelProblems(guild: Guild, panel: TicketPanel): Promise<string[]> {
  return newThreadChannelProblems(guild, { panels: [panel] }, null);
}

export type CreateTicketContainerResult =
  | { ok: true; container: TicketContainer }
  /** `problem` is set when a chosen thread channel is unusable; null for any other failure. */
  | { ok: false; problem: ThreadChannelProblem | null };

/**
 * Creates the private channel or thread a new ticket lives in. Channel mode creates a channel under
 * `category.category_channel_id`. Thread mode creates a private thread in `thread_channel_id` when
 * one is set, otherwise (configs from before that field) in the category channel itself if it can
 * hold threads, or else the first cached text channel inside that category.
 */
export async function createTicketContainer(
  guild: Guild,
  category: TicketCategory,
  opener: GuildMember,
  ticketNumber: number,
  staffRoleIds: string[],
): Promise<CreateTicketContainerResult> {
  const name = renderName(category.naming_pattern || "ticket-{number}", {
    number: ticketNumber,
    username: opener.user.username,
    category: category.label,
  });

  const supportRoles = category.support_role_ids.length ? category.support_role_ids : staffRoleIds;

  if (category.mode === "thread") {
    let forumOrText: unknown;
    const threadChannelId = category.thread_channel_id?.trim();
    if (threadChannelId) {
      const check = await resolveThreadChannel(guild, threadChannelId);
      if (!check.ok) return { ok: false, problem: check.problem };
      forumOrText = check.channel;
    } else {
      const parent = await guild.channels.fetch(category.category_channel_id || "").catch(() => null);
      forumOrText =
        parent && "threads" in parent
          ? parent
          : guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.parentId === category.category_channel_id);
    }
    if (!forumOrText || typeof forumOrText !== "object" || !("threads" in forumOrText)) return { ok: false, problem: null };
    const thread = await (forumOrText as TextChannel)
      .threads.create({
        name,
        type: ChannelType.PrivateThread,
        invitable: false,
        reason: `Ticket #${ticketNumber} for ${opener.user.tag}`,
      })
      .catch(() => null);
    if (!thread) return { ok: false, problem: null };
    await thread.members.add(opener.id).catch(() => null);
    for (const roleId of supportRoles) {
      const role = await guild.roles.fetch(roleId).catch(() => null);
      if (!role) continue;
      for (const member of role.members.values()) {
        await thread.members.add(member.id).catch(() => null);
      }
    }
    return { ok: true, container: { channelId: (forumOrText as TextChannel).id, threadId: thread.id, mode: "thread" } };
  }

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [VIEW] },
    { id: opener.id, allow: [VIEW, SEND, READ, ATTACH] },
    ...supportRoles.map((roleId) => ({ id: roleId, allow: [VIEW, SEND, READ, ATTACH] })),
  ];

  const channel = await guild.channels
    .create({
      name,
      type: ChannelType.GuildText,
      parent: category.category_channel_id || undefined,
      permissionOverwrites: overwrites,
      reason: `Ticket #${ticketNumber} for ${opener.user.tag}`,
    })
    .catch(() => null);
  if (!channel) return { ok: false, problem: null };
  return { ok: true, container: { channelId: channel.id, threadId: null, mode: "channel" } };
}

/**
 * Reflects a ticket's status on its channel. A channel-mode ticket's status goes in the channel
 * topic; threads have no topic field at all, so a thread-mode ticket's status is prefixed onto
 * the thread name instead, stripping any previous status prefix first so it doesn't keep growing.
 * Best-effort, never throws. Losing this sync is not worth risking the actual status change.
 */
export async function syncTicketStatusToChannel(guild: Guild, ticket: TicketRecord, status: TicketStatus): Promise<void> {
  const label = TICKET_STATUS_LABELS[status];
  try {
    if (ticket.threadId) {
      const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
      if (!thread?.isThread()) return;
      const baseName = (thread as ThreadChannel).name.replace(/^\[[^\]]+\]\s*/, "");
      const nextName = status === "open" ? baseName : `[${label}] ${baseName}`;
      await (thread as ThreadChannel).setName(nextName.slice(0, 100)).catch(() => null);
      return;
    }
    const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
    if (channel && "setTopic" in channel) {
      await (channel as TextChannel).setTopic(status === "open" ? null : `Status: ${label}`).catch(() => null);
    }
  } catch {
    // Best-effort: a failed sync should never block the actual status change.
  }
}

export async function addMemberOverwrite(guild: Guild, ticket: TicketRecord, userId: string): Promise<void> {
  if (ticket.threadId) {
    const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
    if (thread?.isThread()) await (thread as ThreadChannel).members.add(userId).catch(() => null);
    return;
  }
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel && "permissionOverwrites" in channel) {
    await (channel as TextChannel).permissionOverwrites.edit(userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true }).catch(() => null);
  }
}

export async function removeMemberOverwrite(guild: Guild, ticket: TicketRecord, userId: string): Promise<void> {
  if (ticket.threadId) {
    const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
    if (thread?.isThread()) await (thread as ThreadChannel).members.remove(userId).catch(() => null);
    return;
  }
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel && "permissionOverwrites" in channel) {
    await (channel as TextChannel).permissionOverwrites.delete(userId).catch(() => null);
  }
}

/**
 * Closes off a ticket's container without destroying it (archive+lock a thread, or just leave the
 * channel in place) so staff can still read history before/after the transcript step. Hard deletion
 * only happens via the explicit delete action in functions/tickets.ts's deleteTicket + channel.delete.
 *
 * Also strips the opener and everyone added via /ticket add from the container, leaving only staff
 * (who see it through their support role, not a per-user overwrite) with access.
 */
export async function archiveContainer(guild: Guild, ticket: TicketRecord): Promise<void> {
  const nonStaffIds = [ticket.openerId, ...ticket.memberIds];

  if (ticket.threadId) {
    const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
    if (thread?.isThread()) {
      for (const userId of nonStaffIds) {
        await (thread as ThreadChannel).members.remove(userId).catch(() => null);
      }
      await (thread as ThreadChannel).setArchived(true).catch(() => null);
      await (thread as ThreadChannel).setLocked(true).catch(() => null);
    }
    return;
  }
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel && "permissionOverwrites" in channel) {
    for (const userId of nonStaffIds) {
      await (channel as TextChannel).permissionOverwrites.delete(userId).catch(() => null);
    }
  }
}

/** Undoes archiveContainer: unlocks/unarchives the thread (or leaves the channel alone) and
 * re-grants the opener and everyone in memberIds the access closing the ticket revoked. */
export async function restoreContainerAccess(guild: Guild, ticket: TicketRecord): Promise<void> {
  const nonStaffIds = [ticket.openerId, ...ticket.memberIds];

  if (ticket.threadId) {
    const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
    if (thread?.isThread()) {
      await (thread as ThreadChannel).setLocked(false).catch(() => null);
      await (thread as ThreadChannel).setArchived(false).catch(() => null);
      for (const userId of nonStaffIds) {
        await (thread as ThreadChannel).members.add(userId).catch(() => null);
      }
    }
    return;
  }
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel && "permissionOverwrites" in channel) {
    for (const userId of nonStaffIds) {
      await (channel as TextChannel)
        .permissionOverwrites.edit(userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true })
        .catch(() => null);
    }
  }
}

export async function deleteContainer(guild: Guild, ticket: TicketRecord): Promise<void> {
  if (ticket.threadId) {
    const thread = await guild.channels.fetch(ticket.threadId).catch(() => null);
    if (thread) await thread.delete().catch(() => null);
    return;
  }
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel) await channel.delete("Ticket deleted").catch(() => null);
}
