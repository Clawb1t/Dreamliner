import { randomBytes } from "node:crypto";
import type { Client, Guild } from "discord.js";
import type { Connection } from "../../../config/schemas/connections.js";
import { formatDuration } from "../../../core/datetime.js";
import { getLogger } from "../../../core/logger.js";
import { dailyPostPayload } from "../../images/functions/dailyMessage.js";
import { happened } from "./automations.js";
import { findChannel, postMessage, toDeliveryError } from "./deliver.js";
import { renderAlert, valuesFor, type Alert } from "./render.js";
import { addressBase, allStates, endDowntime, logEvent, patchState, runningConnection, startDowntime, type State } from "./store.js";

/**
 * Notices when a connection goes quiet, and when it comes back.
 *
 * Silence only means something while Dreamliner could have heard: time it was offline doesn't count,
 * and before saying anything is down it checks that its own address can be reached. If the website is
 * down, every connection goes quiet at once and none of them are at fault.
 */

const log = getLogger("connections");
const REACH_FRESH_MS = 60_000;

let listeningSince = Date.now();
/** Called once the bot is ready, so the time it was off isn't counted as quiet. */
export function startListening(now = Date.now()): void {
  listeningSince = now;
}

// ── Can anything reach us? ──────────────────────────────────────────────────

/** Proves the answer came from this bot, not from an error page or another copy of it. */
export const healthCode = randomBytes(12).toString("base64url");
let reach: { at: number; ok: boolean } | null = null;
let heardAt = 0;
export const heardSomething = (): void => void (heardAt = Date.now());
/** Whether the last look found the address working. Null before the first one. */
export const lastReach = (): boolean | null => (reach ? reach.ok || heardAt > reach.at : null);

export async function canBeReached(): Promise<boolean> {
  const now = Date.now();
  if (now - heardAt < REACH_FRESH_MS) return true;
  if (reach && now - reach.at < REACH_FRESH_MS) return reach.ok;
  let ok = false;
  try {
    const response = await fetch(`${addressBase()}/health`, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
    ok = response.ok && ((await response.json()) as { code?: unknown }).code === healthCode;
  } catch {
    ok = false;
  }
  if (!ok && reach?.ok !== false) log.warn(`Connections can't be reached at ${addressBase()}, so quiet alerts are on hold until they can.`);
  reach = { at: Date.now(), ok };
  return ok;
}
export const setReachForTests = (ok: boolean): void => void (reach = { at: Date.now(), ok });

// ── Saying so ───────────────────────────────────────────────────────────────

export async function sendAlert(guild: Guild, connection: Connection, kind: Alert, at: { now: Date; lastSeen: number }, options: { test?: boolean } = {}) {
  const post = renderAlert(kind, connection, guild, at);
  const message = { ...connection.message, ping_roles: kind === "down" ? connection.checkin.ping_roles : [], reactions: [], thread: { ...connection.message.thread, enabled: false }, silent: false };
  return postMessage(
    guild.client,
    { guild, connection, message, post, channelId: connection.checkin.channel_id || connection.channel_id, values: valuesFor({ guild, connection, now: at.now, data: {} }), picture: null },
    options,
  );
}

const muted = (state: State, now: number) => Boolean(state.mutedUntil && Number(state.mutedUntil) > now);

async function goQuiet(guild: Guild, connection: Connection, state: State, now: number): Promise<void> {
  const lastSeen = Number(state.lastSeenAt);
  patchState(state, { status: "down", statusSince: new Date(lastSeen), alertedAt: null, alertChannelId: null, alertMessageId: null });
  startDowntime(state, new Date(lastSeen));
  if (muted(state, now)) return logEvent(state, "down", "It went quiet. Alerts are paused, so nothing was posted.");
  tellAutomations("quiet", guild, connection, now, lastSeen);
  await announce(guild, connection, state, now, "It went quiet");
}

/** Not while its alerts are paused: that's for when someone is working on it. */
function tellAutomations(on: "quiet" | "back", guild: Guild, connection: Connection, now: number, lastSeen: number): void {
  const values = valuesFor({ guild, connection, now: new Date(now), data: {} }, { last_seen: `<t:${Math.floor(lastSeen / 1000)}:R>`, down_for: formatDuration(Math.max(1_000, now - lastSeen)) });
  void happened(guild, { on, connectionId: connection.id, values });
}

async function announce(guild: Guild, connection: Connection, state: State, now: number, what: string): Promise<void> {
  const lastSeen = Number(state.statusSince);
  // Marked first: a message that can't be posted isn't tried again every few seconds.
  patchState(state, { alertedAt: new Date(now) });
  try {
    const sent = await sendAlert(guild, connection, "down", { now: new Date(now), lastSeen });
    // It may have come back while that was being sent.
    if (state.status === "down") patchState(state, { alertChannelId: sent.channelId, alertMessageId: sent.custom ? null : sent.messageId });
    logEvent(state, "down", `${what}, and an alert was posted in #${sent.channelName}.`, sent);
  } catch (error) {
    const reason = toDeliveryError(error).message;
    patchState(state, { lastError: reason, lastErrorAt: new Date(now) });
    logEvent(state, "down", `${what}, but the alert couldn't be posted. ${reason}`);
  }
}

/** Anything arriving counts as being back. */
export async function comeBack(guild: Guild, connection: Connection, state: State, now = Date.now()): Promise<void> {
  const lastSeen = Number(state.statusSince ?? now);
  const { alertChannelId, alertMessageId, alertedAt } = state;
  patchState(state, { status: "up", statusSince: new Date(now), alertedAt: null, alertChannelId: null, alertMessageId: null });
  endDowntime(state, new Date(now));
  if (connection.checkin.enabled && !muted(state, now)) tellAutomations("back", guild, connection, now, lastSeen);
  const { mode } = connection.checkin.back;
  // Nobody was told it was away when alerts are off or paused.
  if (!connection.checkin.enabled || mode === "none" || !alertedAt || muted(state, now)) return logEvent(state, "back", "It's back.");
  const at = { now: new Date(now), lastSeen };
  try {
    if (mode === "edit" && alertChannelId && alertMessageId) {
      const channel = await findChannel(guild.client, guild.id, alertChannelId);
      const { flags: _flags, ...payload } = dailyPostPayload(renderAlert("back", connection, guild, at), { pingRoles: [], silent: true });
      const edited = await channel.messages.edit(alertMessageId, payload).catch(() => null);
      if (edited) return logEvent(state, "back", `It's back, and the alert in #${channel.name} was updated.`, { channelId: alertChannelId, messageId: alertMessageId });
    }
    const sent = await sendAlert(guild, connection, "back", at);
    logEvent(state, "back", `It's back, and a message was posted in #${sent.channelName}.`, sent);
  } catch (error) {
    logEvent(state, "back", `It's back, but the message couldn't be posted. ${toDeliveryError(error).message}`);
  }
}

/** When a connection was last seen switched off. Time spent off isn't time spent quiet. */
const offUntil = new Map<string, number>();

/** Looks for connections that have gone quiet. Run every few seconds. */
export async function checkQuiet(client: Client, now = Date.now()): Promise<void> {
  for (const state of [...allStates().values()]) {
    if (!state.lastSeenAt || state.removedAt) continue;
    const key = `${state.guildId}:${state.connectionId}`;
    const quiet = now - Math.max(Number(state.lastSeenAt), listeningSince, offUntil.get(key) ?? 0);
    // Nothing can be set to less than a minute, so most are done here.
    if (state.status !== "down" && quiet < 60_000) continue;
    const guild = client.guilds.cache.get(state.guildId);
    if (!guild?.available) continue;
    try {
      const connection = await runningConnection(state.guildId, state.connectionId);
      const watching = typeof connection !== "string" && connection.checkin.enabled;
      if (!watching) offUntil.set(key, now);
      // Kept until something arrives: forgetting it sooner would count the time spent off.
      else if ((offUntil.get(key) ?? Infinity) <= Number(state.lastSeenAt)) offUntil.delete(key);
      if (state.status === "down") {
        if (!watching) {
          // Switched off while it was down: stop counting, without announcing anything.
          patchState(state, { status: "up", statusSince: new Date(now), alertedAt: null, alertChannelId: null, alertMessageId: null });
          endDowntime(state, new Date(now));
          continue;
        }
        const every = connection.checkin.remind_hours * 3_600_000;
        // Never announced means alerts were paused when it went quiet: say so once they aren't.
        const due = state.alertedAt ? every > 0 && now - Number(state.alertedAt) >= every : true;
        if (due && !muted(state, now)) await announce(guild, connection, state, now, "It's still quiet");
      } else if (watching && quiet >= connection.checkin.after_seconds * 1000) {
        const seenAt = state.lastSeenAt;
        // Something may arrive during that check.
        if ((await canBeReached()) && state.lastSeenAt === seenAt) await goQuiet(guild, connection, state, now);
      }
    } catch (error) {
      log.warn(`Checking connection ${state.guildId}/${state.connectionId} failed:`, error);
    }
  }
}
