import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder, type AutocompleteInteraction, type ButtonInteraction } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { APP_EMOJI } from "../../../core/appEmojis.js";
import { baseEmbed, discordTs, type ResultContainer } from "../../../core/embeds.js";
import { canUseUtility } from "../../../core/guildHelpers.js";
import { canViewCrossServerData } from "../../../core/privacy/ghostMode.js";
import { contentReply, deferReplyOptions, embedEdit, embedWithFilesEdit, embedWithFilesReply, guildResultOptions, pingComponent, resultEdit, resultReply, slashResultOptions } from "../../../core/responses.js";
import type { SlashCommandContext, SlashCommandDefinition } from "../../../core/types.js";
import { translatorFor, type Translator } from "../../../i18n/index.js";
import { cardImage } from "../functions/cards/images.js";
import {
  claimWeeklyCard,
  closeTrade,
  completeTrade,
  createTrade,
  getCard,
  getOpenTrade,
  listCards,
  listCollection,
  MAX_OPEN_TRADES,
  RARITY_META,
  type Card,
  type Rarity,
  type Trade,
} from "../functions/cards/store.js";
import { requireUtilityPermission } from "../functions/commandHelpers.js";

export const CARD_TRADE_PREFIX = "cardtrade:";
/** `cardpage:<viewer>:<owner>:<index>`: Back and Next on a collection. */
export const CARD_PAGE_PREFIX = "cardpage:";

const rarityLabel = (rarity: Rarity, t: Translator) => t(`cards.rarity.${rarity}`, RARITY_META[rarity].label);
const rarityLine = (rarity: Rarity, t: Translator) => `${APP_EMOJI.star} ${rarityLabel(rarity, t)}`;

const notFound = (t: Translator) => t("cards.notFound", "Pick a card from the list that appears as you type.");

const refusal = (ctx: SlashCommandContext) => async (text: string) => {
  await ctx.interaction.reply(resultReply("", text, true, slashResultOptions(ctx, { tone: "error" })));
};

/** Loads the pictures and points the message at them. A missing file just leaves the picture out. */
async function withPictures(container: ResultContainer, cards: Card[]): Promise<AttachmentBuilder[]> {
  const files: AttachmentBuilder[] = [];
  for (const card of cards) {
    const picture = await cardImage(card.imageKey);
    if (picture) files.push(new AttachmentBuilder(picture, { name: `card-${card.id}.webp` }));
  }
  container.setImages(files.map((file) => `attachment://${file.name}`));
  return files;
}

async function claim(ctx: SlashCommandContext): Promise<void> {
  await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
  const result = claimWeeklyCard(ctx.interaction.user.id);
  if (!result.ok) {
    const text =
      result.reason === "wait"
        ? ctx.t("cards.claim.wait", "You've had this week's card. Your next one is ready {time}.", { time: discordTs(result.nextAt) })
        : ctx.t("cards.claim.none", "There are no cards to collect yet.");
    await ctx.interaction.editReply(resultEdit("", text, slashResultOptions(ctx, { tone: "neutral" })));
    return;
  }
  const { card, owned, nextAt } = result;
  const container = baseEmbed()
    .setTitle(`${APP_EMOJI.gift} ${ctx.t("cards.claim.title", "This week's card")}`)
    .setDescription(
      [
        `### ${card.name}`,
        rarityLine(card.rarity, ctx.t),
        `${APP_EMOJI.cards} ${
          owned > 1
            ? ctx.t("cards.claim.duplicate", "You now have {count} of these. Swap one with `/cards trade`.", { count: owned })
            : ctx.t("cards.claim.new", "New to your collection.")
        }`,
      ].join("\n"),
    )
    .setFooter({ text: ctx.t("cards.claim.next", "Next card {time}", { time: discordTs(nextAt) }) });
  await ctx.interaction.editReply(embedWithFilesEdit(container, await withPictures(container, [card])));
}

async function collection(ctx: SlashCommandContext): Promise<void> {
  const target = ctx.interaction.options.getUser("user") ?? ctx.interaction.user;
  // Cards are collected across every server, so Ghost Mode covers them.
  if (canViewCrossServerData(ctx.interaction.user.id, target.id) === "hidden") {
    await ctx.interaction.reply(
      resultReply("", ctx.t("cards.collection.hidden", "<@{user}> keeps their activity across servers private, including their cards.", { user: target.id }), true, slashResultOptions(ctx, { tone: "neutral" })),
    );
    return;
  }
  await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
  const page = await collectionPage({ viewerId: ctx.interaction.user.id, targetId: target.id, targetName: target.displayName, index: 0, t: ctx.t });
  await ctx.interaction.editReply(embedWithFilesEdit(page.container, page.files, page.buttons));
}

/** One owned card per page, rarest first, with Back and Next (which wrap around). */
async function collectionPage(opts: { viewerId: string; targetId: string; targetName: string; index: number; t: Translator }) {
  const { t } = opts;
  const all = listCollection(opts.targetId);
  const owned = all.filter((card) => card.owned > 0);
  const container = baseEmbed().setTitle(`${APP_EMOJI.cards} ${t("cards.collection.title", "{name}'s cards", { name: opts.targetName })}`);
  if (!owned.length) {
    container.setDescription(
      opts.viewerId === opts.targetId
        ? t("cards.collection.emptyOwn", "No cards yet. Get your first with `/cards claim`.")
        : t("cards.collection.empty", "No cards yet."),
    );
    return { container, files: [] as AttachmentBuilder[], buttons: [] as ActionRowBuilder<ButtonBuilder>[] };
  }
  const index = ((opts.index % owned.length) + owned.length) % owned.length;
  const card = owned[index]!;
  container
    .setDescription(
      [
        `### ${card.name}${card.owned > 1 ? ` ×${card.owned}` : ""}`,
        rarityLine(card.rarity, t),
      ].join("\n"),
    )
    .setFooter({
      text: t("cards.collection.footer", "Card {index} of {count} · {count} of {total} collected", { index: index + 1, count: owned.length, total: all.length }),
    });
  const files = await withPictures(container, [card]);
  const base = `${CARD_PAGE_PREFIX}${opts.viewerId}:${opts.targetId}`;
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${base}:${index - 1}`)
      .setLabel(t("cards.collection.back", "Back"))
      .setEmoji(APP_EMOJI.left)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(owned.length < 2),
    new ButtonBuilder()
      .setCustomId(`${base}:${index + 1}`)
      .setLabel(t("cards.collection.next", "Next"))
      .setEmoji(APP_EMOJI.right)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(owned.length < 2),
  );
  return { container, files, buttons: [buttons] };
}

/** Back and Next on a collection. Only the person who ran the command can page through it. */
export async function handleCardPageButton(interaction: ButtonInteraction): Promise<boolean> {
  const [viewerId, targetId, rawIndex] = interaction.customId.slice(CARD_PAGE_PREFIX.length).split(":");
  if (!viewerId || !targetId || !/^-?\d+$/.test(rawIndex ?? "")) return false;
  const { t } = await translatorFor(interaction.user.id);
  if (interaction.user.id !== viewerId) {
    await interaction.reply(contentReply(t("cards.collection.notYours", "Run `/cards collection` to page through cards yourself."), true));
    return true;
  }
  if (canViewCrossServerData(viewerId, targetId) === "hidden") {
    await interaction.update({ ...embedEdit(baseEmbed().setDescription(t("cards.collection.hidden", "<@{user}> keeps their activity across servers private, including their cards.", { user: targetId }))), files: [], attachments: [] });
    return true;
  }
  const target = await interaction.client.users.fetch(targetId).catch(() => null);
  const page = await collectionPage({ viewerId, targetId, targetName: target?.displayName ?? t("cards.collection.someone", "Someone"), index: Number(rawIndex), t });
  await interaction.update({ ...embedWithFilesEdit(page.container, page.files, page.buttons), attachments: [] });
  return true;
}

async function view(ctx: SlashCommandContext): Promise<void> {
  const card = getCard(Number(ctx.interaction.options.getString("card", true)));
  if (!card) return refusal(ctx)(notFound(ctx.t));
  await ctx.interaction.deferReply(deferReplyOptions(ctx.ephemeral));
  const owned = listCollection(ctx.interaction.user.id).find((entry) => entry.id === card.id)?.owned ?? 0;
  const container = baseEmbed()
    .setTitle(`${APP_EMOJI.cards} ${card.name}`)
    .setDescription(
      [
        rarityLine(card.rarity, ctx.t),
        `${APP_EMOJI.cards} ${owned ? ctx.t("cards.view.owned", "You have {count}.", { count: owned }) : ctx.t("cards.view.notOwned", "You don't have this one yet.")}`,
      ].join("\n"),
    );
  await ctx.interaction.editReply(embedWithFilesEdit(container, await withPictures(container, [card])));
}

async function trade(ctx: SlashCommandContext): Promise<void> {
  const { interaction, t } = ctx;
  const refuse = refusal(ctx);
  const target = interaction.options.getUser("user", true);
  const give = getCard(Number(interaction.options.getString("give", true)));
  const want = getCard(Number(interaction.options.getString("want", true)));
  if (!give || !want) return refuse(notFound(t));

  if (target.id === interaction.user.id) return refuse(t("cards.trade.self", "Pick someone else to trade with."));
  if (target.bot) return refuse(t("cards.trade.bot", "Bots don't collect cards."));
  if (!(await interaction.guild!.members.fetch(target.id).catch(() => null))) return refuse(t("cards.trade.notHere", "That person isn't in this server."));
  if (canViewCrossServerData(interaction.user.id, target.id) === "hidden") {
    return refuse(t("cards.collection.hidden", "<@{user}> keeps their activity across servers private, including their cards.", { user: target.id }));
  }

  const result = createTrade({ fromUserId: interaction.user.id, toUserId: target.id, giveCardId: give.id, wantCardId: want.id });
  if (!result.ok) {
    const reasons = {
      same_card: t("cards.trade.same", "Those are the same card."),
      not_yours: t("cards.trade.notYours", "You don't have {card}.", { card: give.name }),
      not_theirs: t("cards.trade.notTheirs", "They don't have {card}.", { card: want.name }),
      too_many: t("cards.trade.tooMany", "You already have {count} offers waiting. Cancel one, or wait for an answer.", { count: MAX_OPEN_TRADES }),
    };
    return refuse(reasons[result.reason]);
  }

  const container = baseEmbed()
    .setTitle(`${APP_EMOJI.swap} ${t("cards.trade.title", "Card trade")}`)
    .setDescription(
      [
        t("cards.trade.intro", "<@{user}> wants to swap cards with <@{target}>.", { user: interaction.user.id, target: target.id }),
        `${APP_EMOJI.leave} ${t("cards.trade.gives", "Gives **{card}** · {rarity}", { card: give.name, rarity: rarityLabel(give.rarity, t) })}`,
        `${APP_EMOJI.join} ${t("cards.trade.wants", "Wants **{card}** · {rarity}", { card: want.name, rarity: rarityLabel(want.rarity, t) })}`,
        `${APP_EMOJI.clock} ${t("cards.trade.expires", "Expires {time}", { time: discordTs(result.trade.expiresAt) })}`,
      ].join("\n"),
    );
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${CARD_TRADE_PREFIX}accept:${result.trade.id}`).setLabel(t("cards.trade.accept", "Accept")).setEmoji(APP_EMOJI.correct).setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${CARD_TRADE_PREFIX}decline:${result.trade.id}`).setLabel(t("cards.trade.decline", "Decline")).setEmoji(APP_EMOJI.wrong).setStyle(ButtonStyle.Secondary),
  );
  // Always posted for everyone, and as a fresh reply (an edited one wouldn't notify them).
  const payload = embedWithFilesReply(container, await withPictures(container, [give, want]), false, [buttons]);
  await interaction.reply({ ...payload, components: [pingComponent(`<@${target.id}>`), ...payload.components!], allowedMentions: { users: [target.id] } });
}

/** Accept and Decline on an offer. Whoever made the offer can press Decline to cancel it. */
export async function handleCardTradeButton(interaction: ButtonInteraction): Promise<boolean> {
  const [action, id] = interaction.customId.slice(CARD_TRADE_PREFIX.length).split(":");
  if (!interaction.inCachedGuild() || (action !== "accept" && action !== "decline")) return false;
  const { t } = await translatorFor(interaction.user.id);
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  const options = guildResultOptions(interaction.client, guildConfig);
  const say = (text: string) => interaction.reply(resultReply("", text, true, { ...options, tone: "error" }));
  const finish = (text: string, tone: "success" | "neutral") => interaction.update({ ...resultEdit("", text, { ...options, tone }), files: [], attachments: [] });

  const offer = getOpenTrade(Number(id));
  if (!offer) {
    await finish(t("cards.trade.closed", "This offer has expired."), "neutral");
    return true;
  }
  const isTarget = interaction.user.id === offer.toUserId;
  if (!isTarget && (action === "accept" || interaction.user.id !== offer.fromUserId)) {
    await say(t("cards.trade.notForYou", "This offer isn't for you."));
    return true;
  }
  if (action === "decline") {
    closeTrade(offer.id);
    await finish(isTarget ? t("cards.trade.declined", "<@{user}> declined the trade.", { user: interaction.user.id }) : t("cards.trade.cancelled", "<@{user}> cancelled the trade.", { user: interaction.user.id }), "neutral");
    return true;
  }
  if (!(await canUseUtility(interaction.guildId, guildConfig, "can_cards", interaction.member))) {
    await say(t("cards.trade.notAllowed", "You can't use trading cards in this server."));
    return true;
  }
  const swapped = completeTrade(offer);
  await finish(swapped ? tradedText(offer, t) : t("cards.trade.gone", "One of you no longer has the card, so the trade was closed."), swapped ? "success" : "neutral");
  return true;
}

function tradedText(offer: Trade, t: Translator): string {
  return t("cards.trade.done", "<@{from}> traded **{give}** for <@{to}>'s **{want}**.", {
    from: offer.fromUserId,
    to: offer.toUserId,
    give: getCard(offer.giveCardId)?.name ?? "a card",
    want: getCard(offer.wantCardId)?.name ?? "a card",
  });
}

/** `give` lists your cards, `want` the other person's, and `card` every card. */
export async function handleCardsAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const { name, value } = interaction.options.getFocused(true);
  const query = value.trim().toLowerCase();
  const owned = (userId: string) => listCollection(userId).filter((card) => card.owned > 0);
  const target = interaction.options.get("user")?.value;

  let cards: Card[] = [];
  if (name === "give") cards = owned(interaction.user.id);
  else if (name === "want" && typeof target === "string") cards = canViewCrossServerData(interaction.user.id, target) === "hidden" ? [] : owned(target);
  else if (name === "card") cards = listCards().filter((card) => card.enabled);

  await interaction.respond(
    cards
      .filter((card) => card.name.toLowerCase().includes(query))
      .slice(0, 25)
      .map((card) => ({ name: `${card.name} (${RARITY_META[card.rarity].label})`.slice(0, 100), value: String(card.id) })),
  );
}

export const cardCommands: SlashCommandDefinition[] = [
  {
    plugin: "utility",
    permission: "can_cards",
    data: new SlashCommandBuilder()
      .setName("cards")
      .setDescription("Collect and trade cards")
      .addSubcommand((sub) => sub.setName("claim").setDescription("Get your card for this week"))
      .addSubcommand((sub) =>
        sub
          .setName("collection")
          .setDescription("See which cards you or someone else has")
          .addUserOption((option) => option.setName("user").setDescription("Whose cards to see")),
      )
      .addSubcommand((sub) =>
        sub
          .setName("view")
          .setDescription("See a card up close")
          .addStringOption((option) => option.setName("card").setDescription("The card").setRequired(true).setAutocomplete(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("trade")
          .setDescription("Offer someone one of your cards for one of theirs")
          .addUserOption((option) => option.setName("user").setDescription("Who to trade with").setRequired(true))
          .addStringOption((option) => option.setName("give").setDescription("Your card").setRequired(true).setAutocomplete(true))
          .addStringOption((option) => option.setName("want").setDescription("Their card").setRequired(true).setAutocomplete(true)),
      ),
    execute: async (ctx) => {
      if (!(await requireUtilityPermission(ctx, "can_cards"))) return;
      const run = { claim, collection, view, trade }[ctx.interaction.options.getSubcommand()];
      await run?.(ctx);
    },
  },
];
