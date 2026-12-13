import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type Client,
  type Message,
  type MessageCreateOptions,
  type User,
  type WebhookMessageCreateOptions,
} from "discord.js";
import { baseEmbed, commandHeader, setEmbedAuthor } from "../../../core/embeds.js";
import { containerEdit } from "../../../core/responses.js";
import { getLanguage } from "../../../core/languages.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { Translator } from "../../../i18n/index.js";

const DREAMLINER_SITE = "https://dreamliner.site";
const AUTO_TRANSLATE_MAX = 1900;

export type AutoTranslateBlock = { to: string; text: string };

export type AutoTranslateContentOptions = {
  /** One block per target language. More than one is labelled with each language's flag. */
  blocks: AutoTranslateBlock[];
  /** The language the original was written in. */
  from: string;
  /** Link back to the original message. */
  originalUrl?: string | null;
};

function translateFooter(t: Translator, options: AutoTranslateContentOptions): string {
  const language = getLanguage(options.from).name;
  const base = t(
    "translation.footerFrom",
    "-# <:dreamlinerlogo:1536010087468892161> Translated from {language} with [Dreamliner](<{site}>)",
    { site: DREAMLINER_SITE, language },
  );
  if (!options.originalUrl) return base;
  return `${base} · ${t("translation.footerOriginal", "[Original](<{url}>)", { url: options.originalUrl })}`;
}

export function buildAutoTranslateContent(t: Translator, options: AutoTranslateContentOptions): string {
  const footer = translateFooter(t, options);
  const room = Math.max(200, AUTO_TRANSLATE_MAX - footer.length);
  const blocks = options.blocks.filter((block) => block.text.trim());
  if (blocks.length <= 1) {
    return `${(blocks[0]?.text ?? "").trim().slice(0, room)}\n${footer}`;
  }
  const each = Math.floor(room / blocks.length) - 8;
  const body = blocks
    .map((block) => `${getLanguage(block.to).flag} ${block.text.trim().slice(0, each)}`)
    .join("\n\n");
  return `${body}\n${footer}`;
}

function clipLabel(text: string, max = 80): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function buildTranslationComponents(
  t: Translator,
  options: {
    from: string;
    to: string;
    author?: User | null;
    sourceMessage?: Message | null;
  },
): ActionRowBuilder<ButtonBuilder>[] {
  const fromLang = getLanguage(options.from);
  const toLang = getLanguage(options.to);
  const row = new ActionRowBuilder<ButtonBuilder>();

  row.addComponents(
    new ButtonBuilder()
      .setCustomId("dl:tr:langs")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
      .setLabel(clipLabel(`${fromLang.flag} ${fromLang.name} → ${toLang.flag} ${toLang.name}`)),
  );

  if (options.author) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId("dl:tr:author")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true)
        .setLabel(clipLabel(options.author.username)),
    );
  }

  if (options.sourceMessage?.url) {
    row.addComponents(
      new ButtonBuilder()
        .setLabel(t("translation.originalButton", "Original"))
        .setStyle(ButtonStyle.Link)
        .setURL(options.sourceMessage.url),
    );
  }

  return [row];
}

export function buildTranslationEmbed(
  client: Client,
  guildConfig: GuildConfig,
  t: Translator,
  options: {
    translated: string;
    from: string;
    to: string;
  },
) {
  return setEmbedAuthor(baseEmbed(), t("translation.embedTitle", "Translation"), client, {
    ...commandHeader(guildConfig),
    tone: "neutral",
    emoji: "<:icons_translate:1544417978261438614>",
  }).setDescription(options.translated.slice(0, 4096));
}

export function buildTranslationPayload(
  client: Client,
  guildConfig: GuildConfig,
  t: Translator,
  options: {
    translated: string;
    from: string;
    to: string;
    author?: User | null;
    sourceMessage?: Message | null;
  },
) {
  const embed = buildTranslationEmbed(client, guildConfig, t, {
    translated: options.translated,
    from: options.from,
    to: options.to,
  });
  return containerEdit(embed, buildTranslationComponents(t, options));
}

/** Fallback bot reply when webhooks are unavailable. */
export function buildAutoTranslatePayload(
  t: Translator,
  options: AutoTranslateContentOptions,
): MessageCreateOptions {
  return {
    content: buildAutoTranslateContent(t, options),
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** Webhook payload: Discord author avatar/name + silent plain text. */
export function buildAutoTranslateWebhookPayload(
  t: Translator,
  options: AutoTranslateContentOptions & {
    author: User;
    /** The author's server nickname, when there is one. */
    displayName?: string | null;
    avatarUrl?: string | null;
    threadId?: string;
  },
): WebhookMessageCreateOptions {
  const name = (options.displayName || options.author.displayName || options.author.username).slice(0, 80);
  return {
    username: name,
    avatarURL: options.avatarUrl || options.author.displayAvatarURL({ size: 256, extension: "png" }),
    content: buildAutoTranslateContent(t, options),
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [] },
    ...(options.threadId ? { threadId: options.threadId } : {}),
  };
}
