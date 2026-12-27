import { ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder } from "discord.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { embedReply } from "../../../core/responses.js";
import { getDreamlinerOnePublicStatus } from "../../../bridge/dreamlinerOne.js";
import {
  DREAMLINER_ONE_APPLICATION_ID,
  getConfiguredOneSkuId,
} from "../../../bridge/oneEntitlements.js";
import { getGuildDashboardUrl, getSiteUrl, linkButton } from "../../../core/docsUrl.js";
import { requireUtilityPermission } from "../functions/commandHelpers.js";
import { buildPremiumEmbed } from "../functions/premium.js";

export const oneCommands: SlashCommandDefinition[] = [
  {
    plugin: "utility",
    permission: "can_one",
    data: new SlashCommandBuilder()
      .setName("premium")
      .setDescription("Check whether Premium is active for this server, or subscribe"),
    execute: async (ctx) => {
      // Also answers "server only" outside a server.
      const auth = await requireUtilityPermission(ctx, "can_one");
      const guildId = ctx.interaction.guildId;
      if (!auth || !guildId) return;

      const status = await getDreamlinerOnePublicStatus(guildId);
      const buttons = new ActionRowBuilder<ButtonBuilder>();

      if (status.active) {
        buttons.addComponents(linkButton(ctx.t("utility.one.manageInDashboard", "Manage in dashboard"), getGuildDashboardUrl(guildId)));
      } else {
        // A Premium/SKU button only works when the SKU belongs to the exact same Discord
        // application as the bot sending it — Discord rejects the whole message otherwise
        // (BUTTON_COMPONENT_INVALID_APPLICATION). That's always true for the production
        // Dreamliner bot, but never true for a dev/test bot running under a different
        // application, so check first instead of letting the reply fail outright.
        const canShowPurchaseButton = ctx.client.application?.id === DREAMLINER_ONE_APPLICATION_ID;
        if (canShowPurchaseButton) {
          buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Premium).setSKUId(getConfiguredOneSkuId()));
        }
        buttons.addComponents(
          linkButton(
            canShowPurchaseButton ? ctx.t("utility.one.learnMore", "Learn more") : ctx.t("utility.one.subscribeOnWebsite", "Subscribe on the website"),
            `${getSiteUrl()}/premium`,
          ),
        );
      }

      await ctx.interaction.reply(embedReply(buildPremiumEmbed(status, ctx.t), ctx.ephemeral, [buttons]));
    },
  },
];
