import { ChannelType, Events, type Channel, type Client, type GuildBan, type GuildMember, type Message, type NonThreadGuildBasedChannel, type PartialGuildMember, type Role } from "discord.js";
import { zQuarantineConfig } from "../../config/schemas/quarantine.js";
import { definePlugin } from "../../core/plugin.js";
import { registerIntervalTask } from "../../core/scheduler.js";
import { quarantineCommands, quarantineContextMenus } from "./commands.js";
import { PLUGIN } from "./functions/config.js";
import {
  handleBan,
  handleChannelChange,
  handleChannelDelete,
  handleMemberAdd,
  handleMemberRemove,
  handleMemberUpdate,
  handleMessage,
  handleRoleDelete,
  reconcile,
  sweepQuarantines,
} from "./functions/events.js";

const asGuildChannel = (channel: unknown): NonThreadGuildBasedChannel | null => {
  const value = channel as Channel;
  return value.isDMBased() || value.isThread() ? null : value;
};

/**
 * Quarantine: a member under review loses their roles and sees nothing but a private channel of
 * their own, while staff decide from a review channel or the dashboard. Other systems start one
 * with autoQuarantine (functions/service.ts).
 */
export const quarantinePlugin = definePlugin({
  name: PLUGIN,
  configSchema: zQuarantineConfig,
  slashCommands: quarantineCommands,
  contextMenuCommands: quarantineContextMenus,
  events: [
    { name: Events.ClientReady, once: true, execute: async (client) => reconcile(client as Client) },
    { name: Events.GuildMemberAdd, execute: async (_client, member: unknown) => handleMemberAdd(member as GuildMember) },
    { name: Events.GuildMemberRemove, execute: async (_client, member: unknown) => handleMemberRemove(member as GuildMember | PartialGuildMember) },
    { name: Events.GuildMemberUpdate, execute: async (_client, _before: unknown, member: unknown) => handleMemberUpdate(member as GuildMember) },
    { name: Events.GuildBanAdd, execute: async (_client, ban: unknown) => handleBan(ban as GuildBan) },
    { name: Events.GuildRoleDelete, execute: async (_client, role: unknown) => handleRoleDelete(role as Role) },
    {
      name: Events.ChannelCreate,
      execute: async (_client, channel: unknown) => {
        const target = asGuildChannel(channel);
        if (target) await handleChannelChange(target);
      },
    },
    {
      name: Events.ChannelUpdate,
      execute: async (_client, _before: unknown, channel: unknown) => {
        const target = asGuildChannel(channel);
        if (target) await handleChannelChange(target);
      },
    },
    {
      name: Events.ChannelDelete,
      execute: async (_client, channel: unknown) => {
        const target = asGuildChannel(channel);
        if (target?.type === ChannelType.GuildText) await handleChannelDelete(target.guild, target.id);
      },
    },
    { name: Events.MessageCreate, execute: async (_client, message: unknown) => handleMessage(message as Message) },
  ],
  onLoad: async () => {
    registerIntervalTask({ id: "quarantine:sweep", intervalMs: 60_000, run: sweepQuarantines });
  },
});
