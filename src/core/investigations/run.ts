import { ChannelType, type Guild } from "discord.js";
import { and, count, desc, eq, lt } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { investigations } from "../../db/schema.js";
import { refundFreeAiUse } from "../ai/usage.js";
import { getLogger } from "../logger.js";
import { LOG_EVENT_META } from "../logging/events.js";
import { channelAccessFor } from "./access.js";
import type { ChannelActivity, DayActivity } from "./activity.js";
import { gather, type Found, type MessageSearch } from "./gather.js";
import { clip, generateWithAutopilot, planSearch, writeReport, type DraftFinding, type Generate, type Names, type ReportDraft } from "./report.js";

const log = getLogger("investigations");

const DAY_MS = 86_400_000;
/** Reports quote messages, so they're kept exactly as long as evidence is. */
export const INVESTIGATION_KEEP_MS = 42 * DAY_MS;

export type StoredFinding = Omit<DraftFinding, "eventIds" | "days" | "channels"> & {
  /** Null when it isn't about one person. */
  name: string | null;
  events: Array<{
    id: string;
    label: string;
    text: string;
    by: string | null;
    about: string | null;
    channelName: string | null;
    at: string;
    times: number;
    firstAt: string;
  }>;
  days: Array<Omit<DayActivity, "channelId"> & { channelName: string | null }>;
  channels: Array<Omit<ChannelActivity, "channelId"> & { name: string }>;
};

export type StoredReport = Omit<ReportDraft, "findings"> & {
  findings: StoredFinding[];
  messages: Array<{
    messageId: string;
    channelId: string;
    channelName: string | null;
    authorId: string;
    authorName: string;
    content: string;
    sentAt: string;
    before: string | null;
  }>;
  cases: Array<{ id: number; userId: string; userName: string; modName: string; type: string; reason: string | null; createdAt: string; overturned: boolean }>;
  coverage: {
    from: string;
    to: string;
    messages: number;
    channels: number;
    channelsSkipped: number;
    cases: number;
    automodHits: number;
    events: number;
    /** Whether the daily activity counts were used. */
    activity: boolean;
    /** How messages were picked, the words looked for, and how many fitted and were read. */
    search: MessageSearch;
    keywords: string[];
    matched: number;
    read: number;
    /** Of those read, how many were other messages included for context. */
    sampled: number;
    truncated: boolean;
  };
  /** Names in the question that matched nobody. */
  unresolved: string[];
};

export type InvestigationRow = typeof investigations.$inferSelect;
export type InvestigationStep = "planning" | "searching" | "writing";

/** Runs in this process, by id. A "running" row that isn't here was cut off by a restart. */
const active = new Map<number, string>();

export const isInvestigating = (guildId: string) => [...active.values()].includes(guildId);

/** A problem the moderator can act on; its message is shown as it is. */
export class InvestigationError extends Error {}

async function resolveMember(guild: Guild, ref: string): Promise<{ id: string; name: string } | null> {
  const id = /^(?:<@!?)?(\d{17,20})>?$/.exec(ref)?.[1];
  if (id) {
    const member = guild.members.cache.get(id) ?? (await guild.members.fetch(id).catch(() => null));
    // Somebody who has left still has messages and cases.
    const user = member?.user ?? (await guild.client.users.fetch(id).catch(() => null));
    return user ? { id, name: member?.displayName ?? user.username } : null;
  }
  const query = ref.replace(/^@/, "").trim();
  if (!query) return null;
  const wanted = query.toLowerCase();
  const found = await guild.members.fetch({ query: query.slice(0, 32), limit: 10 }).catch(() => null);
  const exact = found?.filter((m) => [m.user.username, m.user.globalName, m.displayName].some((name) => name?.toLowerCase() === wanted));
  // A name two people share would put one of them in the other's report.
  const member = exact?.size === 1 ? exact.first() : found?.size === 1 ? found.first() : null;
  return member ? { id: member.id, name: member.displayName } : null;
}

const THREADS = new Set<ChannelType>([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);
const MAX_CHANNELS_LISTED = 300;

/** Matches the channels picked and anything inside them: a category's channels, a channel's threads. */
function channelScope(guild: Guild, ids: readonly string[]): ((channelId: string) => boolean) | null {
  if (!ids.length) return null;
  return (channelId) => {
    let id: string | null | undefined = channelId;
    for (let depth = 0; id && depth < 3; depth++) {
      if (ids.includes(id)) return true;
      id = guild.channels.cache.get(id)?.parentId;
    }
    return false;
  };
}

/** A category has no messages of its own, so being able to read something in it is enough. */
export async function searchableChannels(guild: Guild, userId: string) {
  const { canRead } = await channelAccessFor(guild, userId);
  const all = [...guild.channels.cache.values()].filter((channel) => !THREADS.has(channel.type));
  const open = new Set(all.filter((channel) => canRead(channel.id)).map((channel) => channel.parentId));
  return all.filter((channel) => (channel.type === ChannelType.GuildCategory ? open.has(channel.id) : canRead(channel.id)));
}

export type InvestigationInput = { question: string; subjectId: string | null; channelId?: string | null; askedBy: string; timeZone?: string };

export async function investigate(
  guild: Guild,
  input: InvestigationInput,
  generate: Generate = generateWithAutopilot,
  onStep: (step: InvestigationStep) => void = () => {},
): Promise<StoredReport> {
  onStep("planning");
  const timeZone = input.timeZone ?? "UTC";
  const { canRead } = await channelAccessFor(guild, input.askedBy);
  const channelName = (id: string) => guild.channels.cache.get(id)?.name ?? null;
  const listed = (await searchableChannels(guild, input.askedBy)).slice(0, MAX_CHANNELS_LISTED).map((channel, i) => ({
    code: `K${i + 1}`,
    id: channel.id,
    name: channel.type === ChannelType.GuildCategory ? `${channel.name} (category)` : channel.name,
  }));

  const plan = await planSearch(generate, {
    question: input.question,
    subjectId: input.subjectId,
    channel: input.channelId ? channelName(input.channelId) : null,
    channels: listed,
    now: Date.now(),
    timeZone,
  });
  if (!plan.relevant) {
    throw new InvestigationError("Investigations can only look into this server: what people said, moderation, changes and activity. Try a question about one of those.");
  }

  const unresolved: string[] = [];
  const resolveAll = async (refs: string[]) => {
    const people = new Map<string, { id: string; name: string }>();
    for (const ref of refs) {
      const person = await resolveMember(guild, ref);
      if (person) people.set(person.id, person);
      else unresolved.push(ref);
    }
    return [...people.values()];
  };
  const hostile = plan.messages === "hostile";
  const targets = await resolveAll(plan.targets);
  const suspects = (await resolveAll(plan.suspects)).filter((p) => !targets.some((t) => t.id === p.id));
  if (input.subjectId && ![...targets, ...suspects].some((p) => p.id === input.subjectId)) {
    const subject = await resolveMember(guild, input.subjectId);
    if (subject) (hostile ? targets : suspects).push(subject);
  }
  if (hostile && unresolved.length && !targets.length && !suspects.length) {
    throw new InvestigationError(`Couldn't find ${unresolved.map((name) => `"${name}"`).join(" or ")} in this server. Pick the member, or use their ID.`);
  }

  onStep("searching");
  const channelIds = input.channelId ? [input.channelId] : plan.channels.flatMap((code) => listed.find((channel) => channel.code === code)?.id ?? []);
  const inChannel = channelScope(guild, channelIds);
  // A name that isn't a member's can still be a topic.
  const keywords = hostile ? plan.keywords : [...new Set([...plan.keywords, ...unresolved.map((ref) => ref.toLowerCase()).filter((ref) => ref.length >= 3)])];
  // Short names match inside ordinary words, so those people are only found by mention.
  const names = [...new Set(targets.flatMap((t) => [t.name, guild.members.cache.get(t.id)?.user.username ?? ""]).map((n) => n.toLowerCase()).filter((n) => n.length >= 4))];
  const found = await gather(
    guild.id,
    {
      messages: plan.messages,
      targetIds: targets.map((t) => t.id),
      suspectIds: suspects.map((s) => s.id),
      since: plan.from,
      until: plan.to,
      keywords,
      inChannel,
      channelIds: inChannel ? [...guild.channels.cache.keys()].filter((id) => inChannel(id) && canRead(id)) : [],
      cases: plan.cases,
      eventGroups: plan.events,
      activity: plan.activity,
    },
    names,
    canRead,
  );

  const people = await namePeople(guild, [...targets, ...suspects], found);
  const reportNames: Names = {
    channel: (id) => channelName(id) ?? "deleted channel",
    role: (id) => guild.roles.cache.get(id)?.name ?? "deleted role",
  };

  let draft: ReportDraft;
  if ([found.messages, found.cases, found.events, found.days, found.channels].some((records) => records.length)) {
    onStep("writing");
    draft = await writeReport(generate, {
      question: input.question,
      targets: targets.map((t) => t.id),
      suspects: suspects.map((s) => s.id),
      hostile,
      from: plan.from,
      to: plan.to,
      timeZone,
      found,
      people: [...people].map(([id, name]) => ({ id, name })),
      names: reportNames,
    });
  } else {
    draft = {
      headline: "Nothing in the records matches this question.",
      summary: found.scanned
        ? `Searched ${found.scanned.toLocaleString("en-GB")} messages and the server's other records for this period without finding anything relevant.`
        : "There are no stored records to search for this. Dreamliner stores messages and server events while logging is on.",
      findings: [],
      gaps: [],
      nextSteps: [],
    };
  }
  return assemble(draft, found, people, {
    from: plan.from,
    to: plan.to,
    search: plan.messages,
    keywords: plan.messages === "keywords" ? keywords : [],
    unresolved,
    names: reportNames,
  });
}

/** Names for everyone in the records, limiting how many people who have left are looked up. */
async function namePeople(guild: Guild, asked: ReadonlyArray<{ id: string; name: string }>, found: Found): Promise<Map<string, string>> {
  const people = new Map(asked.map((p) => [p.id, p.name]));
  const authors = new Map(found.messages.map((m) => [m.authorId, m.authorName]));
  const ids = new Set([
    ...authors.keys(),
    ...found.cases.flatMap((c) => [c.userId, c.modId]),
    ...found.hits.map((hit) => hit.userId),
    ...found.totals.cases.map((total) => total.modId),
    ...found.events.flatMap((e) => [e.byId, e.targetId].filter((id): id is string => id != null)),
  ]);
  let lookups = 25;
  for (const id of ids) {
    if (people.has(id)) continue;
    const known = guild.members.cache.get(id)?.displayName ?? authors.get(id) ?? guild.client.users.cache.get(id)?.username;
    const name = known ?? (lookups-- > 0 ? (await guild.client.users.fetch(id).catch(() => null))?.username : null);
    people.set(id, name ?? `member ${id}`);
  }
  return people;
}

/** Stores only the records the report cites, not everything that was searched. */
function assemble(
  draft: ReportDraft,
  found: Found,
  people: Map<string, string>,
  extra: { from: number; to: number; search: MessageSearch; keywords: string[]; unresolved: string[]; names: Names },
): StoredReport {
  const citedMessages = new Set(draft.findings.flatMap((f) => f.messageIds));
  const citedCases = new Set(draft.findings.flatMap((f) => f.caseIds));
  const iso = (ms: number) => new Date(ms).toISOString();
  const nameOf = (id: string | null) => (id ? (people.get(id) ?? id) : null);
  const plain = (text: string) =>
    clip(
      text
        .replace(/<@!?(\d+)>/g, (_, id: string) => `@${people.get(id) ?? "someone"}`)
        .replace(/<@&(\d+)>/g, (_, id: string) => `@${extra.names.role(id)}`)
        .replace(/<#(\d+)>/g, (_, id: string) => `#${extra.names.channel(id)}`),
      500,
    );
  return {
    ...draft,
    findings: draft.findings.map(({ eventIds, days, channels, ...finding }) => ({
      ...finding,
      name: nameOf(finding.userId),
      events: found.events
        .filter((event) => eventIds.includes(event.id))
        .map((event) => ({
          id: event.id,
          label: LOG_EVENT_META[event.type].label,
          text: plain(event.text),
          // Joining or being banned isn't something "by" the member it happened to.
          by: event.actorKnown ? nameOf(event.byId) : null,
          about: event.actorKnown ? nameOf(event.targetId) : nameOf(event.byId),
          channelName: event.channelId ? extra.names.channel(event.channelId) : null,
          at: iso(event.at),
          times: event.times,
          firstAt: iso(event.firstAt),
        })),
      days: days.map(({ channelId, ...day }) => ({ ...day, channelName: channelId ? extra.names.channel(channelId) : null })),
      channels: channels.map(({ channelId, ...channel }) => ({ ...channel, name: extra.names.channel(channelId) })),
    })),
    messages: found.messages
      .filter((m) => citedMessages.has(m.messageId))
      .map((m) => ({
        messageId: m.messageId,
        channelId: m.channelId,
        channelName: extra.names.channel(m.channelId),
        authorId: m.authorId,
        authorName: people.get(m.authorId) ?? m.authorName,
        content: m.content,
        sentAt: iso(m.sentAt),
        before: m.before,
      })),
    cases: found.cases.filter((c) => citedCases.has(c.id)).map(({ modId, ...c }) => ({ ...c, userName: nameOf(c.userId)!, modName: nameOf(modId)!, createdAt: iso(c.createdAt) })),
    coverage: {
      from: iso(extra.from),
      to: iso(extra.to),
      messages: found.scanned,
      channels: found.channelsSearched,
      channelsSkipped: found.channelsSkipped,
      cases: found.totals.cases.reduce((sum, total) => sum + total.count, 0) || found.cases.length,
      automodHits: found.totals.automod.reduce((sum, rule) => sum + rule.count, 0),
      events: found.totals.events.reduce((sum, total) => sum + total.count, 0),
      activity: found.days.length > 0 || found.channels.length > 0,
      search: extra.search,
      keywords: extra.keywords,
      matched: found.matched,
      read: found.messages.length,
      sampled: found.sampled,
      truncated: found.truncated,
    },
    unresolved: extra.unresolved,
  };
}

// --- Stored runs -----------------------------------------------------------------------------------

export function startInvestigation(
  guild: Guild,
  input: InvestigationInput & { charged: boolean },
  generate?: Generate,
): { id: number; finished: Promise<void> } {
  const db = getDb();
  const row = db
    .insert(investigations)
    .values({
      guildId: guild.id,
      createdBy: input.askedBy,
      question: input.question,
      subjectId: input.subjectId,
      channelId: input.channelId ?? null,
      status: "running",
      step: "planning",
      charged: input.charged,
      createdAt: new Date(),
    })
    .returning()
    .get();
  active.set(row.id, guild.id);
  const set = (values: Partial<InvestigationRow>) => void db.update(investigations).set(values).where(eq(investigations.id, row.id)).run();
  const finished = investigate(guild, input, generate, (step) => set({ step }))
    .then((report) => set({ status: "done", step: null, reportJson: JSON.stringify(report), finishedAt: new Date() }))
    .catch(async (error: unknown) => {
      const known = error instanceof InvestigationError;
      if (!known) log.warn(`Investigation ${row.id} failed: ${error instanceof Error ? error.message : error}`);
      await fail(row, known ? error.message : "Autopilot couldn't finish this one. Try again.");
    })
    .finally(() => active.delete(row.id));
  return { id: row.id, finished };
}

async function fail(row: InvestigationRow, error: string): Promise<void> {
  const { changes } = getDb()
    .update(investigations)
    .set({ status: "failed", step: null, error, finishedAt: new Date() })
    .where(and(eq(investigations.id, row.id), eq(investigations.status, "running")))
    .run();
  // Nothing changed means it already failed elsewhere, and the use was given back then.
  if (changes && row.charged) await refundFreeAiUse(row.guildId);
}

/** The row as it really stands: one still "running" from before a restart has failed. */
async function settle(row: InvestigationRow): Promise<InvestigationRow> {
  if (row.status !== "running" || active.has(row.id)) return row;
  const error = "The bot restarted before this finished. Ask again.";
  await fail(row, error);
  return { ...row, status: "failed", step: null, error };
}

/** `viewerId` null lists everyone's. Otherwise only their own, since a report quotes channels its author can read. */
export async function listInvestigations(guildId: string, viewerId: string | null, limit: number, offset: number) {
  const where = and(eq(investigations.guildId, guildId), viewerId ? eq(investigations.createdBy, viewerId) : undefined);
  const db = getDb();
  const rows = db.select().from(investigations).where(where).orderBy(desc(investigations.createdAt), desc(investigations.id)).limit(limit).offset(offset).all();
  const total = db.select({ n: count() }).from(investigations).where(where).get()?.n ?? 0;
  return { rows: await Promise.all(rows.map(settle)), total };
}

export async function getInvestigation(guildId: string, id: number): Promise<InvestigationRow | null> {
  const row = getDb().select().from(investigations).where(and(eq(investigations.guildId, guildId), eq(investigations.id, id))).get();
  return row ? settle(row) : null;
}

export function deleteInvestigation(guildId: string, id: number): void {
  getDb().delete(investigations).where(and(eq(investigations.guildId, guildId), eq(investigations.id, id))).run();
}

export function sweepExpiredInvestigations(now = Date.now()): number {
  return getDb().delete(investigations).where(lt(investigations.createdAt, new Date(now - INVESTIGATION_KEEP_MS))).run().changes;
}

// --- A moderator's own data (export and erase) -----------------------------------------------------

const asked = (userId: string) => eq(investigations.createdBy, userId);

export const listUserInvestigations = (userId: string) =>
  getDb().select({ id: investigations.id, guildId: investigations.guildId, question: investigations.question, status: investigations.status, createdAt: investigations.createdAt }).from(investigations).where(asked(userId)).all();
export const countUserInvestigations = (userId: string) => getDb().select({ n: count() }).from(investigations).where(asked(userId)).get()?.n ?? 0;
export const deleteUserInvestigations = (userId: string) => getDb().delete(investigations).where(asked(userId)).run().changes;
