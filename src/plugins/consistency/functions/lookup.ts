import type { Client, User } from "discord.js";
import { analysisFor, expectationWords, lookUp, offenceName, outcomeWords } from "./service.js";
import { consistencyClient } from "./live.js";

/** The answer to `/infraction similar`. */
export async function similarReply(client: Client, guildId: string, reason: string, user: User | null): Promise<{ title: string; body: string; tone?: "error" }> {
  const title = "Similar cases";
  const analysis = await analysisFor(client, guildId);
  if (!analysis) return { title, body: "Consistency is off in this server. Someone who can change Dreamliner's settings can turn it on from the dashboard.", tone: "error" };
  const { offenceName: offence, history, expected } = lookUp(analysis, { reason, userId: user?.id });
  if (!offence) return { title, body: "I couldn't tell what that would be for. Try naming the offence, such as spam or harassment." };
  if (!expected) return { title, body: `There aren't enough cases for **${offence}** to compare yet.` };
  const lines = [expectationWords(expected, `**${offence}**`)];
  if (expected.basis === "guide" && expected.similar) lines.push(`${expected.similar.toLocaleString("en-GB")} similar cases are on record, and ${expected.matching.toLocaleString("en-GB")} of them got exactly that.`);
  if (user) lines.push(history ? `<@${user.id}> has ${history} earlier ${history === 1 ? "case" : "cases"} that count${history === 1 ? "s" : ""}, and that's been taken into account.` : `<@${user.id}> has no earlier cases that count.`);
  return { title, body: lines.join("\n") };
}

/** What someone's reason usually leads to, for staff deciding what to do with them. */
export async function decisionHint(guildId: string, reason: string | null, userId: string): Promise<string | null> {
  const client = consistencyClient();
  const analysis = client && (await analysisFor(client, guildId));
  if (!analysis?.config.show_on_quarantine) return null;
  const { offenceName: offence, expected } = lookUp(analysis, { reason, userId });
  return offence && expected ? expectationWords(expected, offence) : null;
}

/** One or two lines comparing a case, for other plugins' staff posts. Null when it's off, not shared there, or there's nothing to compare. */
export async function caseSummary(guildId: string, caseId: number, shared: "show_on_appeals"): Promise<string | null> {
  const client = consistencyClient();
  const analysis = client && (await analysisFor(client, guildId));
  const decision = analysis?.byCase.get(caseId);
  if (!analysis?.config[shared] || !decision?.expected) return null;
  const verdict = decision.standing === "harsher" ? "firmer than usual" : decision.standing === "lighter" ? "lighter than usual" : "in line with them";
  return `${expectationWords(decision.expected, offenceName(analysis.config, decision.offence) ?? "this")} This was ${outcomeWords(decision)}: ${verdict}.`;
}
