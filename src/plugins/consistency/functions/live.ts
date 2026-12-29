/** What happens as cases are made: a private word to the moderator, and a post for senior staff. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder, type Client } from "discord.js";
import { getGuildConsistencyDashboardUrl } from "../../../core/docsUrl.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import type { Judged } from "./engine.js";
import { analysisFor, expectationWords, forgetAnalysis, offenceName, outcomeWords, type Analysis } from "./service.js";

const log = getLogger("consistency");
let client: Client | null = null;
export const setConsistencyClient = (value: Client): void => void (client = value);
export const consistencyClient = (): Client | null => client;

/** Long enough for a case that failed to be taken back, and for a mute straight followed by a ban to count as one. */
const SETTLE_MS = 10_000;

function outlier(analysis: Analysis | null, caseId: number): Judged | null {
  const decision = analysis?.byCase.get(caseId);
  return decision?.expected && (decision.standing === "harsher" || decision.standing === "lighter") ? decision : null;
}

/** Called for every new case (createInfraction). Never throws and never delays the command. */
export function onCaseCreated(guildId: string, caseId: number): void {
  forgetAnalysis(guildId);
  if (!client) return;
  setTimeout(() => void alertAbout(guildId, caseId).catch((error: unknown) => log.warn(`Couldn't check case ${caseId} in ${guildId}:`, error)), SETTLE_MS).unref();
}

async function alertAbout(guildId: string, caseId: number): Promise<void> {
  if (!client) return;
  forgetAnalysis(guildId);
  const analysis = await analysisFor(client, guildId);
  const { alerts } = analysis?.config ?? {};
  if (!analysis || !alerts?.enabled || !alerts.channel_id) return;
  const decision = outlier(analysis, caseId);
  // One post for a /multi command, or for several cases in a row, whichever case comes first.
  if (!decision || decision.id !== caseId || (alerts.direction !== "both" && alerts.direction !== decision.standing)) return;
  const channel = await fetchGuildTextChannel(client, guildId, alerts.channel_id);
  if (!channel) return;
  await channel.send({ components: [alertMessage(guildId, analysis, decision)], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
}

export function alertMessage(guildId: string, analysis: Analysis, decision: Judged): ContainerBuilder {
  const offence = offenceName(analysis.config, decision.offence) ?? "this";
  const reason = decision.reason?.trim().slice(0, 300);
  return new ContainerBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### <:icons_search:1544417406640726168> Case #${decision.id} stands out`),
      new TextDisplayBuilder().setContent(
        [
          `<@${decision.modId}> gave ${decision.people > 1 ? `${decision.people} people` : `<@${decision.userId}>`} **${outcomeWords(decision)}**, which is ${decision.standing === "harsher" ? "firmer" : "lighter"} than usual.`,
          expectationWords(decision.expected!, offence),
          ...(reason ? [`**Reason:** ${reason}`] : []),
        ].join("\n"),
      ),
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent("-# There may be a good reason. Nothing has been changed."))
    .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Compare").setURL(getGuildConsistencyDashboardUrl(guildId, decision.id))));
}

/** What to tell the moderator who just made this case, or null when it's in line (or there's nothing to go on). */
export async function nudgeFor(bot: Client, guildId: string, caseId: number): Promise<string | null> {
  forgetAnalysis(guildId);
  const analysis = await analysisFor(bot, guildId);
  if (!analysis?.config.nudge) return null;
  const decision = outlier(analysis, caseId);
  if (!decision) return null;
  const offence = offenceName(analysis.config, decision.offence) ?? "this";
  return `This is ${decision.standing === "harsher" ? "firmer" : "lighter"} than usual. ${expectationWords(decision.expected!, offence)} If you meant it, there's nothing to do.`;
}
