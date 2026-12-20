import type { Client, Guild } from "discord.js";
import { AI_ONE_REQUIRED, consumeAiGate } from "../core/ai/gate.js";
import { AI_FREE_USES_LIMIT, getAiGateStatus } from "../core/ai/usage.js";
import { captureEvidence, insertCapture } from "../core/evidence.js";
import {
  captureMessages,
  casesFor,
  deleteCapture,
  evidenceDetailsFor,
  findCase,
  getEvidenceEvent,
  linkCapture,
  listEvidenceEvents,
  memberCases,
  messageContext,
  relatedEvidence,
  saveEvidenceDetails,
  type EvidenceEvent,
  type EvidenceKind,
  type EvidenceSort,
} from "../core/evidenceEvents.js";
import { channelAccessFor } from "../core/investigations/access.js";
import { LOG_DAYS } from "../core/investigations/gather.js";
import { cleanTimeZone } from "../core/investigations/time.js";
import { clip } from "../core/investigations/report.js";
import {
  INVESTIGATION_KEEP_MS,
  deleteInvestigation,
  getInvestigation,
  isInvestigating,
  listInvestigations,
  searchableChannels,
  startInvestigation,
  type InvestigationRow,
  type StoredReport,
} from "../core/investigations/run.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { fetchMemberCached, fetchUserCached } from "./people.js";
import { SlidingWindowLimiter } from "./rateLimit.js";

/**
 * The dashboard's Evidence pages: /bridge/guilds/:id/evidence/... The route checks Manage Server
 * first. Anything read from stored messages beyond what staff already saved as evidence (context,
 * new captures, investigations) is also limited to channels the person can read in Discord.
 */

export type EvidenceResponse = { status: number; json: Record<string, unknown> };

class EvidenceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const ok = (json: Record<string, unknown> = {}, status = 200): EvidenceResponse => ({ status, json: { ok: true, ...json } });
const ID = /^\d{17,20}$/;
const KINDS: readonly EvidenceKind[] = ["case", "ban", "manual", "investigation", "file"];
const SORTS: readonly EvidenceSort[] = ["newest", "oldest", "expiring"];
const PAGE_MAX = 100;
const QUESTION_MAX = 500;

/** Premium has no monthly limit, so this stops a loop running up a bill. */
const investigationLimiter = new SlidingWindowLimiter(10, 60 * 60_000);

// --- People ----------------------------------------------------------------------------------------

async function person(guild: Guild, userId: string) {
  const member = await fetchMemberCached(guild, userId).catch(() => null);
  const user = member?.user ?? (await fetchUserCached(guild.client, userId).catch(() => null));
  return {
    id: userId,
    name: member?.displayName ?? user?.globalName ?? user?.username ?? userId,
    username: user?.username ?? null,
    avatar: member?.displayAvatarURL({ size: 64 }) ?? user?.displayAvatarURL({ size: 64 }) ?? null,
    inServer: Boolean(member),
  };
}

async function peopleFor(guild: Guild, ids: Iterable<string | null>) {
  const unique = [...new Set([...ids].filter((id): id is string => Boolean(id)))];
  const entries = await Promise.all(unique.map(async (id) => [id, await person(guild, id)] as const));
  return new Map(entries);
}

const channelName = (guild: Guild, id: string) => guild.channels.cache.get(id)?.name ?? null;

// --- Evidence --------------------------------------------------------------------------------------

async function describe(guild: Guild, events: EvidenceEvent[]) {
  const people = await peopleFor(guild, events.flatMap((e) => [e.userId, e.capturedBy]));
  const details = evidenceDetailsFor(guild.id, events.map((e) => e.id));
  const cases = casesFor(guild.id, events.flatMap((e) => (e.caseId != null ? [e.caseId] : [])));
  const messages = captureMessages(guild.id, events.filter((e) => !e.file).map((e) => e.id));
  return events.map((event) => {
    const own = messages.filter((m) => m.captureId === event.id);
    // The last message with text is usually the one that led to the capture.
    const preview = own.filter((m) => m.content.trim()).at(-1)?.content ?? event.file?.caption ?? null;
    const channels = [...new Set(own.map((m) => m.channelId))];
    return {
      id: event.id,
      kind: event.kind,
      user: people.get(event.userId)!,
      capturedBy: event.capturedBy ? (people.get(event.capturedBy) ?? null) : null,
      capturedAt: event.capturedAt.toISOString(),
      expiresAt: event.expiresAt?.toISOString() ?? null,
      case: event.caseId != null ? { id: event.caseId, type: cases.get(event.caseId)?.type ?? null } : null,
      title: details.get(event.id)?.title ?? null,
      preview: preview ? clip(preview, 220) : null,
      messageCount: event.messageCount,
      channels: channels.map((id) => ({ id, name: channelName(guild, id) })),
      file: event.file,
    };
  });
}

async function listRoute(guild: Guild, params: URLSearchParams): Promise<EvidenceResponse> {
  const number = (key: string, fallback: number, max: number) => Math.min(max, Math.max(0, Math.trunc(Number(params.get(key) ?? fallback)) || 0));
  const kind = params.get("kind") as EvidenceKind | null;
  const sort = params.get("sort") as EvidenceSort | null;
  const target = params.get("target")?.trim() ?? "";
  const { events, total, stats } = listEvidenceEvents(guild.id, {
    kind: kind && KINDS.includes(kind) ? kind : undefined,
    userId: ID.test(target) ? target : undefined,
    q: params.get("q")?.slice(0, 100),
    sort: sort && SORTS.includes(sort) ? sort : "newest",
    limit: Math.max(1, number("limit", 25, PAGE_MAX)),
    offset: number("offset", 0, 1_000_000),
  });
  return ok({ events: await describe(guild, events), total, stats });
}

function requireEvent(guild: Guild, id: string): EvidenceEvent {
  const event = getEvidenceEvent(guild.id, id);
  if (!event) throw new EvidenceError("That evidence was deleted or has expired.", 404);
  return event;
}

async function eventRoute(guild: Guild, id: string, viewerId: string): Promise<EvidenceResponse> {
  const event = requireEvent(guild, id);
  const [[summary], related, access] = await Promise.all([
    describe(guild, [event]),
    describe(guild, relatedEvidence(guild.id, event)),
    channelAccessFor(guild, viewerId),
  ]);
  const details = evidenceDetailsFor(guild.id, [id]).get(id);
  const linked = event.caseId != null ? findCase(guild.id, event.caseId) : null;
  return ok({
    event: summary,
    note: details?.note ?? null,
    noteBy: details ? await person(guild, details.updatedBy) : null,
    noteAt: details?.updatedAt.toISOString() ?? null,
    caseReason: linked?.reason ?? null,
    messages: event.file
      ? []
      : captureMessages(guild.id, [id]).map((m) => ({
          messageId: m.messageId,
          channelId: m.channelId,
          channelName: channelName(guild, m.channelId),
          authorName: m.authorName,
          content: m.content,
          sentAt: m.sentAt.toISOString(),
          canReadContext: access.canRead(m.channelId),
        })),
    related,
    cases: memberCases(guild.id, event.userId).map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
  });
}

async function contextRoute(guild: Guild, id: string, messageId: string, viewerId: string): Promise<EvidenceResponse> {
  requireEvent(guild, id);
  // Only around messages in this evidence, so this can't be used to browse a channel.
  const message = captureMessages(guild.id, [id]).find((m) => m.messageId === messageId);
  if (!message) throw new EvidenceError("That message isn't part of this evidence.", 404);
  const access = await channelAccessFor(guild, viewerId);
  if (!access.canRead(message.channelId)) throw new EvidenceError("You can't read that channel in Discord.", 403);
  const { before, after } = messageContext(guild.id, message.channelId, messageId);
  const show = (rows: typeof before) =>
    rows.map((m) => ({ messageId: m.messageId, channelId: m.channelId, authorId: m.authorId, authorName: m.authorName, content: m.content, sentAt: m.updatedAt.toISOString() }));
  return ok({ before: show(before), after: show(after) });
}

const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

function parseCase(guild: Guild, value: unknown, memberId: string): number | null {
  if (value == null || value === "") return null;
  const caseId = Number(value);
  const found = Number.isSafeInteger(caseId) ? findCase(guild.id, caseId) : null;
  if (!found) throw new EvidenceError("That case doesn't exist.");
  if (found.userId !== memberId) throw new EvidenceError("That case is about a different member.");
  return caseId;
}

async function addRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Promise<EvidenceResponse> {
  const targetId = text(body.targetId, 20);
  if (!ID.test(targetId)) throw new EvidenceError("Pick a member.");
  const limit = Math.min(50, Math.max(1, Math.trunc(Number(body.count)) || 20));
  const caseId = parseCase(guild, body.caseId, targetId);
  const access = await channelAccessFor(guild, userId);
  const captured = await captureEvidence({ guildId: guild.id, userId: targetId, limit, capturedBy: userId, source: "manual", caseId, canRead: access.canRead });
  if (!captured) throw new EvidenceError("There are no stored messages from that member in channels you can read.", 404);
  saveEvidenceDetails(guild.id, captured.captureId, { title: text(body.title, 100) || null, note: text(body.note, 2000) || null }, userId);
  trackDashboardAction(client, guild.id, userId, {
    eventType: "dashboard_config",
    title: "Evidence added",
    summary: `Saved ${captured.count} messages from <@${targetId}> as evidence.`,
    targetId,
    payload: { captureId: captured.captureId, caseId },
  });
  return ok({ id: captured.captureId, count: captured.count }, 201);
}

function updateRoute(guild: Guild, id: string, body: Record<string, unknown>, userId: string): EvidenceResponse {
  const event = requireEvent(guild, id);
  if ("caseId" in body) {
    if (event.file) throw new EvidenceError("Screenshots stay with the case they were uploaded to.");
    linkCapture(guild.id, id, parseCase(guild, body.caseId, event.userId));
  }
  if ("title" in body || "note" in body) {
    const current = evidenceDetailsFor(guild.id, [id]).get(id);
    saveEvidenceDetails(
      guild.id,
      id,
      {
        title: ("title" in body ? text(body.title, 100) : current?.title) || null,
        note: ("note" in body ? text(body.note, 2000) : current?.note) || null,
      },
      userId,
    );
  }
  return ok();
}

async function deleteRoute(client: Client, guild: Guild, id: string, userId: string): Promise<EvidenceResponse> {
  const event = requireEvent(guild, id);
  if (event.file) {
    const { deleteCaseEvidenceFile } = await import("./webModeration.js");
    await deleteCaseEvidenceFile(guild.id, event.caseId!, event.file.id);
    saveEvidenceDetails(guild.id, id, { title: null, note: null }, userId);
  } else {
    deleteCapture(guild.id, id);
  }
  trackDashboardAction(client, guild.id, userId, {
    eventType: "dashboard_config",
    title: "Evidence deleted",
    summary: `Deleted ${event.file ? "a screenshot" : `${event.messageCount} saved messages`} about <@${event.userId}>.`,
    targetId: event.userId,
    payload: { eventId: id, caseId: event.caseId },
  });
  return ok();
}

// --- Investigations --------------------------------------------------------------------------------

const parseReport = (row: InvestigationRow): StoredReport | null => (row.reportJson ? (JSON.parse(row.reportJson) as StoredReport) : null);

/** "This user" with nobody picked has no answer, and would cost a use to find that out. */
const NEEDS_MEMBER = /\b(?:this|that)\s+(?:user|member|person|guy|girl|account)\b/i;
const NEEDS_CHANNEL = /\bthis\s+(?:channel|category)\b/i;

async function investigationsRoute(guild: Guild, params: URLSearchParams, viewerId: string): Promise<EvidenceResponse> {
  const access = await channelAccessFor(guild, viewerId);
  const limit = Math.min(50, Math.max(1, Number(params.get("limit")) || 20));
  const offset = Math.max(0, Math.trunc(Number(params.get("offset")) || 0));
  const [{ rows, total }, ai] = await Promise.all([listInvestigations(guild.id, access.all ? null : viewerId, limit, offset), getAiGateStatus(guild.id)]);
  const people = await peopleFor(guild, rows.flatMap((row) => [row.createdBy, row.subjectId]));
  return ok({
    investigations: rows.map((row) => {
      const report = parseReport(row);
      return {
        ...brief(guild, row, people),
        headline: report?.headline ?? null,
        findings: report?.findings.length ?? 0,
        topConcern: (["high", "medium", "low"] as const).find((level) => report?.findings.some((f) => f.concern === level)) ?? null,
      };
    }),
    total,
    running: isInvestigating(guild.id),
    ai: { oneActive: ai.oneActive, freeUsesRemaining: ai.freeUsesRemaining, freeUsesLimit: AI_FREE_USES_LIMIT },
    days: LOG_DAYS,
  });
}

function brief(guild: Guild, row: InvestigationRow, people: Awaited<ReturnType<typeof peopleFor>>) {
  return {
    id: row.id,
    question: row.question,
    subject: row.subjectId ? (people.get(row.subjectId) ?? null) : null,
    channel: row.channelId ? { id: row.channelId, name: channelName(guild, row.channelId) } : null,
    askedBy: people.get(row.createdBy) ?? null,
    status: row.status,
    step: row.step,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: new Date(row.createdAt.getTime() + INVESTIGATION_KEEP_MS).toISOString(),
  };
}

async function requireInvestigation(guild: Guild, id: string, viewerId: string): Promise<InvestigationRow> {
  const row = /^\d{1,12}$/.test(id) ? await getInvestigation(guild.id, Number(id)) : null;
  // The same answer either way, so someone else's report isn't confirmed to exist.
  if (!row || (row.createdBy !== viewerId && !(await channelAccessFor(guild, viewerId)).all)) {
    throw new EvidenceError("That investigation doesn't exist, or someone else ran it.", 404);
  }
  return row;
}

async function investigationRoute(guild: Guild, id: string, viewerId: string): Promise<EvidenceResponse> {
  const row = await requireInvestigation(guild, id, viewerId);
  const report = parseReport(row);
  const people = await peopleFor(guild, [row.createdBy, row.subjectId, ...(report?.findings.map((f) => f.userId) ?? [])]);
  return ok({
    investigation: brief(guild, row, people),
    report: report && { ...report, findings: report.findings.map(({ name, userId, ...rest }) => ({ ...rest, user: userId && name ? { ...people.get(userId)!, name } : null })) },
  });
}

async function askRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Promise<EvidenceResponse> {
  const question = clip(text(body.question, QUESTION_MAX + 1), QUESTION_MAX + 1);
  if (question.length < 8) throw new EvidenceError("Ask a full question, such as what happened in general last night.");
  if (question.length > QUESTION_MAX) throw new EvidenceError(`Keep the question under ${QUESTION_MAX} characters.`);
  const subjectId = text(body.subjectId, 20) || null;
  if (subjectId && !ID.test(subjectId)) throw new EvidenceError("Pick a member from the list.");
  if (!subjectId && NEEDS_MEMBER.test(question)) throw new EvidenceError("Pick the member you mean, or write their name in the question.", 400, { code: "pick_member" });
  const channelId = text(body.channelId, 20) || null;
  if (channelId && !(await searchableChannels(guild, userId)).some((channel) => channel.id === channelId)) {
    throw new EvidenceError("Pick a channel you can read in Discord.");
  }
  if (!channelId && NEEDS_CHANNEL.test(question)) throw new EvidenceError("Pick the channel you mean, or write its name in the question.", 400, { code: "pick_channel" });
  if (isInvestigating(guild.id)) throw new EvidenceError("An investigation is already running in this server. Wait for it to finish.", 409);

  const standing = await getAiGateStatus(guild.id);
  if (!standing.oneActive && standing.freeUsesRemaining <= 0) throw new EvidenceError(AI_ONE_REQUIRED, 403, { code: "one_required" });
  if (!investigationLimiter.take(guild.id).ok) throw new EvidenceError("This server has run 10 investigations in the last hour. Try again later.", 429);
  const gate = await consumeAiGate(guild.id);
  if (!gate.ok) throw new EvidenceError(gate.error, 403, { code: "one_required" });

  const { id } = startInvestigation(guild, { question, subjectId, channelId, askedBy: userId, timeZone: cleanTimeZone(body.timeZone), charged: !gate.oneActive });
  trackDashboardAction(client, guild.id, userId, {
    eventType: "dashboard_config",
    title: "Investigation started",
    summary: `Asked Autopilot: "${clip(question, 200)}"`,
    targetId: subjectId,
    payload: { investigationId: id },
  });
  return ok({ id }, 202);
}

/** Copies the messages a report cites for one person into Evidence. */
async function saveFindingRoute(guild: Guild, id: string, body: Record<string, unknown>, userId: string): Promise<EvidenceResponse> {
  const row = await requireInvestigation(guild, id, userId);
  const report = parseReport(row);
  const finding = report?.findings.find((f) => f.userId != null && f.userId === body.targetId);
  const messages = report?.messages.filter((m) => finding?.messageIds.includes(m.messageId)) ?? [];
  if (!finding?.userId || !messages.length) throw new EvidenceError("There are no messages to save for that member.", 404);
  const captureId = insertCapture({
    guildId: guild.id,
    userId: finding.userId,
    capturedBy: userId,
    source: "investigation",
    caseId: null,
    messages: messages.map((m) => ({ ...m, sentAt: new Date(m.sentAt) })),
  });
  saveEvidenceDetails(guild.id, captureId, { title: clip(row.question, 100), note: finding.summary }, userId);
  return ok({ id: captureId, count: messages.length }, 201);
}

// --- Routing ---------------------------------------------------------------------------------------

export async function handleEvidenceBridge(
  client: Client,
  guild: Guild,
  method: string,
  parts: string[],
  params: URLSearchParams,
  body: Record<string, unknown>,
  userId: string,
): Promise<EvidenceResponse> {
  const [area, id, action] = parts;
  try {
    if (area === "events") {
      if (!id) return method === "GET" ? await listRoute(guild, params) : await addRoute(client, guild, body, userId);
      if (action === "context" && method === "GET") return await contextRoute(guild, id, params.get("messageId") ?? "", userId);
      if (!action) {
        if (method === "GET") return await eventRoute(guild, id, userId);
        if (method === "POST") return updateRoute(guild, id, body, userId);
        return await deleteRoute(client, guild, id, userId);
      }
    }
    if (area === "investigations") {
      if (!id) return method === "GET" ? await investigationsRoute(guild, params, userId) : await askRoute(client, guild, body, userId);
      if (action === "save" && method === "POST") return await saveFindingRoute(guild, id, body, userId);
      if (!action && method === "GET") return await investigationRoute(guild, id, userId);
      if (!action && method === "DELETE") {
        const row = await requireInvestigation(guild, id, userId);
        if (row.status === "running") throw new EvidenceError("Wait for it to finish first.", 409);
        deleteInvestigation(guild.id, row.id);
        return ok();
      }
    }
    return { status: 404, json: { error: "Not found" } };
  } catch (error) {
    if (error instanceof EvidenceError) return { status: error.status, json: { error: error.message, ...error.extra } };
    throw error;
  }
}
