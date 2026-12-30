import { AsyncLocalStorage } from "node:async_hooks";
import { ChannelType, PermissionFlagsBits, type Client, type Guild } from "discord.js";
import type { Automation, AutomationStep, AutomationTrigger, Connection } from "../../../config/schemas/connections.js";
import { NOT_EVENTS, zConnectionMessage } from "../../../config/schemas/connections.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { configManager } from "../../../config/manager.js";
import { ExactLimiter } from "../../../bridge/rateLimit.js";
import { fetchGuildChannel } from "../../../core/guildChannel.js";
import type { LogEventType } from "../../../core/logging/events.js";
import type { LogEmitMeta } from "../../../core/logging/send.js";
import { getLogger } from "../../../core/logger.js";
import { schedulerClient } from "../../../core/scheduler.js";
import { plainText } from "../../images/functions/dailyMessage.js";
import { automationState, noteAutomation, patchAutomation } from "./automationStore.js";
import { command } from "./commands.js";
import { postMessage, toDeliveryError } from "./deliver.js";
import { SAMPLES, detailsOf, giveawayDetails, type Details } from "./details.js";
import { emptySoon, putInOutbox } from "./outbox.js";
import { runAction, type Outcome } from "./press.js";
import { renderMessage } from "./render.js";
import { looksBack, ruleFits } from "./rules.js";
import { runningAutomations, runningConnection } from "./store.js";
import { fill, toNumber, type Values } from "./template.js";

/**
 * "When this happens, do that": ties connections to the rest of Dreamliner.
 *
 * What arrives from outside only decides whether something happens, which giveaway, ticket, suggestion or
 * member it's about, and fills in words. What is done, and with which button, channel or role, is always
 * what staff picked; none of it can punish anyone. What an automation does can set off one more, such as
 * a giveaway ended from outside sending its winners back, and then it stops, so they can't go in circles.
 */

const log = getLogger("connections");
const MINUTE = 60_000;
/** Discord lets a channel be renamed twice in ten minutes. */
const RENAME_GAP_MS = 5.5 * MINUTE;
const COUNTER_GAP_MS = 5_000;
/** A daily one still runs if the bot was away at that moment, up to this long after. Later than that could be a bad time. */
const LATE_MINUTES = 10;
const PER_SERVER = new ExactLimiter(120, MINUTE);
/** Each run can do several things, so those are counted too. */
const STEPS_PER_SERVER = new ExactLimiter(200, MINUTE);
/** Runs that haven't finished, such as ones waiting for Discord. Past this, new ones are left out instead of piling up. */
const AT_ONCE = 10;
const unfinished = new Map<string, number>();
/** Messages waiting for one channel. */
const WAITING_MAX = 5;
const posting = new Map<string, number>();
/** Servers whose schedules are looked after at the same moment. */
const SCHEDULES_AT_ONCE = 50;
const scheduling = new Set<string>();
function hold(map: Map<string, number>, key: string, max: number): (() => void) | null {
  const now = map.get(key) ?? 0;
  if (now >= max) return null;
  map.set(key, now + 1);
  return () => void ((map.get(key) ?? 1) > 1 ? map.set(key, map.get(key)! - 1) : map.delete(key));
}
const PER_AUTOMATION = new ExactLimiter(30, MINUTE);
/** How many automations led here. */
const chain = new AsyncLocalStorage<number>();
const CHAIN_MAX = 2;

export type Person = { id: string; username: string };
export type Happening = { on: AutomationTrigger; connectionId?: string; values: Values; before?: Values | null; person?: Person | null; /** Looked up only when something is waiting for it. */ details?: () => Promise<Details> };

const unix = (at: number) => Math.floor(at / 1000);
export function valuesOf(guild: Guild, known: Record<string, unknown>, person: Person | null = null, now = Date.now()): Values {
  return {
    data: {},
    known: {
      user: person ? `<@${person.id}>` : "", user_id: person?.id ?? "", username: person?.username ?? "",
      server: guild.name, guild: guild.name, member_count: guild.memberCount, now: `<t:${unix(now)}:f>`, now_ago: `<t:${unix(now)}:R>`,
      ...known,
    },
  };
}

const fits = (automation: Automation, happening: Happening): boolean => {
  const { when, conditions } = automation;
  if (when.on !== happening.on) return false;
  if (when.connection_id && happening.connectionId && when.connection_id !== happening.connectionId) return false;
  // One that isn't finished must not turn into "always".
  if (conditions.length && !conditions.every((item) => item.field.trim())) return false;
  return !conditions.length || ruleFits({ ...automation, enabled: true }, happening.values, happening.before ?? null);
};

/** Runs whatever is waiting for this, and says how the steps that act on something went. Never throws. */
export async function happened(guild: Guild, happening: Happening): Promise<Result[]> {
  const depth = chain.getStore() ?? 0;
  const results: Result[] = [];
  if (depth >= CHAIN_MAX) return results;
  try {
    const list = await runningAutomations(guild.id, await configManager.getEffectiveConfig(guild.id));
    const waiting = list.filter((item) => item.when.on === happening.on);
    if (!waiting.length) return results;
    if (happening.details) happening.values.data = await happening.details();
    await chain.run(depth + 1, async () => {
      for (const automation of waiting) if (fits(automation, happening)) results.push(...(await run(guild, automation, happening)).results);
    });
  } catch (error) {
    log.warn(`Automations in ${guild.id} failed:`, error);
  }
  return results;
}

/** Whether anything compares what arrives from this connection with what came before it. */
export async function arrivedLooksBack(guildId: string, connectionId: string): Promise<boolean> {
  const list = await runningAutomations(guildId, await configManager.getEffectiveConfig(guildId));
  return list.some((item) => item.when.on === "arrived" && (!item.when.connection_id || item.when.connection_id === connectionId) && looksBack(item));
}

type Done = { ok: boolean; said: string } | null;
/** What whoever sent it is told. */
export type Result = { do: string; ok: boolean; message: string };
const ANSWERS = ["giveaway", "ticket", "suggestion", "role"];

export async function run(guild: Guild, automation: Automation, happening: Pick<Happening, "values" | "person">, options: { by?: Person; slot?: string } = {}): Promise<{ ok: boolean; said: string; results: Result[] }> {
  const now = Date.now();
  const state = automationState(guild.id, automation.id);
  const waiting = !options.by && automation.cooldown_seconds && state?.lastRunAt ? Number(state.lastRunAt) + automation.cooldown_seconds * 1000 > now : false;
  // Names and counters always end up on the newest value, so only the rest wait their turn.
  const steps = automation.steps.filter((step) => !waiting || step.type === "rename" || step.type === "counter");
  if (!steps.length || !PER_AUTOMATION.take(`${guild.id}:${automation.id}`).ok || !PER_SERVER.take(guild.id).ok) return { ok: false, said: "It ran a moment ago, so nothing was done.", results: [] };
  const finished = hold(unfinished, guild.id, AT_ONCE);
  if (!finished) return { ok: false, said: "Too many automations are still running, so nothing was done.", results: [] };
  try {
    return await work(guild, automation, happening, steps, waiting, now, options);
  } finally {
    finished();
  }
}

const stillOn = async (guild: Guild, id: string): Promise<boolean> => (await runningAutomations(guild.id, await configManager.getEffectiveConfig(guild.id))).some((item) => item.id === id);

async function work(guild: Guild, automation: Automation, happening: Pick<Happening, "values" | "person">, steps: AutomationStep[], waiting: boolean, now: number, options: { by?: Person; slot?: string }): Promise<{ ok: boolean; said: string; results: Result[] }> {
  const state = automationState(guild.id, automation.id);
  if (!waiting) patchAutomation(guild.id, automation.id, { lastRunAt: new Date(now), runs: (state?.runs ?? 0) + 1, ...(options.slot ? { slot: options.slot } : {}) });
  const said: string[] = [];
  const results: Result[] = [];
  let ok = true;
  for (const step of steps) {
    let done: Done;
    // It may have been turned off while the one before was waiting for Discord.
    if (!options.by && !(await stillOn(guild, automation.id))) break;
    if (!STEPS_PER_SERVER.take(guild.id).ok) {
      ok = false;
      said.push("Automations did too much in the last minute, so the rest was left out.");
      break;
    }
    try {
      done = await take(guild, automation, step, happening, options.by);
    } catch (error) {
      done = { ok: false, said: toDeliveryError(error).message };
    }
    if (!done) continue;
    ok &&= done.ok;
    said.push(done.said);
    if (ANSWERS.includes(step.type)) results.push({ do: `${step.type}.${step.do}`, ...{ ok: done.ok, message: done.said } });
  }
  const result = { ok, said: said.join(" ").slice(0, 300) || "Nothing to do yet.", results };
  if (!waiting || !ok) noteAutomation(guild.id, automation.id, { lastOk: ok, lastResult: result.said });
  return result;
}

/** Discord's own timestamps mean nothing to another system or in a channel's name. */
const plain = (template: string, values: Values) => fill(template, values).replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, at: string) => new Date(Number(at) * 1000).toISOString());

async function take(guild: Guild, automation: Automation, step: AutomationStep, { values, person }: Pick<Happening, "values" | "person">, by?: Person): Promise<Done> {
  if (step.type === "press") {
    const connection = await runningConnection(guild.id, step.connection_id);
    const action = typeof connection === "string" ? undefined : connection.actions.find((item) => item.id === step.action_id);
    if (typeof connection === "string" || !action?.enabled) return { ok: false, said: "The button it presses is turned off or gone." };
    const { on } = automation.when;
    const event = !NOT_EVENTS.includes(on);
    const parcel = { automation: { id: automation.id, name: automation.name || "Automation" }, trigger: on, note: plain(step.note, values).trim().slice(0, 500), details: event ? values.data : {} };
    if (event && !by) {
      const refused = putInOutbox(guild.id, connection.id, action.id, { ...parcel, person: person ?? null });
      if (refused) return { ok: false, said: `“${action.label}” ${refused}` };
      // Not part of what led here, and never waited for.
      chain.exit(() => emptySoon(guild.client));
      return { ok: true, said: `Sending with “${action.label}”.` };
    }
    const result = await runAction(guild, connection, action, by ?? person ?? null, { ...parcel, details: event ? parcel.details : undefined, test: by ? true : undefined });
    return { ok: result.ok, said: result.sent ? `Sent with “${action.label}”. ${result.said}` : result.said };
  }
  if (step.type === "message") {
    if (!fill(step.title, values).trim() && !fill(step.text, values).trim()) return { ok: false, said: "Its message was empty, so it wasn't posted." };
    const message = zConnectionMessage.parse({ title: step.title, title_url: "", description: step.text, color: step.color, timestamp: false, image: "none", ping_roles: step.ping_roles });
    const connection = { id: automation.id, name: automation.name || "Automation", channel_id: step.channel_id };
    const post = renderMessage(message, { guild, connection, now: new Date(), data: values.data }, values);
    const posted = hold(posting, `${guild.id}:${step.channel_id}`, WAITING_MAX);
    if (!posted) return { ok: false, said: "Too many messages are waiting for that channel, so this was left out." };
    try {
      const sent = await postMessage(guild.client, { guild, connection, message, post, channelId: step.channel_id, values, picture: null });
      return { ok: true, said: `Posted in #${sent.channelName}.` };
    } finally {
      posted();
    }
  }
  if (step.type === "rename") {
    const name = plainText(plain(step.name, values)).replace(/\s+/g, " ").trim().slice(0, 100);
    if (!name) return { ok: false, said: "The new channel name was empty." };
    return newest(`name:${guild.id}:${step.channel_id}`, RENAME_GAP_MS, () => rename(guild, step.channel_id, name), `The channel will be called “${name}” in a few minutes.`);
  }
  if (step.type !== "counter") {
    if (by) return { ok: true, said: "What it does to a giveaway, ticket, suggestion or member was left out of the test." };
    return command(guild, step, { target: fill(step.target, values), member: fill(step.member, values), text: fill(step.text, values).trim() });
  }
  const value = toNumber(fill(step.value, values));
  if (value === null || value < 0 || value > 2_147_483_647) return { ok: false, said: `The counter “${step.counter}” needs a number, and there wasn't one.` };
  const { setCustomCounter } = await import("../../counters/functions/handlers.js");
  return newest(
    `counter:${guild.id}:${step.counter.trim().toLowerCase()}`,
    COUNTER_GAP_MS,
    async () => ((await setCustomCounter(guild, step.counter, Math.round(value))) ? { ok: true, said: `Set “${step.counter}” to ${Math.round(value).toLocaleString("en-GB")}.` } : { ok: false, said: `There's no custom counter called “${step.counter}”.` }),
    `“${step.counter}” will be updated in a moment.`,
  );
}

async function rename(guild: Guild, channelId: string, name: string): Promise<{ ok: boolean; said: string }> {
  const channel = await fetchGuildChannel(guild.client, guild.id, channelId);
  if (!channel || channel.isThread() || !("guild" in channel) || channel.type === ChannelType.GuildCategory) return { ok: false, said: "The channel to rename is gone." };
  if (channel.name === name) return { ok: true, said: `#${name} already has that name.` };
  const me = guild.members.me;
  if (me && !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) return { ok: false, said: `Dreamliner needs Manage Channels to rename #${channel.name}.` };
  await channel.setName(name, "Connection automation");
  return { ok: true, said: `Renamed a channel to “${name}”.` };
}

// ── Only the newest ─────────────────────────────────────────────────────────

type Slot = { at: number; next: (() => Promise<unknown>) | null; timer: NodeJS.Timeout | null };
const slots = new Map<string, Slot>();

/** Does it now, or once the gap has passed, when only the newest one still matters. */
async function newest(key: string, gap: number, work: () => Promise<{ ok: boolean; said: string }>, later: string): Promise<{ ok: boolean; said: string }> {
  const now = Date.now();
  if (slots.size > 2_000) for (const [other, slot] of slots) if (!slot.timer && now - slot.at > RENAME_GAP_MS) slots.delete(other);
  const slot = slots.get(key) ?? { at: 0, next: null, timer: null };
  slots.set(key, slot);
  if (!slot.timer && now - slot.at >= gap) {
    slot.at = now;
    return work();
  }
  slot.next = work;
  slot.timer ??= setTimeout(() => {
    const { next } = slot;
    Object.assign(slot, { at: Date.now(), next: null, timer: null });
    void next?.().catch((error: unknown) => log.warn("A delayed automation step failed:", error));
  }, slot.at + gap - now).unref();
  return { ok: true, said: later };
}

// ── What sets them off ──────────────────────────────────────────────────────

const FROM_LOG: Partial<Record<LogEventType, AutomationTrigger>> = {
  passport_verify: "passport", automod: "automod", raid: "raid", incident_response: "incident", appeal_submitted: "appeal",
  appeal_approved: "appeal_approved", appeal_denied: "appeal_denied",
  ticket_open: "ticket_open", ticket_close: "ticket_close", suggestion_create: "suggestion", suggestion_approve: "suggestion_approved", suggestion_deny: "suggestion_denied",
  giveaway_start: "giveaway_start", giveaway_end: "giveaway_end",
  case_warn: "case", case_mute: "case", case_tempmute: "case", case_kick: "case", case_ban: "case", case_tempban: "case", case_softban: "case", case_quarantine: "case",
};

export function fromLog(client: Client, _config: GuildConfig, meta: LogEmitMeta, summary: string): void {
  const on = FROM_LOG[meta.eventType];
  const guild = on && client.guilds.cache.get(meta.guildId);
  // A series that was stopped before a run started uses the same log, but nobody won anything.
  if (!on || !guild || meta.payload?.cancelled) return;
  // Who it's about. Suggestions can be anonymous, and a giveaway isn't about whoever ended it.
  const id = on.startsWith("suggestion") || on.startsWith("giveaway") ? null : (meta.targetId ?? meta.actorId ?? null);
  const person = id ? { id, username: client.users.cache.get(id)?.username ?? "" } : null;
  const known = { summary: summary.replace(/\*\*/g, ""), type: meta.eventType.replace(/^case_/, ""), channel: meta.channelId ? `<#${meta.channelId}>` : "", staff: on === "case" && meta.actorId ? `<@${meta.actorId}>` : "" };
  const values = valuesOf(guild, known, person);
  const details = async () => {
    const found = await detailsOf(guild, meta);
    if (Array.isArray(found.winners)) values.known.winners = (found.winners as Person[]).map((winner) => `<@${winner.id}>`).join(", ") || "nobody";
    if (on.startsWith("suggestion") && !found.author) values.known.summary = "";
    return found;
  };
  void happened(guild, { on, person, values, details });
}

/** Someone claimed their prize, with the button or from outside. */
export async function fromClaim(giveaway: { guildId: string; id: number }, userId: string): Promise<void> {
  const client = schedulerClient();
  const guild = client?.guilds.cache.get(giveaway.guildId);
  if (!client || !guild) return;
  const person = { id: userId, username: client.users.cache.get(userId)?.username ?? "" };
  await happened(guild, { on: "giveaway_claim", person, values: valuesOf(guild, {}, person), details: async () => ({ ...(await giveawayDetails(guild, giveaway.id)), claimed_by: person }) });
}

/** What a test from the dashboard is filled in with. */
export function sampleValues(guild: Guild, automation: Automation, by: Person): Values {
  const values = valuesOf(guild, { name: "Test", title: "Test", summary: "A test from the dashboard" }, by);
  return { ...values, data: SAMPLES[automation.when.on] ?? {} };
}

const pressedValues = (guild: Guild, connection: Connection, label: string, by: Person, outcome: Outcome) =>
  valuesOf(guild, { name: connection.name, button: label, status: outcome.ok ? "ok" : "failed", message: outcome.said }, by);
export function fromPress(guild: Guild, connection: Connection, action: { label: string }, by: Person, outcome: Outcome): void {
  void happened(guild, { on: "pressed", connectionId: connection.id, person: by, values: pressedValues(guild, connection, action.label, by, outcome) });
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function localNow(timeZone: string, now: number) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { day: DAYS.indexOf(get("weekday")), date: `${get("year")}-${get("month")}-${get("day")}`, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

/** The day it's due for right now, "due" for one that goes by hours, or null. */
export function dueNow(automation: Automation, state: { createdAt: Date; lastRunAt: Date | null; slot: string | null }, now: number): string | null {
  const { every, hours, days, time, timezone } = automation.when.schedule;
  if (every === "hours") return now - Number(state.lastRunAt ?? state.createdAt) >= hours * 60 * MINUTE ? "due" : null;
  const local = localNow(timezone, now);
  const [h = 0, m = 0] = time.split(":").map(Number);
  const late = local.minutes - (h * 60 + m);
  return late >= 0 && late < LATE_MINUTES && (!days.length || days.includes(local.day)) && state.slot !== local.date ? local.date : null;
}

/** Runs the ones that go by the clock. Called every half a minute. One server never waits for another. */
export async function runScheduled(client: Client, now = Date.now()): Promise<void> {
  const servers: Array<Promise<void>> = [];
  for (const guild of client.guilds.cache.values()) {
    if (!guild.available || scheduling.has(guild.id)) continue;
    // The rest get their turn in half a minute, which is well before they'd be too late.
    if (scheduling.size >= SCHEDULES_AT_ONCE) break;
    try {
      const due: Array<{ automation: Automation; slot: string }> = [];
      for (const automation of await runningAutomations(guild.id, await configManager.getEffectiveConfig(guild.id))) {
        if (automation.when.on !== "schedule") continue;
        const state = automationState(guild.id, automation.id) ?? patchAutomation(guild.id, automation.id, {}, new Date(now));
        const slot = dueNow(automation, state, now);
        if (slot) due.push({ automation, slot });
      }
      if (!due.length || scheduling.has(guild.id)) continue;
      scheduling.add(guild.id);
      servers.push(runDue(guild, due, now).finally(() => scheduling.delete(guild.id)));
    } catch (error) {
      log.warn(`Scheduled automations in ${guild.id} failed:`, error);
    }
  }
  await Promise.all(servers);
}

async function runDue(guild: Guild, due: ReadonlyArray<{ automation: Automation; slot: string }>, now: number): Promise<void> {
  for (const { automation, slot } of due) {
    try {
      const happening = { on: "schedule" as const, values: valuesOf(guild, {}, null, now) };
      // Its conditions are looked at once for each day, whether or not they're true.
      if (fits(automation, happening)) await run(guild, automation, happening, { slot });
      else patchAutomation(guild.id, automation.id, { slot, ...(slot === "due" ? { lastRunAt: new Date(now) } : {}) });
    } catch (error) {
      log.warn(`A scheduled automation in ${guild.id} failed:`, error);
    }
  }
}
