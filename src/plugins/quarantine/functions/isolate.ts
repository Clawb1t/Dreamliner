import { PermissionFlagsBits, type Guild, type GuildMember, type NonThreadGuildBasedChannel, type Role } from "discord.js";
import type { QuarantineConfig } from "../../../config/schemas/quarantine.js";
import { getLogger } from "../../../core/logger.js";

/** Cutting a member off from the server, and letting them back in. */

const log = getLogger("quarantine");
const VIEW = PermissionFlagsBits.ViewChannel;

const STAFF_FLAGS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
];

export function isStaffMember(member: GuildMember): boolean {
  return member.id === member.guild.ownerId || STAFF_FLAGS.some((flag) => member.permissions.has(flag));
}

/** Roles that come off: everything but @everyone, roles the bot can't touch, and ones the server keeps. */
export function rolesToTake(member: GuildMember, config: QuarantineConfig, quarantineRoleId: string | null): Role[] {
  const keep = new Set(config.roles.keep_roles);
  return [...member.roles.cache.values()].filter(
    (role) => role.id !== member.guild.id && role.id !== quarantineRoleId && !role.managed && role.editable && !keep.has(role.id),
  );
}

/** Why this member can't be quarantined, or null when they can. */
export function isolationProblem(member: GuildMember, config: QuarantineConfig): string | null {
  const { guild } = member;
  if (member.user.bot) return "Bots can't be quarantined. Kick it instead.";
  if (member.id === guild.ownerId) return "The server's owner can't be quarantined.";
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) return "I need Manage Roles to quarantine anyone.";
  if (!member.manageable) return "Their highest role is at or above mine, so I can't change their roles.";
  const taken = new Set(rolesToTake(member, config, null).map((role) => role.id));
  const admin = member.roles.cache.find((role) => role.permissions.has(PermissionFlagsBits.Administrator) && !taken.has(role.id));
  if (admin) return `They'd keep @${admin.name}, which has Administrator, so nothing could be hidden from them.`;
  return null;
}

/** Channels a member can still see that they shouldn't. */
export function leakedChannels(member: GuildMember, config: QuarantineConfig, ownChannelId: string | null): NonThreadGuildBasedChannel[] {
  const allowed = new Set([ownChannelId, ...config.roles.visible_channels]);
  return [...member.guild.channels.cache.values()].filter(
    (channel): channel is NonThreadGuildBasedChannel => !channel.isThread() && !allowed.has(channel.id) && channel.permissionsFor(member).has(VIEW),
  );
}

/**
 * Hides, by name, any channel the member can still see: ones opened up by a role they had to keep
 * (server booster, linked roles) or by a setting on the member themselves. A member's own setting
 * always wins over their roles'. Returns every channel hidden this way so far, each with what the
 * member's own setting was before ("id:allow", "id:inherit", or "id:none" when they had none).
 */
export async function closeLeaks(member: GuildMember, config: QuarantineConfig, ownChannelId: string | null, already: string[]): Promise<{ hidden: string[]; failed: string[] }> {
  const hidden = new Map(already.map((entry) => [entry.split(":")[0]!, entry]));
  const failed: string[] = [];
  for (const channel of leakedChannels(member, config, ownChannelId)) {
    const own = channel.permissionOverwrites.cache.get(member.id);
    const before = !own ? "none" : own.allow.has(VIEW) ? "allow" : "inherit";
    try {
      await channel.permissionOverwrites.edit(member.id, { ViewChannel: false }, { reason: "Quarantine: only their own channel is visible" });
      if (!hidden.has(channel.id)) hidden.set(channel.id, `${channel.id}:${before}`);
    } catch {
      failed.push(channel.name);
    }
  }
  return { hidden: [...hidden.values()], failed };
}

/** Swaps the member's roles for the quarantine role in one call. Throws when Discord refuses. */
export async function takeRoles(member: GuildMember, config: QuarantineConfig, role: Role, reason: string): Promise<GuildMember> {
  const taken = new Set(rolesToTake(member, config, role.id).map((r) => r.id));
  const next = [...member.roles.cache.keys()].filter((id) => id !== member.guild.id && !taken.has(id));
  if (!next.includes(role.id)) next.push(role.id);
  const updated = await member.roles.set(next, reason);
  if (updated.voice?.channelId) await updated.voice.disconnect(reason).catch(() => null);
  return updated;
}

/** Roles from a saved list that can be handed back now. */
export function restorableRoles(guild: Guild, roleIds: string[]): string[] {
  return roleIds.filter((id) => {
    const role = guild.roles.cache.get(id);
    return Boolean(role && id !== guild.id && !role.managed && role.editable);
  });
}

/**
 * Whether a role only ever holds someone back: it denies something in a channel, opens nothing
 * anywhere and adds no permission of its own (a "Muted" or "No media" role). Leaving one of these
 * off would let someone see or do more after a quarantine than before it.
 */
export function onlyRestricts(role: Role): boolean {
  if ((role.permissions.bitfield & ~role.guild.roles.everyone.permissions.bitfield) !== 0n) return false;
  let denies = false;
  for (const channel of role.guild.channels.cache.values()) {
    if (channel.isThread()) continue;
    const overwrite = channel.permissionOverwrites.cache.get(role.id);
    if (!overwrite) continue;
    if (overwrite.allow.bitfield !== 0n) return false;
    denies ||= overwrite.deny.bitfield !== 0n;
  }
  return denies;
}

/**
 * Takes the quarantine role off and gives back what was taken. Roles that only restrict come back
 * even when the server doesn't return roles. Returns names of roles that couldn't come back.
 */
export async function giveRolesBack(member: GuildMember, config: QuarantineConfig, quarantineRoleId: string | null, saved: string[], reason: string): Promise<string[]> {
  const returned = config.roles.restore
    ? saved
    : saved.filter((id) => {
        const role = member.guild.roles.cache.get(id);
        return Boolean(role && onlyRestricts(role));
      });
  const wanted = [...new Set([...returned, ...config.roles.release_roles])];
  const back = restorableRoles(member.guild, wanted);
  const current = [...member.roles.cache.keys()].filter((id) => id !== member.guild.id && id !== quarantineRoleId);
  await member.roles.set([...new Set([...current, ...back])], reason);
  return wanted.filter((id) => !back.includes(id)).map((id) => member.guild.roles.cache.get(id)?.name ?? "a deleted role");
}

/**
 * Puts each channel closeLeaks hid back to how it was for this member, and nothing more: a channel
 * is only ever listed because they could already see it. If staff changed or removed the member's
 * setting there in the meantime, theirs stands.
 */
export async function reopenChannels(guild: Guild, userId: string, hidden: string[]): Promise<void> {
  const reason = "Quarantine ended";
  for (const entry of hidden) {
    const [id, before] = entry.split(":");
    const channel = guild.channels.cache.get(id!);
    if (!channel || channel.isThread()) continue;
    const own = channel.permissionOverwrites.cache.get(userId);
    if (!own?.deny.has(VIEW)) continue;
    // Nothing on it but our own "hidden", so it can go entirely.
    const bare = own.allow.bitfield === 0n && own.deny.bitfield === VIEW;
    const change =
      before === "none" && bare
        ? channel.permissionOverwrites.delete(userId, reason)
        : channel.permissionOverwrites.edit(userId, { ViewChannel: before === "allow" ? true : null }, { reason });
    await change.catch((error: unknown) =>
      log.warn(`Couldn't reopen #${channel.name} for ${userId} in ${guild.id}: ${error instanceof Error ? error.message : error}`),
    );
  }
}
