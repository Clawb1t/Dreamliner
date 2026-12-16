import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import { isDashboardSuperuser } from "../../bridge/superuser.js";

/**
 * Which channels' stored messages someone may read through the dashboard. Managing a server doesn't
 * mean seeing every channel in Discord, and stored messages mustn't become a way around that.
 */
export type ChannelAccess = {
  /** Owner, Administrator or platform staff: sees every channel, deleted ones included. */
  all: boolean;
  canRead: (channelId: string) => boolean;
};

const EVERYTHING: ChannelAccess = { all: true, canRead: () => true };

export async function channelAccessFor(guild: Guild, userId: string): Promise<ChannelAccess> {
  if (guild.ownerId === userId || isDashboardSuperuser(userId)) return EVERYTHING;
  const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
  if (!member) return { all: false, canRead: () => false };
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return EVERYTHING;
  const memo = new Map<string, boolean>();
  return {
    all: false,
    canRead: (channelId) => {
      const known = memo.get(channelId);
      if (known != null) return known;
      const allowed = memberCanRead(guild, member, channelId);
      memo.set(channelId, allowed);
      return allowed;
    },
  };
}

/** A channel that can't be found (deleted, or an archived thread) can't be checked, so it's a no. */
function memberCanRead(guild: Guild, member: GuildMember, channelId: string): boolean {
  const channel = guild.channels.cache.get(channelId);
  const permissions = channel?.permissionsFor(member);
  if (!channel || !permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return false;
  return channel.type !== ChannelType.PrivateThread || permissions.has(PermissionFlagsBits.ManageThreads);
}
