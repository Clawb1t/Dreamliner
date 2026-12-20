import { Events } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { zGiveawaysConfig } from "../../config/schemas/giveaways.js";
import { registerIntervalTask } from "../../core/scheduler.js";
import { getLogger } from "../../core/logger.js";
import { giveawaysCommands } from "./commands.js";
import { processDueGiveaways } from "./functions/scheduler.js";
import { handleGiveawayReaction } from "./functions/handlers.js";
import { activeMessageGoals, recordGiveawayMessage } from "./functions/messageProgress.js";
import { configManager } from "../../config/manager.js";
import { pluginEnabled } from "../../core/pluginCommand.js";

const log = getLogger("giveaways");

export const giveawaysPlugin = definePlugin({
  name: "giveaways",
  configSchema: zGiveawaysConfig,
  slashCommands: giveawaysCommands,
  events: [
    {
      // Message requirement: count messages towards running giveaways that need them.
      name: Events.MessageCreate,
      tracking: true,
      execute: async (_client, message: unknown) => {
        const msg = message as import("discord.js").Message;
        if (!msg.guild || msg.author.bot || msg.webhookId || msg.system) return;
        if (!(await activeMessageGoals(msg.guild.id)).length) return;
        const guildConfig = await configManager.getEffectiveConfig(msg.guild.id);
        if (!pluginEnabled(guildConfig, "giveaways")) return;
        await recordGiveawayMessage(msg.guild.id, msg.author.id).catch((err) => log.warn("Failed to count a giveaway message:", err));
      },
    },
    {
      name: Events.MessageReactionAdd,
      execute: async (client, reaction: unknown, user: unknown) => {
        await handleGiveawayReaction(
          client,
          reaction as import("discord.js").MessageReaction,
          user as import("discord.js").User,
          "add",
        );
      },
    },
    {
      name: Events.MessageReactionRemove,
      execute: async (client, reaction: unknown, user: unknown) => {
        await handleGiveawayReaction(
          client,
          reaction as import("discord.js").MessageReaction,
          user as import("discord.js").User,
          "remove",
        );
      },
    },
  ],
  onLoad: async (ctx) => {
    registerIntervalTask({
      id: "giveaways:due",
      intervalMs: 30_000,
      run: processDueGiveaways,
    });
    // Restart catch-up: resolve any giveaway that came due while the bot was offline immediately,
    // instead of waiting for the next 30s tick.
    void processDueGiveaways(ctx.client).catch((err) => {
      log.error("Restart catch-up pass for due giveaways failed:", err);
    });
  },
});

export { handleGiveawayEnterButton, handleGiveawayLeaveButton, handleGiveawayClaimButton } from "./functions/handlers.js";
export { GIVEAWAY_ENTER_PREFIX, GIVEAWAY_LEAVE_PREFIX, GIVEAWAY_CLAIM_PREFIX } from "./functions/customIds.js";
export { handleGiveawayAutocomplete } from "./commands.js";
