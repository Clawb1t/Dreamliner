import { z } from "zod";
import { boolPerm } from "../schemaHelp.js";
import { LANGUAGE_CODES } from "../../core/languages.js";
import { zPluginSection } from "./pluginSection.js";

const zLanguage = z.enum(LANGUAGE_CODES);

export const TRANSLATION_MAX_EXTRA_LANGUAGES = 3;
export const TRANSLATION_MAX_CHANNEL_LANGUAGES = 50;

export const zTranslationConfig = z.strictObject({
  auto_translate: z
    .boolean()
    .default(false)
    .describe(
      "Premium only. Spot messages that are not in the server language and offer (or post) a translation.",
    ),
  mode: z
    .enum(["reaction", "automatic"])
    .default("reaction")
    .describe(
      "reaction: add the language flag and translate when a member presses it. automatic: post the translation straight away.",
    ),
  extra_languages: z
    .array(zLanguage)
    .max(TRANSLATION_MAX_EXTRA_LANGUAGES)
    .default([])
    .describe("Other languages to offer alongside the server language, for servers with more than one main language."),
  flag_reactions: z
    .boolean()
    .default(true)
    .describe("Premium only. Members can press any country flag on a message to get it in that language."),
  ignored_channels: z
    .array(z.string())
    .default([])
    .describe("Channel IDs (or categories) where Auto Translate is skipped."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Role IDs whose messages Auto Translate leaves alone."),
  channel_languages: z
    .record(z.string(), zLanguage)
    .default({})
    .refine((value) => Object.keys(value).length <= TRANSLATION_MAX_CHANNEL_LANGUAGES, {
      message: `Up to ${TRANSLATION_MAX_CHANNEL_LANGUAGES} channel languages.`,
    })
    .describe("Channel ID to language. In these channels (and their threads) that language is used instead of the server language."),
  can_translate: boolPerm("use /translate"),
});

export const zTranslationPluginSection = zPluginSection(zTranslationConfig.shape);

export const zDefaultLanguage = z
  .enum(LANGUAGE_CODES)
  .default("en")
  .describe("Server default language used by /translate and auto-translate.");

export type TranslationConfig = z.infer<typeof zTranslationConfig>;
