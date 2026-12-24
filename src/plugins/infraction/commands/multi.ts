import { SlashCommandBuilder, type GuildMember, type SlashCommandSubcommandBuilder } from "discord.js";
import { deferReplyOptions, replyOrEdit, resultReply, slashResultOptions } from "../../../core/responses.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { replyIfReasonRequired, requireInfractionPermission } from "../functions/commandHelpers.js";
import { parseDuration } from "../functions/duration.js";
import { DISCORD_TIMEOUT_MAX_MS } from "../functions/infractions.js";
import { formatReason } from "../functions/moderation.js";
import { askMulti, MULTI_ACTIONS, parseUserIds, type MultiAction } from "../functions/multi.js";

const withUsers = (sub: SlashCommandSubcommandBuilder) =>
  sub.addStringOption((o) => o.setName("users").setDescription("User IDs or mentions, with spaces or commas between them (up to 300)").setRequired(true));
const withReason = (sub: SlashCommandSubcommandBuilder, required = false) =>
  sub.addStringOption((o) =>
    o
      .setName("reason")
      .setDescription(required ? "Why (they can see this). Pick a saved reason or type your own" : "Saved on every case. Pick a saved reason or type your own")
      .setRequired(required)
      .setMaxLength(400)
      .setAutocomplete(true),
  );
/** Undoing something: the saved reasons are for punishments, so they aren't offered here. */
const withNote = (sub: SlashCommandSubcommandBuilder) => sub.addStringOption((o) => o.setName("reason").setDescription("Reason, saved on every case").setMaxLength(400));

export const multiCommands: SlashCommandDefinition[] = [
  {
    plugin: "infractions",
    // On top of this, each action needs its own permission and Discord permission (see multiProblem).
    permission: "can_multi",
    data: new SlashCommandBuilder()
      .setName("multi")
      .setDescription("Moderate lots of people at once from a list of user IDs")
      .addSubcommand((sub) => withReason(withUsers(sub.setName("kick").setDescription("Kick everyone on a list"))))
      .addSubcommand((sub) =>
        withReason(
          withUsers(sub.setName("ban").setDescription("Ban everyone on a list, including people who aren't here"))
            .addStringOption((o) => o.setName("duration").setDescription("Unban them after this long, e.g. 12h, 7d. Leave out for a permanent ban"))
            .addIntegerOption((o) => o.setName("delete_days").setDescription("Days of messages to delete (0-7)").setMinValue(0).setMaxValue(7)),
        ),
      )
      .addSubcommand((sub) =>
        withReason(
          withUsers(sub.setName("mute").setDescription("Time out everyone on a list")).addStringOption((o) =>
            o.setName("duration").setDescription("How long, e.g. 30m, 2h, 1d. Uses the server default if left blank"),
          ),
        ),
      )
      .addSubcommand((sub) => withReason(withUsers(sub.setName("quarantine").setDescription("Quarantine everyone on a list")), true))
      .addSubcommand((sub) => withNote(withUsers(sub.setName("unban").setDescription("Unban everyone on a list"))))
      .addSubcommand((sub) => withNote(withUsers(sub.setName("unmute").setDescription("End the timeout of everyone on a list")))),
    execute: async (ctx) => {
      const auth = await requireInfractionPermission(ctx, "can_multi");
      if (!auth) return;
      const { interaction } = ctx;
      await interaction.deferReply(deferReplyOptions(ctx.ephemeral));
      const action = interaction.options.getSubcommand() as MultiAction;
      const meta = MULTI_ACTIONS[action];
      if (!meta) return;
      const refuse = (text: string) => replyOrEdit(interaction, resultReply(`Multi ${meta.verb.toLowerCase()}`, text, ctx.ephemeral, slashResultOptions(ctx, { tone: "error" })));

      const typed = action === "ban" || action === "mute" ? interaction.options.getString("duration") : null;
      const durationMs = typed ? parseDuration(typed) : action === "mute" ? (auth.pluginConfig.default_duration.tempmute ?? null) : null;
      if (typed && !durationMs) return void (await refuse("Invalid duration. Use formats like `30m`, `2h`, `1d`."));
      if (action === "mute" && !durationMs) return void (await refuse("No duration given and no server default is configured."));
      if (action === "mute" && durationMs! > DISCORD_TIMEOUT_MAX_MS) return void (await refuse("Discord timeouts cannot exceed **28 days**. Use a shorter duration."));

      const rawReason = interaction.options.getString("reason");
      const required = action === "ban" ? (durationMs ? "tempban" : "ban") : action === "kick" || action === "mute" ? action : null;
      if (required && (await replyIfReasonRequired(ctx, auth.pluginConfig, required, rawReason, `Multi ${meta.verb.toLowerCase()}`))) return;

      await askMulti((payload) => interaction.editReply(payload), {
        guild: interaction.guild!,
        guildConfig: ctx.guildConfig,
        actor: interaction.member as GuildMember,
        ...parseUserIds(interaction.options.getString("users", true)),
        ephemeral: ctx.ephemeral,
        request: {
          action,
          reason: formatReason(rawReason),
          durationMs: durationMs || null,
          deleteDays: action === "ban" ? (interaction.options.getInteger("delete_days") ?? auth.pluginConfig.ban_delete_message_days) : 0,
        },
      });
    },
  },
];
