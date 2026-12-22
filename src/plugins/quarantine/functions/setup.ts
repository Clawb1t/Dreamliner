import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type NonThreadGuildBasedChannel,
  type Role,
} from "discord.js";
import type { QuarantineConfig } from "../../../config/schemas/quarantine.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import { isQuarantined, quarantineForChannel } from "../../../core/quarantineState.js";
import { getSetup, saveSetup } from "./store.js";

/**
 * What a server needs before anyone can be quarantined: a role with no permissions, denied View
 * Channel everywhere, and a category for the private channels. Everything here can be run again at
 * any time: it only changes what's missing. Deleting the role undoes all of it, since Discord drops
 * a role's channel settings with it.
 */

const log = getLogger("quarantine");
const CONCURRENCY = 4;
/** A chosen role held by more people than this is almost certainly the wrong one. */
const MAX_OTHER_HOLDERS = 10;
const VIEW = PermissionFlagsBits.ViewChannel;
const READ_ONLY_OFF = ["SendMessages", "SendMessagesInThreads", "CreatePublicThreads", "CreatePrivateThreads", "AddReactions", "Connect"] as const;

export class QuarantineSetupError extends Error {}

/** The role quarantined members carry, or null when there isn't a usable one yet. */
export function currentRole(guild: Guild, config: QuarantineConfig): Role | null {
  const id = config.roles.role_id?.trim() || getSetup(guild.id).roleId;
  return (id && guild.roles.cache.get(id)) || null;
}

const locks = new Map<string, Promise<unknown>>();
/** One setup at a time per server, so two quarantines at once don't both make a role. */
async function exclusive<T>(guildId: string, task: () => Promise<T>): Promise<T> {
  const run = (locks.get(guildId) ?? Promise.resolve()).catch(() => null).then(task);
  locks.set(guildId, run);
  try {
    return await run;
  } finally {
    if (locks.get(guildId) === run) locks.delete(guildId);
  }
}

export function ensureRole(guild: Guild, config: QuarantineConfig): Promise<Role> {
  return exclusive(guild.id, async () => {
    const existing = currentRole(guild, config);
    if (existing) {
      if (!existing.editable) throw new QuarantineSetupError(`The @${existing.name} role is above mine, so I can't give it. Move my role above it.`);
      if (existing.managed || existing.id === guild.id) throw new QuarantineSetupError("The quarantine role can't be @everyone or a role run by another app.");
      const others = existing.members.filter((member) => !isQuarantined(guild.id, member.id)).size;
      if (config.roles.role_id?.trim() && others > MAX_OTHER_HOLDERS) {
        throw new QuarantineSetupError(`${others} members already have @${existing.name}, and they'd all lose sight of the server. Pick a role nobody has, or let me make one.`);
      }
      return existing;
    }
    if (config.roles.role_id?.trim()) throw new QuarantineSetupError("The chosen quarantine role no longer exists. Pick another one on the dashboard.");
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) throw new QuarantineSetupError("I need Manage Roles.");
    const role = await guild.roles.create({ name: config.roles.role_name, permissions: [], mentionable: false, reason: "Quarantine setup" });
    saveSetup(guild.id, { roleId: role.id });
    return role;
  });
}

/** The category private channels go in: the server's pick, else Dreamliner's own. Null only when it can't be made. */
export function ensureCategory(guild: Guild, config: QuarantineConfig): Promise<CategoryChannel | null> {
  return exclusive(guild.id, async () => {
    const chosen = config.channel.category_id?.trim();
    for (const id of [chosen, getSetup(guild.id).categoryId]) {
      const channel = await fetchGuildChannel(guild.client, guild.id, id);
      if (channel?.type === ChannelType.GuildCategory) return channel;
    }
    const me = guild.members.me;
    if (!me?.permissions.has(PermissionFlagsBits.ManageChannels)) return null;
    const created = await guild.channels
      .create({
        name: "Quarantine",
        type: ChannelType.GuildCategory,
        permissionOverwrites: [
          { id: guild.id, type: OverwriteType.Role, deny: [VIEW] },
          { id: me.id, type: OverwriteType.Member, allow: [VIEW, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels] },
        ],
        reason: "Quarantine setup",
      })
      .catch((error: unknown) => {
        log.warn(`Couldn't make a quarantine category in ${guild.id}: ${error instanceof Error ? error.message : error}`);
        return null;
      });
    if (created) saveSetup(guild.id, { categoryId: created.id });
    return created;
  });
}

type RoleRule = "hidden" | "readable";

function ruleFor(channel: NonThreadGuildBasedChannel, config: QuarantineConfig): RoleRule {
  return config.roles.visible_channels.includes(channel.id) ? "readable" : "hidden";
}

/** Whether the quarantine role already has the right setting in a channel. */
export function channelReady(channel: NonThreadGuildBasedChannel, roleId: string, config: QuarantineConfig): boolean {
  const overwrite = channel.permissionOverwrites.cache.get(roleId);
  if (ruleFor(channel, config) === "hidden") return Boolean(overwrite?.deny.has(VIEW));
  return Boolean(overwrite?.allow.has(VIEW) && overwrite.deny.has(PermissionFlagsBits.SendMessages));
}

async function applyRule(channel: NonThreadGuildBasedChannel, roleId: string, config: QuarantineConfig): Promise<void> {
  const reason = { reason: "Quarantine: only their own channel is visible" };
  if (ruleFor(channel, config) === "hidden") {
    await channel.permissionOverwrites.edit(roleId, { ViewChannel: false }, reason);
    return;
  }
  // Discord refuses a channel setting for any permission the bot doesn't have itself.
  const mine = channel.guild.members.me?.permissions;
  const off = READ_ONLY_OFF.filter((name) => mine?.has(PermissionFlagsBits[name]));
  await channel.permissionOverwrites.edit(roleId, { ViewChannel: true, ...Object.fromEntries(off.map((name) => [name, false])) }, reason);
}

function lockableChannels(guild: Guild): NonThreadGuildBasedChannel[] {
  return [...guild.channels.cache.values()].filter(
    (channel): channel is NonThreadGuildBasedChannel => !channel.isThread() && "permissionOverwrites" in channel && !quarantineForChannel(channel.id),
  );
}

export type HideResult = { changed: number; failed: string[] };

/**
 * Hides every channel from the quarantine role that isn't hidden yet. Categories go first: Discord
 * passes their change on to every channel that's synced with them, which saves most of the calls.
 */
export async function hideChannels(guild: Guild, roleId: string, config: QuarantineConfig): Promise<HideResult> {
  const result: HideResult = { changed: 0, failed: [] };
  const run = async (channels: NonThreadGuildBasedChannel[]) => {
    for (let i = 0; i < channels.length; i += CONCURRENCY) {
      await Promise.all(
        channels.slice(i, i + CONCURRENCY).map(async (channel) => {
          if (channelReady(channel, roleId, config)) return;
          try {
            await applyRule(channel, roleId, config);
            result.changed++;
          } catch {
            result.failed.push(channel.name);
          }
        }),
      );
    }
  };
  const channels = lockableChannels(guild).filter((channel) => !channelReady(channel, roleId, config));
  const categories = channels.filter((channel) => channel.type === ChannelType.GuildCategory);
  await run(categories);
  const rest = channels.filter((channel) => channel.type !== ChannelType.GuildCategory);
  // Give Discord's updates for the synced channels a moment to arrive before checking the rest.
  if (categories.length && rest.length) await new Promise((resolve) => setTimeout(resolve, 1_500));
  await run(rest);
  return result;
}

/** Hides one channel from the quarantine role, e.g. one that was just made. */
export async function hideChannel(channel: NonThreadGuildBasedChannel, config: QuarantineConfig): Promise<void> {
  const role = currentRole(channel.guild, config);
  if (!role || quarantineForChannel(channel.id) || channelReady(channel, role.id, config)) return;
  await applyRule(channel, role.id, config).catch((error: unknown) =>
    log.warn(`Couldn't hide #${channel.name} from quarantined members in ${channel.guild.id}: ${error instanceof Error ? error.message : error}`),
  );
}

/** Makes everything ready ahead of time, so the first quarantine is instant. */
export async function prepareGuild(guild: Guild, config: QuarantineConfig): Promise<HideResult & { roleId: string }> {
  const role = await ensureRole(guild, config);
  if (config.channel.enabled) await ensureCategory(guild, config);
  return { ...(await hideChannels(guild, role.id, config)), roleId: role.id };
}

/** Removes the role and category Dreamliner made. Never touches ones the server picked itself. */
export async function undoSetup(guild: Guild): Promise<void> {
  const { roleId, categoryId } = getSetup(guild.id);
  const role = roleId ? guild.roles.cache.get(roleId) : null;
  if (role) await role.delete("Quarantine setup removed");
  const category = await fetchGuildChannel(guild.client, guild.id, categoryId);
  if (category?.type === ChannelType.GuildCategory && !guild.channels.cache.some((channel) => channel.parentId === category.id)) {
    await category.delete("Quarantine setup removed");
  }
  saveSetup(guild.id, { roleId: null, categoryId: null });
}
