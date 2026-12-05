import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { PermissionFlagsBits, type Client } from "discord.js";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { minigamePartyStats } from "../db/schema.js";
import { getLogger } from "../core/logger.js";
import { userForToken } from "./auth.js";
import { requireGame } from "./api.js";
import { PartyRoom, type Player } from "../plugins/minigames/altitude/party.js";
import { judgeAnswer, recordAnswer } from "../plugins/minigames/altitude/judge.js";
import { climbNumber, promptsForDay, randomPrompts } from "../plugins/minigames/altitude/game.js";
import { altitudePartyResultsMessage } from "../plugins/minigames/functions.js";

/*
 * Altitude party mode (and future live games) over a WebSocket at /api/rt (Discord proxies it like any other request). The page
 * signs in with its first message; after that every player in the same Activity instance (one
 * channel's running Activity) shares one Room. The server sends the room's whole state on every
 * change, coalesced, and never anything secret (the gate's closing time stays on the server).
 */

const log = getLogger("activity");

const INSTANCE_ID = /^[A-Za-z0-9:_-]{1,120}$/;
const SNOWFLAKE = /^\d{17,20}$/;
const IDLE_ROOM_MS = 5 * 60_000;
const MAX_MESSAGE_BYTES = 1024;

type Conn = { ws: WebSocket; userId: string; name: string; room: Hub | null; tokens: number; last: number };

type Hub = { room: PartyRoom; conns: Set<Conn>; flushQueued: boolean; emptySince: number | null; shareResults: boolean };

const hubs = new Map<string, Hub>();

function send(ws: WebSocket, message: unknown) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function flush(hub: Hub) {
  hub.flushQueued = false;
  const view = hub.room.view();
  const watching = [...new Map([...hub.conns].map((c) => [c.userId, c.name])).entries()].map(([id, name]) => ({ id, name }));
  const payload = JSON.stringify({ t: "state", view, watching });
  for (const c of hub.conns) if (c.ws.readyState === c.ws.OPEN) c.ws.send(payload);
}

function queueFlush(hub: Hub) {
  if (hub.flushQueued) return;
  hub.flushQueued = true;
  setImmediate(() => flush(hub));
}

async function recordResults(guildId: string, players: Player[], winnerId: string) {
  const db = getDb();
  const now = new Date();
  for (const p of players) {
    await db
      .insert(minigamePartyStats)
      .values({ guildId, userId: p.id, game: "altitude-party", played: 1, wins: p.id === winnerId ? 1 : 0, updatedAt: now })
      .onConflictDoUpdate({
        target: [minigamePartyStats.guildId, minigamePartyStats.userId, minigamePartyStats.game],
        set: { played: sql`${minigamePartyStats.played} + 1`, wins: sql`${minigamePartyStats.wins} + ${p.id === winnerId ? 1 : 0}`, updatedAt: now },
      });
  }
}

async function postResults(client: Client, hub: Hub, result: { winnerId: string; players: Player[]; rounds: number }) {
  if (!hub.shareResults || result.players.length < 2) return;
  const guild = client.guilds.cache.get(hub.room.guildId);
  const channel = guild ? await guild.channels.fetch(hub.room.channelId).catch(() => null) : null;
  const me = guild?.members.me;
  if (!channel || !channel.isTextBased() || !me) return;
  if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return;
  await channel.send(altitudePartyResultsMessage(guild!, result)).catch((error: unknown) => log.warn("Couldn't post Altitude party results:", error));
}

function hubFor(client: Client, instanceId: string, guildId: string, channelId: string, shareResults: boolean): Hub {
  const existing = hubs.get(instanceId);
  if (existing) return existing;
  const today = new Set(promptsForDay(climbNumber()).map((p) => p.id));
  const hub: Hub = {
    conns: new Set(),
    flushQueued: false,
    emptySince: null,
    shareResults,
    room: undefined as unknown as PartyRoom,
  };
  hub.room = new PartyRoom(instanceId, guildId, channelId, {
    judge: judgeAnswer,
    record: recordAnswer,
    // Never today's solo prompts, so a party can't spoil the daily climb.
    pickPrompt: (exclude) => randomPrompts(1, new Set([...exclude, ...today]))[0] ?? null,
    onChange: () => queueFlush(hub),
    onFinish: (result) => {
      void recordResults(guildId, result.players, result.winnerId).catch((error: unknown) => log.warn("Couldn't save Altitude party results:", error));
      void postResults(client, hub, result);
    },
  });
  hubs.set(instanceId, hub);
  return hub;
}

/** Messages per connection: a small bucket that refills ten a second. */
function allow(conn: Conn): boolean {
  const now = Date.now();
  conn.tokens = Math.min(20, conn.tokens + ((now - conn.last) / 1000) * 10);
  conn.last = now;
  if (conn.tokens < 1) return false;
  conn.tokens -= 1;
  return true;
}

async function hello(client: Client, conn: Conn, msg: Record<string, unknown>) {
  const token = typeof msg.token === "string" ? msg.token : "";
  const user = token ? await userForToken(token) : null;
  if (!user) return send(conn.ws, { t: "fatal", error: "Sign in again: close the game and open it." });
  const instanceId = typeof msg.instanceId === "string" && INSTANCE_ID.test(msg.instanceId) ? msg.instanceId : null;
  const channelId = typeof msg.channelId === "string" && SNOWFLAKE.test(msg.channelId) ? msg.channelId : null;
  if (!instanceId || !channelId) return send(conn.ws, { t: "fatal", error: "Open the game from a channel to play." });
  const access = await requireGame(client, user, msg.guildId, "altitude");
  if (!access.ok) return send(conn.ws, { t: "fatal", error: (access.result.body as { error?: string }).error ?? "You can't play here." });

  const hub = hubFor(client, instanceId, access.guild.id, channelId, access.shareResults);
  if (hub.room.guildId !== access.guild.id) return send(conn.ws, { t: "fatal", error: "This game belongs to another server." });
  conn.userId = user.id;
  conn.name = access.member.displayName || user.globalName || user.username;
  conn.room = hub;
  hub.conns.add(conn);
  hub.emptySince = null;
  hub.room.connect(conn.userId, conn.name);
  send(conn.ws, { t: "hello", you: { id: conn.userId, name: conn.name } });
  queueFlush(hub);
}

async function handle(client: Client, conn: Conn, raw: string) {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    msg = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (msg.t === "hello") {
    if (!conn.room) await hello(client, conn, msg);
    return;
  }
  const hub = conn.room;
  if (!hub) return;
  const room = hub.room;
  const id = conn.userId;
  let error: string | null = null;
  switch (msg.t) {
    case "join":
      error = room.join(id, conn.name);
      break;
    case "leave":
      error = room.leave(id);
      break;
    case "settings":
      error = room.configure(id, { seats: msg.seats, fuse: msg.fuse });
      break;
    case "start":
      error = room.start(id);
      break;
    case "again":
      error = room.again(id);
      break;
    case "type":
      room.type(id, typeof msg.text === "string" ? msg.text : "");
      break;
    case "answer":
      error = await room.answer(id, typeof msg.text === "string" ? msg.text : "");
      break;
    default:
      return;
  }
  if (error) send(conn.ws, { t: "error", error });
}

/** Attaches the WebSocket endpoint to the Activity's HTTP(S) server. */
export function attachRealtime(server: import("node:http").Server | import("node:https").Server, client: Client) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://activity.local").pathname.replace(/^\/\.proxy(?=\/)/, "");
    if (path !== "/api/rt") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    const conn: Conn = { ws, userId: "", name: "", room: null, tokens: 20, last: Date.now() };
    // Must sign in within 10 seconds.
    const signIn = setTimeout(() => {
      if (!conn.room) ws.close(4001, "sign in");
    }, 10_000);
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 25_000);

    ws.on("message", (data) => {
      if (!allow(conn)) return;
      void handle(client, conn, data.toString()).catch((error: unknown) => log.error("Realtime message error:", error));
    });
    ws.on("close", () => {
      clearTimeout(signIn);
      clearInterval(ping);
      const hub = conn.room;
      if (!hub) return;
      hub.conns.delete(conn);
      // Another tab of the same member may still be open.
      if (![...hub.conns].some((c) => c.userId === conn.userId)) hub.room.disconnect(conn.userId);
      if (hub.conns.size === 0) hub.emptySince = Date.now();
      queueFlush(hub);
    });
  });

  // Drop rooms nobody has been in for a while.
  setInterval(() => {
    const now = Date.now();
    for (const [id, hub] of hubs) {
      if (hub.conns.size === 0 && hub.emptySince && now - hub.emptySince > IDLE_ROOM_MS) {
        hub.room.dispose();
        hubs.delete(id);
      }
    }
  }, 60_000).unref();
}
