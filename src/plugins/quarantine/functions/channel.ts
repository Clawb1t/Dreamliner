import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type Guild,
  type GuildMember,
  type Message,
  type OverwriteData,
  type TextChannel,
} from "discord.js";
import type { QuarantineConfig } from "../../../config/schemas/quarantine.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import { buildWelcomePayload } from "../../welcome_message/functions/messageBuilder.js";
import { ensureCategory } from "./setup.js";
import type { QuarantineRecord } from "./store.js";

/** The private channel each quarantined member gets: only they and staff can see it. */

const log = getLogger("quarantine");
const P = PermissionFlagsBits;
/** Discord's own cap on channels in one category. */
const CATEGORY_LIMIT = 50;

export function renderChannelName(template: string, record: Pick<QuarantineRecord, "id" | "userId" | "username">): string {
  const username = record.username.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  const name = template
    .replace(/\{username\}/g, username || record.userId)
    .replace(/\{id\}/g, String(record.id))
    .replace(/\{user_id\}/g, record.userId)
    .toLowerCase()
    .replace(/\s+/g, "-")
    .slice(0, 100);
  return name || `quarantine-${record.id}`;
}

/** Roles let into the private channels: the server's pick, else whoever is let into the review channel. */
export function staffRoleIds(guild: Guild, config: QuarantineConfig): string[] {
  const real = (ids: Iterable<string>) => [...new Set(ids)].filter((id) => id !== guild.id && guild.roles.cache.has(id));
  const chosen = real(config.channel.staff_roles);
  if (chosen.length) return chosen;
  const review = guild.channels.cache.get(config.review.channel_id ?? "");
  const allowed =
    review && "permissionOverwrites" in review
      ? [...review.permissionOverwrites.cache.values()].filter((o) => o.type === OverwriteType.Role && o.allow.has(P.ViewChannel)).map((o) => o.id)
      : [];
  return real([...allowed, ...config.review.ping_roles]);
}

/** What the member themselves may do in their channel. */
export function memberAccess(config: QuarantineConfig): { allow: bigint[]; deny: bigint[] } {
  const { can_talk, can_attach } = config.channel;
  const allow = [P.ViewChannel, P.ReadMessageHistory];
  const deny = [P.CreatePublicThreads, P.CreatePrivateThreads, P.MentionEveryone, P.UseExternalApps, P.AddReactions];
  (can_talk ? allow : deny).push(P.SendMessages);
  (can_talk && can_attach ? allow : deny).push(P.AttachFiles, P.EmbedLinks);
  return { allow, deny };
}

export async function createPrivateChannel(member: GuildMember, config: QuarantineConfig, record: QuarantineRecord): Promise<TextChannel | null> {
  const { guild } = member;
  const me = guild.members.me;
  if (!me?.permissions.has(P.ManageChannels)) return null;
  const category = await ensureCategory(guild, config);
  const full = category ? guild.channels.cache.filter((channel) => channel.parentId === category.id).size >= CATEGORY_LIMIT : true;
  // Discord refuses a channel setting for any permission the bot doesn't have itself.
  const mine = (bits: bigint[]) => bits.filter((bit) => me.permissions.has(bit));
  const access = memberAccess(config);
  const overwrites: OverwriteData[] = [
    { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
    { id: member.id, type: OverwriteType.Member, allow: mine(access.allow), deny: mine(access.deny) },
    { id: me.id, type: OverwriteType.Member, allow: mine([P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageChannels]) },
    ...staffRoleIds(guild, config).map((id) => ({
      id,
      type: OverwriteType.Role,
      allow: mine([P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks]),
    })),
  ];
  return guild.channels
    .create({
      name: renderChannelName(config.channel.name, record),
      type: ChannelType.GuildText,
      parent: full ? undefined : category?.id,
      topic: `Quarantine #${record.id} for ${record.username} (${record.userId})`,
      rateLimitPerUser: config.channel.slowmode_seconds,
      permissionOverwrites: overwrites,
      reason: `Quarantine #${record.id}`,
    })
    .catch((error: unknown) => {
      log.warn(`Couldn't make a quarantine channel in ${guild.id}: ${error instanceof Error ? error.message : error}`);
      return null;
    });
}

/** {reason}, {quarantine_id}, {case}, ... for the member's message and DMs. */
export function memberVars(record: QuarantineRecord, config: QuarantineConfig): Record<string, string> {
  const when = record.expiresAt ? `<t:${Math.floor(record.expiresAt.getTime() / 1000)}:R>` : "";
  const outcome = { release: "you'll be let back in", kick: "you'll be removed from the server", ban: "you'll be banned" }[config.deadline.action];
  return {
    reason: record.reason,
    quarantine_id: `#${record.id}`,
    case: record.caseId ? `#${record.caseId}` : "",
    started: `<t:${Math.floor(record.createdAt.getTime() / 1000)}:f>`,
    auto_action: when ? `If nobody gets to it, ${outcome} ${when}.` : "",
  };
}

/** Posts the server's "under review" message in the member's channel. */
export async function postMemberMessage(channel: TextChannel, member: GuildMember, config: QuarantineConfig, record: QuarantineRecord): Promise<Message | null> {
  const { content, embed, card } = config.message;
  const built = await buildWelcomePayload(
    { enabled: true, content, embed, card },
    { guildId: member.guild.id, member, user: member.user, guild: member.guild, extra: memberVars(record, config), cardSlot: "quarantine" },
  );
  const mention = `<@${member.id}>`;
  const text = typeof built.payload.content === "string" ? built.payload.content : "";
  const withPing = config.channel.ping_member && !text.includes(mention) ? [mention, text].filter(Boolean).join("\n").slice(0, 2000) : text;
  if (built.empty && !withPing) return null;
  const message = await channel
    .send({ ...built.payload, ...(withPing ? { content: withPing } : {}), allowedMentions: { users: config.channel.ping_member ? [member.id] : [] } })
    .catch((error: unknown) => {
      log.warn(`Couldn't post the under review message in ${member.guild.id}: ${error instanceof Error ? error.message : error}`);
      return null;
    });
  await message?.pin("Under review message").catch(() => null);
  return message;
}

export async function fetchPrivateChannel(guild: Guild, record: Pick<QuarantineRecord, "channelId">): Promise<TextChannel | null> {
  const channel = await fetchGuildChannel(guild.client, guild.id, record.channelId);
  return channel?.type === ChannelType.GuildText ? channel : null;
}

/** Lets the member back into their channel after they rejoin. */
export async function readmitToChannel(channel: TextChannel, member: GuildMember, config: QuarantineConfig): Promise<void> {
  const { allow, deny } = memberAccess(config);
  const names = (bits: bigint[], value: boolean) =>
    Object.entries(P)
      .filter(([, bit]) => bits.includes(bit) && member.guild.members.me?.permissions.has(bit))
      .map(([name]) => [name, value] as const);
  await channel.permissionOverwrites
    .edit(member.id, Object.fromEntries([...names(allow, true), ...names(deny, false)]), { reason: "Quarantined member rejoined" })
    .catch(() => null);
}

/** After a decision with "keep": the member loses access and the name shows it's over. */
export async function archivePrivateChannel(channel: TextChannel, userId: string): Promise<void> {
  await channel.permissionOverwrites.delete(userId, "Quarantine ended").catch(() => null);
  if (!channel.name.startsWith("closed-")) await channel.setName(`closed-${channel.name}`.slice(0, 100), "Quarantine ended").catch(() => null);
}
