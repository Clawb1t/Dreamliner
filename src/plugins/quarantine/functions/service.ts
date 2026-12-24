import { PermissionFlagsBits, type Guild, type GuildMember, type TextChannel, type User } from "discord.js";
import { and, desc, eq } from "drizzle-orm";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { InfractionConfig } from "../../../config/schemas/infraction.js";
import {
  QUARANTINE_EMOJIS as E,
  type QuarantineConfig,
  type QuarantineDecision,
  type QuarantineSource,
  type QuarantineStatus,
} from "../../../config/schemas/quarantine.js";
import { actorHas, actorRoleProblem, resolveActor, type ActorInfo } from "../../../core/actorPermissions.js";
import { baseEmbed, setEmbedAuthor } from "../../../core/embeds.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import { buildQuarantineLog } from "../../../core/logging/format.js";
import { flushLogMessageStore } from "../../../core/logging/messageStore.js";
import { sendModerationLog } from "../../../core/logging/send.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { activeQuarantineCount } from "../../../core/quarantineState.js";
import { containerReply } from "../../../core/responses.js";
import { isStaffRole } from "../../../core/roles.js";
import { renderTemplate } from "../../../core/templates.js";
import { getDb } from "../../../db/client.js";
import { logMessages } from "../../../db/schema.js";
import { dmAutomatedCase } from "../../infraction/functions/automatedNotify.js";
import { applyTimeout, clampTimeoutMs, createInfraction, deleteInfraction, postCaseLog, setInfractionActive } from "../../infraction/functions/infractions.js";
import { archivePrivateChannel, createPrivateChannel, fetchPrivateChannel, memberVars, postMemberMessage } from "./channel.js";
import { durationMs, isQuarantineEnabled, loadQuarantineConfig, SOURCE_LABELS, STATUS_LABELS } from "./config.js";
import { closeLeaks, giveRolesBack, isolationProblem, isStaffMember, reopenChannels, rolesToTake, takeRoles } from "./isolate.js";
import { postInThread, postReview, refreshReview } from "./review.js";
import { announcePause, announceReleased, postTrial, safetyBlock } from "./safety.js";
import { currentRole, ensureRole, hideChannels, QuarantineSetupError } from "./setup.js";
import {
  addEvent,
  closeQuarantine,
  createQuarantine,
  discardQuarantine,
  getActiveQuarantine,
  getQuarantine,
  listActiveQuarantines,
  reopenQuarantine,
  updateQuarantine,
  type QuarantineQuote,
  type QuarantineRecord,
} from "./store.js";

const log = getLogger("quarantine");

// ── Starting one ────────────────────────────────────────────────────────────

export type StartInput = {
  guild: Guild;
  user: User;
  member?: GuildMember | null;
  source: QuarantineSource;
  /** Short and fit to show the member, e.g. "Nudity in a picture". */
  reason: string;
  /** Staff-only extra, e.g. the rule and points. */
  detail?: string | null;
  quote?: QuarantineQuote | null;
  /** The staff member doing it by hand. Null when automatic. */
  actorId?: string | null;
  metadata?: Record<string, unknown>;
  /** Set by /multi quarantine, so its cases are grouped. */
  batchId?: string | null;
};

export type StartResult =
  | { ok: true; record: QuarantineRecord; already: boolean; notes: string[] }
  | { ok: false; code: "off" | "exempt" | "trial" | "paused" | "failed"; error: string };

const running = new Map<string, Promise<unknown>>();
/** One thing at a time per member, so a burst of hits makes one quarantine. */
export async function perMember<T>(guildId: string, userId: string, task: () => Promise<T>): Promise<T> {
  const key = `${guildId}:${userId}`;
  const run = (running.get(key) ?? Promise.resolve()).catch(() => null).then(task);
  running.set(key, run);
  try {
    return await run;
  } finally {
    if (running.get(key) === run) running.delete(key);
  }
}

const infractionSettings = (guildConfig: GuildConfig) => getPluginSettings(guildConfig, "infractions") as InfractionConfig;

/**
 * Quarantines a member: takes their roles, hides every channel, opens a private one for them, posts
 * the review and records a case. Safe to call twice: a member already in quarantine just gets the
 * new reason added to their timeline.
 */
export function startQuarantine(input: StartInput): Promise<StartResult> {
  return perMember(input.guild.id, input.user.id, () => start(input));
}

async function start(input: StartInput): Promise<StartResult> {
  const { guild, user, source } = input;
  const actorId = input.actorId ?? null;
  const reason = input.reason.trim().slice(0, 400) || "No reason given";
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  if (!isQuarantineEnabled(guildConfig)) return { ok: false, code: "off", error: "Quarantine is turned off for this server." };
  const config = loadQuarantineConfig(guildConfig);

  const existing = getActiveQuarantine(guild.id, user.id);
  if (existing) {
    addEvent(existing.id, "repeat", actorId, `${SOURCE_LABELS[source]}: ${reason}`);
    await refreshReview(guild, config, existing, `${E.warning} Caught again by ${SOURCE_LABELS[source]}: ${reason}`);
    return { ok: true, record: existing, already: true, notes: [] };
  }

  const member = input.member ?? (await guild.members.fetch(user.id).catch(() => null));
  if (!member) return { ok: false, code: "failed", error: "They're not in the server any more." };
  if (!actorId) {
    // Incident Response watches for hacked staff accounts, so being staff doesn't protect from it.
    if (config.exempt_staff && source !== "incident_response" && isStaffMember(member)) return { ok: false, code: "exempt", error: "They're staff." };
    if (config.exempt_roles.some((id) => member.roles.cache.has(id))) return { ok: false, code: "exempt", error: "They have a role that's never quarantined." };
  }
  const problem = isolationProblem(member, config);
  if (problem) return { ok: false, code: "failed", error: problem };
  if (!actorId && config.safety.trial) {
    await postTrial(guild, config, { userId: user.id, source, reason, detail: input.detail });
    return { ok: false, code: "trial", error: "Trial mode is on." };
  }

  const notes: string[] = [];
  const deadline = durationMs(config.deadline.after);
  let record: QuarantineRecord;
  try {
    const role = await ensureRole(guild, config);
    // Checked and saved in one go, so a burst can't get past the limit.
    const block = safetyBlock(guild, config, actorId);
    if (block) {
      if (block.tripped) await announcePause(guild, config, block.tripped);
      return { ok: false, code: block.code, error: block.error };
    }
    // Saved before anything changes, so a crash half way never loses their roles.
    record = createQuarantine({
      guildId: guild.id,
      userId: user.id,
      username: user.username,
      source,
      reason,
      detail: input.detail?.slice(0, 1000) || null,
      quote: input.quote ? { ...input.quote, content: input.quote.content.slice(0, 1500) } : null,
      actorId,
      roleIds: rolesToTake(member, config, role.id).map((r) => r.id),
      expiresAt: deadline ? new Date(Date.now() + deadline) : null,
    });
    try {
      await takeRoles(member, config, role, `Quarantine #${record.id}: ${reason}`.slice(0, 480));
    } catch (error) {
      discardQuarantine(record);
      throw error;
    }
    const hidden = await hideChannels(guild, role.id, config);
    if (hidden.failed.length) notes.push(`I couldn't hide ${listNames(hidden.failed)}. Check I have Manage Channels and Manage Permissions there.`);
  } catch (error) {
    const message = error instanceof QuarantineSetupError ? error.message : "Discord wouldn't let me change their roles. Check I have Manage Roles and my role is above theirs.";
    if (!(error instanceof QuarantineSetupError)) log.warn(`Quarantine failed in ${guild.id}: ${error instanceof Error ? error.message : error}`);
    return { ok: false, code: "failed", error: message };
  }
  addEvent(record.id, "started", actorId, reason);

  // The case captures the member's recent messages as evidence, before any are cleaned up below.
  const infraction = await createInfraction({
    guildId: guild.id,
    userId: user.id,
    modId: actorId ?? guild.client.user.id,
    type: "quarantine",
    reason,
    active: true,
    metadata: { ...input.metadata, source: actorId ? "quarantine" : source, quarantineId: record.id },
    batchId: input.batchId ?? null,
  });
  record = updateQuarantine(record.id, { caseId: infraction.id }) ?? record;

  let channel: TextChannel | null = null;
  if (config.channel.enabled) {
    if (activeQuarantineCount(guild.id) > config.channel.max_open) notes.push(`More than ${config.channel.max_open} people are in quarantine, so they didn't get their own channel.`);
    else {
      channel = await createPrivateChannel(member, config, record);
      if (channel) record = updateQuarantine(record.id, { channelId: channel.id }) ?? record;
      else notes.push("I couldn't make their private channel. Check I have Manage Channels.");
    }
  }
  const fresh = await guild.members.fetch({ user: user.id, force: true }).catch(() => member);
  const leaks = await closeLeaks(fresh, config, record.channelId, record.hiddenChannelIds);
  if (leaks.hidden.length) record = updateQuarantine(record.id, { hiddenChannelIds: leaks.hidden }) ?? record;
  if (leaks.failed.length) notes.push(`They can still see ${listNames(leaks.failed)}: I'm missing Manage Permissions there.`);

  if (channel) await postMemberMessage(channel, fresh, config, record);
  if (!actorId && config.cleanup_minutes > 0) await deleteRecentMessages(guild, user.id, config.cleanup_minutes);
  const posted = await postReview(guild, config, record, user);
  if (!posted) notes.push(config.review.channel_id ? "I couldn't post in the review channel. It's still on the dashboard." : "No review channel is set, so it's only on the dashboard.");
  record = getQuarantine(guild.id, record.id) ?? record;
  for (const note of notes) addEvent(record.id, "problem", null, note);
  if (notes.length) await postInThread(guild, record, notes.map((note) => `${E.warning} ${note}`).join("\n"));

  if (config.dm.on_quarantine) {
    const where = channel ? `Head to <#${channel.id}> to talk to staff.` : "";
    await dmMember(guild, user, "Your account is under review", E.quarantine, config.dm.quarantine_message, { ...memberVars(record, config), channel: where });
  }
  const actor = actorId ? await guild.client.users.fetch(actorId).catch(() => null) : guild.client.user;
  const shown: User = source === "avatar" ? Object.create(user, { displayAvatarURL: { value: () => user.defaultAvatarURL } }) : user;
  await postCaseLog(guild.client, guildConfig, infractionSettings(guildConfig), infraction, shown, actor).catch(() => null);
  return { ok: true, record, already: false, notes };
}

function listNames(names: string[]): string {
  const shown = names.slice(0, 5).map((name) => `#${name}`).join(", ");
  return names.length > 5 ? `${shown} and ${names.length - 5} more channels` : shown;
}

const FALLBACK_TIMEOUT_MS = 60 * 60_000;

/**
 * For automated systems: quarantines someone, or falls back to what the server chose for when that
 * isn't possible. Returns the usual short label for logs ("quarantine #12"), and whether a case was
 * made for it.
 */
export async function autoQuarantine(input: Omit<StartInput, "actorId">): Promise<{ label: string; caseType: string | null }> {
  const { guild, user } = input;
  const result = await startQuarantine(input).catch((error: unknown): StartResult => {
    log.error(`Quarantine failed in ${guild.id}:`, error);
    return { ok: false, code: "failed", error: "Something went wrong." };
  });
  if (result.ok) return { label: `quarantine #${result.record.id}`, caseType: result.already ? null : "quarantine" };
  const why = result.error.replace(/\.$/, "");
  if (result.code === "trial") return { label: "trial: would have been quarantined", caseType: null };
  if (result.code === "exempt") return { label: `no quarantine (${why})`, caseType: null };

  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const member = input.member ?? (await guild.members.fetch(user.id).catch(() => null));
  if (loadQuarantineConfig(guildConfig).fallback === "none" || !member?.moderatable) return { label: `couldn't quarantine (${why})`, caseType: null };
  const timedOut = await applyTimeout(member, FALLBACK_TIMEOUT_MS, `Couldn't quarantine: ${input.reason}`.slice(0, 400)).then(
    () => true,
    () => false,
  );
  if (!timedOut) return { label: `couldn't quarantine (${why})`, caseType: null };
  const infraction = await createInfraction({
    guildId: guild.id,
    userId: user.id,
    modId: guild.client.user.id,
    type: "tempmute",
    reason: `${input.reason} (timed out because quarantine wasn't possible: ${why})`,
    active: true,
    expiresAt: new Date(Date.now() + FALLBACK_TIMEOUT_MS),
    metadata: { ...input.metadata, source: input.source, quarantineFallback: true },
  });
  await postCaseLog(guild.client, guildConfig, infractionSettings(guildConfig), infraction, user, guild.client.user, { durationLabel: "60m" }).catch(() => null);
  return { label: `timeout #${infraction.id}, couldn't quarantine (${why})`, caseType: "tempmute" };
}

/** Deletes what a member sent in the last `minutes`, from the stored message log. */
async function deleteRecentMessages(guild: Guild, userId: string, minutes: number): Promise<void> {
  flushLogMessageStore();
  const oldest = (BigInt(Date.now() - minutes * 60_000 - 1_420_070_400_000) << 22n).toString();
  const rows = getDb()
    .select({ channelId: logMessages.channelId, messageId: logMessages.messageId })
    .from(logMessages)
    .where(and(eq(logMessages.guildId, guild.id), eq(logMessages.authorId, userId)))
    .orderBy(desc(logMessages.updatedAt))
    .limit(500)
    .all();
  const byChannel = new Map<string, string[]>();
  for (const row of rows) {
    if (BigInt(row.messageId) < BigInt(oldest)) continue;
    byChannel.set(row.channelId, [...(byChannel.get(row.channelId) ?? []), row.messageId]);
  }
  for (const [channelId, ids] of byChannel) {
    const channel = await fetchGuildTextChannel(guild.client, guild.id, channelId);
    if (!channel || channel.isDMBased() || !("bulkDelete" in channel)) continue;
    for (let i = 0; i < ids.length; i += 100) await channel.bulkDelete(ids.slice(i, i + 100), true).catch(() => null);
  }
}

// ── Telling the member ──────────────────────────────────────────────────────

async function dmMember(guild: Guild, user: User, title: string, emoji: string, template: string, vars: Record<string, string>): Promise<boolean> {
  const text = renderTemplate(template, { user, guild, extra: vars }).trim();
  if (!text) return false;
  const container = setEmbedAuthor(baseEmbed(), title, guild.client, { emoji, thumbnailURL: guild.iconURL({ size: 128 }) })
    .setDescription(text.slice(0, 3000))
    .setFooter({ text: guild.name });
  return Boolean(await user.send(containerReply(container)).catch(() => null));
}

// ── Deciding ────────────────────────────────────────────────────────────────

export type ActionResult = { ok: true; record: QuarantineRecord; notes: string[] } | { ok: false; error: string };

const DECISION_STATUS: Record<QuarantineDecision, Exclude<QuarantineStatus, "active">> = {
  release: "released",
  timeout: "timed_out",
  kick: "kicked",
  softban: "softbanned",
  ban: "banned",
};

const DECISION_NEEDS: Partial<Record<QuarantineDecision, { flag: bigint; label: string }>> = {
  timeout: { flag: PermissionFlagsBits.ModerateMembers, label: "Timeout Members" },
  kick: { flag: PermissionFlagsBits.KickMembers, label: "Kick Members" },
  softban: { flag: PermissionFlagsBits.BanMembers, label: "Ban Members" },
  ban: { flag: PermissionFlagsBits.BanMembers, label: "Ban Members" },
};

/**
 * Why this reviewer can't make this decision, or null when they can. The Quarantine permission only
 * says someone may review: whatever Dreamliner then does for them, they must be able to do
 * themselves. That includes handing back staff roles, or anyone who can review could restore a
 * hacked admin.
 */
export function decisionProblem(guild: Guild, config: QuarantineConfig, record: QuarantineRecord, actor: ActorInfo | null, decision: QuarantineDecision): string | null {
  if (!actor) return "You need to be in this server to decide.";
  if (actor.userId === record.userId) return "You can't decide your own quarantine.";
  if (!config.review.decisions.includes(decision)) return "This server has turned that decision off.";
  const needs = DECISION_NEEDS[decision];
  if (needs && !actorHas(actor, needs.flag)) return `You need ${needs.label} yourself to do that.`;
  if (decision === "release" || decision === "timeout") {
    if (!config.roles.restore) return null;
    const staffRole = record.roleIds
      .map((id) => guild.roles.cache.get(id))
      .find((role) => role && isStaffRole(role) && actorRoleProblem(actor, { id: role.id, name: role.name, position: role.position, managed: role.managed, permissions: role.permissions.bitfield }, guild.id));
    return staffRole ? `Releasing them gives back @${staffRole.name}, which you couldn't give yourself. Ask someone higher up to release them.` : null;
  }
  const member = guild.members.cache.get(record.userId);
  // Their real roles are off right now, so rank is judged by the ones that were taken.
  const highest = Math.max(member?.roles.highest.position ?? 0, ...record.roleIds.map((id) => guild.roles.cache.get(id)?.position ?? 0));
  if (!actor.owner && !actor.superuser && highest >= actor.highestPosition) return "Their highest role was at or above yours.";
  return null;
}

export type DecideInput = {
  decision: QuarantineDecision;
  /** Null when the deadline or the bot decided. */
  reviewerId: string | null;
  reason: string | null;
  timeoutMs?: number;
  deleteMessageDays?: number;
};

export async function decideQuarantine(guild: Guild, id: number, input: DecideInput): Promise<ActionResult> {
  const current = getQuarantine(guild.id, id);
  if (!current) return { ok: false, error: "That quarantine doesn't exist." };
  return perMember(guild.id, current.userId, () => decide(guild, id, input));
}

async function decide(guild: Guild, id: number, input: DecideInput): Promise<ActionResult> {
  const { decision, reviewerId } = input;
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const config = loadQuarantineConfig(guildConfig);
  const before = getQuarantine(guild.id, id);
  if (!before || before.status !== "active") return { ok: false, error: "That one has already been decided." };
  const reason = input.reason?.trim().slice(0, 400) || null;
  const removes = decision === "kick" || decision === "softban" || decision === "ban";
  if (reviewerId) {
    const problem = decisionProblem(guild, config, before, await resolveActor(guild, reviewerId), decision);
    if (problem) return { ok: false, error: problem };
    if (removes && config.review.require_reason && !reason) return { ok: false, error: "This server needs a reason for that." };
  }
  const member = await guild.members.fetch({ user: before.userId, force: true }).catch(() => null);
  if (!member && (decision === "kick" || decision === "timeout")) return { ok: false, error: "They're not in the server any more. You can release them or ban them." };

  // Claimed first: from here on nobody else can decide it, and role changes aren't undone by the guard.
  let record = closeQuarantine(guild.id, id, DECISION_STATUS[decision], { reviewerId, reason });
  if (!record) return { ok: false, error: "That one has already been decided." };
  const notes: string[] = [];
  const failed = removes ? await removeMember(guild, guildConfig, record, member, input, reason) : await letBackIn(guild, guildConfig, config, record, member, input, reason, notes);
  if (failed) {
    reopenQuarantine(id);
    return { ok: false, error: failed };
  }
  if (record.caseId) await setInfractionActive(guild.id, record.caseId, false).catch(() => null);
  addEvent(id, DECISION_STATUS[decision] as "released", reviewerId, [reason, ...notes].filter(Boolean).join("\n") || null);
  record = await finish(guild, guildConfig, config, record);
  return { ok: true, record, notes };
}

const releasing = new Set<string>();

/**
 * Lets several people out at once, for when something misfired. Each one goes through the same
 * checks as a normal release, so nobody gets staff roles back from someone who couldn't give them.
 * Runs on after returning, one at a time, and posts the result in the review channel.
 */
export async function releaseMany(guild: Guild, actorId: string, which: "all" | "automatic" | QuarantineSource): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  if (releasing.has(guild.id)) return { ok: false, error: "People are already being released. Give it a moment." };
  const records = listActiveQuarantines(guild.id).filter(
    (record) => record.userId !== actorId && (which === "all" || (which === "automatic" ? !record.actorId : record.source === which)),
  );
  if (!records.length) return { ok: false, error: "Nobody matches that right now." };
  releasing.add(guild.id);
  void (async () => {
    let failed = 0;
    for (const record of records) {
      const result = await decideQuarantine(guild, record.id, { decision: "release", reviewerId: actorId, reason: "Released together by staff" }).catch(() => null);
      if (!result?.ok) failed++;
    }
    const config = loadQuarantineConfig(await configManager.getEffectiveConfig(guild.id));
    await announceReleased(guild, config, actorId, records.length - failed, failed);
  })()
    .catch((error: unknown) => log.error(`Releasing several failed in ${guild.id}:`, error))
    .finally(() => releasing.delete(guild.id));
  return { ok: true, count: records.length };
}

/** Kick, softban or ban. Returns why it failed, or null. */
async function removeMember(guild: Guild, guildConfig: GuildConfig, record: QuarantineRecord, member: GuildMember | null, input: DecideInput, reason: string | null): Promise<string | null> {
  const type = input.decision as "kick" | "softban" | "ban";
  const needs = type === "kick" ? PermissionFlagsBits.KickMembers : PermissionFlagsBits.BanMembers;
  if (!guild.members.me?.permissions.has(needs)) return `I need ${type === "kick" ? "Kick" : "Ban"} Members.`;
  if (member && !(type === "kick" ? member.kickable : member.bannable)) return "Their role is at or above mine.";
  const user = member?.user ?? (await guild.client.users.fetch(record.userId).catch(() => null));
  if (!user) return "Discord doesn't know that account any more.";
  const caseReason = reason ?? record.reason;
  const auditReason = `Quarantine #${record.id}: ${caseReason}`.slice(0, 480);
  // The case comes first so the DM can carry its Appeal button. It's removed if Discord refuses.
  const infraction = await createInfraction({
    guildId: guild.id,
    userId: record.userId,
    modId: input.reviewerId ?? guild.client.user.id,
    type,
    reason: caseReason,
    active: type === "ban",
    metadata: { source: "quarantine", quarantineId: record.id },
  });
  const reviewer = input.reviewerId ? await guild.client.users.fetch(input.reviewerId).catch(() => null) : guild.client.user;
  await dmAutomatedCase({ guild, guildConfig, user, record: infraction, reason: caseReason, actorLabel: reviewer?.username ?? "Staff" });
  try {
    if (type === "kick") await member!.kick(auditReason);
    else {
      const days = Math.min(7, Math.max(0, input.deleteMessageDays ?? (type === "softban" ? 1 : 0)));
      await guild.members.ban(record.userId, { reason: auditReason, deleteMessageSeconds: days * 86_400 });
      if (type === "softban") await guild.members.unban(record.userId, auditReason);
    }
  } catch (error) {
    await deleteInfraction(guild.id, infraction.id).catch(() => null);
    return `Discord refused: ${error instanceof Error ? error.message : "unknown error"}`;
  }
  await postCaseLog(guild.client, guildConfig, infractionSettings(guildConfig), infraction, user, reviewer).catch(() => null);
  return null;
}

/** Release, or time out and release. Returns why it failed, or null. */
async function letBackIn(
  guild: Guild,
  guildConfig: GuildConfig,
  config: QuarantineConfig,
  record: QuarantineRecord,
  member: GuildMember | null,
  input: DecideInput,
  reason: string | null,
  notes: string[],
): Promise<string | null> {
  if (!member) {
    updateQuarantine(record.id, { rolesPending: record.roleIds.length > 0 || record.hiddenChannelIds.length > 0 });
    return null;
  }
  // Timed out before they're let back in, so there's no gap to post in.
  if (input.decision === "timeout") {
    const length = clampTimeoutMs(input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : FALLBACK_TIMEOUT_MS);
    const failure = await applyTimeout(member, length, `Quarantine #${record.id}`).then(
      () => null,
      () => "I couldn't time them out. Check I have Timeout Members and my role is above theirs.",
    );
    if (failure) return failure;
    const infraction = await createInfraction({
      guildId: guild.id,
      userId: record.userId,
      modId: input.reviewerId ?? guild.client.user.id,
      type: "tempmute",
      reason: reason ?? record.reason,
      active: true,
      expiresAt: new Date(Date.now() + length),
      metadata: { source: "quarantine", quarantineId: record.id },
    });
    const reviewer = input.reviewerId ? await guild.client.users.fetch(input.reviewerId).catch(() => null) : guild.client.user;
    await postCaseLog(guild.client, guildConfig, infractionSettings(guildConfig), infraction, member.user, reviewer, { durationLabel: `${Math.round(length / 60_000)}m` }).catch(() => null);
  }
  const lost = await restoreMember(guild, config, record, member);
  if (lost === null) return "I couldn't change their roles. Check I have Manage Roles and my role is above theirs.";
  if (lost.length) notes.push(`These roles couldn't be given back: ${lost.map((name) => `@${name}`).join(", ")}.`);
  if (config.dm.on_release) {
    await dmMember(guild, member.user, "You're back in", E.release, config.dm.release_message, { ...memberVars(record, config), reason: reason ?? "" });
  }
  return null;
}

/** Gives a released member their access back. Null when Discord refused. */
export async function restoreMember(guild: Guild, config: QuarantineConfig, record: QuarantineRecord, member: GuildMember): Promise<string[] | null> {
  try {
    const lost = await giveRolesBack(member, config, currentRole(guild, config)?.id ?? null, record.roleIds, `Quarantine #${record.id} ended`);
    await reopenChannels(guild, record.userId, record.hiddenChannelIds);
    return lost;
  } catch (error) {
    log.warn(`Couldn't restore roles after quarantine #${record.id}: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

/** After any ending: the private channel, the review post and the log. */
export async function finish(guild: Guild, guildConfig: GuildConfig, config: QuarantineConfig, record: QuarantineRecord): Promise<QuarantineRecord> {
  const channel = await fetchPrivateChannel(guild, record);
  if (channel) {
    if (config.channel.on_close === "keep") await archivePrivateChannel(channel, record.userId);
    else if (config.channel.delete_delay_minutes > 0) {
      await channel.permissionOverwrites.delete(record.userId, "Quarantine ended").catch(() => null);
      updateQuarantine(record.id, { channelDeleteAt: new Date(Date.now() + config.channel.delete_delay_minutes * 60_000) });
    } else await deletePrivateChannel(guild, record);
  }
  const latest = getQuarantine(guild.id, record.id) ?? record;
  const by = latest.reviewerId ? ` by <@${latest.reviewerId}>` : "";
  await refreshReview(guild, config, latest, `**${STATUS_LABELS[latest.status]}**${by}${latest.decisionReason ? `\n${latest.decisionReason}` : ""}`);

  const user = await guild.client.users.fetch(latest.userId).catch(() => null);
  const reviewer = latest.reviewerId ? await guild.client.users.fetch(latest.reviewerId).catch(() => null) : null;
  await sendModerationLog(
    guild.client,
    guildConfig,
    buildQuarantineLog({
      title: `Quarantine Ended: ${STATUS_LABELS[latest.status]}`,
      quarantineId: latest.id,
      guildId: guild.id,
      user: { id: latest.userId, name: user?.username ?? latest.username, avatarUrl: latest.source === "avatar" ? user?.defaultAvatarURL : user?.displayAvatarURL({ size: 128 }) },
      actor: latest.reviewerId ? { id: latest.reviewerId, name: reviewer?.username } : null,
      reason: latest.decisionReason,
    }),
    { guildId: guild.id, eventType: "quarantine_closed", actorId: latest.reviewerId ?? undefined, targetId: latest.userId, caseId: latest.caseId ?? undefined },
  ).catch(() => null);
  return latest;
}

export async function deletePrivateChannel(guild: Guild, record: QuarantineRecord): Promise<void> {
  const channel = await fetchPrivateChannel(guild, record);
  updateQuarantine(record.id, { channelId: null, channelDeleteAt: null });
  await channel?.delete(`Quarantine #${record.id} ended`).catch(() => null);
}

/** Ends a quarantine because of something outside the review: they left, or were banned another way. */
export async function closeOutside(guild: Guild, record: QuarantineRecord, status: "left" | "kicked" | "banned", reason: string): Promise<void> {
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  const closed = closeQuarantine(guild.id, record.id, status, { reviewerId: null, reason });
  if (!closed) return;
  if (closed.caseId) await setInfractionActive(guild.id, closed.caseId, false).catch(() => null);
  addEvent(closed.id, "closed", null, reason);
  await finish(guild, guildConfig, loadQuarantineConfig(guildConfig), closed);
}

// ── While it's open ─────────────────────────────────────────────────────────

type Open = { guildConfig: GuildConfig; config: QuarantineConfig; record: QuarantineRecord };

async function loadOpen(guild: Guild, id: number, actorId: string): Promise<Open | string> {
  const record = getQuarantine(guild.id, id);
  if (!record || record.status !== "active") return "That one has already been decided.";
  if (record.userId === actorId) return "You can't act on your own quarantine.";
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  return { guildConfig, config: loadQuarantineConfig(guildConfig), record };
}

/** Marks who's looking into it. Assigning yourself twice hands it back. */
export async function assignQuarantine(guild: Guild, id: number, actorId: string): Promise<ActionResult> {
  const open = await loadOpen(guild, id, actorId);
  if (typeof open === "string") return { ok: false, error: open };
  const release = open.record.assigneeId === actorId;
  const record = updateQuarantine(id, { assigneeId: release ? null : actorId })!;
  addEvent(id, release ? "unassigned" : "assigned", actorId);
  await refreshReview(guild, open.config, record);
  return { ok: true, record, notes: [] };
}

/** Staff-only note. Notes can still be added after a decision. */
export async function addNote(guild: Guild, id: number, actorId: string, text: string): Promise<ActionResult> {
  const record = getQuarantine(guild.id, id);
  if (!record) return { ok: false, error: "That quarantine doesn't exist." };
  if (record.userId === actorId) return { ok: false, error: "You can't add notes to your own quarantine." };
  const body = text.trim().slice(0, 1000);
  if (!body) return { ok: false, error: "Write the note first." };
  addEvent(id, "note", actorId, body);
  await postInThread(guild, record, `${E.note} <@${actorId}>: ${body}`);
  return { ok: true, record, notes: [] };
}

/** Gives staff longer before the deadline decides. */
export async function extendQuarantine(guild: Guild, id: number, actorId: string, extraMs: number): Promise<ActionResult> {
  const open = await loadOpen(guild, id, actorId);
  if (typeof open === "string") return { ok: false, error: open };
  if (!open.record.expiresAt) return { ok: false, error: "This one has no deadline." };
  if (!(extraMs >= 60_000) || extraMs > 90 * 86_400_000) return { ok: false, error: "Pick between a minute and 90 days, e.g. 12h or 3d." };
  const expiresAt = new Date(Math.max(Date.now(), open.record.expiresAt.getTime()) + extraMs);
  const record = updateQuarantine(id, { expiresAt })!;
  addEvent(id, "extended", actorId, expiresAt.toISOString());
  await refreshReview(guild, open.config, record);
  return { ok: true, record, notes: [] };
}

/** Sends the member a message from staff: in their channel, else by DM. */
export async function messageMember(guild: Guild, id: number, actorId: string, text: string): Promise<ActionResult> {
  const open = await loadOpen(guild, id, actorId);
  if (typeof open === "string") return { ok: false, error: open };
  const body = text.trim().slice(0, 1500);
  if (!body) return { ok: false, error: "Write the message first." };
  const payload = containerReply(setEmbedAuthor(baseEmbed(), "Message from staff", guild.client, { emoji: E.message }).setDescription(body));
  const channel = await fetchPrivateChannel(guild, open.record);
  let sent = false;
  if (channel) {
    sent = Boolean(await channel.send({ ...payload, allowedMentions: { users: [] } }).catch(() => null));
  } else {
    const user = await guild.client.users.fetch(open.record.userId).catch(() => null);
    sent = Boolean(await user?.send(payload).catch(() => null));
  }
  if (!sent) return { ok: false, error: channel ? "I couldn't post in their channel." : "They have no private channel, and their DMs are closed." };
  addEvent(id, "message", actorId, body);
  await postInThread(guild, open.record, `${E.message} <@${actorId}> to them: ${body}`);
  return { ok: true, record: open.record, notes: channel ? [] : ["Sent as a DM, since they have no private channel."] };
}

/** Makes a new private channel when theirs was deleted. */
export async function recreateChannel(guild: Guild, id: number, actorId: string): Promise<ActionResult> {
  const record = getQuarantine(guild.id, id);
  if (!record) return { ok: false, error: "That quarantine doesn't exist." };
  return perMember(guild.id, record.userId, () => recreate(guild, id, actorId));
}

async function recreate(guild: Guild, id: number, actorId: string): Promise<ActionResult> {
  const open = await loadOpen(guild, id, actorId);
  if (typeof open === "string") return { ok: false, error: open };
  if (await fetchPrivateChannel(guild, open.record)) return { ok: false, error: "They already have a private channel." };
  const member = await guild.members.fetch(open.record.userId).catch(() => null);
  if (!member) return { ok: false, error: "They're not in the server any more." };
  const channel = await createPrivateChannel(member, open.config, open.record);
  if (!channel) return { ok: false, error: "I couldn't make the channel. Check I have Manage Channels." };
  const record = updateQuarantine(id, { channelId: channel.id })!;
  addEvent(id, "channel_created", actorId);
  await postMemberMessage(channel, member, open.config, record);
  await refreshReview(guild, open.config, record);
  return { ok: true, record, notes: [] };
}
