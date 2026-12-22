import { ChannelType, PermissionFlagsBits, type Guild } from "discord.js";
import { configManager } from "../config/manager.js";
import {
  QUARANTINE_DECISIONS,
  QUARANTINE_SOURCES,
  QUARANTINE_STATUSES,
  type QuarantineDecision,
  type QuarantineSource,
  type QuarantineStatus,
} from "../config/schemas/quarantine.js";
import { missingActorPermissions, missingPermissionMessage, resolveActor } from "../core/actorPermissions.js";
import { hasPermission } from "../core/permissionRoles.js";
import { activeQuarantineCount } from "../core/quarantineState.js";
import { durationMs, isQuarantineEnabled, loadQuarantineConfig, PLUGIN, SOURCE_LABELS, STATUS_LABELS } from "../plugins/quarantine/functions/config.js";
import { quarantineByHand } from "../plugins/quarantine/functions/manual.js";
import { recentMessages } from "../plugins/quarantine/functions/review.js";
import { pauseAutomatic, resumeAutomatic } from "../plugins/quarantine/functions/safety.js";
import {
  addNote,
  assignQuarantine,
  decideQuarantine,
  decisionProblem,
  extendQuarantine,
  messageMember,
  recreateChannel,
  releaseMany,
  type ActionResult,
} from "../plugins/quarantine/functions/service.js";
import { channelReady, currentRole, prepareGuild, QuarantineSetupError, undoSetup } from "../plugins/quarantine/functions/setup.js";
import {
  getActiveQuarantine,
  getQuarantine,
  getSetup,
  listActiveQuarantines,
  listEvents,
  listMessages,
  listQuarantines,
  listUserQuarantines,
  quarantineStats,
  type QuarantineEvent,
  type QuarantineQuery,
  type QuarantineRecord,
} from "../plugins/quarantine/functions/store.js";
import { resolvePerson, type WebPerson } from "./webReviews.js";

/** The dashboard's side of Quarantine: the list, one quarantine, its actions, and setup. Staff only. */

const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);

type Flag = "can_view" | "can_review" | "can_quarantine";

/** Server managers, or anyone granted the Quarantine permission for this. */
export async function staffCan(guild: Guild, userId: string, flag: Flag, canManage: boolean): Promise<boolean> {
  if (canManage) return true;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  // Whoever can act on quarantines can see them.
  const flags: Flag[] = flag === "can_view" ? ["can_view", "can_review", "can_quarantine"] : [flag];
  for (const item of flags) if (await hasPermission(guild.id, PLUGIN, item, member, guildConfig)) return true;
  return false;
}

export type WebQuarantineRow = {
  id: number;
  status: QuarantineStatus;
  statusLabel: string;
  source: QuarantineSource;
  sourceLabel: string;
  reason: string;
  caseId: number | null;
  user: WebPerson;
  /** The profile picture was what got caught, so it isn't shown. */
  hideAvatar: boolean;
  assignee: WebPerson | null;
  reviewer: WebPerson | null;
  leftAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  decidedAt: string | null;
};

type People = (id: string | null) => Promise<WebPerson | null>;

function peopleFor(guild: Guild): People {
  const known = new Map<string, Promise<WebPerson>>();
  return async (id) => {
    if (!id) return null;
    if (!known.has(id)) known.set(id, resolvePerson(guild, id));
    return known.get(id)!;
  };
}

async function toRow(record: QuarantineRecord, people: People): Promise<WebQuarantineRow> {
  const hideAvatar = record.source === "avatar";
  const user = (await people(record.userId))!;
  return {
    id: record.id,
    status: record.status,
    statusLabel: STATUS_LABELS[record.status],
    source: record.source,
    sourceLabel: SOURCE_LABELS[record.source] ?? record.source,
    reason: record.reason,
    caseId: record.caseId,
    user: hideAvatar ? { ...user, avatar: null } : user,
    hideAvatar,
    assignee: await people(record.assigneeId),
    reviewer: await people(record.reviewerId),
    leftAt: iso(record.leftAt),
    expiresAt: iso(record.expiresAt),
    createdAt: record.createdAt.toISOString(),
    decidedAt: iso(record.decidedAt),
  };
}

export function parseQuarantineQuery(url: URL): QuarantineQuery {
  const status = url.searchParams.get("status") ?? "";
  const source = url.searchParams.get("source") ?? "";
  return {
    status: status === "closed" || (QUARANTINE_STATUSES as readonly string[]).includes(status) ? (status as QuarantineQuery["status"]) : null,
    source: (QUARANTINE_SOURCES as readonly string[]).includes(source) ? source : null,
    q: url.searchParams.get("q")?.trim().slice(0, 100) ?? "",
    limit: Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40)),
    offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
  };
}

export async function listWebQuarantines(guild: Guild, query: QuarantineQuery) {
  const { rows, total, counts } = listQuarantines(guild.id, query);
  const people = peopleFor(guild);
  const quarantines: WebQuarantineRow[] = [];
  for (const row of rows) quarantines.push(await toRow(row, people));
  return { quarantines, total, counts, offset: query.offset };
}

export function webQuarantineStats(guild: Guild, days: number) {
  const stats = quarantineStats(guild.id, Math.min(365, Math.max(1, days)));
  return {
    ...stats,
    active: activeQuarantineCount(guild.id),
    bySource: Object.entries(stats.bySource)
      .map(([source, count]) => ({ source, label: SOURCE_LABELS[source as QuarantineSource] ?? source, count }))
      .sort((a, b) => b.count - a.count),
  };
}

const roleInfo = (guild: Guild, id: string) => {
  const role = guild.roles.cache.get(id);
  return { id, name: role?.name ?? null, color: role?.hexColor ?? null };
};
const channelName = (guild: Guild, id: string | null) => (id ? (guild.channels.cache.get(id)?.name ?? null) : null);

export async function getWebQuarantine(guild: Guild, id: number, viewerId: string) {
  const record = getQuarantine(guild.id, id);
  // Nobody reads the staff notes about their own quarantine.
  if (!record || record.userId === viewerId) return null;
  const config = loadQuarantineConfig(await configManager.getEffectiveConfig(guild.id));
  const people = peopleFor(guild);
  const [row, startedBy, actor, member] = await Promise.all([
    toRow(record, people),
    people(record.actorId),
    resolveActor(guild, viewerId),
    guild.members.fetch(record.userId).catch(() => null),
  ]);
  const user = member?.user ?? (await guild.client.users.fetch(record.userId).catch(() => null));
  const events: { id: number; kind: QuarantineEvent["kind"]; actor: WebPerson | null; body: string | null; createdAt: string }[] = [];
  for (const event of listEvents(id)) {
    events.push({ id: event.id, kind: event.kind, actor: await people(event.actorId), body: event.body, createdAt: event.createdAt.toISOString() });
  }
  const history: WebQuarantineRow[] = [];
  for (const other of listUserQuarantines(guild.id, record.userId, 11)) if (other.id !== id) history.push(await toRow(other, people));
  const active = record.status === "active";
  return {
    ...row,
    detail: record.detail,
    quote: record.quote ? { content: record.quote.content, channelId: record.quote.channelId, channelName: channelName(guild, record.quote.channelId) } : null,
    startedBy,
    decisionReason: record.decisionReason,
    inServer: Boolean(member),
    accountCreatedAt: iso(user?.createdAt),
    joinedAt: iso(member?.joinedAt),
    roles: record.roleIds.map((roleId) => roleInfo(guild, roleId)),
    channel: record.channelId ? { id: record.channelId, name: channelName(guild, record.channelId), url: `https://discord.com/channels/${guild.id}/${record.channelId}` } : null,
    reviewUrl: record.reviewMessageId ? `https://discord.com/channels/${guild.id}/${record.reviewChannelId}/${record.reviewMessageId}` : null,
    deadlineAction: config.deadline.action,
    requireReason: config.review.require_reason,
    /** What this viewer can decide, each with why not when they can't. */
    decisions: active
      ? QUARANTINE_DECISIONS.filter((decision) => config.review.decisions.includes(decision)).map((decision) => ({
          id: decision,
          problem: decisionProblem(guild, config, record, actor, decision) ?? (!member && (decision === "kick" || decision === "timeout") ? "They're not in the server." : null),
        }))
      : [],
    recentMessages: active
      ? recentMessages(guild.id, record.userId, 10)
          .filter((message) => message.content.trim())
          .map((message) => ({ channelName: channelName(guild, message.channelId), content: message.content.slice(0, 500), sentAt: message.sentAt.toISOString() }))
      : [],
    messages: listMessages(id).map((message) => ({
      id: message.messageId,
      authorId: message.authorId,
      authorName: message.authorName,
      fromMember: message.fromMember,
      content: message.content,
      attachments: message.attachments,
      createdAt: message.createdAt.toISOString(),
    })),
    events,
    history,
  };
}

export const QUARANTINE_WEB_ACTIONS = ["decision", "note", "message", "assign", "extend", "channel"] as const;
export type QuarantineWebAction = (typeof QUARANTINE_WEB_ACTIONS)[number];

export async function staffQuarantineAction(guild: Guild, id: number, actorId: string, action: QuarantineWebAction, body: Record<string, unknown>): Promise<ActionResult> {
  const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
  switch (action) {
    case "note":
      return addNote(guild, id, actorId, text(body.text, 1000));
    case "message":
      return messageMember(guild, id, actorId, text(body.text, 1500));
    case "assign":
      return assignQuarantine(guild, id, actorId);
    case "extend":
      return extendQuarantine(guild, id, actorId, durationMs(text(body.duration, 8)));
    case "channel":
      return recreateChannel(guild, id, actorId);
    case "decision": {
      const decision = body.decision as QuarantineDecision;
      if (!QUARANTINE_DECISIONS.includes(decision)) return { ok: false, error: "Pick a decision." };
      const timeoutMs = decision === "timeout" ? durationMs(text(body.duration, 8)) : 0;
      if (decision === "timeout" && !timeoutMs) return { ok: false, error: "Write the timeout as a number and a unit, like 30m, 12h or 3d." };
      const days = Number(body.deleteMessageDays);
      return decideQuarantine(guild, id, {
        decision,
        reviewerId: actorId,
        reason: text(body.reason, 400) || null,
        timeoutMs,
        deleteMessageDays: Number.isInteger(days) && days >= 0 ? days : undefined,
      });
    }
  }
}

export async function startWebQuarantine(guild: Guild, actorId: string, body: Record<string, unknown>): Promise<{ ok: true; id: number; already: boolean; notes: string[] } | { ok: false; error: string }> {
  const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!/^\d{15,20}$/.test(targetId)) return { ok: false, error: "Pick a member." };
  if (!reason) return { ok: false, error: "Write a reason. The member can see it." };
  const actor = await guild.members.fetch(actorId).catch(() => null);
  if (!actor) return { ok: false, error: "You need to be in this server to do that." };
  const user = await guild.client.users.fetch(targetId).catch(() => null);
  if (!user) return { ok: false, error: "I couldn't find that account." };
  const result = await quarantineByHand(guild, actor, user, reason);
  return result.ok ? { ok: true, id: result.record.id, already: result.already, notes: result.notes } : { ok: false, error: result.error };
}

/** Gets everything ready ahead of the first quarantine, or takes Dreamliner's role and category away again. */
export async function runQuarantineSetup(guild: Guild, actorId: string, action: "prepare" | "undo"): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const actor = await resolveActor(guild, actorId);
  if (!actor) return { ok: false, error: "You need to be in this server to do that." };
  const missing = missingActorPermissions(actor, ["ManageRoles", "ManageChannels"]);
  if (missing.length) return { ok: false, error: missingPermissionMessage(missing, "set up quarantine channels") };
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const config = loadQuarantineConfig(guildConfig);
  if (action === "undo") {
    if (activeQuarantineCount(guild.id) > 0) return { ok: false, error: "Someone is in quarantine right now. Decide those first." };
    try {
      await undoSetup(guild);
    } catch {
      return { ok: false, error: "Discord wouldn't let me delete the role. Check my role is above it." };
    }
    return { ok: true, message: "Removed the role and category Dreamliner made." };
  }
  if (!isQuarantineEnabled(guildConfig)) return { ok: false, error: "Turn Quarantine on and save first." };
  try {
    const result = await prepareGuild(guild, config);
    if (result.failed.length) {
      return { ok: true, message: `Ready, but I couldn't hide ${result.failed.slice(0, 5).map((name) => `#${name}`).join(", ")}${result.failed.length > 5 ? ` and ${result.failed.length - 5} more` : ""}.` };
    }
    return { ok: true, message: "Everything's ready." };
  } catch (error) {
    if (error instanceof QuarantineSetupError) return { ok: false, error: error.message };
    return { ok: false, error: "Discord refused. Check I have Manage Roles and Manage Channels." };
  }
}

/** The safety page's buttons: stop or restart automatic quarantines, and let several people out at once. Managers only. */
export async function runQuarantineSafety(guild: Guild, actorId: string, body: Record<string, unknown>): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  if (getActiveQuarantine(guild.id, actorId)) return { ok: false, error: "You're in quarantine, so you can't change this." };
  if (body.action === "pause") {
    pauseAutomatic(guild.id, actorId);
    return { ok: true, message: "Automatic quarantines are paused." };
  }
  if (body.action === "resume") {
    resumeAutomatic(guild.id);
    return { ok: true, message: "Automatic quarantines are back on." };
  }
  if (body.action === "release") {
    const which = body.which;
    if (which !== "all" && which !== "automatic" && !QUARANTINE_SOURCES.includes(which as QuarantineSource)) return { ok: false, error: "Pick who to release." };
    const result = await releaseMany(guild, actorId, which as "all" | "automatic" | QuarantineSource);
    return result.ok ? { ok: true, message: `Releasing ${result.count} ${result.count === 1 ? "person" : "people"}. This carries on in the background.` } : result;
  }
  return { ok: false, error: "Unknown action." };
}

/** What could stop a quarantine working. */
export async function quarantineDiagnostics(guild: Guild) {
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const config = loadQuarantineConfig(guildConfig);
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const has = (flag: bigint) => Boolean(me?.permissions.has(flag));
  const P = PermissionFlagsBits;
  const role = currentRole(guild, config);
  const roleProblem = config.roles.role_id && !role ? "The role you picked no longer exists." : role && !role.editable ? `@${role.name} is above my role, so I can't give it.` : null;
  const channelId = config.review.channel_id?.trim();
  const review = channelId ? await guild.channels.fetch(channelId).catch(() => null) : null;
  const canPost = Boolean(review && me && review.permissionsFor(me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]));
  const everyoneSees = Boolean(review?.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel));
  const channels = guild.channels.cache.filter((channel) => !channel.isThread());
  const hidden = role ? channels.filter((channel) => !channel.isThread() && channelReady(channel, role.id, config)).size : 0;
  const outranked = me ? guild.roles.cache.filter((r) => r.position > me.roles.highest.position && !r.managed && r.members.size > 0).size : 0;
  const decisions = config.review.decisions;
  const missing = [
    ...(decisions.includes("timeout") && !has(P.ModerateMembers) ? ["Timeout Members"] : []),
    ...(decisions.includes("kick") && !has(P.KickMembers) ? ["Kick Members"] : []),
    ...((decisions.includes("ban") || decisions.includes("softban")) && !has(P.BanMembers) ? ["Ban Members"] : []),
  ];
  const checks = [
    {
      id: "roles",
      ok: has(P.ManageRoles) && !roleProblem,
      label: "Take and return roles",
      detail: !has(P.ManageRoles) ? "I need Manage Roles." : (roleProblem ?? (role ? `Using @${role.name}.` : "I'll make a Quarantined role the first time it's needed.")),
    },
    {
      id: "channels",
      ok: has(P.ManageChannels),
      label: "Hide channels",
      detail: !has(P.ManageChannels) ? "I need Manage Channels to hide channels and make private ones." : role ? `${hidden} of ${channels.size} channels are ready. The rest are done when someone is quarantined.` : "Channels are hidden the first time someone is quarantined.",
    },
    {
      id: "review_channel",
      ok: canPost && !everyoneSees,
      label: "Review channel",
      detail: !channelId
        ? "Pick a channel so staff see new quarantines in Discord."
        : !review
          ? "I can't find that channel any more."
          : !canPost
            ? "I can't post there: give me View Channel, Send Messages and Embed Links."
            : everyoneSees
              ? `Everyone can see #${review.name}. Pick a staff-only channel.`
              : `Reviews go to #${review.name}.`,
    },
    {
      id: "decisions",
      ok: missing.length === 0,
      label: "Carry out decisions",
      detail: missing.length ? `I'm missing ${missing.join(", ")}.` : "I have the permissions for every decision you allow.",
    },
    {
      id: "position",
      ok: outranked === 0,
      label: "Role position",
      detail: outranked ? `${outranked} role${outranked === 1 ? " is" : "s are"} above mine. I can't quarantine anyone with ${outranked === 1 ? "it" : "them"}.` : "My role is above every other role in use.",
    },
  ];
  const setup = getSetup(guild.id);
  if (setup.pausedAt || config.safety.trial) {
    checks.unshift({
      id: "safety",
      ok: false,
      label: setup.pausedAt ? "Automatic quarantines are paused" : "Trial mode is on",
      detail: setup.pausedAt ? "Staff can still quarantine by hand. Turn it back on from the Safety page." : "Automatic quarantines are only written down, and nobody is touched.",
    });
  }
  const waiting = listActiveQuarantines(guild.id);
  const category = setup.categoryId ? guild.channels.cache.get(setup.categoryId) : null;
  return {
    checks,
    setup: {
      role: role ? { id: role.id, name: role.name, own: role.id === setup.roleId } : null,
      category: category?.type === ChannelType.GuildCategory ? { id: category.id, name: category.name } : null,
      hidden,
      channels: channels.size,
      active: waiting.length,
    },
    safety: {
      paused: setup.pausedAt ? { at: iso(setup.pausedAt), by: setup.pausedBy ? await resolvePerson(guild, setup.pausedBy) : null, reason: setup.pausedReason } : null,
      waiting: waiting.reduce<Record<string, number>>((counts, record) => {
        const key = record.actorId ? "manual" : record.source;
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {}),
    },
  };
}
