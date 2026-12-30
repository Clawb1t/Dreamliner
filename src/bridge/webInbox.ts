import type { Client, Guild } from "discord.js";
import { and, asc, count, eq, inArray, ne } from "drizzle-orm";
import { configManager } from "../config/manager.js";
import type { ConsistencyConfig } from "../config/schemas/consistency.js";
import { zTicketsConfig } from "../config/schemas/tickets.js";
import { getPluginSettings, hasPermission } from "../core/permissionRoles.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { getDb } from "../db/client.js";
import { applications, impersonationAlerts, incidents, suggestions, teamLeave, ticketAiKnowledge } from "../db/schema.js";
import { appealSubject } from "../plugins/appeals/functions/review.js";
import { listAppeals } from "../plugins/appeals/functions/store.js";
import { loadApplicationsConfig } from "../plugins/applications/functions/config.js";
import { reviewModeOf } from "../plugins/applications/functions/formLogic.js";
import { needsReview } from "../plugins/consistency/functions/report.js";
import { analysisFor } from "../plugins/consistency/functions/service.js";
import { getPassportConfig } from "../plugins/passport/functions/loadConfig.js";
import { findLikelyAlts } from "../plugins/passport/functions/altMatching.js";
import { SOURCE_LABELS } from "../plugins/quarantine/functions/config.js";
import { listActiveQuarantines } from "../plugins/quarantine/functions/store.js";
import { LEAVE_LABELS, type LeaveKind } from "../plugins/team_control/functions/config.js";
import { queryTickets } from "../plugins/tickets/functions/tickets.js";
import { getServerIssues, type ServerIssue } from "./serverIssues.js";
import { staffCan as appealsStaffCan } from "./webAppeals.js";
import { resolvePeopleMap, type WebPerson } from "./webModeration.js";
import { staffCan as quarantineStaffCan } from "./webQuarantine.js";
import { ticketWaitInfo } from "./webTicketsLogic.js";

/**
 * The server inbox: everything in a server that needs someone. That's what's waiting for staff in the
 * plugins that have a queue of their own, and what's wrong with the server's setup (serverIssues.ts).
 * It only reads. Opening something and acting on it goes through that plugin's own endpoints, which
 * check permissions again.
 *
 *   GET /inbox            every queue the viewer can see, longest wait first
 *   GET /inbox?counts=1   just how much is waiting (the navbar button)
 *   POST /inbox/ignore    { key, ignored }: stop showing a setup problem, or show it again
 */

export const INBOX_KINDS = ["incidents", "tickets", "appeals", "quarantine", "impersonation", "applications", "suggestions", "leave", "answers", "alts", "consistency"] as const;
/** Nobody is waiting on these, so they're never part of the navbar's count. */
const LOOK_BACK: readonly InboxKind[] = ["alts", "consistency"];
export type InboxKind = (typeof INBOX_KINDS)[number];
export type InboxTone = "danger" | "caution" | "neutral";

/** The most listed from one queue. The counts are always complete. */
const LISTED = 60;

type Waiting = {
  /** What the plugin's own page or endpoint takes. */
  id: number | string;
  title: string;
  detail: string | null;
  since: Date;
  /** Null when the response is anonymous. */
  personId: string | null;
  /** Whoever has claimed it, where the plugin has claiming. */
  handlerId: string | null;
  hideAvatar?: boolean;
  tag?: { label: string; tone: InboxTone } | null;
  /** For the kinds without a page of their own: what's needed to decide, shown when it's opened. */
  facts?: { label: string; value: string; date?: boolean }[];
};
type Queue = { waiting: number; rows: Waiting[] };

export type InboxItem = Omit<Waiting, "since" | "personId" | "handlerId" | "hideAvatar" | "tag"> & {
  kind: InboxKind;
  since: string;
  person: WebPerson | null;
  handler: WebPerson | null;
  tag: Waiting["tag"] | null;
};

export type InboxPayload = {
  /** The queues that are on here and that the viewer may see, in order. */
  queues: { kind: InboxKind; waiting: number }[];
  items: InboxItem[];
  /** What's wrong with the setup, and what would be worth adding. Null without Manage Server. */
  setup: { waiting: number; issues: ServerIssue[]; ignored: ServerIssue[] } | null;
  /** Consistency's offences, which its review needs. */
  offences: ConsistencyConfig["offences"];
};

type Loaded = { queue: Queue; offences?: ConsistencyConfig["offences"] };
type Source = { client: Client; guild: Guild; viewerId: string; canManage: boolean };

const oldestFirst = (rows: Waiting[]) => rows.sort((a, b) => a.since.getTime() - b.since.getTime());

/** Open tickets where the member is waiting for a reply. */
async function tickets({ guild }: Source, guildConfig: Awaited<ReturnType<typeof configManager.getEffectiveConfig>>): Promise<Loaded> {
  const config = zTicketsConfig.parse(getPluginSettings(guildConfig, "tickets"));
  const { tickets: open } = await queryTickets(guild.id, { status: "open", limit: Number.MAX_SAFE_INTEGER, offset: 0 });
  const rows = open.flatMap((ticket): Waiting[] => {
    const wait = ticketWaitInfo(ticket);
    if (!wait.awaitingStaff || !wait.waitingSince) return [];
    const category = config.panels.find((p) => p.id === ticket.panelId)?.categories.find((c) => c.id === ticket.categoryId);
    const tag: Waiting["tag"] = wait.slaBreached
      ? { label: "Overdue", tone: "danger" }
      : ticket.priority === "urgent" || ticket.priority === "high"
        ? { label: ticket.priority === "urgent" ? "Urgent" : "High priority", tone: "caution" }
        : null;
    return [{ id: ticket.id, title: `Ticket #${ticket.number}`, detail: category?.label.trim() || null, since: wait.waitingSince, personId: ticket.openerId, handlerId: ticket.claimedBy, tag }];
  });
  return { queue: { waiting: rows.length, rows: oldestFirst(rows).slice(0, LISTED) } };
}

/** Appeals waiting for a decision, apart from the viewer's own, which someone else has to decide. */
function appeals({ guild, viewerId }: Source): Loaded {
  const base = { status: "pending" as const, type: null, q: "", offset: 0 };
  const own = listAppeals(guild.id, { ...base, userId: viewerId, limit: 1 }).total;
  const { rows, total } = listAppeals(guild.id, { ...base, userId: null, limit: LISTED + own, oldestFirst: true });
  return {
    queue: {
      waiting: total - own,
      rows: rows
        .filter((appeal) => appeal.userId !== viewerId)
        .slice(0, LISTED)
        .map((appeal) => ({ id: appeal.id, title: `Appeal #${appeal.id}`, detail: appealSubject(appeal), since: appeal.createdAt, personId: appeal.userId, handlerId: null })),
    },
  };
}

/** Members in quarantine, waiting for someone to decide. Never the viewer's own. */
function quarantine({ guild, viewerId }: Source): Loaded {
  const rows = listActiveQuarantines(guild.id)
    .filter((record) => record.userId !== viewerId)
    .map(
      (record): Waiting => ({
        id: record.id,
        title: `Quarantine #${record.id}`,
        detail: record.reason || (SOURCE_LABELS[record.source] ?? null),
        since: record.createdAt,
        personId: record.userId,
        handlerId: record.assigneeId,
        // The profile picture was what got caught, so it isn't shown here either.
        hideAvatar: record.source === "avatar",
        tag: record.leftAt ? { label: "Left the server", tone: "neutral" } : null,
      }),
    );
  return { queue: { waiting: rows.length, rows: oldestFirst(rows).slice(0, LISTED) } };
}

/** Responses nobody has looked at yet, to forms that staff review. */
function responses({ guild }: Source, guildConfig: Awaited<ReturnType<typeof configManager.getEffectiveConfig>>): Loaded {
  const forms = loadApplicationsConfig(guildConfig).openings.filter((form) => reviewModeOf(form) !== "none");
  if (forms.length === 0) return { queue: { waiting: 0, rows: [] } };
  const where = and(
    eq(applications.guildId, guild.id),
    eq(applications.status, "pending"),
    inArray(applications.openingId, forms.map((form) => form.id)),
  );
  const waiting = getDb().select({ n: count() }).from(applications).where(where).get()?.n ?? 0;
  const rows = getDb().select().from(applications).where(where).orderBy(asc(applications.id)).limit(LISTED).all();
  return {
    queue: {
      waiting,
      rows: rows.map((row) => ({ id: row.id, title: `Response #${row.id}`, detail: row.openingName, since: row.createdAt, personId: row.anonymous ? null : row.userId, handlerId: null })),
    },
  };
}

const SEVERITY_TAGS: Record<string, Waiting["tag"]> = {
  critical: { label: "Critical", tone: "danger" },
  high: { label: "High", tone: "danger" },
  medium: { label: "Medium", tone: "caution" },
};
const SEVERITY_ORDER = ["critical", "high", "medium", "low"];

/** Incidents nobody has taken on yet. The most serious are listed first when there are a lot. */
function openIncidents({ guild }: Source): Loaded {
  const rows = getDb().select().from(incidents).where(and(eq(incidents.guildId, guild.id), eq(incidents.status, "open"))).all();
  rows.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.createdAt.getTime() - b.createdAt.getTime());
  return {
    queue: {
      waiting: rows.length,
      rows: rows.slice(0, LISTED).map((row) => ({
        id: row.id,
        title: `Incident #${row.id}`,
        detail: row.title,
        since: row.createdAt,
        personId: row.entityType === "user" ? row.entityId : null,
        handlerId: null,
        tag: SEVERITY_TAGS[row.severity] ?? null,
      })),
    },
  };
}

const TRIGGERS: Record<string, string> = { join: "They joined", username: "They changed their username", display_name: "They changed their display name", nickname: "They changed their nickname", avatar: "They changed their profile picture" };

/** Members who look like they're pretending to be someone else. */
function impersonation({ guild, viewerId }: Source): Loaded {
  const where = and(eq(impersonationAlerts.guildId, guild.id), eq(impersonationAlerts.status, "open"), ne(impersonationAlerts.subjectUserId, viewerId));
  const waiting = getDb().select({ n: count() }).from(impersonationAlerts).where(where).get()?.n ?? 0;
  const rows = getDb().select().from(impersonationAlerts).where(where).orderBy(asc(impersonationAlerts.createdAt)).limit(LISTED).all();
  return {
    queue: {
      waiting,
      rows: rows.map((row) => ({
        id: row.id,
        title: "Possible impersonation",
        detail: `Looks like ${row.matchedLabel}`,
        since: row.createdAt,
        personId: row.subjectUserId,
        handlerId: null,
        tag: row.autoAction ? { label: row.autoAction === "ban" ? "Banned" : row.autoAction === "kick" ? "Kicked" : "Timed out", tone: "neutral" as const } : null,
        facts: [
          { label: "Looks like", value: row.matchedLabel },
          { label: "Noticed when", value: TRIGGERS[row.trigger] ?? row.trigger },
          ...(row.nameSimilarity === null ? [] : [{ label: "Name match", value: `${row.nameSimilarity}%` }]),
          { label: "Username", value: `@${row.subjectUsername}` },
          { label: "User ID", value: row.subjectUserId },
        ],
      })),
    },
  };
}

/** Suggestions nobody has approved or denied. */
function newSuggestions({ guild }: Source): Loaded {
  const where = and(eq(suggestions.guildId, guild.id), eq(suggestions.status, "awaiting_review"));
  const waiting = getDb().select({ n: count() }).from(suggestions).where(where).get()?.n ?? 0;
  const rows = getDb().select().from(suggestions).where(where).orderBy(asc(suggestions.createdAt)).limit(LISTED).all();
  return {
    queue: {
      waiting,
      rows: rows.map((row) => ({
        id: row.id,
        title: `Suggestion #${row.suggestionNumber}`,
        detail: row.content.replace(/\s+/g, " ").slice(0, 140),
        since: row.createdAt,
        personId: row.anonymous ? null : row.authorId,
        handlerId: null,
      })),
    },
  };
}

/** Staff asking for time off. Never the viewer's own request. */
function leave({ guild, viewerId }: Source): Loaded {
  const where = and(eq(teamLeave.guildId, guild.id), eq(teamLeave.status, "pending"), ne(teamLeave.userId, viewerId));
  const waiting = getDb().select({ n: count() }).from(teamLeave).where(where).get()?.n ?? 0;
  const rows = getDb().select().from(teamLeave).where(where).orderBy(asc(teamLeave.createdAt)).limit(LISTED).all();
  return {
    queue: {
      waiting,
      rows: rows.map((row) => ({
        id: row.id,
        title: LEAVE_LABELS[row.kind as LeaveKind] ?? "Leave",
        detail: row.reason || null,
        since: row.createdAt,
        personId: row.userId,
        handlerId: null,
        facts: [
          { label: "Type", value: LEAVE_LABELS[row.kind as LeaveKind] ?? row.kind },
          { label: "From", value: row.startsAt.toISOString(), date: true },
          { label: "Until", value: row.endsAt.toISOString(), date: true },
          { label: "Reason", value: row.reason || "None given" },
        ],
      })),
    },
  };
}

/** Answers the ticket responder picked up from staff replies, waiting for someone to check them. */
function answers({ guild }: Source): Loaded {
  const where = and(eq(ticketAiKnowledge.guildId, guild.id), eq(ticketAiKnowledge.status, "pending"));
  const waiting = getDb().select({ n: count() }).from(ticketAiKnowledge).where(where).get()?.n ?? 0;
  const rows = getDb().select().from(ticketAiKnowledge).where(where).orderBy(asc(ticketAiKnowledge.createdAt)).limit(LISTED).all();
  return {
    queue: {
      waiting,
      rows: rows.map((row) => ({
        id: row.id,
        title: "Suggested ticket answer",
        detail: row.title,
        since: row.createdAt,
        personId: null,
        handlerId: null,
        facts: [
          { label: "Question", value: row.title },
          { label: "Answer", value: row.content },
        ],
      })),
    },
  };
}

/** Accounts Passport thinks belong to the same person, until someone says they don't. */
async function alts({ guild, viewerId }: Source): Promise<Loaded> {
  const clusters = (await findLikelyAlts(guild.id)).filter((cluster) => !cluster.memberIds.includes(viewerId));
  clusters.sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
  return {
    queue: {
      waiting: clusters.length,
      rows: clusters.slice(0, LISTED).map((cluster) => ({
        id: cluster.memberIds[0]!,
        title: `${cluster.memberIds.length} accounts that may be the same person`,
        detail: null,
        since: cluster.lastSeenAt,
        personId: cluster.memberIds[0]!,
        handlerId: null,
        tag: cluster.confidenceTier === "high" ? { label: "Very likely", tone: "caution" as const } : null,
      })),
    },
  };
}

/** Moderation cases that stand out from similar ones, apart from those about or by the viewer. */
async function consistency({ client, guild, viewerId }: Source): Promise<Loaded> {
  const analysis = await analysisFor(client, guild.id);
  if (!analysis) return { queue: { waiting: 0, rows: [] } };
  const isOwner = guild.ownerId === viewerId;
  const found = analysis.judged.filter((item) => needsReview(item) && (isOwner || (item.userId !== viewerId && item.modId !== viewerId)));
  // The furthest from usual first, as on the Decisions page: nobody is waiting on these.
  found.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap) || b.at - a.at);
  return {
    queue: {
      waiting: found.length,
      rows: found.slice(0, LISTED).map((item) => ({
        id: item.id,
        title: `Case #${item.id}`,
        detail: item.reason,
        since: new Date(item.at),
        personId: item.userId,
        handlerId: null,
        tag: { label: item.gap > 0 ? "Harsher than usual" : "Lighter than usual", tone: "caution" as const },
      })),
    },
    offences: analysis.config.offences,
  };
}

export async function buildInbox(client: Client, guild: Guild, viewerId: string, canManage: boolean, countsOnly = false): Promise<InboxPayload> {
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const source: Source = { client, guild, viewerId, canManage };
  const consistencyAllowed = async () => {
    if (canManage) return true;
    const member = await guild.members.fetch(viewerId).catch(() => null);
    return Boolean(member) && (await hasPermission(guild.id, "consistency", "can_review", member!, guildConfig));
  };
  const manager = () => canManage;
  // The same checks each queue's own page makes. `plugin` when it isn't named after the queue.
  const queues: Record<InboxKind, { plugin?: string; allowed: () => boolean | Promise<boolean>; load: () => Loaded | Promise<Loaded> }> = {
    incidents: { plugin: "incident_response", allowed: manager, load: () => openIncidents(source) },
    impersonation: { allowed: manager, load: () => impersonation(source) },
    suggestions: { allowed: manager, load: () => newSuggestions(source) },
    leave: { plugin: "team_control", allowed: manager, load: () => leave(source) },
    answers: { plugin: "tickets", allowed: () => canManage && zTicketsConfig.parse(getPluginSettings(guildConfig, "tickets")).ai_responder.enabled, load: () => answers(source) },
    alts: { plugin: "passport", allowed: () => canManage && getPassportConfig(guildConfig).alt_detection, load: () => alts(source) },
    tickets: { allowed: () => canManage, load: () => tickets(source, guildConfig) },
    appeals: { allowed: () => appealsStaffCan(guild, viewerId, "can_review", canManage), load: () => appeals(source) },
    quarantine: { allowed: () => quarantineStaffCan(guild, viewerId, "can_review", canManage), load: () => quarantine(source) },
    applications: { allowed: () => canManage, load: () => responses(source, guildConfig) },
    consistency: { allowed: consistencyAllowed, load: () => consistency(source) },
  };

  const loaded: { kind: InboxKind; queue: Queue }[] = [];
  let offences: InboxPayload["offences"] = [];
  for (const kind of INBOX_KINDS) {
    if (!pluginEnabled(guildConfig, queues[kind].plugin ?? kind) || (countsOnly && LOOK_BACK.includes(kind))) continue;
    if (!(await queues[kind].allowed())) continue;
    const result = await queues[kind].load();
    loaded.push({ kind, queue: result.queue });
    offences = result.offences ?? offences;
  }

  const summary = loaded.map(({ kind, queue }) => ({ kind, waiting: queue.waiting }));
  // The queues are still worth showing if the checks can't run.
  const found = canManage
    ? await getServerIssues(guild, !countsOnly).catch((error: unknown) => {
        console.error(`[inbox] Couldn't check ${guild.id}:`, error);
        return null;
      })
    : null;
  if (countsOnly) return { queues: summary, items: [], setup: found && { waiting: found.count, issues: [], ignored: [] }, offences: [] };

  const people = await resolvePeopleMap(guild, loaded.flatMap(({ queue }) => queue.rows.flatMap((row) => [row.personId, row.handlerId].filter((id): id is string => Boolean(id)))));
  const person = (id: string | null) => (id ? (people.get(id) ?? null) : null);
  const items = loaded.flatMap(({ kind, queue }) =>
    queue.rows.map(({ since, personId, handlerId, hideAvatar, tag, ...row }): InboxItem => {
      const who = person(personId);
      return { ...row, kind, since: since.toISOString(), person: who && hideAvatar ? { ...who, avatar: null } : who, handler: person(handlerId), tag: tag ?? null };
    }),
  );
  return { queues: summary, items, setup: found && { waiting: found.count, issues: found.issues, ignored: found.ignored }, offences };
}
