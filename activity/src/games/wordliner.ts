import { icon } from "../icons";
import { api, app, avatar, cardButton, countdown, ctx, el, homeButton, leavePage, loading, message, metric, onLeave, retryButton, sectionHead, toast, topBar, type GameModule, type Session } from "../lib";

/* Wordliner: the daily five-letter word. */

type LetterScore = "correct" | "present" | "absent";
type Row = { word: string; scores: LetterScore[] };
type State = { day: number; nextAt: number; rows: Row[]; solved: boolean; finished: boolean; answer: string | null; shared: boolean };
type Stats = { played: number; won: number; currentStreak: number; bestStreak: number; distribution: number[] };
type Player = { userId: string; name: string; solved: boolean; guesses: number; scores: LetterScore[][] };

const KEY_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
const RANK: Record<LetterScore, number> = { absent: 1, present: 2, correct: 3 };

export async function wordliner(session: Session): Promise<void> {
  leavePage();
  app.replaceChildren(loading());
  let data: { state: State; stats: Stats; maxGuesses: number; shareResults: boolean };
  try {
    data = await api(`/wordliner?guildId=${ctx.guildId}`);
  } catch (error) {
    message("Couldn't load Wordliner", error instanceof Error ? error.message : "Try again in a moment.", retryButton(() => void wordliner(session)));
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

  const header = topBar(
    `Wordliner ${state.day}`,
    homeButton(),
    el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => help() }, icon("help", 16), "How to play"),
  );

  const play = el("div", { class: "play" }, board, result, keyboard);
  app.replaceChildren(el("div", { class: "page wordliner" }, header, el("div", { class: "layout" }, el("section", { class: "card wl-main" }, play), today)));
  today.classList.add("card");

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
              const r = await api<{ state: State }>("/wordliner/share", { method: "POST", body: { guildId: ctx.guildId, channelId: ctx.channelId } });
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
        ).map(([ic, v, l]) => metric(ic, l, v)),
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
    countdown(next, state.nextAt);
  }

  async function drawToday(): Promise<void> {
    try {
      const { players } = await api<{ players: Player[] }>(`/wordliner/today?guildId=${ctx.guildId}`);
      today.replaceChildren(
        sectionHead("people", "Today in this server", session.guild.name),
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
      const r = await api<{ state: State; stats: Stats | null }>("/wordliner/guess", { method: "POST", body: { guildId: ctx.guildId, guess: typed } });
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

  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector(".dialog")) return;
    if (e.key === "Enter") void submit();
    else if (e.key === "Backspace") press("back");
    else if (/^[a-zA-Z]$/.test(e.key)) press(e.key.toLowerCase());
  };
  window.addEventListener("keydown", onKey);
  onLeave(() => window.removeEventListener("keydown", onKey));

  drawBoard();
  drawKeys();
  drawResult();
  void drawToday();
  if (!state.rows.length && !localStorage.getItem("dl-wordliner-help")) {
    localStorage.setItem("dl-wordliner-help", "1");
    help();
  }
}

export const wordlinerGame: GameModule = {
  id: "wordliner",
  tags: ["Daily", "Solo"],
  art: () => {
    const scores: LetterScore[] = ["correct", "absent", "present", "absent", "correct"];
    return el("div", { class: "game-art art-wordliner", ariaHidden: "true" } as Partial<HTMLDivElement>, el("div", { class: "art-tiles" }, ..."plane".split("").map((ch, i) => el("span", { class: `tile ${scores[i]}`, textContent: ch }))));
  },
  actions: (session) => [cardButton("Play", "play", () => void wordliner(session))],
  open: (session) => void wordliner(session),
};
