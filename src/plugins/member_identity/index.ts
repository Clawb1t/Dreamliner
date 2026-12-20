import { Events } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { zMemberIdentityConfig } from "../../config/schemas/plugins.js";
import { configManager } from "../../config/manager.js";
import { pluginEnabled } from "../../core/pluginCommand.js";
import { memberIdentityCommands } from "./commands.js";
import { getMemberIdentityConfig, identityChanged, restoreMemberIdentity, saveMemberIdentity } from "./functions/handlers.js";

export const memberIdentityPlugin = definePlugin({
  name: "member_identity",
  configSchema: zMemberIdentityConfig,
  slashCommands: memberIdentityCommands,
  events: [
    {
      name: Events.GuildMemberAdd,
      execute: async (_client, member: unknown) => {
        const m = member as import("discord.js").GuildMember;
        if (!m.guild) return;
        // Not awaited: with delay_ms set this resolves only after the delay. Autorole's
        // skip_if_restored shares the same restore through restoreMemberIdentity's per-join memo.
        void restoreMemberIdentity(m).catch(() => false);
      },
    },
    {
      name: Events.GuildMemberRemove,
      execute: async (_client, member: unknown) => {
        const m = member as import("discord.js").GuildMember | import("discord.js").PartialGuildMember;
        if (!m.guild) return;

        const guildConfig = await configManager.getEffectiveConfig(m.guild.id);
        if (!pluginEnabled(guildConfig, "member_identity")) return;
        if (!getMemberIdentityConfig(guildConfig).save_on_leave) return;

        await saveMemberIdentity(m, { mergeIfSparse: true }).catch(() => null);
      },
    },
    {
      name: Events.GuildMemberUpdate,
      execute: async (_client, oldMember: unknown, newMember: unknown) => {
        const oldM = oldMember as import("discord.js").GuildMember | import("discord.js").PartialGuildMember;
        const newM = newMember as import("discord.js").GuildMember;
        if (!newM.guild) return;
        if (!identityChanged(oldM, newM)) return;

        const guildConfig = await configManager.getEffectiveConfig(newM.guild.id);
        if (!pluginEnabled(guildConfig, "member_identity")) return;
        if (!getMemberIdentityConfig(guildConfig).save_on_update) return;

        // An uncached (partial) old member can't be diffed, so identityChanged reports a change
        // for every update. The save still runs (it's the only thing keeping the snapshot fresh
        // for members the cache has swept), but skips rewriting an identical row.
        await saveMemberIdentity(newM, { skipIfRecentlySaved: oldM.partial }).catch(() => null);
      },
    },
  ],
});
