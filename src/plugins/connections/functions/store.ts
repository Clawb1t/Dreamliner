import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { zConnectionsConfig, maxAutomations, maxConnections, type Automation, type Connection, type ConnectionsConfig } from "../../../config/schemas/connections.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { configManager } from "../../../config/manager.js";
import { getDashboardBridgeSecret, resolveSiteUrl } from "../../../bridge/env.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";
import { hasPremium } from "../../../core/premiumStatus.js";
import { open, seal } from "../../../core/secretBox.js";
import { createWriteBatcher } from "../../../core/writeBatcher.js";
import { getDb } from "../../../db/client.js";
import { connectionActions, connectionDowntime, connectionEvents, connectionMessages, connectionOutbox, connections } from "../../../db/schema.js";

/**
 * Where connections keep their addresses and state. The state of every connection is held in memory,
 * because a check-in arrives about once a minute from each: those only mark it changed, and changes
 * are saved together every few seconds. What was last sent is only read when something needs it.
 */

export const PLUGIN = "connections";
const DAY = 86_400_000;
const EVENTS_DAYS = 14;
const EVENTS_EACH = 100;
const DOWNTIME_DAYS = 90;
/** How long an address outlives its connection, so undoing a delete doesn't break it. */
const REMOVED_DAYS = 30;
/** And how many of them a server can have. The oldest go first. */
const REMOVED_EACH = 50;

type Row = typeof connections.$inferSelect;
export type State = Omit<Row, "lastPayload">;
export type EventKind = (typeof connectionEvents.$inferSelect)["kind"];

const keyOf = (guildId: string, connectionId: string) => `${guildId}:${connectionId}`;
let states: Map<string, State> | null = null;
let byToken = new Map<string, State>();

const { lastPayload: _payload, ...STATE_COLUMNS } = {
  guildId: connections.guildId, connectionId: connections.connectionId, tokenHash: connections.tokenHash, tokenSealed: connections.tokenSealed,
  createdAt: connections.createdAt, lastSeenAt: connections.lastSeenAt, received: connections.received, lastPayload: connections.lastPayload,
  lastReceivedAt: connections.lastReceivedAt, status: connections.status, statusSince: connections.statusSince, alertedAt: connections.alertedAt,
  alertChannelId: connections.alertChannelId, alertMessageId: connections.alertMessageId, mutedUntil: connections.mutedUntil,
  lastError: connections.lastError, lastErrorAt: connections.lastErrorAt, removedAt: connections.removedAt,
  panelChannelId: connections.panelChannelId, panelMessageId: connections.panelMessageId,
};

export function allStates(): Map<string, State> {
  if (states) return states;
  states = new Map();
  byToken = new Map();
  for (const row of getDb().select(STATE_COLUMNS).from(connections).all()) {
    states.set(keyOf(row.guildId, row.connectionId), row);
    byToken.set(row.tokenHash, row);
  }
  return states;
}

/** Reads everything again from the database, after rows were removed some other way. */
export function forgetStates(guildId?: string): void {
  saver.flush();
  states = null;
  for (const forget of alsoForget) forget(guildId);
}
/** Run after rows went away without going through here. */
const alsoForget = new Set<(guildId?: string) => void>();
export const onForget = (forget: (guildId?: string) => void): void => void alsoForget.add(forget);

const saver = createWriteBatcher<string, { state: State; payload?: string }>({
  name: "connection state",
  intervalMs: 5_000,
  merge: (before, next) => ({ state: next.state, payload: next.payload ?? before.payload }),
  write: (entries) => {
    const db = getDb();
    for (const [, { state, payload }] of entries) {
      const { guildId, connectionId, tokenHash: _hash, tokenSealed: _sealed, createdAt: _created, ...rest } = state;
      db.update(connections)
        .set({ ...rest, ...(payload === undefined ? {} : { lastPayload: payload }) })
        .where(and(eq(connections.guildId, guildId), eq(connections.connectionId, connectionId)))
        .run();
    }
  },
});

/** Changes a connection's state now and saves it shortly. */
export function patchState(state: State, patch: Partial<State>, payload?: string): void {
  Object.assign(state, patch);
  saver.add(keyOf(state.guildId, state.connectionId), { state, payload });
}

export function lastPayloadOf(state: State): string | null {
  const waiting = saver.peek(keyOf(state.guildId, state.connectionId))?.payload;
  if (waiting !== undefined) return waiting;
  return (
    getDb()
      .select({ payload: connections.lastPayload })
      .from(connections)
      .where(and(eq(connections.guildId, state.guildId), eq(connections.connectionId, state.connectionId)))
      .get()?.payload ?? null
  );
}

// ── Addresses ───────────────────────────────────────────────────────────────

/** What the secret part of an address looks like, checked before anything is looked up. */
export const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Addresses are encrypted with a key made from the bridge's secret, so a copy of the database alone
 * isn't enough to post anywhere. If that secret changes they keep working, but can't be shown again.
 */
let sealKey: { from: string; key: Buffer } | null = null;
function keyForSealing(): Buffer {
  const secret = getDashboardBridgeSecret();
  // Without it the dashboard can't be reached, so nothing asks for an address either.
  if (!secret) throw new Error("DASHBOARD_BRIDGE_SECRET is needed to make connection addresses.");
  if (sealKey?.from !== secret) sealKey = { from: secret, key: Buffer.from(hkdfSync("sha256", secret, "", "dreamliner connections", 32)) };
  return sealKey.key;
}

export const sealText = (text: string): string => seal(text, keyForSealing());
export const openText = (sealed: string): string => open(sealed, keyForSealing());

const newToken = () => {
  const token = randomBytes(24).toString("base64url");
  return { tokenHash: hashOf(token), tokenSealed: seal(token, keyForSealing()) };
};

export function addressBase(): string {
  const own = process.env.CONNECTIONS_BASE_URL?.trim().replace(/\/+$/, "");
  return `${own || resolveSiteUrl()}/in`;
}

export function addressOf(state: State): string | null {
  try {
    return `${addressBase()}/${open(state.tokenSealed, keyForSealing())}`;
  } catch {
    return null;
  }
}

export function stateForToken(token: string): State | null {
  if (!TOKEN.test(token)) return null;
  allStates();
  return byToken.get(hashOf(token)) ?? null;
}

export function getState(guildId: string, connectionId: string): State | null {
  return allStates().get(keyOf(guildId, connectionId)) ?? null;
}

function createState(guildId: string, connectionId: string): State {
  const row: State = {
    guildId, connectionId, ...newToken(), createdAt: new Date(), lastSeenAt: null, received: 0, lastReceivedAt: null, status: "new", statusSince: null,
    alertedAt: null, alertChannelId: null, alertMessageId: null, mutedUntil: null, lastError: null, lastErrorAt: null, removedAt: null, panelChannelId: null, panelMessageId: null,
  };
  getDb().insert(connections).values(row).run();
  allStates().set(keyOf(guildId, connectionId), row);
  byToken.set(row.tokenHash, row);
  return row;
}

/** Stops the old address straight away. */
export function replaceAddress(state: State): void {
  const next = newToken();
  getDb().update(connections).set(next).where(and(eq(connections.guildId, state.guildId), eq(connections.connectionId, state.connectionId))).run();
  byToken.delete(state.tokenHash);
  Object.assign(state, next);
  byToken.set(state.tokenHash, state);
}

/** Gives every saved connection an address, and marks the ones that are gone. */
export function syncStates(guildId: string, saved: readonly Connection[]): Map<string, State> {
  const ids = new Set(saved.map((item) => item.id));
  const out = new Map<string, State>();
  for (const state of allStates().values()) {
    if (state.guildId !== guildId) continue;
    if (ids.has(state.connectionId)) {
      if (state.removedAt) patchState(state, { removedAt: null });
      out.set(state.connectionId, state);
    } else if (!state.removedAt) patchState(state, { removedAt: new Date() });
  }
  for (const id of ids) if (!out.has(id)) out.set(id, createState(guildId, id));
  const removed = [...allStates().values()].filter((state) => state.guildId === guildId && state.removedAt);
  if (removed.length > REMOVED_EACH) for (const state of removed.sort((a, b) => Number(b.removedAt) - Number(a.removedAt)).slice(REMOVED_EACH)) dropState(state);
  return out;
}

// ── Settings ────────────────────────────────────────────────────────────────

const parsed = new WeakMap<GuildConfig, ConnectionsConfig>();

function settingsIn(config: GuildConfig): ConnectionsConfig {
  let settings = parsed.get(config);
  if (!settings) parsed.set(config, (settings = parsePluginConfig(zConnectionsConfig, getPluginSettings(config, PLUGIN))));
  return settings;
}
export const connectionsIn = (config: GuildConfig): Connection[] => settingsIn(config).connections;
export const automationsIn = (config: GuildConfig): Automation[] => settingsIn(config).automations;

/** The automations that are on, within what the server's plan allows. */
export async function runningAutomations(guildId: string, config: GuildConfig): Promise<Automation[]> {
  const list = automationsIn(config);
  if (!list.length || !pluginEnabled(config, PLUGIN)) return [];
  const limit = list.length <= maxAutomations(false) ? list.length : maxAutomations(await hasPremium(guildId));
  return list.slice(0, limit).filter((item) => item.enabled && item.steps.length);
}

export type Refusal = "off" | "removed" | "paused" | "limit";

/** The connection as it's saved now, or why it isn't running. */
export async function runningConnection(guildId: string, connectionId: string): Promise<Connection | Refusal> {
  const config = await configManager.getEffectiveConfig(guildId);
  const list = connectionsIn(config);
  const index = list.findIndex((item) => item.id === connectionId);
  if (index < 0) return "removed";
  if (!pluginEnabled(config, PLUGIN)) return "off";
  if (!list[index]!.enabled) return "paused";
  if (index >= maxConnections(false) && index >= maxConnections(await hasPremium(guildId))) return "limit";
  return list[index]!;
}

// ── Activity ────────────────────────────────────────────────────────────────

/** How many each has logged since the last trim, so every connection is trimmed however busy the others are. */
const sinceTrim = new Map<string, number>();

export function logEvent(state: Pick<State, "guildId" | "connectionId">, kind: EventKind, summary: string, extra: { payload?: string | null; channelId?: string | null; messageId?: string | null } = {}): void {
  const db = getDb();
  db.insert(connectionEvents)
    .values({ guildId: state.guildId, connectionId: state.connectionId, at: new Date(), kind, summary: summary.slice(0, 300), payload: extra.payload?.slice(0, 8_100) ?? null, channelId: extra.channelId ?? null, messageId: extra.messageId ?? null })
    .run();
  // Trimmed now and then rather than every time.
  const key = keyOf(state.guildId, state.connectionId);
  const logged = sinceTrim.get(key) ?? 19;
  sinceTrim.set(key, (logged + 1) % 20);
  if (logged !== 19) return;
  const of = and(eq(connectionEvents.guildId, state.guildId), eq(connectionEvents.connectionId, state.connectionId));
  const oldest = db.select({ id: connectionEvents.id }).from(connectionEvents).where(of).orderBy(desc(connectionEvents.id)).limit(1).offset(EVENTS_EACH).get();
  if (oldest) db.delete(connectionEvents).where(and(of, sql`${connectionEvents.id} <= ${oldest.id}`)).run();
}

export const EVENTS_PAGE = 40;
export function listEvents(guildId: string, filter: { connectionIds: string[]; kinds?: EventKind[]; before?: number; limit?: number }) {
  if (!filter.connectionIds.length) return [];
  return getDb()
    .select()
    .from(connectionEvents)
    .where(
      and(
        eq(connectionEvents.guildId, guildId),
        inArray(connectionEvents.connectionId, filter.connectionIds),
        filter.kinds?.length ? inArray(connectionEvents.kind, filter.kinds) : undefined,
        filter.before ? lt(connectionEvents.id, filter.before) : undefined,
      ),
    )
    .orderBy(desc(connectionEvents.id))
    .limit(filter.limit ?? EVENTS_PAGE)
    .all();
}

// ── Time spent quiet ────────────────────────────────────────────────────────

export function startDowntime(state: State, at: Date): void {
  getDb().insert(connectionDowntime).values({ guildId: state.guildId, connectionId: state.connectionId, startedAt: at }).run();
}

export function endDowntime(state: State, at: Date): void {
  getDb()
    .update(connectionDowntime)
    .set({ endedAt: at })
    .where(and(eq(connectionDowntime.guildId, state.guildId), eq(connectionDowntime.connectionId, state.connectionId), isNull(connectionDowntime.endedAt)))
    .run();
}

export type Downtime = { startedAt: number; endedAt: number | null };
export function downtimeOf(guildId: string, connectionId: string, since: number): Downtime[] {
  return getDb()
    .select({ startedAt: connectionDowntime.startedAt, endedAt: connectionDowntime.endedAt })
    .from(connectionDowntime)
    .where(and(eq(connectionDowntime.guildId, guildId), eq(connectionDowntime.connectionId, connectionId), or(isNull(connectionDowntime.endedAt), gte(connectionDowntime.endedAt, new Date(since)))))
    .orderBy(desc(connectionDowntime.startedAt))
    .limit(500)
    .all()
    .map((row) => ({ startedAt: Number(row.startedAt), endedAt: row.endedAt ? Number(row.endedAt) : null }));
}

/** The share of `from` to `to` it wasn't quiet, or null when it wasn't running for any of it. */
export function uptime(downtime: readonly Downtime[], from: number, to: number): number | null {
  if (to <= from) return null;
  const quiet = downtime.reduce((sum, item) => sum + Math.max(0, Math.min(to, item.endedAt ?? to) - Math.max(from, item.startedAt)), 0);
  return Math.max(0, 1 - quiet / (to - from));
}

// ── Messages that keep updating ─────────────────────────────────────────────

/** More than anyone could follow in a channel, and a stop for a group that's different every time. */
export const MAX_GROUPS = 25;

export type LiveMessage = typeof connectionMessages.$inferSelect;
export const liveMessages = (guildId: string, connectionId: string): LiveMessage[] =>
  getDb().select().from(connectionMessages).where(and(eq(connectionMessages.guildId, guildId), eq(connectionMessages.connectionId, connectionId))).all();

export function saveLiveMessage(row: LiveMessage): void {
  const { guildId: _guild, connectionId: _connection, groupKey: _key, ...set } = row;
  getDb().insert(connectionMessages).values(row).onConflictDoUpdate({ target: [connectionMessages.guildId, connectionMessages.connectionId, connectionMessages.groupKey], set }).run();
}

export function forgetLiveMessage(row: LiveMessage): void {
  getDb().delete(connectionMessages).where(and(eq(connectionMessages.guildId, row.guildId), eq(connectionMessages.connectionId, row.connectionId), eq(connectionMessages.groupKey, row.groupKey))).run();
}

function dropState(state: State): void {
  const key = keyOf(state.guildId, state.connectionId);
  saver.discard(key);
  for (const table of [connections, connectionMessages, connectionEvents, connectionDowntime, connectionActions, connectionOutbox]) getDb().delete(table).where(and(eq(table.guildId, state.guildId), eq(table.connectionId, state.connectionId))).run();
  byToken.delete(state.tokenHash);
  sinceTrim.delete(key);
  allStates().delete(key);
  for (const forget of alsoForget) forget();
}

/** Deletes what's past its time. Run once an hour. */
export function pruneConnections(now = Date.now()): void {
  const db = getDb();
  db.delete(connectionEvents).where(lt(connectionEvents.at, new Date(now - EVENTS_DAYS * DAY))).run();
  db.delete(connectionDowntime).where(and(isNotNull(connectionDowntime.endedAt), lt(connectionDowntime.endedAt, new Date(now - DOWNTIME_DAYS * DAY)))).run();
  for (const state of [...allStates().values()]) if (state.removedAt && Number(state.removedAt) <= now - REMOVED_DAYS * DAY) dropState(state);
}
