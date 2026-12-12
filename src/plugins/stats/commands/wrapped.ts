import {
  ApplicationIntegrationType,
  ButtonStyle,
  ComponentType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type InteractionReplyOptions,
} from "discord.js";
import { DEFAULT_DATE_PREFS, formatDateFor, type DatePrefs } from "../../../core/dates/format.js";
import { datePrefsFor } from "../../../core/dates/userDateFormat.js";
import type { SlashCommandDefinition } from "../../../core/types.js";
import { DREAMLINER_ACCENT } from "../../../core/embeds.js";
import { APP_EMOJI } from "../../../core/appEmojis.js";
import { getWrappedUrl } from "../../../core/docsUrl.js";
import { wrappedWindow, type WrappedWindow } from "../../../core/wrapped/window.js";

/** "29 August 2026" or "August 29, 2026", in the reader's order (core/dates). */
function longDate(iso: string, prefs: DatePrefs): string {
  return formatDateFor(iso, { day: "numeric", month: "long", year: "numeric" }, prefs);
}

/**
 * The /wrapped reply: one calm line and, from the countdown on, a link to the website, where Wrapped
 * lives. Ephemeral.
 */
export function buildWrappedReply(window: WrappedWindow, prefs: DatePrefs = DEFAULT_DATE_PREFS): InteractionReplyOptions {
  const lastDay = longDate(new Date(Date.parse(window.closesAt) - 1).toISOString(), prefs);
  const content =
    window.phase === "open"
      ? `${APP_EMOJI.tada} **Dreamliner Wrapped ${window.year}** is ready. Your year on Dreamliner, from the servers you spent it in to the emoji you leaned on. Sign in on the website to see it. Open until ${lastDay}.`
      : window.phase === "countdown"
        ? `${APP_EMOJI.hourglass} **Dreamliner Wrapped ${window.year}** opens on ${longDate(window.opensAt, prefs)}. Your year is being wrapped as we speak, and the countdown is on the website.`
        : `${APP_EMOJI.hourglass} **Dreamliner Wrapped ${window.year}** returns in December. Your year is still being written until then.`;
  const label = window.phase === "open" ? `Open Wrapped ${window.year}` : "See the countdown";
  return {
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
    components: [
      {
        type: ComponentType.Container,
        accent_color: DREAMLINER_ACCENT,
        components: [
          { type: ComponentType.TextDisplay, content },
          ...(window.phase === "closed"
            ? []
            : [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label, url: getWrappedUrl() }] }]),
        ],
      },
    ],
  } as InteractionReplyOptions;
}

export const wrappedCommands: SlashCommandDefinition[] = [
  {
    // Personal and read-only (it only links to the website), so no permission flag. Also works as a
    // user app in DMs.
    plugin: "stats",
    userInstallable: true,
    data: new SlashCommandBuilder()
      .setName("wrapped")
      .setDescription("Your Dreamliner Wrapped, the yearly recap on the website")
      .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
      .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel),
    execute: async (ctx) => {
      await ctx.interaction.reply(buildWrappedReply(wrappedWindow(), datePrefsFor(ctx.interaction.user.id, ctx.interaction.locale)));
    },
  },
];
