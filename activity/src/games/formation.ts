import { icon } from "../icons";
import { api, app, avatar, cardButton, ctx, dialog, el, errorMessage, homeButton, inviteButton, leavePage, loading, message, metric, mmss, onLeave, pageHead, sectionHead, tabs, topBar, type GameModule, type Session } from "../lib";
import { COLS, ROWS, drop, emptyBoard, isFull, landingRow, winningLine, type Board, type Piece } from "../../../src/plugins/minigames/formation/rules";
import { chooseMove, type Difficulty } from "./formationAi";
import { liveConnect, type LiveConnection } from "./live";

/*
 * Formation: four in a row. Solo is against Dreamliner (worked out in the page, three
 * difficulties, a record kept on this device). Two players is live over the socket: two seats,
 * everyone else watches, a 30-second move clock.
 */

type SeatPlayer = { id: string; name: string; connected: boolean };
type View = {
  phase: "lobby" | "playing" | "over";
  seats: (SeatPlayer | null)[];
  board: Board;
  turn: 0 | 1;
  deadline: number | null;
  now: number;
  winner: 0 | 1 | null;
  line: number[] | null;
  reason: "four" | "timeout" | "left" | "draw" | null;
  lastMove: number | null;
  series: [number, number];
  moves: number;
};

const COLOUR_NAMES = ["Blue", "Amber"] as const;

function modeTabs(current: "solo" | "party", session: Session): HTMLElement {
  return tabs(
    [
      ["solo", "vs Dreamliner", "games"],
      ["party", "Two players", "people"],
    ],
    current,
    (mode) => (mode === "solo" ? soloGame(session) : partyGame(session)),
    "Mode",
  );
}

function help(): void {
  const close = dialog(
    "How to play Formation",
    el("p", { textContent: "Take turns dropping a piece into one of the seven columns. It falls to the lowest free space." }),
    el("p", { textContent: "Line up four of your colour across, up and down or diagonally to win. If the board fills up first, it's a draw." }),
    el("p", { textContent: "Click a column, or press 1 to 7. Against another player you have 30 seconds a move; run out and the game goes to them." }),
    el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: () => close() }),
  );
}

type BoardOptions = {
  board: Board;
  line: number[] | null;
  lastMove: number | null;
  /** Animate the last piece falling in (only when it's new). */
  animate: boolean;
  /** The piece a click would drop, or null when it isn't the viewer's move. */
  piece: Piece | null;
  onDrop: (col: number) => void;
};

/** The grid: seven clickable columns, a ghost piece over the hovered one, the winning line marked. */
function boardView(o: BoardOptions): HTMLElement {
  const grid = el("div", { class: `f-board${o.piece ? " live" : ""}${o.line ? " done" : ""}`, role: "grid", ariaLabel: "Formation board" } as Partial<HTMLDivElement>);
  for (let col = 0; col < COLS; col++) {
    const full = landingRow(o.board, col) < 0;
    const column = el("button", {
      class: "f-col",
      type: "button",
      disabled: !o.piece || full,
      ariaLabel: `Column ${col + 1}${full ? ", full" : ""}`,
      onclick: () => o.onDrop(col),
    } as Partial<HTMLButtonElement>);
    if (o.piece) column.dataset.piece = String(o.piece);
    for (let row = ROWS - 1; row >= 0; row--) {
      const i = row * COLS + col;
      const v = o.board[i];
      const cell = el("span", { class: "f-cell" });
      if (v) {
        const disc = el("i", { class: `f-disc p${v}${o.line?.includes(i) ? " win" : ""}${i === o.lastMove ? " last" : ""}${i === o.lastMove && o.animate ? " fall" : ""}` });
        if (i === o.lastMove && o.animate) disc.style.setProperty("--fall", String(ROWS - row));
        cell.append(disc);
      }
      column.append(cell);
    }
    grid.append(column);
  }
  return grid;
}

/** Number keys 1 to 7 drop into that column while the page is open. */
function keyDrops(onDrop: (col: number) => void): void {
  const onKey = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
    const n = Number(e.key);
    if (Number.isInteger(n) && n >= 1 && n <= COLS) onDrop(n - 1);
  };
  window.addEventListener("keydown", onKey);
  onLeave(() => window.removeEventListener("keydown", onKey));
}

// --- Solo -----------------------------------------------------------------------------------------

type Record3 = Record<Difficulty, { wins: number; losses: number; draws: number }>;
const RECORD_KEY = "dl-formation-record";

function loadRecord(): Record3 {
  const blank: Record3 = { easy: { wins: 0, losses: 0, draws: 0 }, medium: { wins: 0, losses: 0, draws: 0 }, hard: { wins: 0, losses: 0, draws: 0 } };
  try {
    const saved = JSON.parse(localStorage.getItem(RECORD_KEY) ?? "{}") as Partial<Record3>;
    for (const d of ["easy", "medium", "hard"] as Difficulty[]) if (saved[d]) blank[d] = { ...blank[d], ...saved[d] };
  } catch {
    /* a fresh record */
  }
  return blank;
}

export function soloGame(session: Session): void {
  leavePage();
  let difficulty: Difficulty = (localStorage.getItem("dl-formation-difficulty") as Difficulty | null) ?? "medium";
  if (!["easy", "medium", "hard"].includes(difficulty)) difficulty = "medium";
  let record = loadRecord();
  let board = emptyBoard();
  let youFirst = true;
  let turn: Piece = 1;
  let line: number[] | null = null;
  let lastMove: number | null = null;
  let over: "you" | "bot" | "draw" | null = null;
  let thinking = false;
  let gameId = 0;
  let animate = false;

  const stage = el("section", { class: "card f-main" });
  const side = el("section", { class: "alt-side card" });
  app.replaceChildren(
    el(
      "div",
      { class: "page formation" },
      topBar("Formation", homeButton(), modeTabs("solo", session), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: help }, icon("help", 16), "How to play")),
      el("div", { class: "alt-layout" }, stage, side),
    ),
  );

  function status(): HTMLElement {
    const [text, tone] = over
      ? over === "you"
        ? ["You lined up four. You win.", "win"]
        : over === "bot"
          ? ["Dreamliner lined up four.", "lose"]
          : ["The board's full. A draw.", ""]
      : thinking
        ? ["Dreamliner is thinking…", ""]
        : turn === 1
          ? ["Your move", "you"]
          : ["Dreamliner's move", ""];
    return el("div", { class: `f-status ${tone}` }, el("span", { class: `f-dot p${over === "bot" || (!over && turn === 2) ? 2 : 1}` }), el("strong", { textContent: text }));
  }

  function draw(): void {
    stage.replaceChildren(
      status(),
      boardView({ board, line, lastMove, animate, piece: !over && !thinking && turn === 1 ? 1 : null, onDrop: play }),
      el(
        "div",
        { class: "f-legend" },
        el("span", {}, el("span", { class: "f-dot p1" }), "You"),
        el("span", {}, el("span", { class: "f-dot p2" }), `Dreamliner · ${difficulty[0].toUpperCase()}${difficulty.slice(1)}`),
      ),
      ...(over ? [el("div", { class: "alt-actions" }, el("button", { class: "btn btn-accent", type: "button", onclick: () => newGame() }, icon("refresh", 16), "Play again"))] : []),
    );
    animate = false;
    drawSide();
  }

  function drawSide(): void {
    const r = record[difficulty];
    const levels: [Difficulty, string][] = [
      ["easy", "Easy"],
      ["medium", "Medium"],
      ["hard", "Hard"],
    ];
    side.replaceChildren(
      sectionHead("games", "Dreamliner", "Pick how hard it plays"),
      el(
        "div",
        { class: "seg seg-full" },
        ...levels.map(([d, label]) =>
          el("button", {
            class: `seg-btn${d === difficulty ? " on" : ""}`,
            type: "button",
            textContent: label,
            onclick: () => {
              if (d === difficulty) return;
              difficulty = d;
              localStorage.setItem("dl-formation-difficulty", d);
              newGame(false);
            },
          }),
        ),
      ),
      el("p", { class: "muted alt-small", textContent: board.some(Boolean) && !over ? "Changing it starts a new game." : youFirst ? "You go first this game." : "Dreamliner goes first this game." }),
      sectionHead("trophy", "Your record", "Against this level, on this device"),
      el("div", { class: "stat-row" }, metric("trophy", "Wins", String(r.wins)), metric("close", "Losses", String(r.losses)), metric("grid", "Draws", String(r.draws))),
      el("div", { class: "alt-actions" }, el("button", { class: "btn btn-ghost", type: "button", onclick: () => partyGame(session) }, icon("people", 16), "Play someone here")),
    );
  }

  function finish(result: "you" | "bot" | "draw"): void {
    over = result;
    const r = record[difficulty];
    if (result === "you") r.wins++;
    else if (result === "bot") r.losses++;
    else r.draws++;
    localStorage.setItem(RECORD_KEY, JSON.stringify(record));
  }

  function place(col: number, piece: Piece): boolean {
    const i = drop(board, col, piece);
    if (i < 0) return false;
    lastMove = i;
    animate = true;
    const won = winningLine(board, i);
    if (won) {
      line = won;
      finish(piece === 1 ? "you" : "bot");
    } else if (isFull(board)) finish("draw");
    else turn = piece === 1 ? 2 : 1;
    return true;
  }

  function play(col: number): void {
    if (over || thinking || turn !== 1) return;
    if (!place(col, 1)) return;
    draw();
    if (!over) botMove();
  }

  function botMove(): void {
    thinking = true;
    draw();
    const id = gameId;
    // Let the board paint first, and don't answer instantly: it feels like a person thinking.
    window.setTimeout(() => {
      if (id !== gameId || !stage.isConnected) return;
      const col = chooseMove(board, 2, difficulty);
      thinking = false;
      place(col, 2);
      draw();
    }, 380 + Math.random() * 320);
  }

  function newGame(swap = true): void {
    gameId++;
    record = loadRecord();
    board = emptyBoard();
    line = null;
    lastMove = null;
    over = null;
    thinking = false;
    if (swap) youFirst = !youFirst;
    turn = youFirst ? 1 : 2;
    draw();
    if (!youFirst) botMove();
  }

  keyDrops(play);
  draw();
  if (!localStorage.getItem("dl-formation-help")) {
    localStorage.setItem("dl-formation-help", "1");
    help();
  }
}

// --- Two players ----------------------------------------------------------------------------------

export function partyGame(session: Session): void {
  leavePage();
  if (!ctx.instanceId) {
    message("Two players needs a channel", "Open the game from a channel to play someone there.");
    return;
  }
  app.replaceChildren(loading());
  const me = session.user.id;
  let view: View | null = null;
  let watching: { id: string; name: string }[] = [];
  let live: LiveConnection | null = null;
  let skew = 0;
  let timer = 0;
  let animated = -1;
  let boardRows: HTMLElement | null = null;

  const stage = el("section", { class: "card f-main" });
  const side = el("section", { class: "alt-side card" });
  const invite = inviteButton("formation");
  const shell = el(
    "div",
    { class: "page formation" },
    topBar("Formation", homeButton(), modeTabs("party", session), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: help }, icon("help", 16), "How to play")),
    el("div", { class: "alt-layout" }, stage, side),
  );

  const send = (msg: Record<string, unknown>) => live?.send(msg);
  const mySeat = (v: View): 0 | 1 | null => (v.seats[0]?.id === me ? 0 : v.seats[1]?.id === me ? 1 : null);
  const nameAt = (v: View, seat: 0 | 1) => v.seats[seat]?.name ?? COLOUR_NAMES[seat];

  function seatCard(v: View, seat: 0 | 1): HTMLElement {
    const p = v.seats[seat];
    const sitting = mySeat(v) !== null;
    const turnNow = v.phase === "playing" && v.turn === seat;
    return el(
      "div",
      { class: `f-seat p${seat + 1}${turnNow ? " turn" : ""}${p?.id === me ? " me" : ""}` },
      el("span", { class: `f-dot p${seat + 1}` }),
      p
        ? el(
            "span",
            { class: "f-seat-who" },
            avatar(p.id, p.name, 30),
            el("span", { class: "f-seat-text" }, el("strong", { textContent: p.name }), el("span", { class: "muted", textContent: p.connected ? COLOUR_NAMES[seat] : `${COLOUR_NAMES[seat]} · away` })),
          )
        : el(
            "span",
            { class: "f-seat-who" },
            el("span", { class: "f-seat-text" }, el("strong", { textContent: "Empty seat" }), el("span", { class: "muted", textContent: COLOUR_NAMES[seat] })),
          ),
      v.phase !== "playing"
        ? p
          ? p.id === me
            ? el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => send({ t: "stand" }) }, "Stand up")
            : null
          : !sitting
            ? el("button", { class: "btn btn-accent btn-sm", type: "button", onclick: () => send({ t: "sit", seat }) }, "Sit here")
            : null
        : null,
      v.series[0] + v.series[1] > 0 ? el("span", { class: "f-series mono", textContent: String(v.series[seat]) }) : null,
    );
  }

  function headline(v: View): HTMLElement {
    const seat = mySeat(v);
    if (v.phase === "lobby") {
      const both = !!v.seats[0] && !!v.seats[1];
      return el(
        "div",
        { class: "f-status" },
        el("strong", { textContent: both ? "Both seats taken" : seat === null ? "Take a seat to play" : "Waiting for an opponent" }),
      );
    }
    if (v.phase === "over") {
      const text =
        v.winner === null
          ? "The board's full. A draw."
          : v.winner === seat
            ? v.reason === "timeout"
              ? "You win. They ran out of time."
              : v.reason === "left"
                ? "You win. They left the game."
                : "You lined up four. You win."
            : seat !== null
              ? v.reason === "timeout"
                ? "You ran out of time."
                : `${nameAt(v, v.winner)} lined up four.`
              : `${nameAt(v, v.winner)} wins.`;
      return el("div", { class: `f-status ${v.winner === null ? "" : v.winner === seat ? "win" : seat !== null ? "lose" : ""}` }, v.winner !== null ? el("span", { class: `f-dot p${v.winner + 1}` }) : null, el("strong", { textContent: text }));
    }
    const mine = seat === v.turn;
    const clock = el("span", { class: "f-clock mono" });
    const tick = () => {
      if (!v.deadline) return;
      const left = v.deadline - (Date.now() + skew);
      clock.textContent = mmss(left);
      clock.classList.toggle("low", left < 8000);
    };
    window.clearInterval(timer);
    tick();
    timer = window.setInterval(tick, 250);
    return el(
      "div",
      { class: `f-status${mine ? " you" : ""}` },
      el("span", { class: `f-dot p${v.turn + 1}` }),
      el("strong", { textContent: mine ? "Your move" : `${nameAt(v, v.turn)}'s move` }),
      clock,
    );
  }

  function draw(): void {
    if (!view) return;
    const v = view;
    if (!shell.isConnected) app.replaceChildren(shell);
    window.clearInterval(timer);
    const seat = mySeat(v);
    const canMove = v.phase === "playing" && seat === v.turn;
    const fresh = v.lastMove !== null && v.lastMove !== animated && v.phase !== "lobby";
    if (fresh) animated = v.lastMove!;
    const both = !!v.seats[0] && !!v.seats[1];
    const actions =
      v.phase === "playing"
        ? seat !== null
          ? el("div", { class: "alt-actions" }, el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => confirmLeave() }, icon("leave", 15), "Resign"))
          : null
        : el(
            "div",
            { class: "alt-actions" },
            seat !== null && both
              ? el("button", { class: "btn btn-accent", type: "button", onclick: () => send({ t: v.phase === "over" ? "again" : "start" }) }, icon(v.phase === "over" ? "refresh" : "play", 16), v.phase === "over" ? "Play again" : "Start")
              : null,
            !both ? invite : null,
          );
    stage.replaceChildren(
      el("div", { class: "f-seats" }, seatCard(v, 0), el("span", { class: "f-vs muted", textContent: "vs" }), seatCard(v, 1)),
      headline(v),
      boardView({ board: v.board, line: v.line, lastMove: v.lastMove, animate: fresh, piece: canMove ? ((seat! + 1) as Piece) : null, onDrop: (col) => send({ t: "move", col }) }),
      ...(actions ? [actions] : []),
    );
    drawSide(v);
  }

  function drawSide(v: View): void {
    const watchers = watching.filter((w) => !v.seats.some((s) => s?.id === w.id));
    boardRows ??= el("div", { class: "board-list" }, loading());
    side.replaceChildren(
      sectionHead("people", "Watching", watchers.length ? `${watchers.length} in the game` : "Nobody else yet"),
      watchers.length
        ? el("ul", { class: "players" }, ...watchers.slice(0, 12).map((w) => el("li", { class: w.id === me ? "me" : "" }, avatar(w.id, w.name), el("span", { class: "player-name", textContent: w.name }))))
        : el("p", { class: "muted alt-small", textContent: "Invite the channel and the first to sit plays." }),
      sectionHead("trophy", "Server wins", "Two-player games here, all time"),
      boardRows,
    );
  }

  async function loadBoard(): Promise<void> {
    boardRows ??= el("div", { class: "board-list" }, loading());
    try {
      const r = await api<{ players: { userId: string; name: string; wins: number; played: number }[] }>(`/party/leaderboard?guildId=${ctx.guildId}&game=formation`);
      boardRows.replaceChildren(
        r.players.length
          ? el(
              "ol",
              { class: "players board-rows" },
              ...r.players.map((p, i) =>
                el(
                  "li",
                  { class: p.userId === me ? "me" : "" },
                  el("span", { class: "rank mono", textContent: String(i + 1) }),
                  avatar(p.userId, p.name),
                  el("span", { class: "player-name", textContent: p.name }),
                  el("span", { class: "player-score mono", textContent: `${p.wins} win${p.wins === 1 ? "" : "s"}` }),
                ),
              ),
            )
          : el("p", { class: "muted", textContent: "No two-player games here yet." }),
      );
    } catch (error) {
      boardRows.replaceChildren(el("p", { class: "muted", textContent: errorMessage(error, "Couldn't load the wins.") }));
    }
  }

  function confirmLeave(): void {
    const close = dialog(
      "Resign this game?",
      el("p", { textContent: "The win goes to your opponent, and your seat opens up." }),
      el(
        "div",
        { class: "alt-actions" },
        el("button", { class: "btn btn-ghost", type: "button", textContent: "Keep playing", onclick: () => close() }),
        el("button", {
          class: "btn btn-accent",
          type: "button",
          textContent: "Resign",
          onclick: () => {
            send({ t: "stand" });
            close();
          },
        }),
      ),
    );
  }

  let lastPhase: View["phase"] | null = null;
  live = liveConnect<View>("formation", {
    state: (next, who) => {
      view = next;
      watching = who;
      skew = next.now - Date.now();
      // Refresh the wins once a game ends.
      if (next.phase === "over" && lastPhase === "playing") void loadBoard();
      lastPhase = next.phase;
      draw();
    },
    fatal: (error) => message("Couldn't join Formation", error, el("button", { class: "btn btn-ghost", type: "button", onclick: () => soloGame(session) }, "Play Dreamliner instead")),
  });
  keyDrops((col) => {
    if (view && view.phase === "playing" && mySeat(view) === view.turn) send({ t: "move", col });
  });
  onLeave(() => {
    live?.close();
    window.clearInterval(timer);
  });
  void loadBoard();
}

// --- Game list ------------------------------------------------------------------------------------

function formationArt(): HTMLElement {
  // Drawn top row first: a diagonal four of blues climbing to the right.
  const rows = [".......", ".......", "...1...", "..12...", ".122...", "1212.2."];
  const win = new Set([17, 23, 29, 35]);
  const grid = el("div", { class: "art-formation" });
  rows.join("").split("").forEach((v, i) => grid.append(el("i", { class: `${v === "." ? "" : `p${v}`}${win.has(i) ? " win" : ""}` })));
  return el("div", { class: "game-art art-formation-bg", ariaHidden: "true" } as Partial<HTMLDivElement>, grid);
}

function chooseMode(session: Session): void {
  leavePage();
  const card = (art: HTMLElement, title: string, text: string, button: HTMLElement) =>
    el("article", { class: "game-card" }, art, el("div", { class: "game-body" }, el("div", { class: "game-title" }, el("h2", { textContent: title })), el("p", { class: "muted", textContent: text }), el("div", { class: "game-actions" }, button)));
  const flat = (ic: "games" | "people") => el("div", { class: "game-art art-mode", ariaHidden: "true" } as Partial<HTMLDivElement>, el("span", { class: "game-art-icon" }, icon(ic, 28)));
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name, homeButton()),
      pageHead("Formation", "Four in a row. Who do you want to play?"),
      el(
        "div",
        { class: "game-grid" },
        card(flat("games"), "vs Dreamliner", "Easy, medium or hard. Your record is kept on this device.", cardButton("Play Dreamliner", "play", () => soloGame(session))),
        card(flat("people"), "Two players", "Play someone in this channel live. Everyone else can watch.", cardButton("Find an opponent", "play", () => partyGame(session))),
      ),
    ),
  );
}

export const formationGame: GameModule = {
  id: "formation",
  tags: ["Solo", "Party"],
  art: formationArt,
  actions: (session) => [cardButton("vs Dreamliner", "games", () => soloGame(session)), cardButton("Two players", "people", () => partyGame(session), false)],
  open: (session, mode) => (mode === "solo" ? soloGame(session) : mode === "party" ? partyGame(session) : chooseMode(session)),
};
