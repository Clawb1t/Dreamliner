/**
 * Dreamliner One gift link cards (contract: docs/one-gifts.md, "Gift link cards in Discord").
 * When someone posts a gift link in a server, Dreamliner replies with an embed (the Dreamliner logo
 * emoji, the gift's length and what One includes) and a "Claim for this server" button, a little
 * like a Nitro gift. Claiming edits the same message into its new state.
 *
 * - Only links whose code exists and is still claimable get a card. Unknown codes and links that
 *   are already used up, expired or withdrawn get no reply at all, so pasting junk or old links
 *   never makes the bot talk.
 * - `/gift/preview` posts the same card for a sample 30-day gift. Its button runs the same
 *   Manage Server check and then shows the claimed state, without any lookup, redeem or write.
 * - Claiming goes through `redeemGift` (live Manage Server check, one transaction) and the same
 *   per-user and per-code gift limits the website's claim window uses.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Message,
} from "discord.js";
import { guildResultOptions, resultReply } from "../../../core/responses.js";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { defaultTranslator, translatorFor, type Translator } from "../../../i18n/index.js";
import { resolveSiteUrl } from "../../../bridge/env.js";
import { giftRateLimit } from "../../../bridge/rateLimit.js";
import { hashGiftCode, lookupGift, normaliseGiftCode, redeemGift, type GiftFailCode } from "../../../bridge/oneGifts.js";
import { getLogger } from "../../../core/logger.js";
import { giftLengthText, type GiftCardInput, type GiftCardState } from "./oneGiftCard.js";
import { GIFT_LINK_HOSTS, RecentGiftCodes, extractGiftLinks, hostOf, type GiftLinkRef } from "./oneGiftLinkParse.js";

const log = getLogger("one-gift-links");

export const ONE_GIFT_PREFIX = "onegift:";
const CLAIM_PREFIX = `${ONE_GIFT_PREFIX}claim:`;
export const ONE_GIFT_PREVIEW_ID = `${ONE_GIFT_PREFIX}preview`;

const DAY_MS = 86_400_000;
const PREVIEW_DAYS = 30;
/** Real codes: a channel ignores a repeat of the same link for 10 minutes. */
const REPEAT_WINDOW_MS = 10 * 60_000;
/** The preview link can be posted again after a few seconds, to re-test the card. */
const PREVIEW_REPEAT_WINDOW_MS = 10_000;

const recent = new RecentGiftCodes(REPEAT_WINDOW_MS);

/** `onegift:claim:<code>`: 14 + at most 64 characters, well inside Discord's 100. */
export function claimCustomId(code: string): string {
  return `${CLAIM_PREFIX}${code}`;
}

export function parseGiftCustomId(customId: string): { kind: "preview" } | { kind: "code"; code: string } | null {
  if (customId === ONE_GIFT_PREVIEW_ID) return { kind: "preview" };
  if (!customId.startsWith(CLAIM_PREFIX)) return null;
  const code = normaliseGiftCode(customId.slice(CLAIM_PREFIX.length));
  return code ? { kind: "code", code } : null;
}

function giftHosts(): string[] {
  const dev = hostOf(resolveSiteUrl());
  return dev ? [...GIFT_LINK_HOSTS, dev] : [...GIFT_LINK_HOSTS];
}

// --- Card ------------------------------------------------------------------------------------

/** The Dreamliner logo application emoji (the same one onboarding and vote reminders use). */
const LOGO = "<:dreamlinerlogo:1536010087468892161>";

const COLOURS: Record<GiftCardState["kind"], number> = {
  open: 0x5865f2,
  // Stays blurple once claimed: only the text and the button change.
  claimed: 0x5865f2,
  used_up: 0x4f545c,
  expired: 0x4f545c,
  revoked: 0x4f545c,
};

/** Discord's own timestamp, so every viewer sees the date in their timezone. */
function discordDate(iso: string): string {
  return `<t:${Math.floor(new Date(iso).getTime() / 1000)}:D>`;
}

/**
 * The gift message: one embed (the Dreamliner logo, the length, what One includes) and the
 * button row. Claiming edits the same message into its claimed or finished state.
 */
async function buildCardMessage(input: GiftCardInput, customId: string, t: Translator = defaultTranslator) {
  const length = input.days === null ? t("utility.oneGift.forGood", "for good") : giftLengthText(input.days);
  const headline = `## ${LOGO} Dreamliner One`;
  let body: string;
  switch (input.state.kind) {
    case "open":
      body =
        input.days === null
          ? t("utility.oneGift.openForever", "A gift of **Dreamliner One for good**.")
          : t("utility.oneGift.openDays", "A gift of **{length}** of Dreamliner One.", { length });
      body += "\n" + t("utility.oneGift.openHint", "A server manager can claim it for this server.");
      break;
    case "claimed": {
      const until = input.state.until
        ? t("utility.oneGift.claimedUntil", "Active until {date}.", { date: discordDate(input.state.until) })
        : t("utility.oneGift.claimedForever", "Active for good.");
      body = t("utility.oneGift.claimedBody", "Claimed for **{server}** by **{member}**.", {
        server: input.state.guildName,
        member: input.state.memberName,
      });
      body += "\n" + until;
      break;
    }
    case "used_up":
      body = t("utility.oneGift.usedUpBody", "This gift has already been claimed.");
      break;
    case "expired":
      body = t("utility.oneGift.expiredBody", "This gift has expired.");
      break;
    case "revoked":
      body = t("utility.oneGift.revokedBody", "This gift has been withdrawn.");
      break;
  }

  const embed = new EmbedBuilder().setColor(COLOURS[input.state.kind]).setDescription(`${headline}\n${body}`);
  if (input.state.kind === "open") {
    embed.addFields(
      { name: t("utility.oneGift.lengthField", "Length"), value: input.days === null ? t("utility.oneGift.forGoodField", "For good") : giftLengthText(input.days), inline: true },
      {
        name: t("utility.oneGift.includesField", "Includes"),
        value: t("utility.oneGift.includesValue", "Custom bot branding, Auto Translate, unlimited Autopilot and higher limits"),
        inline: true,
      },
    );
  }
  embed.setFooter({
    text: input.preview
      ? t("utility.oneGift.previewFooter", "Preview. Claiming this gives nothing.")
      : t("utility.oneGift.footer", "Dreamliner One gift"),
  });

  const labels: Record<GiftCardState["kind"], string> = {
    open: t("utility.oneGift.claimButton", "Claim for this server"),
    claimed: t("utility.oneGift.claimedButton", "Claimed"),
    used_up: t("utility.oneGift.usedUpButton", "Already claimed"),
    expired: t("utility.oneGift.expiredButton", "Expired"),
    revoked: t("utility.oneGift.revokedButton", "Withdrawn"),
  };
  const open = input.state.kind === "open";
  const button = new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(labels[input.state.kind])
    .setStyle(open ? ButtonStyle.Primary : ButtonStyle.Secondary)
    .setDisabled(!open);
  if (open) button.setEmoji({ id: "1536010087468892161", name: "dreamlinerlogo" });
  return {
    embeds: [embed],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
    allowedMentions: { parse: [] as const, repliedUser: false },
  };
}

// --- Posting ---------------------------------------------------------------------------------

/** Called from the utility plugin's MessageCreate handler (plugin already known to be enabled). */
export async function handleGiftLinks(message: Message, guildConfig: GuildConfig): Promise<void> {
  if (!message.guild || message.author.bot || message.webhookId || message.system) return;
  if (getPluginSettings(guildConfig, "utility").gift_link_embeds === false) return;

  const refs = extractGiftLinks(message.content, giftHosts());
  for (const ref of refs) {
    try {
      await handleOne(message, ref);
    } catch (error) {
      log.warn("Couldn't reply to a gift link:", error);
    }
  }
}

async function handleOne(message: Message, ref: GiftLinkRef): Promise<void> {
  const channelId = message.channelId;
  if (ref.kind === "preview") {
    if (recent.checkAndRemember(channelId, "preview", Date.now(), PREVIEW_REPEAT_WINDOW_MS)) return;
    await message.reply(await buildCardMessage({ days: PREVIEW_DAYS, preview: true, state: { kind: "open" } }, ONE_GIFT_PREVIEW_ID));
    return;
  }

  const codeKey = hashGiftCode(ref.code);
  if (recent.checkAndRemember(channelId, codeKey)) return;
  // The claim window's lookup limits: a flood of links from one person, or of one link, goes quiet.
  if (giftRateLimit("lookup", message.author.id, codeKey) !== null) return;

  const lookup = lookupGift(ref.code, null);
  // Unknown, used up, expired or withdrawn: no reply (see the file comment).
  if (lookup.state !== "ok") return;
  await message.reply(await buildCardMessage({ days: lookup.days, preview: false, state: { kind: "open" } }, claimCustomId(ref.code)));
}

// --- Claiming --------------------------------------------------------------------------------

function memberName(interaction: ButtonInteraction): string {
  const member = interaction.member;
  const fromMember = member && "displayName" in member ? member.displayName : null;
  return fromMember || interaction.user.globalName || interaction.user.username;
}

function canManage(interaction: ButtonInteraction): boolean {
  if (interaction.guild?.ownerId === interaction.user.id) return true;
  const perms = interaction.memberPermissions;
  return Boolean(perms?.has(PermissionFlagsBits.Administrator) || perms?.has(PermissionFlagsBits.ManageGuild));
}

function failMessage(code: GiftFailCode, t: Translator): string {
  switch (code) {
    case "used_up":
      return t("utility.oneGift.failUsedUp", "This gift has already been claimed.");
    case "expired":
      return t("utility.oneGift.failExpired", "This gift has expired.");
    case "revoked":
      return t("utility.oneGift.failRevoked", "This gift has been withdrawn.");
    case "already_redeemed":
      return t("utility.oneGift.failAlready", "You've already claimed this gift.");
    case "forever":
      return t(
        "utility.oneGift.failForever",
        "This server already has Dreamliner One for good, so the gift wasn't used. It can still go to another server.",
      );
    case "not_manager":
      return t("utility.oneGift.notManager", "Only server managers can claim this for the server.");
    case "not_in_server":
      return t("utility.oneGift.failNotInServer", "Dreamliner can't see this server right now. Try again in a moment.");
    case "not_found":
      return t("utility.oneGift.failNotFound", "This gift link doesn't exist.");
    default:
      return t("utility.oneGift.failGeneric", "This gift couldn't be claimed. Try again in a moment.");
  }
}

/** Button router entry for `onegift:*`. Returns false if the customId isn't one of ours. */
export async function handleGiftButton(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = parseGiftCustomId(interaction.customId);
  if (!parsed) return false;
  const { t } = await translatorFor(interaction.user.id);

  if (!interaction.inGuild() || !interaction.guild) {
    await interaction.reply(resultReply(t("common.serverOnlyTitle", "Server only"), t("common.serverOnlyBody", "This command can only be used in a server."), true));
    return true;
  }
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  const options = guildResultOptions(interaction.client, guildConfig);
  const ephemeral = (text: string, tone: "warning" | "error" | "neutral" = "warning") =>
    resultReply(t("utility.oneGift.title", "A Dreamliner One gift"), text, true, { ...options, tone });

  if (!pluginEnabled(guildConfig, "utility")) {
    await interaction.reply(ephemeral(t("utility.oneGift.pluginOff", "Utility is turned off in this server, so gifts can't be claimed here.")));
    return true;
  }
  if (!canManage(interaction)) {
    await interaction.reply(ephemeral(failMessage("not_manager", t)));
    return true;
  }

  if (parsed.kind === "preview") {
    // Same flow as a real claim, minus the lookup, the redeem and any write.
    const until = new Date(Date.now() + PREVIEW_DAYS * DAY_MS).toISOString();
    await interaction.deferUpdate();
    const card = await buildCardMessage(
      { days: PREVIEW_DAYS, preview: true, state: { kind: "claimed", guildName: interaction.guild.name, memberName: memberName(interaction), until } },
      ONE_GIFT_PREVIEW_ID,
    );
    await interaction.editReply({ ...card, attachments: [] });
    return true;
  }

  const { code } = parsed;
  const codeKey = hashGiftCode(code);
  const wait = giftRateLimit("redeem", interaction.user.id, codeKey);
  if (wait !== null) {
    await interaction.reply(ephemeral(t("utility.oneGift.rateLimited", "That's a few tries in a row. Try again in {seconds} seconds.", { seconds: wait })));
    return true;
  }

  await interaction.deferUpdate();
  const result = await redeemGift(interaction.client, { code, userId: interaction.user.id, guildId: interaction.guildId });

  if (result.ok) {
    const days = lookupGift(code, null).days;
    const card = await buildCardMessage(
      {
        days,
        preview: false,
        state: { kind: "claimed", guildName: interaction.guild.name, memberName: memberName(interaction), until: result.expiresAt },
      },
      claimCustomId(code),
    );
    await interaction.editReply({ ...card, attachments: [] });
    (await import("../../../bridge/responseCache.js")).markCachedStale("bridge-status");
    return true;
  }

  await interaction.followUp(ephemeral(failMessage(result.code, t)));

  // Used up, expired and withdrawn are for good: say so on the card too.
  if (result.code === "used_up" || result.code === "expired" || result.code === "revoked") {
    const days = lookupGift(code, null).days;
    const card = await buildCardMessage({ days, preview: false, state: { kind: result.code } }, claimCustomId(code));
    await interaction.editReply({ ...card, attachments: [] }).catch(() => null);
  }
  return true;
}
