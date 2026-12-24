import type { Guild } from "discord.js";
import { QUARANTINE_EMOJIS as E, type QuarantineConfig, type QuarantineSource } from "../../../config/schemas/quarantine.js";
import { getGuildQuarantineDashboardUrl } from "../../../core/docsUrl.js";
import { baseEmbed, setEmbedAuthor } from "../../../core/embeds.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import { containerReply, pingComponent } from "../../../core/responses.js";
import { neutralizeMentions } from "../../../core/templates.js";
import { SOURCE_LABELS } from "./config.js";
import { countStartedSince, getSetup, saveSetup } from "./store.js";

/**
 * The brakes. A filter that misfires or a hacked staff account could otherwise lock out a whole
 * server: automatic quarantines stop by themselves when too many happen at once and stay stopped
 * until a manager turns them back on, and each staff member can only do so many an hour.
 */

const log = getLogger("quarantine");
const HOUR_MS = 60 * 60_000;

export type SafetyBlock = { code: "failed" | "paused"; error: string; /** Set when this is the one that tripped the brake. */ tripped?: string };

/**
 * Whether one more is allowed, or why not. Synchronous on purpose: called right before the
 * quarantine is saved, with nothing awaited in between, so a burst can't slip past the limit.
 */
export function safetyBlock(guild: Guild, config: QuarantineConfig, actorId: string | null, now = Date.now()): SafetyBlock | null {
  const { auto_limit: autoLimit, auto_window_minutes: minutes, staff_limit: staffLimit } = config.safety;
  if (actorId) {
    if (!staffLimit || actorId === guild.ownerId) return null;
    if (countStartedSince(guild.id, new Date(now - HOUR_MS), actorId) < staffLimit) return null;
    return { code: "failed", error: `You've quarantined ${staffLimit} ${staffLimit === 1 ? "person" : "people"} in the last hour, which is this server's limit. Try again later, or ask someone else.` };
  }
  const { pausedAt, autoSince } = getSetup(guild.id);
  const paused: SafetyBlock = { code: "paused", error: "Automatic quarantines are paused" };
  if (pausedAt) return paused;
  if (!autoLimit) return null;
  const since = new Date(Math.max(now - minutes * 60_000, autoSince?.getTime() ?? 0));
  if (countStartedSince(guild.id, since, null) < autoLimit) return null;
  const why = `${autoLimit} automatic ${autoLimit === 1 ? "quarantine" : "quarantines"} within ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  saveSetup(guild.id, { pausedAt: new Date(now), pausedBy: null, pausedReason: why });
  return { ...paused, tripped: why };
}

/** How many more people this staff member can quarantine by hand right now, or null for no limit. */
export function staffAllowance(guild: Guild, config: QuarantineConfig, actorId: string, now = Date.now()): number | null {
  const limit = config.safety.staff_limit;
  if (!limit || actorId === guild.ownerId) return null;
  return Math.max(0, limit - countStartedSince(guild.id, new Date(now - HOUR_MS), actorId));
}

export const isPaused = (guildId: string): boolean => getSetup(guildId).pausedAt !== null;

/** Stops automatic quarantines. Ones already open stay as they are. */
export function pauseAutomatic(guildId: string, actorId: string): void {
  saveSetup(guildId, { pausedAt: new Date(), pausedBy: actorId, pausedReason: null });
}

/** Lets them happen again, counting from zero. */
export function resumeAutomatic(guildId: string): void {
  saveSetup(guildId, { pausedAt: null, pausedBy: null, pausedReason: null, autoSince: new Date() });
}

async function postNote(guild: Guild, config: QuarantineConfig, title: string, emoji: string, text: string, ping: boolean): Promise<boolean> {
  const channel = await fetchGuildTextChannel(guild.client, guild.id, config.review.channel_id?.trim());
  if (!channel) return false;
  const roles = ping ? config.review.ping_roles.filter((id) => guild.roles.cache.has(id)) : [];
  const payload = containerReply(setEmbedAuthor(baseEmbed(), title, guild.client, { emoji }).setDescription(text.slice(0, 2000)));
  const sent = await channel
    .send({
      ...payload,
      components: roles.length ? [pingComponent(roles.map((id) => `<@&${id}>`).join(" ")), ...payload.components] : payload.components,
      allowedMentions: { roles },
    })
    .catch((error: unknown) => {
      log.warn(`Couldn't post a quarantine notice in ${guild.id}: ${error instanceof Error ? error.message : error}`);
      return null;
    });
  return Boolean(sent);
}

/** Tells staff the brake was pulled. */
export async function announcePause(guild: Guild, config: QuarantineConfig, why: string): Promise<void> {
  log.warn(`Automatic quarantines paused in ${guild.id}: ${why}`);
  await postNote(
    guild,
    config,
    "Automatic quarantines are paused",
    E.warning,
    `${why} I've stopped in case something is misfiring. Nobody else is quarantined automatically, and nobody waiting is removed automatically, until a manager turns it back on.\n\n[Check them and turn it back on](${getGuildQuarantineDashboardUrl(guild.id)})`,
    true,
  );
}

const TRIAL_REPEAT_MS = 10 * 60_000;
const trialSeen = new Map<string, number>();

/** Trial mode: says who would have been quarantined. Once per member every ten minutes. */
export async function postTrial(guild: Guild, config: QuarantineConfig, input: { userId: string; source: QuarantineSource; reason: string; detail?: string | null }): Promise<void> {
  const now = Date.now();
  for (const [key, at] of trialSeen) if (now - at > TRIAL_REPEAT_MS) trialSeen.delete(key);
  const key = `${guild.id}:${input.userId}`;
  if (trialSeen.has(key)) return;
  trialSeen.set(key, now);
  const detail = input.detail ? `\n${neutralizeMentions(input.detail).slice(0, 500)}` : "";
  await postNote(
    guild,
    config,
    "Trial: would have been quarantined",
    E.quarantine,
    `<@${input.userId}> was caught by ${SOURCE_LABELS[input.source]}.\n**Why:** ${neutralizeMentions(input.reason).slice(0, 400)}${detail}\n\nNothing was done to them, because trial mode is on.`,
    false,
  );
}

/** After releasing several at once. */
export async function announceReleased(guild: Guild, config: QuarantineConfig, actorId: string, released: number, failed: number): Promise<void> {
  const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
  await postNote(
    guild,
    config,
    "Released together",
    E.release,
    `<@${actorId}> released ${people(released)}.${failed ? ` ${people(failed)} couldn't be released, and ${failed === 1 ? "is" : "are"} still waiting for a decision.` : ""}`,
    false,
  );
}
