import type { Client } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { zConsistencyConfig, type ConsistencyConfig } from "../../../config/schemas/consistency.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { formatDurationShort } from "../../infraction/functions/duration.js";
import { buildDecisions, collectUsual, expectedFor, judge, offenceSorter, type Expectation, type Judged, type Outcome, type Usual } from "./engine.js";
import { buildReport, type Report } from "./report.js";
import { loadCases, loadReviews, type StoredReview } from "./store.js";

export const PLUGIN = "consistency";
const DAY = 86_400_000;

export const isConsistencyEnabled = (guildConfig: GuildConfig): boolean => pluginEnabled(guildConfig, PLUGIN);
export const consistencyConfig = (guildConfig: GuildConfig): ConsistencyConfig => zConsistencyConfig.parse(getPluginSettings(guildConfig, PLUGIN) ?? {});

export type Analysis = { config: ConsistencyConfig; judged: Judged[]; byCase: Map<number, Judged>; usual: Usual; reviews: Map<number, StoredReview>; report: () => Report };

// Every page of the dashboard, each alert and each nudge asks the same question, so the answer is
// kept for a moment. New cases and reviews clear it (forgetAnalysis).
const KEEP_MS = 30_000;
const KEEP_MAX = 40;
const kept = new Map<string, { at: number; key: string; value: Analysis }>();
export const forgetAnalysis = (guildId: string): void => void kept.delete(guildId);

export function analyse(guildId: string, config: ConsistencyConfig, botId: string, now = Date.now()): Analysis {
  const key = JSON.stringify(config);
  const found = kept.get(guildId);
  if (found && found.key === key && now - found.at < KEEP_MS && now >= found.at) return found.value;

  const since = now - config.window_days * DAY;
  const reviews = loadReviews(guildId);
  const decisions = buildDecisions(loadCases(guildId, since - config.history_days * DAY, botId), reviews, config, since);
  const usual = collectUsual(decisions);
  const judged = decisions.map((decision) => judge(decision, usual, config));
  let report: Report | null = null;
  const value: Analysis = {
    config,
    judged,
    byCase: new Map(judged.flatMap((decision) => decision.caseIds.map((id) => [id, decision] as const))),
    usual,
    reviews,
    report: () => (report ??= buildReport(judged, usual, config, now)),
  };
  kept.delete(guildId);
  kept.set(guildId, { at: now, key, value });
  if (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value!);
  return value;
}

/** The analysis for a server, or null while Consistency is off there. */
export async function analysisFor(client: Client, guildId: string): Promise<Analysis | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  return isConsistencyEnabled(guildConfig) && client.user ? analyse(guildId, consistencyConfig(guildConfig), client.user.id) : null;
}

export type Lookup = { offence: string | null; offenceName: string | null; history: number; expected: Expectation | null };

/** What someone would usually get for this today, before anything has been done. */
export function lookUp(analysis: Analysis, input: { reason: string | null; offence?: string | null; userId?: string | null }, now = Date.now()): Lookup {
  const { config } = analysis;
  const offence = input.offence ?? offenceSorter(config.offences)(input.reason);
  const history = input.userId
    ? analysis.judged.filter((item) => item.userId === input.userId && !item.overturned && now - item.at <= config.history_days * DAY && (config.history_counts === "all" || (offence !== null && item.offence === offence))).length
    : 0;
  return { offence, offenceName: offenceName(config, offence), history, expected: expectedFor(analysis.usual, config, { offence, history }) };
}

export const offenceName = (config: ConsistencyConfig, id: string | null): string | null => config.offences.find((item) => item.id === id)?.name ?? null;

/** "a 1h mute", "a warning", "a permanent ban": fits after "usually" or "got". */
export function outcomeWords({ type, durationMs }: Outcome): string {
  const time = durationMs ? formatDurationShort(Math.round(durationMs / 60_000) * 60_000) : null;
  const an = time && /^(8|11|18)(\D|$)/.test(time) ? "an" : "a";
  switch (type) {
    case "warn":
      return "a warning";
    case "mute":
      return time ? `${an} ${time} mute` : "a mute with no end";
    case "tempban":
      return time ? `${an} ${time} ban` : "a temporary ban";
    case "ban":
      return "a permanent ban";
    default:
      return `a ${type}`;
  }
}

/** One sentence on what similar cases led to. */
export function expectationWords(expected: Expectation, offence: string): string {
  if (expected.basis === "guide") return `The penalty guide says ${outcomeWords(expected.usual)} for ${offence}.`;
  const [low, high] = [outcomeWords(expected.low), outcomeWords(expected.high)];
  const usual = low === high ? `usually led to ${low}` : `usually led to anything from ${low} to ${high}`;
  return `${expected.similar.toLocaleString("en-GB")} similar cases for ${offence} ${usual}.`;
}
