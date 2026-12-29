import { z } from "zod";
import { boolPerm, channelId } from "../schemaHelp.js";
import { zPluginSection } from "./pluginSection.js";

/**
 * Consistency: compares every moderation decision with how the server handled similar ones (same
 * kind of offence, similar history) and points out where people were treated differently. It never
 * punishes anyone or changes a case (see plugins/consistency/functions/engine.ts).
 */

export const CONSISTENCY_ACTIONS = ["warn", "mute", "kick", "softban", "tempban", "ban"] as const;
export type ConsistencyAction = (typeof CONSISTENCY_ACTIONS)[number];
export const OFFENCES_MAX = 40;
export const GUIDE_STEPS_MAX = 8;

const zGuideStep = z.strictObject({
  after: z.number().int().min(0).max(50).describe("How many earlier cases the member has when this step starts to apply. 0 is the first time."),
  type: z.enum(CONSISTENCY_ACTIONS).describe("The punishment staff should give."),
  duration_ms: z.number().int().min(60_000).max(5 * 365 * 86_400_000).optional().describe("How long, for a mute or a tempban."),
});

const zOffence = z.strictObject({
  id: z.string().regex(/^[a-z0-9_]{1,32}$/, "Use lowercase letters, numbers and underscores."),
  name: z.string().trim().min(1).max(40).describe("What staff call it, such as Spam."),
  keywords: z.array(z.string().trim().min(2).max(60)).max(60).default([]).describe("Words and phrases in a case's reason that mean it was for this."),
  guide: z.array(zGuideStep).max(GUIDE_STEPS_MAX).default([]).describe("What it should lead to, from the first time onwards. Leave empty to compare with past cases only."),
});
export type ConsistencyOffence = z.infer<typeof zOffence>;
export type GuideStep = z.infer<typeof zGuideStep>;

export const DEFAULT_OFFENCES: ConsistencyOffence[] = [
  { id: "spam", name: "Spam", keywords: ["spam", "spamming", "spammed", "flood", "flooding", "mass mention", "mass ping", "ping spam", "caps", "repeated messages", "copypasta"] },
  { id: "advertising", name: "Advertising", keywords: ["advertising", "advertisement", "advertised", "self promo", "self promotion", "promoting", "invite link", "server invite", "discord invite", "dm advertising"] },
  { id: "harassment", name: "Harassment and insults", keywords: ["harassment", "harassing", "harassed", "bullying", "insult", "insults", "insulting", "toxic", "toxicity", "disrespect", "disrespectful", "being rude", "flaming", "personal attack"] },
  { id: "hate", name: "Hate speech", keywords: ["hate speech", "slur", "slurs", "racism", "racist", "homophobia", "homophobic", "transphobia", "transphobic", "antisemitism", "antisemitic", "sexism", "sexist", "discrimination", "nazi"] },
  { id: "threats", name: "Threats and doxxing", keywords: ["threat", "threats", "threatening", "dox", "doxx", "doxing", "doxxing", "doxxed", "personal information", "swatting", "blackmail"] },
  { id: "adult", name: "Adult or shocking content", keywords: ["nsfw", "porn", "nudity", "nude", "sexual content", "sexual", "gore", "shock content", "inappropriate content"] },
  { id: "scam", name: "Scams", keywords: ["scam", "scams", "scammer", "scamming", "phishing", "free nitro", "fake giveaway", "malware", "token grabber", "hacked account", "compromised account"] },
  { id: "raid", name: "Raiding", keywords: ["raid", "raider", "raiding", "raided", "nuke", "nuking"] },
  { id: "evasion", name: "Getting round a punishment", keywords: ["ban evasion", "mute evasion", "evading", "evasion", "bypass", "bypassing", "alt account", "alt of"] },
  { id: "impersonation", name: "Impersonation", keywords: ["impersonation", "impersonating", "impersonated", "pretending to be", "fake staff"] },
  { id: "underage", name: "Under age", keywords: ["underage", "under age", "under 13", "too young"] },
  { id: "drama", name: "Arguing and off-topic", keywords: ["off topic", "off-topic", "offtopic", "wrong channel", "drama", "arguing", "argument", "backseat moderating", "mini modding", "minimodding", "trolling", "troll", "disruptive"] },
].map((offence) => ({ ...offence, guide: [] }));

export const zConsistencyConfig = z.strictObject({
  window_days: z.number().int().min(30).max(730).default(180).describe("How far back to compare. Older cases are left out, so today's staff aren't held to how things used to be done."),
  history_days: z.number().int().min(7).max(730).default(90).describe("How long an earlier case counts as history when deciding whether two cases are alike."),
  history_counts: z.enum(["all", "same_offence"]).default("all").describe("Which earlier cases count as history. all: any case. same_offence: only ones for the same thing."),
  sensitivity: z.enum(["relaxed", "balanced", "strict"]).default("balanced").describe("How different a punishment has to be before it stands out."),
  count_automatic: z.boolean().default(false).describe("Also compare punishments Dreamliner gave by itself (Automod, escalation, Scam Protect and others). Off compares people's decisions only."),
  exclude_overturned: z.boolean().default(true).describe("Leave out cases overturned on appeal, so a mistake never becomes what's usual."),
  use_guide: z.boolean().default(true).describe("Compare with the penalty guide first, for offences that have one."),
  offences: z
    .array(zOffence)
    .max(OFFENCES_MAX)
    .default(DEFAULT_OFFENCES)
    .refine((list) => new Set(list.map((item) => item.id)).size === list.length, "Two offences can't share an ID.")
    .describe("The kinds of offence cases are sorted into, from the words in their reason."),
  nudge: z.boolean().default(true).describe("Privately tell a moderator, right after a command, when their punishment is far from what similar cases got. Nothing is undone."),
  alerts: z
    .strictObject({
      enabled: z.boolean().default(false).describe("Post in a channel when a new case stands out."),
      channel_id: channelId("Where those posts go. Pick a channel only senior staff can see: they name the moderator."),
      direction: z.enum(["both", "harsher", "lighter"]).default("both").describe("Which cases to post about."),
    })
    .default({}),
  show_on_appeals: z.boolean().default(true).describe("Show appeal reviewers how similar cases were handled."),
  show_on_quarantine: z.boolean().default(true).describe("Show quarantine reviewers how similar cases were handled."),
  show_on_team: z.boolean().default(true).describe("Show how a staff member's decisions compare on their Team Control profile."),
  can_view: boolPerm("see how consistent moderation is, including each moderator's figures"),
  can_review: boolPerm("review cases that stand out and change what offence a case was for"),
});

export type ConsistencyConfig = z.infer<typeof zConsistencyConfig>;
export const zConsistencyPluginSection = zPluginSection(zConsistencyConfig.shape);
