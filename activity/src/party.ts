import { icon } from "./icons";
import { app, avatar, ctx, dialog, el, leavePage, loading, logo, message, onLeave, toast, type Session } from "./lib";
import { altitude, modeSwitch, tierChip, type Tier } from "./altitude";

/*
 * Altitude party: everyone in this channel's Activity plays together over one WebSocket. The server
 * sends the whole room on every change; this page only draws it and sends what the member does.
 */

type Player = { id: string; name: string; seats: number; upgrade: number; out: boolean; connected: boolean; answers: number; rareAnswers: number };
type FeedItem =
  | { kind: "answer"; userId: string; text: string; tier: Tier; points: number }
  | { kind: "reject"; userId: string; text: string }
  | { kind: "gate"; userId: string; seatsLeft: number }
  | { kind: "upgrade"; userId: string }
  | { kind: "out"; userId: string }
  | { kind: "round"; prompt: string };
type View = {
  phase: "lobby" | "playing" | "over";
  hostId: string | null;
  settings: { seats: number; fuse: "short" | "normal" | "long" };
  players: Player[];
  order: string[];
  holderId: string | null;
  prompt: string | null;
  round: number;
  urgency: number;
  between: boolean;
  judging: boolean;
  draft: string;
  used: string[];
  feed: FeedItem[];
  winnerId: string | null;
};

const UPGRADE_AT = 200;
const TIER_NAMES: Record<Tier, string> = { runway: "Runway", holding: "Holding pattern", cruising: "Cruising", high: "High altitude", stratosphere: "Stratosphere", space: "Edge of space" };
const GATE: [string, string][] = [
  ["Boarding", "Plenty of time. Keep it moving."],
  ["Final boarding", "The gate's getting closer."],
  ["Gate closing", "Don't be the one holding the turn."],
  ["Final call", "Any second now."],
];
const FUSES: [View["settings"]["fuse"], string][] = [
  ["short", "Short"],
  ["normal", "Normal"],
  ["long", "Long"],
];

export function party(session: Session): void {
  leavePage();
  app.replaceChildren(loading());
  const me = session.user.id;
  let ws: WebSocket | null = null;
  let view: View | null = null;
  let watching: { id: string; name: string }[] = [];
  let closed = false;
  let retries = 0;
  let typeTimer = 0;
  let wasHolder = false;
  let lastFeedLength = 0;

  const body = el("div", { class: "party-body" });
  const header = el(
    "header",
    { class: "top" },
    el("div", { class: "brand" }, logo(), el("div", {}, el("h1", { textContent: "Altitude party" }), el("p", { class: "muted", textContent: session.guild.name }))),
    el("div", { class: "top-actions" }, modeSwitch("party", session), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => help() }, icon("help", 16), "How to play")),
  );

  const send = (msg: Record<string, unknown>) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  function connect(): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/.proxy/api/rt`);
    ws = socket;
    socket.onopen = () => socket.send(JSON.stringify({ t: "hello", token: ctx.token, guildId: ctx.guildId, channelId: ctx.channelId, instanceId: ctx.instanceId }));
    socket.onmessage = (event) => {
      let msg: { t: string; [k: string]: unknown };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.t === "hello") retries = 0;
      else if (msg.t === "state") {
        view = msg.view as View;
        watching = msg.watching as typeof watching;
        draw();
      } else if (msg.t === "error") toast(String(msg.error));
      else if (msg.t === "fatal") {
        closed = true;
        socket.close();
        message("Couldn't join the party", String(msg.error), el("button", { class: "btn btn-ghost", type: "button", onclick: () => altitude(session) }, "Play solo instead"));
      }
    };
    socket.onclose = () => {
      if (closed || ws !== socket) return;
      retries++;
      if (retries > 6) {
        message("Lost connection", "Couldn't reach the party. Close the game and open it again.");
        return;
      }
      if (view) toast("Reconnecting…");
      window.setTimeout(() => !closed && connect(), Math.min(8000, 500 * 2 ** retries));
    };
  }

  onLeave(() => {
    closed = true;
    ws?.close();
    window.clearTimeout(typeTimer);
  });

  const nameOf = (id: string | null) => view?.players.find((p) => p.id === id)?.name ?? watching.find((w) => w.id === id)?.name ?? "Someone";

  function seats(p: Player, max: number): HTMLElement {
    const out = el("span", { class: "seats", ariaLabel: `${p.seats} seat${p.seats === 1 ? "" : "s"} left` } as Partial<HTMLSpanElement>);
    for (let i = 0; i < Math.max(max, p.seats); i++) out.append(el("i", { class: i < p.seats ? "on" : "" }));
    return out;
  }

  // --- Lobby --------------------------------------------------------------------------------------

  function drawLobby(v: View): void {
    const joined = v.players.some((p) => p.id === me);
    const host = v.hostId === me;
    const ready = v.players.filter((p) => p.connected).length;
    const watchers = watching.filter((w) => !v.players.some((p) => p.id === w.id));

    const seatPicker = el(
      "div",
      { class: "seg" },
      ...[1, 2, 3, 4, 5].map((n) =>
        el("button", { class: `seg-btn${v.settings.seats === n ? " on" : ""}`, type: "button", disabled: !host, textContent: String(n), onclick: () => send({ t: "settings", seats: n }) }),
      ),
    );
    const fusePicker = el(
      "div",
      { class: "seg" },
      ...FUSES.map(([f, label]) =>
        el("button", { class: `seg-btn${v.settings.fuse === f ? " on" : ""}`, type: "button", disabled: !host, textContent: label, onclick: () => send({ t: "settings", fuse: f }) }),
      ),
    );

    body.replaceChildren(
      el(
        "section",
        { class: "party-lobby" },
        el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon" }, icon("people", 26))),
        el("h2", { class: "alt-title", textContent: "Party lobby" }),
        el("p", { class: "muted alt-lede", textContent: "Take turns naming answers before the gate closes. Whoever's holding the turn when it shuts loses a seat. Last one with a seat wins." }),
        el(
          "div",
          { class: "alt-actions" },
          joined
            ? el("button", { class: "btn btn-ghost", type: "button", onclick: () => send({ t: "leave" }) }, icon("leave", 16), "Leave")
            : el("button", { class: "btn btn-accent", type: "button", onclick: () => send({ t: "join" }) }, icon("people", 16), "Join the game"),
          host
            ? el("button", { class: "btn btn-accent", type: "button", disabled: ready < 2, onclick: () => send({ t: "start" }) }, icon("play", 16), ready < 2 ? "Needs two players" : "Start")
            : null,
        ),
        v.hostId && !host ? el("p", { class: "muted alt-small", textContent: `${nameOf(v.hostId)} is hosting and will start the game.` }) : null,
      ),
      el(
        "section",
        { class: "party-side" },
        el("h2", { class: "section-title" }, icon("people", 18), `Players ${v.players.length}/12`),
        v.players.length
          ? el(
              "ul",
              { class: "players" },
              ...v.players.map((p) =>
                el(
                  "li",
                  { class: p.id === me ? "me" : "" },
                  avatar(p.id, p.name),
                  el("span", { class: "player-name", textContent: p.name }),
                  p.id === v.hostId ? el("span", { class: "chip chip-sm" }, icon("crown", 12), "Host") : null,
                ),
              ),
            )
          : el("p", { class: "muted", textContent: "Nobody's joined yet." }),
        watchers.length ? el("p", { class: "muted alt-small", textContent: `Watching: ${watchers.map((w) => w.name).join(", ")}` }) : null,
        el("h2", { class: "section-title" }, icon("settings", 18), "Settings"),
        el("div", { class: "setting" }, el("span", {}, el("strong", { textContent: "Seats" }), el("span", { class: "muted", textContent: "Lives per player" })), seatPicker),
        el("div", { class: "setting" }, el("span", {}, el("strong", { textContent: "Gate timer" }), el("span", { class: "muted", textContent: "Round length" })), fusePicker),
        !host ? el("p", { class: "muted alt-small", textContent: "Only the host can change these." }) : null,
      ),
    );
  }

  // --- Playing ------------------------------------------------------------------------------------

  function feedLine(item: FeedItem): HTMLElement | null {
    switch (item.kind) {
      case "answer":
        return el("li", {}, el("strong", { textContent: nameOf(item.userId) }), el("span", { textContent: item.text }), tierChip(item.tier, TIER_NAMES[item.tier]));
      case "reject":
        return el("li", { class: "muted" }, el("strong", { textContent: nameOf(item.userId) }), el("span", { class: "struck", textContent: item.text }));
      case "gate":
        return el("li", { class: "feed-gate" }, icon("clock", 14), `Gate closed on ${nameOf(item.userId)}. ${item.seatsLeft} seat${item.seatsLeft === 1 ? "" : "s"} left.`);
      case "upgrade":
        return el("li", { class: "feed-upgrade" }, icon("climb", 14), `${nameOf(item.userId)} earned a seat back.`);
      case "out":
        return el("li", { class: "feed-gate" }, `${nameOf(item.userId)} missed the flight.`);
      case "round":
        return el("li", { class: "feed-round" }, item.prompt);
    }
  }

  function drawPlaying(v: View): void {
    const holder = v.holderId;
    const mine = holder === me && !v.between;
    const maxSeats = v.settings.seats;
    const lastGate = [...v.feed].reverse().find((f) => f.kind === "gate") as Extract<FeedItem, { kind: "gate" }> | undefined;
    const [gateName, gateLine] = GATE[Math.max(0, Math.min(3, v.urgency))];
    const ordered = v.order.map((id) => v.players.find((p) => p.id === id)).filter((p): p is Player => !!p);

    const turn = v.between
      ? el("div", { class: "party-turn between" }, el("strong", { textContent: lastGate ? `Gate closed on ${nameOf(lastGate.userId)}` : "Gate closed" }), el("span", { class: "muted", textContent: "Next prompt coming up." }))
      : mine
        ? turnInput(v)
        : el(
            "div",
            { class: "party-turn" },
            avatar(holder ?? "", nameOf(holder), 32),
            el("div", {}, el("strong", { textContent: `${nameOf(holder)}'s turn` }), el("span", { class: "party-draft", textContent: v.judging ? "Checking…" : v.draft ? v.draft : "Thinking…" })),
          );

    body.replaceChildren(
      el(
        "section",
        { class: "party-stage" },
        el("div", { class: `gate gate-${v.urgency}${v.between ? " shut" : ""}` }, icon("clock", 16), el("strong", { textContent: v.between ? "Gate closed" : gateName }), el("span", { class: "muted", textContent: v.between ? "" : gateLine })),
        el("p", { class: "muted alt-small", textContent: `Round ${v.round}` }),
        el("h2", { class: "alt-prompt", textContent: v.prompt ?? "" }),
        turn,
        v.used.length ? el("div", { class: "used" }, el("span", { class: "muted alt-small", textContent: "Already called" }), ...v.used.map((u) => el("span", { class: "chip chip-sm chip-plain", textContent: u }))) : null,
      ),
      el(
        "section",
        { class: "party-side" },
        el("h2", { class: "section-title" }, icon("people", 18), "Seating"),
        el(
          "ul",
          { class: "players party-players" },
          ...ordered.map((p) => {
            const meter = el("span", { class: "meter", title: "Upgrade meter: rare answers fill it" }, el("span"));
            (meter.firstElementChild as HTMLElement).style.width = `${Math.min(100, (p.upgrade / UPGRADE_AT) * 100)}%`;
            return el(
              "li",
              { class: `${p.id === holder && !v.between ? "holder" : ""}${p.out ? " out" : ""}${p.id === me ? " me" : ""}${!p.connected ? " away" : ""}` },
              avatar(p.id, p.name),
              el("span", { class: "player-col" }, el("span", { class: "player-name", textContent: p.name }), meter),
              seats(p, maxSeats),
            );
          }),
        ),
        el("h2", { class: "section-title" }, icon("chart", 18), "Flight log"),
        el("ol", { class: "feed" }, ...[...v.feed].reverse().map(feedLine)),
      ),
    );
  }

  function turnInput(v: View): HTMLElement {
    const input = el("input", { class: "alt-input", type: "text", maxLength: 60, placeholder: "Your answer", autocomplete: "off", spellcheck: false, ariaLabel: "Your answer", value: v.draft } as Partial<HTMLInputElement>);
    const btn = el("button", { class: "btn btn-accent", type: "submit", disabled: v.judging }, v.judging ? "Checking…" : "Send");
    input.oninput = () => {
      window.clearTimeout(typeTimer);
      typeTimer = window.setTimeout(() => send({ t: "type", text: input.value }), 120);
    };
    const form = el(
      "form",
      {
        class: "alt-form",
        onsubmit: (e: SubmitEvent) => {
          e.preventDefault();
          const text = input.value.trim();
          if (text) send({ t: "answer", text });
        },
      } as Partial<HTMLFormElement>,
      input,
      btn,
    );
    const wrap = el("div", { class: "party-turn yours" }, el("strong", { textContent: "Your turn" }), form);
    queueMicrotask(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return wrap;
  }

  // --- Over ---------------------------------------------------------------------------------------

  function drawOver(v: View): void {
    const host = v.hostId === me;
    const ranked = [...v.players].sort((a, b) => (a.id === v.winnerId ? -1 : b.id === v.winnerId ? 1 : b.seats - a.seats || b.answers - a.answers));
    body.replaceChildren(
      el(
        "section",
        { class: "party-lobby" },
        el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon gold" }, icon("crown", 26))),
        el("h2", { class: "alt-title", textContent: v.winnerId === me ? "You made the flight" : `${nameOf(v.winnerId)} made the flight` }),
        el("p", { class: "muted alt-lede", textContent: `${v.round} round${v.round === 1 ? "" : "s"}. Everyone else missed the gate.` }),
        el(
          "div",
          { class: "alt-actions" },
          host
            ? el("button", { class: "btn btn-accent", type: "button", onclick: () => send({ t: "again" }) }, icon("refresh", 16), "Play again")
            : el("p", { class: "muted", textContent: `Waiting for ${nameOf(v.hostId)} to start another.` }),
          el("button", { class: "btn btn-ghost", type: "button", onclick: () => altitude(session) }, icon("person", 16), "Today's solo climb"),
        ),
      ),
      el(
        "section",
        { class: "party-side" },
        el("h2", { class: "section-title" }, icon("trophy", 18), "Results"),
        el(
          "ol",
          { class: "players" },
          ...ranked.map((p, i) =>
            el(
              "li",
              { class: p.id === me ? "me" : "" },
              el("span", { class: "rank mono", textContent: i === 0 ? "" : String(i + 1) }, i === 0 ? icon("crown", 14) : null),
              avatar(p.id, p.name),
              el("span", { class: "player-name", textContent: p.name }),
              el("span", { class: "player-score", textContent: `${p.answers} answer${p.answers === 1 ? "" : "s"}${p.rareAnswers ? `, ${p.rareAnswers} rare` : ""}` }),
            ),
          ),
        ),
      ),
    );
  }

  function draw(): void {
    if (!view) return;
    if (!body.isConnected) app.replaceChildren(el("div", { class: "page party" }, header, body));
    const v = view;
    const holderNow = v.phase === "playing" && v.holderId === me && !v.between;
    // Don't redraw the answer box under the member's fingers for their own typing echoes.
    const input = body.querySelector<HTMLInputElement>(".party-turn.yours .alt-input");
    const keep = holderNow && wasHolder && input && document.activeElement === input ? input.value : null;
    if (v.phase === "lobby") drawLobby(v);
    else if (v.phase === "playing") drawPlaying(v);
    else drawOver(v);
    if (keep !== null) {
      const fresh = body.querySelector<HTMLInputElement>(".party-turn.yours .alt-input");
      if (fresh) fresh.value = keep;
    }
    const newest = v.feed.at(-1);
    if (v.feed.length !== lastFeedLength && newest?.kind === "reject" && newest.userId === me) body.querySelector(".party-turn.yours form")?.classList.add("shake");
    lastFeedLength = v.feed.length;
    wasHolder = holderNow;
  }

  function help(): void {
    const close = dialog(
      "How party mode works",
      el("p", { textContent: "Everyone in this channel's game plays together. Join in the lobby; the host picks the settings and starts." }),
      el("p", { textContent: "Each round has a prompt. On your turn, name an answer that fits. Once it's accepted, the turn passes on. An answer can't be used twice in a round." }),
      el("p", { textContent: "A hidden clock runs each round. When the gate closes, whoever's holding the turn loses a seat. The gate status warns you as it gets close." }),
      el("p", { textContent: "Rare answers fill your upgrade meter. Fill it and you win a seat back. The last player with a seat wins." }),
      el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: () => close() }),
    );
  }

  if (!ctx.instanceId) {
    message("Party needs a channel", "Open the game from a channel to play with everyone there.");
    return;
  }
  connect();
}
