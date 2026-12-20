import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { deferReplyOptions, resultReply, slashResultOptions } from "../../../core/responses.js";
import { requirePluginPermission } from "../../../core/pluginCommand.js";
import { canManageRole, isStaffRole, safeAddRole, safeRemoveRole } from "../../../core/roles.js";
import { askGiveAll } from "../functions/giveAll.js";

export const rolesCommands: SlashCommandDefinition[] = [
  {
    plugin: "roles",
    data: new SlashCommandBuilder()
      .setName("roles")
      .setDescription("Manage member roles")
      .addSubcommandGroup((group) =>
        group
          .setName("give")
          .setDescription("Give a role")
          .addSubcommand((sub) =>
            sub
              .setName("user")
              .setDescription("Give a role to a member")
              .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
              .addRoleOption((o) => o.setName("role").setDescription("Role to give").setRequired(true)),
          )
          .addSubcommand((sub) =>
            sub
              .setName("all")
              .setDescription("Give a role to every member of the server")
              .addRoleOption((o) => o.setName("role").setDescription("Role to give everyone").setRequired(true))
              .addBooleanOption((o) => o.setName("include_bots").setDescription("Give it to bots too (default: no)")),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("remove")
          .setDescription("Remove a role from a member")
          .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
          .addRoleOption((o) => o.setName("role").setDescription("Role to remove").setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("list")
          .setDescription("List a member's roles")
          .addUserOption((o) => o.setName("user").setDescription("Member (defaults to you)")),
      ),
    execute: async (ctx) => {
      const group = ctx.interaction.options.getSubcommandGroup(false);
      const sub = group === "give" ? `give_${ctx.interaction.options.getSubcommand()}` : ctx.interaction.options.getSubcommand();

      if (sub === "give_all") {
        const auth = await requirePluginPermission(ctx, "roles", "can_give_all");
        if (!auth) return;
        const guild = ctx.interaction.guild!;
        const role = guild.roles.cache.get(ctx.interaction.options.getRole("role", true).id);
        const deny = (title: string, text: string) =>
          ctx.interaction.reply(resultReply(title, text, ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
        if (!role) return void (await deny(ctx.t("roles.roleNotFoundTitle", "Role not found"), ctx.t("roles.roleNotFoundDesc", "Could not resolve that role.")));
        // The person needs Manage Roles themselves: Dreamliner never does more than they could.
        const isOwner = auth.member.id === guild.ownerId;
        if (!isOwner && !auth.member.permissions.has(PermissionFlagsBits.ManageRoles)) {
          return void (await deny("Permission denied", "You need Manage Roles to give a role to everyone."));
        }
        if (!canManageRole(auth.member, role)) {
          return void (await deny(ctx.t("roles.permissionDeniedTitle", "Permission denied"), ctx.t("roles.permissionDeniedDesc", "You cannot manage that role.")));
        }
        if (isStaffRole(role)) {
          return void (await deny("Not a role for everyone", "That role has moderation or admin permissions, so it can't be given to every member."));
        }
        await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
        await askGiveAll((payload) => ctx.interaction.editReply(payload as never), {
          guild,
          role,
          actorId: ctx.interaction.user.id,
          includeBots: ctx.interaction.options.getBoolean("include_bots") ?? false,
          channelId: ctx.interaction.channelId,
        });
        return;
      }

      if (sub === "give_user") {
        const auth = await requirePluginPermission(ctx, "roles", "can_give");
        if (!auth) return;

        const user = ctx.interaction.options.getUser("user", true);
        const role = ctx.interaction.options.getRole("role", true);
        const member = await ctx.interaction.guild!.members.fetch(user.id).catch(() => null);
        if (!member) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.memberNotFoundTitle", "Member not found"), ctx.t("roles.memberNotFoundDesc", "Could not resolve that member."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        const guildRole = ctx.interaction.guild!.roles.cache.get(role.id);
        if (!guildRole) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.roleNotFoundTitle", "Role not found"), ctx.t("roles.roleNotFoundDesc", "Could not resolve that role."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        if (!canManageRole(auth.member, guildRole, member)) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.permissionDeniedTitle", "Permission denied"), ctx.t("roles.permissionDeniedDesc", "You cannot manage that role."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        const result = await safeAddRole(member, role.id, `Roles give by ${ctx.interaction.user.tag}`, { allowStaffRoles: true });
        if (!result.ok) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.couldNotGiveTitle", "Could not give role"), result.reason, ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        await ctx.interaction.reply(
          resultReply(
            ctx.t("roles.roleGivenTitle", "Role given"),
            ctx.t("roles.roleGivenDesc", "Gave {role} to {user}.", { role: role.toString(), user: user.tag }),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: "<:icons_createrole:1544417841225146418>" }),
          ),
        );
        return;
      }

      if (sub === "remove") {
        const auth = await requirePluginPermission(ctx, "roles", "can_remove");
        if (!auth) return;

        const user = ctx.interaction.options.getUser("user", true);
        const role = ctx.interaction.options.getRole("role", true);
        const member = await ctx.interaction.guild!.members.fetch(user.id).catch(() => null);
        if (!member) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.memberNotFoundTitle", "Member not found"), ctx.t("roles.memberNotFoundDesc", "Could not resolve that member."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        const guildRole = ctx.interaction.guild!.roles.cache.get(role.id);
        if (!guildRole) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.roleNotFoundTitle", "Role not found"), ctx.t("roles.roleNotFoundDesc", "Could not resolve that role."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        if (!canManageRole(auth.member, guildRole, member)) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.permissionDeniedTitle", "Permission denied"), ctx.t("roles.permissionDeniedDesc", "You cannot manage that role."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        const result = await safeRemoveRole(member, role.id, `Roles remove by ${ctx.interaction.user.tag}`);
        if (!result.ok) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.couldNotRemoveTitle", "Could not remove role"), result.reason, ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        await ctx.interaction.reply(
          resultReply(
            ctx.t("roles.roleRemovedTitle", "Role removed"),
            ctx.t("roles.roleRemovedDesc", "Removed {role} from {user}.", { role: role.toString(), user: user.tag }),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: "<:icons_deleterole:1544417865346715718>" }),
          ),
        );
        return;
      }

      if (sub === "list") {
        const auth = await requirePluginPermission(ctx, "roles", "can_list");
        if (!auth) return;

        const user = ctx.interaction.options.getUser("user") ?? ctx.interaction.user;
        const member = await ctx.interaction.guild!.members.fetch(user.id).catch(() => null);
        if (!member) {
          await ctx.interaction.reply(resultReply(ctx.t("roles.memberNotFoundTitle", "Member not found"), ctx.t("roles.memberNotFoundDesc", "Could not resolve that member."), ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));
          return;
        }

        const roles = member.roles.cache
          .filter((r) => r.id !== ctx.interaction.guildId)
          .sort((a, b) => b.position - a.position)
          .map((r) => r.toString())
          .join(", ");

        await ctx.interaction.reply(
          resultReply(
            ctx.t("roles.listTitle", "{user}'s roles", { user: user.tag }),
            roles.length > 0 ? roles : ctx.t("roles.noRoles", "No roles."),
            ctx.ephemeral,
            slashResultOptions(ctx, { emoji: "<:icons_roles:1544417804994871338>" }),
          ),
        );
      }
    },
  },
];
