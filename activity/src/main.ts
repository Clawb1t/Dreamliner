import "./styles.css";
import { DiscordSDK } from "@discord/embedded-app-sdk";
import { icon } from "./icons";

/*
 * Dreamliner Minigames: the page Discord loads as the app's Activity. Signs in through the Embedded
 * App SDK, asks the bot which game to open, and runs it. Only works inside Discord; opened anywhere
 * else it says so.
 */

type LetterScore = "correct" | "present" | "absent";
type Row = { word: string; scores: LetterScore[] };
type State = { day: number; nextAt: number; rows: Row[]; solved: boolean; finished: boolean; answer: string | null; shared: boolean };
type Stats = { played: number; won: number; currentStreak: number; bestStreak: number; distribution: number[] };
type Game = { id: string; name: string; blurb: string };
type Session = { user: { id: string; name: string }; guild: { id: string; name: string }; games: Game[]; open: string | null };
type Player = { userId: string; name: string; solved: boolean; guesses: number; scores: LetterScore[][] };

const app = document.getElementById("app")!;
const clientId = document.querySelector<HTMLMetaElement>('meta[name="dl-client-id"]')?.content ?? "";

let token = "";
let guildId = "";
let channelId = "";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: (Node | string | null | false)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) node.className = cls;
  Object.assign(node, rest);
  for (const c of children) if (c !== null && c !== false) node.append(c);
  return node;
}

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/.proxy/api${path}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

/** A member's avatar through the Activity proxy, falling back to their initial (like the site). */
function avatar(userId: string, name: string): HTMLElement {
  const fallback = el("span", { class: "avatar avatar-fallback", textContent: (name.trim()[0] ?? "?").toUpperCase(), ariaHidden: "true" } as Partial<HTMLSpanElement>);
  const img = el("img", { class: "avatar", src: `/.proxy/api/avatar/${userId}`, alt: "", width: 28, height: 28, loading: "lazy" });
  img.onerror = () => img.replaceWith(fallback);
  return img;
}

function logo(size = 28): HTMLImageElement {
  return el("img", { class: "logo", src: "assets/logo.png", alt: "", width: size, height: size });
}

function message(title: string, text: string): void {
  app.replaceChildren(el("div", { class: "notice" }, logo(44), el("h1", { textContent: title }), el("p", { class: "muted", textContent: text })));
}

let toastTimer = 0;
function toast(text: string): void {
  document.querySelector(".toast")?.remove();
  const t = el("div", { class: "toast", textContent: text, role: "status" } as Partial<HTMLDivElement>);
  document.body.append(t);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.remove(), 2200);
}

// ---------------------------------------------------------------------------------------------
// Boot

/** Which start-up step is running, shown and reported if starting fails. */
let step = "loading";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}

async function boot(): Promise<void> {
  let sdk: DiscordSDK;
  try {
    if (!clientId || !new URLSearchParams(location.search).has("frame_id")) throw new Error("outside");
    sdk = new DiscordSDK(clientId);
  } catch {
    message("Open this in Discord", "Dreamliner Minigames run inside Discord. Use /minigames in a server to play.");
    return;
  }
  step = "connecting to Discord";
  await sdk.ready();
  step = "asking Discord to sign you in";
  const { code } = await sdk.commands.authorize({ client_id: clientId, response_type: "code", state: "", prompt: "none", scope: ["identify"] });
  step = "signing in";
  const auth = await api<{ access_token: string }>("/token", { method: "POST", body: { code } });
  token = auth.access_token;
  step = "confirming the sign-in with Discord";
  await sdk.commands.authenticate({ access_token: token });
  step = "loading this server's games";

  guildId = sdk.guildId ?? "";
  channelId = sdk.channelId ?? "";
  if (!guildId) {
    message("Open this in a server", "Minigames are played in a server with Dreamliner. Use /minigames there.");
    return;
  }
  const session = await api<Session>(`/session?guildId=${guildId}&channelId=${channelId}`);
  if (!session.games.length) {
    message("No games here yet", "This server hasn't turned any minigames on.");
    return;
  }
  const open = session.open ?? (session.games.length === 1 ? session.games[0].id : null);
  if (open === "wordliner") return wordliner(session);
  picker(session);
}

function picker(session: Session): void {
  app.replaceChildren(
    el(
      "div",
      { class: "picker" },
      el("div", { class: "brand" }, logo(), el("div", {}, el("h1", { textContent: "Minigames" }), el("p", { class: "muted", textContent: session.guild.name }))),
      el(
        "div",
        { class: "picker-list" },
        ...session.games.map((g) =>
          el(
            "button",
            { class: "picker-item", type: "button", onclick: () => (g.id === "wordliner" ? wordliner(session) : null) },
            el("span", { class: "picker-icon" }, icon("games", 20)),
            el("span", { class: "picker-text" }, el("strong", { textContent: g.name }), el("span", { class: "muted", textContent: g.blurb })),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Wordliner

const KEY_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
const RANK: Record<LetterScore, number> = { absent: 1, present: 2, correct: 3 };

async function wordliner(session: Session): Promise<void> {
  app.replaceChildren(el("div", { class: "dl-loading" }, el("span", { class: "dl-spinner" }), el("span", { textContent: "Loading…" })));
  let data: { state: State; stats: Stats; maxGuesses: number; shareResults: boolean };
  try {
    data = await api(`/wordliner?guildId=${guildId}`);
  } catch (error) {
    message("Couldn't load Wordliner", error instanceof Error ? error.message : "Try again in a moment.");
    return;
  }
  let { state, stats } = data;
  const max = data.maxGuesses;
  let typed = "";
  let busy = false;

  const board = el("div", { class: "board", role: "grid", ariaLabel: "Guesses" } as Partial<HTMLDivElement>);
  const keyboard = el("div", { class: "keyboard", ariaLabel: "Keyboard" } as Partial<HTMLDivElement>);
  const result = el("section", { class: "result" });
  const today = el("section", { class: "today" });
  const keys = new Map<string, HTMLButtonElement>();

  const header = el(
    "header",
    { class: "top" },
    el("div", { class: "brand" }, logo(), el("div", {}, el("h1", { textContent: "Wordliner" }), el("p", { class: "muted", textContent: `Puzzle ${state.day}` }))),
    el("div", { class: "top-actions" }, el("span", { class: "chip" }, icon("calendar", 14), "Daily"), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => help() }, icon("help", 16), "How to play")),
  );

  const play = el("div", { class: "play" }, board, result, keyboard);
  app.replaceChildren(el("div", { class: "wordliner" }, header, el("div", { class: "layout" }, play, today)));

  for (const [i, row] of KEY_ROWS.entries()) {
    const line = el("div", { class: "key-row" });
    if (i === 2) line.append(el("button", { class: "key wide", type: "button", textContent: "Enter", onclick: () => submit() }));
    for (const ch of row) {
      const k = el("button", { class: "key", type: "button", textContent: ch, onclick: () => press(ch) });
      keys.set(ch, k);
      line.append(k);
    }
    if (i === 2) line.append(el("button", { class: "key wide", type: "button", ariaLabel: "Delete letter", onclick: () => press("back") } as Partial<HTMLButtonElement>, icon("arrowLeft", 18)));
    keyboard.append(line);
  }

  function tile(letter: string, score: LetterScore | null, reveal = -1): HTMLDivElement {
    const t = el("div", { class: `tile${letter ? " filled" : ""}${score ? ` ${score}` : ""}${reveal >= 0 ? " reveal" : ""}`, textContent: letter });
    if (reveal >= 0) t.style.animationDelay = `${reveal * 110}ms`;
    t.setAttribute("role", "gridcell");
    if (score) t.setAttribute("aria-label", `${letter.toUpperCase()}, ${score === "correct" ? "right place" : score === "present" ? "in the word" : "not in the word"}`);
    return t;
  }

  function drawBoard(revealRow = -1): void {
    board.replaceChildren();
    for (let r = 0; r < max; r++) {
      const line = el("div", { class: "board-row", role: "row" } as Partial<HTMLDivElement>);
      const done = state.rows[r];
      for (let c = 0; c < 5; c++) {
        if (done) line.append(tile(done.word[c], done.scores[c], r === revealRow ? c : -1));
        else if (r === state.rows.length && !state.finished) line.append(tile(typed[c] ?? "", null));
        else line.append(tile("", null));
      }
      board.append(line);
    }
  }

  function drawKeys(): void {
    const best = new Map<string, LetterScore>();
    for (const row of state.rows) row.word.split("").forEach((ch, i) => {
      const s = row.scores[i];
      const prev = best.get(ch);
      if (!prev || RANK[s] > RANK[prev]) best.set(ch, s);
    });
    for (const [ch, k] of keys) k.className = `key${best.has(ch) ? ` ${best.get(ch)}` : ""}`;
    keyboard.hidden = state.finished;
  }

  function countdown(node: HTMLElement): void {
    const tick = () => {
      const ms = Math.max(0, state.nextAt - Date.now());
      const h = Math.floor(ms / 3_600_000);
      const m = Math.floor((ms % 3_600_000) / 60_000);
      const s = Math.floor((ms % 60_000) / 1000);
      node.textContent = `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
      if (ms > 0 && node.isConnected) window.setTimeout(tick, 1000);
    };
    tick();
  }

  function drawResult(): void {
    result.replaceChildren();
    result.hidden = !state.finished;
    if (!state.finished) return;
    const most = Math.max(1, ...stats.distribution);
    const winPct = stats.played ? Math.round((stats.won / stats.played) * 100) : 0;
    const next = el("strong", { class: "mono" });
    const shareBtn = data.shareResults
      ? el("button", {
          class: "btn btn-accent",
          type: "button",
          disabled: state.shared,
          onclick: async () => {
            shareBtn!.disabled = true;
            try {
              const r = await api<{ state: State }>("/wordliner/share", { method: "POST", body: { guildId, channelId } });
              state = r.state;
              toast("Shared. Squares only, no letters.");
              drawResult();
            } catch (error) {
              toast(error instanceof Error ? error.message : "Couldn't share.");
              shareBtn!.disabled = false;
            }
          },
        }, icon(state.shared ? "check" : "share", 16), state.shared ? "Shared to the channel" : "Share to the channel")
      : null;
    result.append(
      el("h2", { textContent: state.solved ? `Solved in ${state.rows.length}` : "Not this time" }),
      el("p", { class: "muted" }, "The word was ", el("strong", { class: "answer", textContent: (state.answer ?? "").toUpperCase() })),
      el(
        "div",
        { class: "stat-row" },
        ...(
          [
            ["calendar", String(stats.played), "Played"],
            ["trophy", `${winPct}%`, "Won"],
            ["flame", String(stats.currentStreak), "Streak"],
            ["chart", String(stats.bestStreak), "Best streak"],
          ] as const
        ).map(([ic, v, l]) => el("div", { class: "stat" }, el("span", { class: "stat-label" }, icon(ic, 14), l), el("strong", { textContent: v }))),
      ),
      el(
        "div",
        { class: "dist" },
        ...stats.distribution.map((n, i) => {
          const bar = el("span", { class: `bar${state.solved && state.rows.length === i + 1 ? " current" : ""}`, textContent: String(n) });
          bar.style.width = `${Math.max(8, (n / most) * 100)}%`;
          return el("div", { class: "dist-row" }, el("span", { class: "dist-label", textContent: String(i + 1) }), el("div", { class: "dist-track" }, bar));
        }),
      ),
      el("div", { class: "next" }, icon("clock", 16), el("span", { class: "muted", textContent: "Next word in" }), next),
      ...(shareBtn ? [shareBtn] : []),
    );
    countdown(next);
  }

  async function drawToday(): Promise<void> {
    try {
      const { players } = await api<{ players: Player[] }>(`/wordliner/today?guildId=${guildId}`);
      today.replaceChildren(
        el("h2", { class: "section-title" }, icon("people", 18), `Today in ${session.guild.name}`),
        players.length
          ? el(
              "ul",
              { class: "players" },
              ...players.map((p) =>
                el(
                  "li",
                  {},
                  avatar(p.userId, p.name),
                  el("span", { class: "player-name", textContent: p.name }),
                  el("span", { class: "mini" }, ...p.scores.map((row) => el("span", { class: "mini-row" }, ...row.map((s) => el("i", { class: s }))))),
                  el("span", { class: "player-score", textContent: p.solved ? `${p.guesses}/${max}` : `X/${max}` }),
                ),
              ),
            )
          : el("p", { class: "muted", textContent: "Nobody here has finished today's word yet." }),
      );
    } catch {
      today.replaceChildren();
    }
  }

  function press(key: string): void {
    if (state.finished || busy) return;
    if (key === "back") typed = typed.slice(0, -1);
    else if (/^[a-z]$/.test(key) && typed.length < 5) typed += key;
    drawBoard();
  }

  async function submit(): Promise<void> {
    if (state.finished || busy) return;
    if (typed.length < 5) {
      shake();
      toast("Five letters, please.");
      return;
    }
    busy = true;
    try {
      const r = await api<{ state: State; stats: Stats | null }>("/wordliner/guess", { method: "POST", body: { guildId, guess: typed } });
      const row = r.state.rows.length - 1;
      state = r.state;
      if (r.stats) stats = r.stats;
      typed = "";
      drawBoard(row);
      window.setTimeout(() => {
        drawKeys();
        drawResult();
        if (state.finished) void drawToday();
      }, 5 * 110 + 320);
    } catch (error) {
      shake();
      toast(error instanceof Error ? error.message : "Couldn't check that word.");
    } finally {
      busy = false;
    }
  }

  function shake(): void {
    const row = board.children[state.rows.length] as HTMLElement | undefined;
    row?.classList.remove("shake");
    void row?.offsetWidth;
    row?.classList.add("shake");
  }

  function help(): void {
    const close = () => dialog.remove();
    const sample = (word: string, at: number, score: LetterScore) => el("div", { class: "board-row small" }, ...word.split("").map((ch, i) => tile(ch, i === at ? score : null)));
    const dialog = el(
      "div",
      { class: "dialog-backdrop", onclick: (e: MouseEvent) => e.target === dialog && close() } as Partial<HTMLDivElement>,
      el(
        "div",
        { class: "dialog", role: "dialog", ariaLabel: "How to play" } as Partial<HTMLDivElement>,
        el("div", { class: "dialog-head" }, el("h2", { textContent: "How to play" }), el("button", { class: "icon-btn", type: "button", ariaLabel: "Close", onclick: close } as Partial<HTMLButtonElement>, icon("close", 18))),
        el("p", { textContent: "Find the five-letter word in six tries. Everyone gets the same word, and a new one arrives at midnight UTC." }),
        sample("plane", 0, "correct"),
        el("p", { class: "muted", textContent: "P is in the word, in the right place." }),
        sample("cloud", 2, "present"),
        el("p", { class: "muted", textContent: "O is in the word, somewhere else." }),
        sample("storm", 4, "absent"),
        el("p", { class: "muted", textContent: "M isn't in the word." }),
        el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: close }),
      ),
    );
    document.body.append(dialog);
  }

  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector(".dialog")) return;
    if (e.key === "Enter") void submit();
    else if (e.key === "Backspace") press("back");
    else if (/^[a-zA-Z]$/.test(e.key)) press(e.key.toLowerCase());
  });

  drawBoard();
  drawKeys();
  drawResult();
  void drawToday();
  if (!state.rows.length && !localStorage.getItem("dl-wordliner-help")) {
    localStorage.setItem("dl-wordliner-help", "1");
    help();
  }
}

boot().catch((error) => {
  console.error(error);
  const text = errorText(error);
  message("Couldn't start", `${text || "Something went wrong"} (while ${step}). Close the game and open it again.`);
  void fetch("/.proxy/api/client-error", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ step, message: text }),
  }).catch(() => undefined);
});
