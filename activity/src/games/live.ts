import { ctx, message, toast } from "../lib";

/*
 * The socket every live game uses (/api/rt): signs in with the game's name, reconnects with backoff
 * if the line drops, and hands each new room state to the page. The server sends the whole room on
 * every change, so the page only ever draws what it's given.
 */

export type LiveHandlers<V> = {
  /** A new room state (and who has the game open). */
  state: (view: V, watching: { id: string; name: string }[]) => void;
  /** The server refused the member (wrong server, game off, no permission). */
  fatal: (error: string) => void;
};

export type LiveConnection = { send: (msg: Record<string, unknown>) => void; close: () => void; hasState: () => boolean };

export function liveConnect<V>(game: "altitude" | "formation", on: LiveHandlers<V>): LiveConnection {
  let ws: WebSocket | null = null;
  let closed = false;
  let retries = 0;
  let gotState = false;

  function connect(): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/.proxy/api/rt`);
    ws = socket;
    socket.onopen = () =>
      socket.send(JSON.stringify({ t: "hello", game, token: ctx.token, guildId: ctx.guildId, channelId: ctx.channelId, instanceId: ctx.instanceId }));
    socket.onmessage = (event) => {
      let msg: { t: string; [k: string]: unknown };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.t === "hello") retries = 0;
      else if (msg.t === "state") {
        gotState = true;
        on.state(msg.view as V, (msg.watching as { id: string; name: string }[]) ?? []);
      } else if (msg.t === "error") toast(String(msg.error));
      else if (msg.t === "fatal") {
        closed = true;
        socket.close();
        on.fatal(String(msg.error));
      }
    };
    socket.onclose = () => {
      if (closed || ws !== socket) return;
      retries++;
      if (retries > 6) {
        message("Lost connection", "Couldn't reach the game. Close it and open it again.");
        return;
      }
      if (gotState) toast("Reconnecting…");
      window.setTimeout(() => !closed && connect(), Math.min(8000, 500 * 2 ** retries));
    };
  }

  connect();
  return {
    send: (msg) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    },
    close: () => {
      closed = true;
      ws?.close();
    },
    hasState: () => gotState,
  };
}
