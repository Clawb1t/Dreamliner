import {
  AuditLogEvent,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildBan,
  type GuildMember,
  type Message,
  type NonThreadGuildBasedChannel,
  type PartialGuildMember,
  type Role,
} from "discord.js";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { QUARANTINE_EMOJIS as E, type QuarantineConfig } from "../../../config/schemas/quarantine.js";
import { getLogger } from "../../../core/logger.js";
import { activeQuarantineCount, activeQuarantineId, isQuarantined, quarantineForChannel } from "../../../core/quarantineState.js";
import { neutralizeMentions } from "../../../core/templates.js";
import { createPrivateChannel, fetchPrivateChannel, postMemberMessage, readmitToChannel } from "./channel.js";
import { durationMs, isQuarantineEnabled, loadQuarantineConfig } from "./config.js";
import { closeLeaks, rolesToTake, takeRoles } from "./isolate.js";
import { postInThread, postReview, refreshReview } from "./review.js";
import { isPaused } from "./safety.js";
import { autoQuarantine, closeOutside, decideQuarantine, deletePrivateChannel, perMember, restoreMember } from "./service.js";
import { currentRole, ensureRole, hideChannel, hideChannels } from "./setup.js";
import {
  addEvent,
  getActiveQuarantine,
  getPendingRestore,
  getQuarantine,
  getSetup,
  listActiveQuarantines,
  listChannelsToDelete,
  listExpired,
  listUnreminded,
  saveMessage,
  sweepOldContent,
  updateQuarantine,
  type QuarantineRecord,
} from "./store.js";

/** Keeping quarantined members in quarantine, whatever else happens in the server. */

const log = getLogger("quarantine");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Loaded = { guildConfig: GuildConfig; config: QuarantineConfig };

async function load(guildId: string): Promise<Loaded | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  return isQuarantineEnabled(guildConfig) ? { guildConfig, config: loadQuarantineConfig(guildConfig) } : null;
}

// ── Roles ───────────────────────────────────────────────────────────────────

const GUARD_WINDOW_MS = 10 * 60_000;
const GUARD_MAX = 8;
const guardRuns = new Map<string, number[]>();

/** Stops an endless tug of war with another bot that keeps giving roles back. */
function guardAllowed(key: string): boolean {
  const now = Date.now();
  const recent = (guardRuns.get(key) ?? []).filter((at) => now - at < GUARD_WINDOW_MS);
  if (recent.length >= GUARD_MAX) return false;
  recent.push(now);
  guardRuns.set(key, recent);
  return true;
}

/** Takes away any roles a quarantined member gained and keeps them safe for their release. */
async function enforceRoles(member: GuildMember, config: QuarantineConfig): Promise<void> {
  const record = getActiveQuarantine(member.guild.id, member.id);
  if (!record) return;
  const role = currentRole(member.guild, config);
  if (!role) return;
  const extra = rolesToTake(member, config, role.id);
  if (!extra.length && member.roles.cache.has(role.id)) return;
  const key = `${member.guild.id}:${member.id}`;
  if (!guardAllowed(key)) {
    log.warn(`Something keeps changing the roles of quarantined member ${member.id} in ${member.guild.id}; leaving them for now.`);
    return;
  }
  if (extra.length) {
    updateQuarantine(record.id, { roleIds: [...new Set([...record.roleIds, ...extra.map((r) => r.id)])] });
    addEvent(record.id, "roles_blocked", null, extra.map((r) => `@${r.name}`).join(", ").slice(0, 500));
  }
  await takeRoles(member, config, role, `Quarantine #${record.id}: still under review`).catch((error: unknown) =>
    log.warn(`Couldn't keep ${member.id} in quarantine in ${member.guild.id}: ${error instanceof Error ? error.message : error}`),
  );
}

export async function handleMemberUpdate(member: GuildMember): Promise<void> {
  if (!isQuarantined(member.guild.id, member.id)) return;
  const loaded = await load(member.guild.id);
  if (loaded) await perMember(member.guild.id, member.id, () => enforceRoles(member, loaded.config));
}

export async function handleRoleDelete(role: Role): Promise<void> {
  const { guild } = role;
  if (activeQuarantineCount(guild.id) === 0) return;
  const loaded = await load(guild.id);
  if (!loaded || (role.id !== loaded.config.roles.role_id && role.id !== getSetup(guild.id).roleId)) return;
  const fresh = await ensureRole(guild, loaded.config).catch(() => null);
  if (!fresh) return;
  await hideChannels(guild, fresh.id, loaded.config);
  for (const record of listActiveQuarantines(guild.id)) {
    const member = await guild.members.fetch(record.userId).catch(() => null);
    if (member) await perMember(guild.id, member.id, () => enforceRoles(member, loaded.config));
  }
}

// ── Joining and leaving ─────────────────────────────────────────────────────

async function readmit(member: GuildMember, { config }: Loaded): Promise<void> {
  const { guild } = member;
  const record = getActiveQuarantine(guild.id, member.id);
  if (!record) return;
  const role = await ensureRole(guild, config);
  await takeRoles(member, config, role, `Quarantine #${record.id}: rejoined while under review`);
  await hideChannels(guild, role.id, config);
  let current = updateQuarantine(record.id, { leftAt: null }) ?? record;
  const existing = await fetchPrivateChannel(guild, current);
  if (existing) await readmitToChannel(existing, member, config);
  else if (config.channel.enabled && activeQuarantineCount(guild.id) <= config.channel.max_open) {
    const channel = await createPrivateChannel(member, config, current);
    if (channel) {
      current = updateQuarantine(record.id, { channelId: channel.id }) ?? current;
      await postMemberMessage(channel, member, config, current);
    }
  }
  const leaks = await closeLeaks(member, config, current.channelId, current.hiddenChannelIds);
  if (leaks.hidden.length) current = updateQuarantine(record.id, { hiddenChannelIds: leaks.hidden }) ?? current;
  addEvent(record.id, "rejoined", null);
  await refreshReview(guild, config, current, "They rejoined the server and went straight back into quarantine.");
}

export async function handleMemberAdd(member: GuildMember): Promise<void> {
  const { guild, user } = member;
  if (user.bot) return;
  const loaded = await load(guild.id);
  if (!loaded) return;
  const { config } = loaded;
  if (isQuarantined(guild.id, user.id)) {
    await perMember(guild.id, user.id, () => readmit(member, loaded)).catch((error: unknown) =>
      log.warn(`Couldn't put ${user.id} back into quarantine in ${guild.id}: ${error instanceof Error ? error.message : error}`),
    );
    return;
  }
  const pending = getPendingRestore(guild.id, user.id);
  if (pending) {
    await restoreMember(guild, config, pending, member);
    updateQuarantine(pending.id, { rolesPending: false });
    return;
  }

  const { new_accounts: fresh, risk_score: risk } = config.joins;
  const maxAge = durationMs(fresh.max_age);
  if (fresh.enabled && maxAge > 0 && Date.now() - user.createdTimestamp < maxAge) {
    await autoQuarantine({ guild, user, member, source: "new_account", reason: "Your Discord account is very new", detail: `Account made <t:${Math.floor(user.createdTimestamp / 1000)}:R>` });
    return;
  }
  if (risk.enabled) {
    const { scoreWatchdogMember } = await import("../../../bridge/watchdogScoring.js");
    const scored = await scoreWatchdogMember(member).catch(() => null);
    if (!scored || scored.score < risk.min_score) return;
    const why = scored.reasons.slice(0, 4).map((reason) => reason.label).join(", ");
    await autoQuarantine({ guild, user, member, source: "risk_score", reason: "Your account needs a quick check", detail: `Watchdog risk score ${scored.score}/100${why ? `: ${why}` : ""}` });
  }
}

/** Whether staff just kicked them, so the leave isn't treated as their own choice. */
async function wasKicked(guild: Guild, userId: string): Promise<boolean> {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return false;
  const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberKick, limit: 5 }).catch(() => null);
  return Boolean(logs?.entries.some((entry) => entry.targetId === userId && Date.now() - entry.createdTimestamp < 60_000));
}

export async function handleMemberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
  const { guild } = member;
  const id = activeQuarantineId(guild.id, member.id);
  if (id === null) return;
  // A ban arrives as a leave too: give it a moment to be recorded as one.
  await wait(3_000);
  await afterLeaving(guild, id);
}

async function afterLeaving(guild: Guild, id: number): Promise<void> {
  const record = getQuarantine(guild.id, id);
  if (!record || record.status !== "active" || record.leftAt) return;
  const loaded = await load(guild.id);
  if (!loaded) return;
  if (await guild.members.fetch({ user: record.userId, force: true }).catch(() => null)) return;
  if (await wasKicked(guild, record.userId)) return closeOutside(guild, record, "kicked", "Kicked without going through the review.");
  if (loaded.config.on_leave === "close") return closeOutside(guild, record, "left", "They left the server.");
  updateQuarantine(id, { leftAt: new Date() });
  addEvent(id, "left", null);
  if (loaded.config.on_leave === "ban" && !isPaused(guild.id)) {
    const result = await decideQuarantine(guild, id, { decision: "ban", reviewerId: null, reason: "Left the server while in quarantine" });
    if (result.ok) return;
    addEvent(id, "problem", null, `Couldn't ban them for leaving: ${result.error}`);
  }
  await refreshReview(guild, loaded.config, getQuarantine(guild.id, id) ?? record, "They left the server. If they rejoin they go straight back into quarantine.");
}

export async function handleBan(ban: GuildBan): Promise<void> {
  const record = isQuarantined(ban.guild.id, ban.user.id) ? getActiveQuarantine(ban.guild.id, ban.user.id) : null;
  if (record) await closeOutside(ban.guild, record, "banned", "Banned without going through the review.");
}

// ── Channels ────────────────────────────────────────────────────────────────

/** A channel was made or its permissions changed: make sure nobody in quarantine can see it. */
export async function handleChannelChange(channel: NonThreadGuildBasedChannel): Promise<void> {
  const { guild } = channel;
  if (activeQuarantineCount(guild.id) === 0 || quarantineForChannel(channel.id)) return;
  const loaded = await load(guild.id);
  if (!loaded || loaded.config.roles.visible_channels.includes(channel.id)) return;
  // Not one of the private channels, which are being made right now and not recorded yet.
  if (channel.isTextBased() && "topic" in channel && channel.topic?.startsWith("Quarantine #")) return;
  await hideChannel(channel, loaded.config);
  for (const active of listActiveQuarantines(guild.id)) {
    const member = guild.members.cache.get(active.userId);
    if (!member || !channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) continue;
    await perMember(guild.id, member.id, async () => {
      const record = getActiveQuarantine(guild.id, member.id);
      if (!record) return;
      const leaks = await closeLeaks(member, loaded.config, record.channelId, record.hiddenChannelIds);
      if (leaks.hidden.length !== record.hiddenChannelIds.length) updateQuarantine(record.id, { hiddenChannelIds: leaks.hidden });
    });
  }
}

export async function handleChannelDelete(guild: Guild, channelId: string): Promise<void> {
  const owner = quarantineForChannel(channelId);
  if (!owner) return;
  const record = updateQuarantine(owner.id, { channelId: null });
  addEvent(owner.id, "channel_deleted", null);
  const loaded = await load(guild.id);
  if (record && loaded) await refreshReview(guild, loaded.config, record, "Their private channel was deleted. You can make a new one from the dashboard.");
}

const NOTICE_EVERY_MS = 5 * 60_000;
const lastNotice = new Map<number, number>();

/** Keeps the conversation, and lets staff know the member said something. */
export async function handleMessage(message: Message): Promise<void> {
  const owner = message.guild && !message.author.bot ? quarantineForChannel(message.channelId) : null;
  if (!owner) return;
  const fromMember = message.author.id === owner.userId;
  saveMessage({
    quarantineId: owner.id,
    messageId: message.id,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.username,
    fromMember,
    content: message.content,
    attachments: message.attachments.size,
    createdAt: message.createdAt,
  });
  if (!fromMember) return;
  const now = Date.now();
  if (now - (lastNotice.get(owner.id) ?? 0) < NOTICE_EVERY_MS) return;
  const loaded = await load(owner.guildId);
  if (!loaded?.config.review.notify_replies) return;
  lastNotice.set(owner.id, now);
  const record = getQuarantine(owner.guildId, owner.id);
  const text = neutralizeMentions(message.content).slice(0, 500) || "sent a file";
  if (record) await postInThread(message.guild!, record, `${E.message} They wrote in <#${message.channelId}>:\n> ${text.replace(/\n/g, "\n> ")}`);
}

// ── On a timer ──────────────────────────────────────────────────────────────

/** After a restart: catches up on anyone who left or gained roles while the bot was away. */
export async function reconcile(client: Client): Promise<void> {
  for (const record of listActiveQuarantines()) {
    const guild = client.guilds.cache.get(record.guildId);
    const loaded = guild ? await load(guild.id) : null;
    if (!guild || !loaded) continue;
    try {
      const member = await guild.members.fetch(record.userId).catch(() => null);
      if (!member) await afterLeaving(guild, record.id);
      else if (record.leftAt) await perMember(guild.id, member.id, () => readmit(member, loaded));
      else await perMember(guild.id, member.id, () => enforceRoles(member, loaded.config));
      if (record.channelId && !(await fetchPrivateChannel(guild, record))) await handleChannelDelete(guild, record.channelId);
    } catch (error) {
      log.warn(`Couldn't check quarantine #${record.id}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

const RETRY_MS = 60 * 60_000;
const DAY_MS = 24 * RETRY_MS;
let lastContentSweep = 0;

const GRACE_MS = 12 * 60 * 60_000;

/**
 * Nobody is kicked or banned by the clock alone unless staff had a fair chance to decide: not while
 * automatic quarantines are paused, not if the review never reached staff, and not straight after
 * the bot was offline. Returns how much longer to wait, or 0 to go ahead.
 */
async function holdOff(guild: Guild, record: QuarantineRecord, config: QuarantineConfig): Promise<number> {
  if (isPaused(guild.id)) return GRACE_MS;
  if (!record.reviewMessageId) {
    const user = await guild.client.users.fetch(record.userId).catch(() => null);
    const told = await postReview(guild, config, record, user);
    addEvent(record.id, "problem", null, told ? "Not decided automatically: staff hadn't been told until now, so they get the full time." : "Not decided automatically, because I couldn't post it for staff.");
    return told ? durationMs(config.deadline.after) || DAY_MS : DAY_MS;
  }
  if (Date.now() - record.expiresAt!.getTime() > RETRY_MS) {
    addEvent(record.id, "problem", null, "The time ran out while I was offline, so staff get 12 more hours.");
    return GRACE_MS;
  }
  return 0;
}

async function expire(guild: Guild, record: QuarantineRecord, { config }: Loaded): Promise<void> {
  const { action } = config.deadline;
  if (action !== "release") {
    const wait = await holdOff(guild, record, config);
    if (wait) return void updateQuarantine(record.id, { expiresAt: new Date(Date.now() + wait) });
  }
  if (action === "kick" && record.leftAt) return closeOutside(guild, record, "left", "Left the server, and nobody decided in time.");
  const result = await decideQuarantine(guild, record.id, { decision: action, reviewerId: null, reason: "Nobody decided in time" });
  if (result.ok) return;
  addEvent(record.id, "problem", null, `Couldn't decide it automatically: ${result.error}`);
  updateQuarantine(record.id, { expiresAt: new Date(Date.now() + RETRY_MS) });
}

export async function sweepQuarantines(client: Client): Promise<void> {
  for (const record of listExpired()) {
    const guild = client.guilds.cache.get(record.guildId);
    const loaded = guild ? await load(guild.id) : null;
    if (guild && loaded) await expire(guild, record, loaded).catch((error: unknown) => log.error(`Quarantine #${record.id} deadline failed:`, error));
  }
  for (const record of listChannelsToDelete()) {
    const guild = client.guilds.cache.get(record.guildId);
    if (guild) await deletePrivateChannel(guild, record).catch(() => null);
  }
  for (const record of listUnreminded()) {
    const guild = client.guilds.cache.get(record.guildId);
    const loaded = guild ? await load(guild.id) : null;
    const after = loaded ? durationMs(loaded.config.review.remind_after) : 0;
    if (!guild || !loaded || !after || Date.now() - record.createdAt.getTime() < after) continue;
    updateQuarantine(record.id, { remindedAt: new Date() });
    const roles = loaded.config.review.ping_roles.filter((id) => guild.roles.cache.has(id));
    const told = await postInThread(guild, record, `${E.pending} Quarantine #${record.id} has been waiting since <t:${Math.floor(record.createdAt.getTime() / 1000)}:R>.`, roles);
    if (told) addEvent(record.id, "reminded", null);
  }
  if (Date.now() - lastContentSweep > 6 * 60 * 60_000) {
    lastContentSweep = Date.now();
    sweepOldContent();
    for (const [key, runs] of guardRuns) if (runs.every((at) => Date.now() - at > GUARD_WINDOW_MS)) guardRuns.delete(key);
    for (const [id, at] of lastNotice) if (Date.now() - at > NOTICE_EVERY_MS) lastNotice.delete(id);
  }
}
