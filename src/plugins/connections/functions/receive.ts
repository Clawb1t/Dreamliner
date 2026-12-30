import type { Client, Guild } from "discord.js";
import type { Connection } from "../../../config/schemas/connections.js";
import { SlidingWindowLimiter } from "../../../bridge/rateLimit.js";
import { getLogger } from "../../../core/logger.js";
import { arrivedLooksBack, happened } from "./automations.js";
import { comeBack, healthCode, heardSomething } from "./checkins.js";
import { DeliveryError, hashPost, postMessage, toDeliveryError, updateMessage, type Delivered, type Outgoing } from "./deliver.js";
import { PayloadError, basicsOf, keepPayload, parseKept, readPayload, type Received } from "./payload.js";
import { renderMessage, valuesFor, withRule } from "./render.js";
import { decide, needsPrevious } from "./rules.js";
import { lastPayloadOf, logEvent, patchState, runningConnection, stateForToken, type Refusal, type State } from "./store.js";
import { fill, type Values } from "./template.js";

/**
 * What happens when something is sent to a connection's address:
 *
 *   POST <address>         show it (JSON, a form, text or a picture)
 *   any  <address>/ping    only say "still here"; nothing is posted
 *   any  <address>/send    the same as POST, for devices that can only open a link (?message=...)
 *
 * The secret in the address is the only thing that lets anyone in, so an address that doesn't exist
 * always gets the same answer, and nothing about a connection is given away to someone without one.
 */

const log = getLogger("connections");

export type Incoming = {
  token: string;
  action: string;
  method: string;
  contentType: string;
  headers: Record<string, string>;
  query: URLSearchParams;
  ip: string;
  /** How big the body says it is, so there's room for it before it's read. */
  size: number;
  /** Read only once the address is known to be real. */
  readBody: () => Promise<Buffer>;
};
export type Reply = { status: number; json: Record<string, unknown>; retryAfter?: number };

const MINUTE = 60_000;
/** Posting is far slower than this; check-ins and live updates can come more often. */
const PER_CONNECTION = new SlidingWindowLimiter(60, MINUTE);
const PINGS = new SlidingWindowLimiter(120, MINUTE);
/** Every connection in a server together, so many of them can't add up to a flood. */
const PER_SERVER = new SlidingWindowLimiter(300, MINUTE);
/** Check-ins are counted apart, so one busy address can't make the others look quiet. */
const PINGS_PER_SERVER = new SlidingWindowLimiter(1_500, MINUTE);
/** Addresses that don't exist, for each sender. They're far too long to guess; this just stops the noise. */
const WRONG = new SlidingWindowLimiter(60, MINUTE);

/**
 * How much of what's been sent is held in memory at once, while it's read and while Discord takes it.
 * Each server has its own share, so a flood of pictures in one can't use up everyone's.
 */
const HELD_EACH_SERVER = 24 * 1024 * 1024;
const HELD_IN_ALL = 128 * 1024 * 1024;
const HELD_EACH_CONNECTION = 40;
const held = { bytes: 0, by: new Map<string, number>() };
const add = (key: string, amount: number) => {
  const next = (held.by.get(key) ?? 0) + amount;
  if (next > 0) held.by.set(key, next);
  else held.by.delete(key);
};
type Hold = { release: () => void; later: boolean };

function hold(guildId: string, connectionKey: string, size: number): Hold | null {
  // Even the smallest thing takes some room.
  const bytes = size + 2_048;
  if (held.bytes + bytes > HELD_IN_ALL || (held.by.get(guildId) ?? 0) + bytes > HELD_EACH_SERVER || (held.by.get(connectionKey) ?? 0) >= HELD_EACH_CONNECTION) return null;
  const count = (sign: 1 | -1) => {
    held.bytes += sign * bytes;
    add(guildId, sign * bytes);
    add(connectionKey, sign);
  };
  count(1);
  let released = false;
  return {
    later: false,
    release: () => {
      if (!released) count(-1);
      released = true;
    },
  };
}
export const heldBytes = (): number => held.bytes;

const reply = (status: number, json: Record<string, unknown>): Reply => ({ status, json: { ok: status < 400, ...json } });
const slowDown = (retryAfterMs: number): Reply => ({ ...reply(429, { error: "Too many requests. Slow down a little." }), retryAfter: Math.ceil(retryAfterMs / 1000) });
const NOT_FOUND = () => reply(404, { error: "There's nothing at this address. It may have been replaced or deleted." });
const REFUSED: Record<Refusal, string> = {
  off: "Connections are turned off in this server.",
  removed: "",
  paused: "This connection is turned off.",
  limit: "This connection is paused, because the server is over its limit.",
};

/** Chat apps open links people paste to show a preview. That must never count as a message. */
const PREVIEWS = /(?:discord|slack|twitter|telegram|linkedin|google|bing|yandex|apple|redditbot|duckduck)bot|slack-imgproxy|facebookexternalhit|whatsapp|embedly|skypeuripreview|mastodon|redditbot/i;

export async function receive(client: Client, input: Incoming): Promise<Reply> {
  if (input.token === "health") return reply(200, { code: healthCode });
  const state = stateForToken(input.token);
  if (!state) {
    const wrong = WRONG.take(input.ip || "unknown");
    return wrong.ok ? NOT_FOUND() : slowDown(wrong.retryAfterMs);
  }
  heardSomething();
  const guild = client.guilds.cache.get(state.guildId);
  if (!guild || state.removedAt) return NOT_FOUND();
  const { method, action } = input;
  if (action !== "" && action !== "ping" && action !== "send") return reply(404, { error: "Send to the address itself, or add /ping to only check in." });

  const opened = method === "GET" || method === "HEAD";
  if (!opened && method !== "POST" && method !== "PUT") return reply(405, { error: "Use POST." });
  if (action === "" && opened) return reply(405, { error: "This address works. Send a POST request to it to post something, or open it with /ping on the end to only check in." });
  if (opened && PREVIEWS.test(input.headers["user-agent"] ?? "")) return reply(403, { error: "Link previews don't count." });

  const key = `${state.guildId}:${state.connectionId}`;
  const connection = await runningConnection(state.guildId, state.connectionId);
  if (connection === "removed") return NOT_FOUND();
  if (typeof connection === "string") return reply(409, { error: REFUSED[connection] });

  // Too much is still a sign of life. The server's share is only used by what this address may send.
  const own = (action === "ping" ? PINGS : PER_CONNECTION).take(key);
  const allowed = own.ok ? (action === "ping" ? PINGS_PER_SERVER : PER_SERVER).take(state.guildId) : own;
  if (!allowed.ok) {
    seen(guild, connection, state);
    return slowDown(allowed.retryAfterMs);
  }
  if (action === "ping") {
    seen(guild, connection, state);
    return reply(200, { message: "Checked in." });
  }
  const room = hold(state.guildId, key, opened ? 0 : input.size);
  if (!room) {
    seen(guild, connection, state);
    return slowDown(5_000);
  }
  try {
    return await take(client, guild, connection, state, input, opened, room);
  } finally {
    if (!room.later) room.release();
  }
}

async function take(client: Client, guild: Guild, connection: Connection, state: State, input: Incoming, opened: boolean, room: Hold): Promise<Reply> {
  let received: Received;
  try {
    received = await readPayload({ contentType: input.contentType, body: opened ? Buffer.alloc(0) : await input.readBody(), query: input.query, headers: input.headers });
  } catch (error) {
    if (!(error instanceof PayloadError)) throw error;
    // It's still a sign of life, just not one that can be shown.
    seen(guild, connection, state);
    logEvent(state, "failed", error.message);
    return reply(error.status, { error: error.message });
  }
  seen(guild, connection, state);
  return show(client, guild, connection, state, received, room);
}

function seen(guild: Guild, connection: Connection, state: State): void {
  const now = new Date();
  const wasDown = state.status === "down";
  patchState(state, { lastSeenAt: now, ...(state.status === "new" ? { status: "up" as const, statusSince: now } : {}) });
  if (wasDown) void comeBack(guild, connection, state).catch((error: unknown) => log.warn("Saying a connection is back failed:", error));
}

// ── Showing it ──────────────────────────────────────────────────────────────

/** Edits to one message are kept this far apart, which is as fast as Discord takes them. */
const EDIT_GAP_MS = 5_000;
const WAITING_MAX = 10;

type Lane = { waiting: number; tail: Promise<unknown>; postedAt: number; lastHash: string };
type LiveLane = { busy: boolean; at: number; next: { work: () => Promise<void>; room: Hold } | null; timer: NodeJS.Timeout | null };
const lanes = new Map<string, Lane>();
const live = new Map<string, LiveLane>();

/** Forgets the ones that have been still for a while. */
export function pruneLanes(now = Date.now()): void {
  for (const [key, lane] of lanes) if (!lane.waiting && now - lane.postedAt > 86_400_000) lanes.delete(key);
  for (const [key, lane] of live) if (!lane.busy && !lane.next && now - lane.at > 3_600_000) live.delete(key);
}

export type Prepared = { out: Outgoing; group: string; show: boolean; rule: string | null };

/** Works out what to post without posting it. The dashboard's preview uses the same steps. */
export function prepare(guild: Guild, connection: Connection, received: Received, options: { count: number; previous: string | null; now?: Date; preview?: boolean }): Prepared {
  const context = { guild, connection, now: options.now ?? new Date(), data: received.data, event: received.event, count: options.count, pictureUrl: received.picture ? `attachment://${received.picture.name}` : null, preview: options.preview };
  const values = valuesFor(context);
  const before: Values | null = options.previous === null ? null : valuesFor({ ...context, data: parseKept(options.previous) });
  const { rule, show } = decide(connection, values, before);
  const message = withRule(connection.message, rule);
  return {
    out: { guild, connection, message, post: renderMessage(message, context, values), channelId: rule?.channel_id || connection.channel_id, values, picture: received.picture },
    group: connection.mode === "update" ? fill(connection.group_by, values).trim().slice(0, 100) : "",
    show,
    rule: rule ? rule.name || "a rule" : null,
  };
}

async function show(client: Client, guild: Guild, connection: Connection, state: State, received: Received, room: Hold): Promise<Reply> {
  const previous = needsPrevious(connection) || (await arrivedLooksBack(guild.id, connection.id)) ? lastPayloadOf(state) : null;
  const prepared = prepare(guild, connection, received, { count: state.received + 1, previous });
  const payload = keepPayload(received.data);
  patchState(state, { received: state.received + 1, lastReceivedAt: new Date() }, payload);
  // Whether or not it's shown: an automation has conditions of its own.
  const { values } = prepared.out;
  const automations = happened(guild, { on: "arrived", connectionId: connection.id, values, before: previous === null ? null : { known: { ...values.known, ...basicsOf(parseKept(previous)) }, data: parseKept(previous) } });
  const answer = await place(client, connection, state, prepared, payload, room);
  // What it asked for is part of the answer, as long as that doesn't take long.
  let settled = false;
  void automations.finally(() => (settled = true));
  const results = await Promise.race([automations, new Promise<[]>((resolve) => setTimeout(resolve, 8_000, []).unref())]);
  // What arrived stays in memory until its automations are done, so it keeps counting until then.
  if (!settled && !room.later) {
    room.later = true;
    void automations.finally(room.release);
  }
  return results.length ? { ...answer, json: { ...answer.json, results } } : answer;
}

async function place(client: Client, connection: Connection, state: State, prepared: Prepared, payload: string, room: Hold): Promise<Reply> {
  if (!prepared.show) {
    logEvent(state, "skipped", prepared.rule ? `Left out by “${prepared.rule}”.` : "Left out, because no rule fits it.", { payload });
    return reply(200, { posted: false, message: "Received, and left out by your rules." });
  }

  const done = (sent: Delivered) => {
    if (state.lastError) patchState(state, { lastError: null, lastErrorAt: null });
    const how = sent.what === "posted" ? "Posted" : sent.what === "updated" ? "Updated the message" : "Nothing had changed";
    logEvent(state, sent.what === "posted" ? "posted" : sent.what === "updated" ? "updated" : "skipped", `${how} in #${sent.channelName}${prepared.rule ? `, using “${prepared.rule}”` : ""}.`, { payload, channelId: sent.channelId, messageId: sent.messageId });
  };
  const failed = (error: unknown): DeliveryError => {
    const reason = toDeliveryError(error);
    if (!(error instanceof DeliveryError)) log.warn(`Connection ${state.guildId}/${state.connectionId} failed:`, error);
    patchState(state, { lastError: reason.message, lastErrorAt: new Date() });
    logEvent(state, "failed", reason.message, { payload });
    return reason;
  };
  return connection.mode === "update"
    ? showLive(client, connection, `${state.guildId}:${state.connectionId}`, prepared, room, done, failed)
    : showNew(client, connection, state, prepared, payload, done, failed);
}

/** A new message each time, one after another. */
async function showNew(client: Client, connection: Connection, state: State, prepared: Prepared, payload: string, done: (sent: Delivered) => void, failed: (error: unknown) => DeliveryError): Promise<Reply> {
  const key = `${state.guildId}:${state.connectionId}`;
  const lane = lanes.get(key) ?? { waiting: 0, tail: Promise.resolve(), postedAt: 0, lastHash: "" };
  lanes.set(key, lane);
  const now = Date.now();
  const hash = hashPost(prepared.out.post);
  const gap = connection.limits.min_gap_seconds * 1000;
  const why = gap && now - lane.postedAt < gap ? "Left out, because the last message was too recent." : connection.limits.skip_repeats && !prepared.out.picture && lane.lastHash === hash ? "Left out, because it says the same as the last one." : null;
  if (why) {
    logEvent(state, "skipped", why, { payload });
    return reply(200, { posted: false, message: why });
  }
  if (lane.waiting >= WAITING_MAX) return slowDown(5_000);
  // Taken before it's posted, so two at the same moment can't both get through.
  const before = { postedAt: lane.postedAt, lastHash: lane.lastHash };
  Object.assign(lane, { postedAt: now, lastHash: hash });
  lane.waiting++;
  const work = lane.tail.then(() => postMessage(client, prepared.out));
  lane.tail = work.catch(() => null);
  try {
    const sent = await work;
    done(sent);
    return reply(200, { posted: true, message: "Posted.", message_id: sent.messageId });
  } catch (error) {
    if (lane.postedAt === now) Object.assign(lane, before);
    return reply(422, { error: failed(error).message });
  } finally {
    lane.waiting--;
  }
}

/** One message that keeps updating. When updates come faster than Discord takes them, only the newest matters. */
async function showLive(client: Client, connection: Connection, key: string, prepared: Prepared, room: Hold, done: (sent: Delivered) => void, failed: (error: unknown) => DeliveryError): Promise<Reply> {
  const id = `${key}:${prepared.group}`;
  const lane: LiveLane = live.get(id) ?? { busy: false, at: 0, next: null, timer: null };
  live.set(id, lane);
  let problem: DeliveryError | null = null;
  const work = async () => {
    lane.busy = true;
    lane.at = Date.now();
    try {
      done(await updateMessage(client, prepared.out, prepared.group, connection.move_to_bottom));
    } catch (error) {
      problem = failed(error);
    } finally {
      lane.busy = false;
      if (lane.next) later();
    }
  };
  const later = () => {
    if (lane.timer) return;
    lane.timer = setTimeout(() => {
      lane.timer = null;
      const next = lane.next;
      lane.next = null;
      if (next) void next.work().finally(next.room.release);
    }, Math.max(0, lane.at + EDIT_GAP_MS - Date.now()));
    lane.timer.unref();
  };
  if (lane.busy || lane.timer || Date.now() - lane.at < EDIT_GAP_MS) {
    // Only the newest waits; the one it replaces is let go of.
    lane.next?.room.release();
    room.later = true;
    lane.next = { work, room };
    if (!lane.busy) later();
    return reply(202, { posted: true, message: "Received. The message will update in a moment." });
  }
  await work();
  return problem ? reply(422, { error: (problem as DeliveryError).message }) : reply(200, { posted: true, message: "Updated." });
}
