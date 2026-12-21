import { Events } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { zAutomodConfig } from "../../config/schemas/automod.js";
import {
  handleAutomodAvatar,
  handleAutomodMemberAdd,
  handleAutomodMessage,
  handleAutomodMessageUpdate,
} from "./functions/handlers.js";
import { handleNativeAutomodExecution } from "./functions/nativeSync.js";
import { cleanMemberName, cleanUserNameEverywhere } from "./functions/nameCleanup.js";

export const automodPlugin = definePlugin({
  name: "automod",
  configSchema: zAutomodConfig,
  slashCommands: [],
  events: [
    {
      name: Events.MessageCreate,
      execute: async (_client, message: unknown) => {
        await handleAutomodMessage(message as import("discord.js").Message);
      },
    },
    {
      name: Events.MessageUpdate,
      execute: async (_client, oldMessage: unknown, newMessage: unknown) => {
        await handleAutomodMessageUpdate(
          oldMessage as import("discord.js").Message,
          newMessage as import("discord.js").Message,
        );
      },
    },
    {
      name: Events.GuildMemberAdd,
      execute: async (_client, member: unknown) => {
        await handleAutomodMemberAdd(member as import("discord.js").GuildMember);
        await cleanMemberName(member as import("discord.js").GuildMember);
        await handleAutomodAvatar(member as import("discord.js").GuildMember);
      },
    },
    {
      // Dehoisting and Dezalgo: a nickname set or changed.
      name: Events.GuildMemberUpdate,
      execute: async (_client, oldMember: unknown, newMember: unknown) => {
        const before = oldMember as import("discord.js").GuildMember | import("discord.js").PartialGuildMember;
        const after = newMember as import("discord.js").GuildMember;
        if (!before.partial && before.nickname === after.nickname) return;
        await cleanMemberName(after);
      },
    },
    {
      // Dehoisting and Dezalgo: a Discord display name or username changed (shown wherever there's no nickname).
      name: Events.UserUpdate,
      execute: async (_client, oldUser: unknown, newUser: unknown) => {
        const before = oldUser as import("discord.js").User | import("discord.js").PartialUser;
        const after = newUser as import("discord.js").User;
        if (!before.partial && before.globalName === after.globalName && before.username === after.username) return;
        await cleanUserNameEverywhere(after);
      },
    },
    {
      name: Events.AutoModerationActionExecution,
      execute: async (_client, execution: unknown) => {
        await handleNativeAutomodExecution(execution as import("discord.js").AutoModerationActionExecution);
      },
    },
  ],
});
