import type { Client, Guild } from "discord.js";
import { configManager } from "../config/manager.js";
import { hasPermission } from "../core/permissionRoles.js";
import { mostSimilar, type Judged } from "../plugins/consistency/functions/engine.js";
import { needsReview } from "../plugins/consistency/functions/report.js";
import { PLUGIN, analysisFor, forgetAnalysis, isConsistencyEnabled, lookUp, offenceName, type Analysis } from "../plugins/consistency/functions/service.js";
import { saveReview } from "../plugins/consistency/functions/store.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { resolvePeopleMap, type WebPerson } from "./webModeration.js";

// The dashboard's Consistency pages, and the "Similar cases" panels on cases, appeals, quarantines
// and Team Control profiles.
//
//   GET  /consistency                          the overview
//   GET  /consistency/decisions                the list (?show, ?offence, ?mod, ?q, ?offset)
//   GET  /consistency/decisions/:caseId        one case beside the ones it was compared with
//   POST /consistency/decisions/:caseId/review
//   GET  /consistency/moderators/:userId       one moderator's figures
//   GET  /consistency/usual                    what a reason usually leads to (?reason, ?member)

export type ConsistencyResponse = { status: number; json: Record<string, unknown> };
type People = Map<string, WebPerson>;

const PAGE = 40;
const SIMILAR = 10;
const SHOWS = ["review", "harsher", "lighter", "in_line", "mixed", "unknown", "reviewed", "all"] as const;
type Show = (typeof SHOWS)[number];
const NOTE_MAX = 500;
const OFF = "Consistency is off in this server.";
const NOT_COMPARED = "This case isn't being compared. It may be deleted, a note, older than the period you compare, or something Dreamliner did by itself.";
const ABOUT_YOU = "This case is about you, so you can't see how it compares.";

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const CHECKS: Record<Show, (item: Judged) => boolean> = {
  review: needsReview,
  harsher: (item) => item.standing === "harsher",
  lighter: (item) => item.standing === "lighter",
  in_line: (item) => item.standing === "in_line",
  mixed: (item) => item.standing === "mixed",
  unknown: (item) => item.standing === "unknown",
  reviewed: (item) => item.verdict !== null,
  all: () => true,
};

function shown(item: Judged, people: People) {
  const { caseIds: _cases, userId, modId, at, sets: _sets, ...rest } = item;
  return { ...rest, at: new Date(at).toISOString(), user: people.get(userId), mod: people.get(modId), needsReview: needsReview(item) };
}
const idsOf = (items: readonly Judged[]) => items.flatMap((item) => [item.userId, item.modId]);

async function overview(guild: Guild, analysis: Analysis) {
  const report = analysis.report();
  const newest = analysis.judged.filter(needsReview).sort((a, b) => b.at - a.at).slice(0, 5);
  const people = await resolvePeopleMap(guild, [
    ...report.moderators.map((item) => item.modId),
    ...report.repeats.flatMap((item) => [item.modId, item.userId]),
    ...idsOf(newest),
    ...idsOf(report.pairs.flatMap((pair) => [pair.lighter, pair.harsher])),
  ]);
  return {
    ...report,
    windowDays: analysis.config.window_days,
    moderators: report.moderators.map(({ modId, ...item }) => ({ ...item, mod: people.get(modId) })),
    insights: report.insights.map((item) => ("modId" in item ? { ...item, mod: people.get(item.modId) } : item)),
    repeats: report.repeats.map(({ modId, userId, ...item }) => ({ ...item, mod: people.get(modId), user: people.get(userId) })),
    pairs: report.pairs.map((pair) => ({ offence: pair.offence, lighter: shown(pair.lighter, people), harsher: shown(pair.harsher, people) })),
    newest: newest.map((item) => shown(item, people)),
  };
}

async function list(guild: Guild, analysis: Analysis, params: URLSearchParams) {
  const show = SHOWS.find((item) => item === params.get("show")) ?? "review";
  const offence = params.get("offence")?.trim() || null;
  const modId = params.get("mod")?.trim() || null;
  const q = (params.get("q") ?? "").trim().toLowerCase().replace(/^#/, "").slice(0, 100);
  const offset = Math.max(0, Number(params.get("offset")) || 0);
  const base = analysis.judged.filter(
    (item) =>
      (!offence || (offence === "none" ? item.offence === null : item.offence === offence)) &&
      (!modId || item.modId === modId) &&
      (!q || item.userId === q || item.modId === q || item.caseIds.some((id) => String(id) === q) || item.reason?.toLowerCase().includes(q)),
  );
  const found = base.filter(CHECKS[show]);
  // The ones to review start with the furthest from usual; everything else with the newest.
  found.sort(show === "review" ? (a, b) => Math.abs(b.gap) - Math.abs(a.gap) || b.at - a.at : (a, b) => b.at - a.at);
  const page = found.slice(offset, offset + PAGE);
  const people = await resolvePeopleMap(guild, idsOf(page));
  return { decisions: page.map((item) => shown(item, people)), total: found.length, offset, counts: Object.fromEntries(SHOWS.map((item) => [item, base.filter(CHECKS[item]).length])) };
}

/** `named`: whether the viewer may open other cases, so may see which ones it was compared with. */
async function detail(guild: Guild, analysis: Analysis, item: Judged, caseId: number, named: boolean) {
  const similar = named ? mostSimilar(item, analysis.judged, SIMILAR) : [];
  const review = item.caseIds.map((id) => analysis.reviews.get(id)).find(Boolean) ?? null;
  const people = await resolvePeopleMap(guild, [...idsOf([item, ...similar]), ...(review ? [review.reviewedBy] : [])]);
  return {
    decision: { ...shown(item, people), offenceName: offenceName(analysis.config, item.offence), caseId, caseIds: item.people > 1 ? [] : item.caseIds },
    similar: similar.map((other) => shown(other, people)),
    review: review ? { offence: review.offence, verdict: review.verdict, note: review.note, by: people.get(review.reviewedBy), at: review.reviewedAt.toISOString() } : null,
  };
}

function review(guild: Guild, analysis: Analysis, item: Judged, userId: string, body: Record<string, unknown>): void {
  if (item.userId === userId && guild.ownerId !== userId) throw new Refused("This case is about you, so someone else needs to review it.", 403);
  if (item.modId === userId && guild.ownerId !== userId) throw new Refused("You made this decision, so someone else needs to review it.", 403);
  const existing = item.caseIds.map((id) => analysis.reviews.get(id)).find(Boolean);
  const caseId = existing?.caseId ?? item.id;
  const offence = body.offence === undefined ? (existing?.offence ?? null) : typeof body.offence === "string" && body.offence ? body.offence : null;
  if (offence && !analysis.config.offences.some((known) => known.id === offence)) throw new Refused("That offence isn't on your list.");
  const verdict = body.verdict === undefined ? (existing?.verdict ?? null) : body.verdict === "justified" || body.verdict === "unfair" ? body.verdict : null;
  const note = body.note === undefined ? (existing?.note ?? null) : typeof body.note === "string" ? body.note.trim().slice(0, NOTE_MAX) || null : null;
  saveReview(guild.id, { caseId, offence, verdict, note, reviewedBy: userId });
  forgetAnalysis(guild.id);
  const said = verdict === "justified" ? "Marked as justified." : verdict === "unfair" ? "Marked as one that should have been handled differently." : "The review was cleared.";
  trackDashboardAction(guild.client, guild.id, userId, {
    eventType: "dashboard_config",
    title: `Reviewed how case #${item.id} compares`,
    summary: body.verdict === undefined ? `It's now counted as ${offenceName(analysis.config, offence) ?? "whatever its reason says"}.` : said,
    payload: { action: "consistency_review", caseId: item.id, verdict, offence },
  });
}

/** `canManage`: the member can manage the server, which opens everything here. */
export async function handleConsistencyBridge(client: Client, guild: Guild, method: string, parts: string[], params: URLSearchParams, body: Record<string, unknown>, userId: string, canManage: boolean): Promise<ConsistencyResponse> {
  const ok = (json: Record<string, unknown>) => ({ status: 200, json: { ok: true, ...json } });
  try {
    const guildConfig = await configManager.getEffectiveConfig(guild.id);
    const member = canManage ? null : await guild.members.fetch(userId).catch(() => null);
    const can = async (plugin: string, ...flags: string[]) => {
      if (canManage) return true;
      for (const flag of flags) if (member && (await hasPermission(guild.id, plugin, flag, member, guildConfig))) return true;
      return false;
    };
    const [area, id, action] = parts;
    const caseId = area === "decisions" && id ? Number(id) : null;

    // Reviewers in other plugins see one comparison at a time. Everything about how moderators
    // compare with each other needs can_view.
    const { config: shared = {} } = (guildConfig.plugins.consistency ?? {}) as { config?: { show_on_appeals?: boolean; show_on_quarantine?: boolean } };
    const allowed =
      method === "POST" ? await can(PLUGIN, "can_review")
      : area === "usual" ? (await can(PLUGIN, "can_view", "can_review")) || (await can("infractions", "can_view")) || (shared.show_on_quarantine !== false && (await can("quarantine", "can_review")))
      : caseId !== null ? (await can(PLUGIN, "can_view", "can_review")) || (await can("infractions", "can_view")) || (shared.show_on_appeals !== false && (await can("appeals", "can_review")))
      : await can(PLUGIN, "can_view", ...(area === "decisions" ? ["can_review"] : []));
    if (!allowed) throw new Refused("You don't have permission to do that in this server.", 403);

    const analysis = isConsistencyEnabled(guildConfig) ? await analysisFor(client, guild.id) : null;
    if (!analysis) {
      // Other plugins' pages ask without knowing, so for them it isn't an error.
      if (method === "GET") return ok({ enabled: false });
      throw new Refused(OFF, 409);
    }
    if (parts.length === 0) return ok({ enabled: true, ...(await overview(guild, analysis)) });
    if (area === "moderators") {
      const { moderators, total, score } = analysis.report();
      const mine = moderators.find((item) => item.modId === id) ?? null;
      return ok({ enabled: true, moderator: mine, team: { score, compared: total.compared }, windowDays: analysis.config.window_days, shared: analysis.config.show_on_team });
    }
    if (area === "usual") {
      const member = params.get("member")?.trim() ?? "";
      return ok({ enabled: true, ...lookUp(analysis, { reason: params.get("reason")?.slice(0, 1000) ?? null, userId: /^\d{15,22}$/.test(member) ? member : null }), shared: analysis.config.show_on_quarantine });
    }
    if (caseId === null) return ok({ enabled: true, ...(await list(guild, analysis, params)) });

    const item = analysis.byCase.get(caseId);
    const aboutThem = item?.userId === userId && guild.ownerId !== userId;
    if (method !== "POST") {
      if (!item || aboutThem) return ok({ enabled: true, decision: null, why: item ? ABOUT_YOU : NOT_COMPARED });
      const named = (await can(PLUGIN, "can_view", "can_review")) || (await can("infractions", "can_view"));
      return ok({ enabled: true, ...(await detail(guild, analysis, item, caseId, named)), canReview: await can(PLUGIN, "can_review"), own: item.modId === userId && guild.ownerId !== userId, onAppeals: analysis.config.show_on_appeals });
    }
    if (!item) throw new Refused(NOT_COMPARED, 404);
    if (action !== "review") throw new Refused("Not found", 404);
    review(guild, analysis, item, userId, body);
    const next = (await analysisFor(client, guild.id))!;
    return ok({ enabled: true, ...(await detail(guild, next, next.byCase.get(caseId) ?? item, caseId, true)), canReview: true, own: false, onAppeals: next.config.show_on_appeals });
  } catch (error) {
    if (error instanceof Refused) return { status: error.status, json: { error: error.message } };
    throw error;
  }
}
