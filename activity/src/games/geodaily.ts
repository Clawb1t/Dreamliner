import { icon } from "../icons";
import {
  ApiError,
  api,
  app,
  avatar,
  cardButton,
  countdown,
  ctx,
  dialog,
  el,
  errorMessage,
  homeButton,
  leavePage,
  loading,
  message,
  metric,
  onLeave,
  pageHead,
  retryButton,
  sectionHead,
  tabs,
  toast,
  topBar,
  type GameModule,
  type Session,
} from "../lib";

/*
 * Geodaily: name the country from a clue (an outline, a flag, a capital, a dialling code, its
 * neighbours or its own name for itself). Daily is five prompts, the same for everyone; Endless keeps
 * going until three misses. Clocks and answers stay on the server; a wrong guess comes back with how
 * far away and which way the answer is.
 */

type ClueKind = "outline" | "flag" | "capital" | "dialling" | "neighbours" | "native";
type Clue = { kind: ClueKind; label: string; question: string; text?: string; items?: string[]; outline?: string; image?: string };
type Compass = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
type Hint = { code: string; name: string; km: number; direction: Compass | null; borders: boolean; correct: boolean };
type Round = { clue: Clue; guesses: Hint[]; solved: boolean; points: number; answer: { code: string; name: string } | null };
type Current = Round & { deadline: number; index?: number };
type DayState = { day: number; nextAt: number; total: number; maxScore: number; rounds: Round[]; current: Current | null; score: number; finished: boolean; shared: boolean; now: number };
type EndlessState = { lives: number; maxLives: number; solved: number; played: number; current: Current | null; last: Round | null; over: boolean; best: number; isBest: boolean; started: boolean; now: number };
type Stats = { played: number; best: number; average: number; currentStreak: number; bestStreak: number; perfect: number; firstTry: number };
type Config = { prompts: number; roundSeconds: number; maxGuesses: number; guessPoints: number[]; speedPoints: number; maxScore: number; lives: number };
type CountryName = { code: string; name: string };
type Result = { solved: boolean; guesses: number };
type BoardRow = { userId: string; name: string; score?: number; results?: Result[]; best?: number };

const ARROW_TURN: Record<Compass, number> = { N: 90, NE: 135, E: 180, SE: 225, S: 270, SW: 315, W: 0, NW: 45 };
const flagUrl = (code: string) => `/.proxy/api/geodaily/flag/${code}`;

/** One square per prompt: green first guess, yellow second, orange third, red missed (like the share post). */
function resultSquares(results: Result[], total = results.length, now = -1): HTMLElement {
  const out = el("span", { class: "geo-squares", ariaHidden: "true" } as Partial<HTMLSpanElement>);
  for (let i = 0; i < total; i++) {
    const r = results[i];
    out.append(el("i", { class: r ? (!r.solved ? "miss" : r.guesses <= 1 ? "g1" : r.guesses === 2 ? "g2" : "g3") : i === now ? "now" : "" }));
  }
  return out;
}

const resultOf = (r: Round): Result => ({ solved: r.solved, guesses: r.guesses.length });

function modeTabs(current: "solo" | "infinite", session: Session): HTMLElement {
  return tabs(
    [
      ["solo", "Daily", "calendar"],
      ["infinite", "Endless", "sync"],
    ],
    current,
    (mode) => (mode === "solo" ? void geodaily(session) : void geoEndless(session)),
    "Mode",
  );
}

/** The clue itself: a drawn outline, a flag, a word or a list of neighbours. */
function clueView(clue: Clue, answerCode: string | null): HTMLElement {
  const body = (() => {
    switch (clue.kind) {
      case "outline": {
        const holder = el("div", { class: "geo-outline" });
        holder.innerHTML = `<svg viewBox="0 0 200 200" role="img" aria-label="A country's outline"><path d="${(clue.outline ?? "").replace(/[^0-9MLZmlz.,\- ]/g, "")}"/></svg>`;
        return holder;
      }
      case "flag": {
        const src = clue.image || (answerCode ? flagUrl(answerCode) : "");
        return el("div", { class: "geo-flag" }, src ? el("img", { src, alt: "A country's flag", draggable: false }) : null);
      }
      case "neighbours":
        return el("div", { class: "geo-items" }, ...(clue.items ?? []).map((n) => el("span", { class: "chip chip-plain", textContent: n })));
      default:
        return el("div", { class: `geo-word${clue.kind === "dialling" ? " mono" : ""}`, textContent: clue.text ?? "" });
    }
  })();
  return el("div", { class: `geo-clue geo-${clue.kind}` }, el("span", { class: "tag", textContent: clue.label }), el("h2", { class: "geo-question", textContent: clue.question }), body);
}

function hintRow(h: Hint): HTMLElement {
  if (h.correct) return el("li", { class: "geo-hint right" }, icon("check", 15), el("strong", { textContent: h.name }), el("span", { class: "muted", textContent: "That's it" }));
  const arrow = el("span", { class: "geo-arrow", title: `Head ${h.direction}` }, icon("arrowLeft", 15));
  arrow.style.transform = `rotate(${ARROW_TURN[h.direction ?? "N"]}deg)`;
  return el(
    "li",
    { class: "geo-hint" },
    el("strong", { textContent: h.name }),
    h.borders ? el("span", { class: "chip chip-sm", textContent: "Borders it" }) : null,
    el("span", { class: "geo-km mono", textContent: `${h.km.toLocaleString("en-GB")} km` }),
    arrow,
  );
}

function hintList(round: Round, maxGuesses: number): HTMLElement {
  const list = el("ol", { class: "geo-hints" }, ...round.guesses.map(hintRow));
  for (let i = round.guesses.length; i < maxGuesses; i++) list.append(el("li", { class: "geo-hint empty" }, el("span", { class: "muted", textContent: `Guess ${i + 1}` })));
  return list;
}

/**
 * The guess box: suggestions from every country's name as you type (arrow keys and Enter pick one).
 * Names already guessed this round are left out.
 */
function guessBox(countries: CountryName[], used: Set<string>, onGuess: (text: string) => void): { form: HTMLFormElement; input: HTMLInputElement; button: HTMLButtonElement } {
  const input = el("input", { class: "alt-input", type: "text", maxLength: 60, placeholder: "Type a country", autocomplete: "off", spellcheck: false, ariaLabel: "Your guess", role: "combobox" } as Partial<HTMLInputElement>);
  input.setAttribute("aria-autocomplete", "list");
  const list = el("ul", { class: "geo-suggest", role: "listbox" } as Partial<HTMLUListElement>);
  const button = el("button", { class: "btn btn-accent", type: "submit" }, "Guess");
  let shown: CountryName[] = [];
  let active = -1;

  const fold = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z ]/g, "");
  const folded = countries.map((c) => ({ ...c, key: fold(c.name) }));

  function render(): void {
    list.replaceChildren(
      ...shown.map((c, i) =>
        el("li", {
          class: i === active ? "on" : "",
          role: "option",
          textContent: c.name,
          onmousedown: (e: MouseEvent) => {
            e.preventDefault();
            pick(c);
          },
        } as Partial<HTMLLIElement>),
      ),
    );
    list.hidden = !shown.length;
  }

  function update(): void {
    const q = fold(input.value).trim();
    active = -1;
    if (!q) shown = [];
    else {
      const starts = folded.filter((c) => !used.has(c.code) && (c.key.startsWith(q) || c.key.split(" ").some((w) => w.startsWith(q))));
      const contains = folded.filter((c) => !used.has(c.code) && !starts.includes(c) && c.key.includes(q));
      shown = [...starts, ...contains].slice(0, 6);
      if (shown.length) active = 0;
    }
    render();
  }

  function pick(c: CountryName): void {
    input.value = c.name;
    shown = [];
    render();
    onGuess(c.name);
  }

  input.oninput = update;
  input.onkeydown = (e) => {
    if (!shown.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      render();
    } else if (e.key === "Escape") {
      shown = [];
      render();
    }
  };
  input.onblur = () => window.setTimeout(() => ((shown = []), render()), 120);
  const form = el(
    "form",
    {
      class: "alt-form geo-form",
      onsubmit: (e: SubmitEvent) => {
        e.preventDefault();
        if (shown.length && active >= 0) return pick(shown[active]);
        const text = input.value.trim();
        if (text) onGuess(text);
      },
    } as Partial<HTMLFormElement>,
    el("div", { class: "geo-field" }, input, list),
    button,
  );
  list.hidden = true;
  return { form, input, button };
}

/** A round's clock: the ring and bar, ticking against the server's time. Calls `late` once it's gone. */
function clock(deadline: number, totalMs: number, serverNow: () => number, late: () => void): { ring: HTMLElement; bar: HTMLElement; stop: () => void } {
  const ring = el("div", { class: "alt-clock" }, el("span", { class: "mono" }));
  const bar = el("div", { class: "alt-timebar" }, el("span"));
  const tick = () => {
    const left = deadline - serverNow();
    ring.firstElementChild!.textContent = String(Math.max(0, Math.ceil(left / 1000)));
    ring.classList.toggle("low", left < 6000);
    (bar.firstElementChild as HTMLElement).style.width = `${Math.max(0, Math.min(1, left / totalMs)) * 100}%`;
    if (left < -2600) {
      window.clearInterval(handle);
      late();
    }
  };
  const handle = window.setInterval(tick, 200);
  tick();
  return { ring, bar, stop: () => window.clearInterval(handle) };
}

/** What a finished round shows: the answer (with its flag) and how it went. */
function revealView(r: Round): HTMLElement {
  const a = r.answer;
  return el(
    "div",
    { class: `geo-reveal${r.solved ? " right" : " miss"}` },
    a ? el("img", { class: "geo-reveal-flag", src: flagUrl(a.code), alt: "" }) : null,
    el("div", {}, el("span", { class: "reveal-label", textContent: r.solved ? (r.guesses.length === 1 ? "First guess" : `Guess ${r.guesses.length}`) : "The answer was" }), el("strong", { class: "geo-reveal-name", textContent: a?.name ?? "" })),
    r.solved ? el("span", { class: "reveal-points mono", textContent: `+${r.points}` }) : null,
  );
}

function shake(form: HTMLElement): void {
  form.classList.remove("shake");
  void form.offsetWidth;
  form.classList.add("shake");
}

function helpDialog(config: Config, endless: boolean): void {
  const close = dialog(
    endless ? "How Endless works" : "How to play Geodaily",
    el("p", { textContent: "Each prompt gives one clue about a country: its outline, flag, capital, dialling code, neighbours, or what it calls itself." }),
    el("p", { textContent: `You get ${config.maxGuesses} guesses and ${config.roundSeconds} seconds. A wrong guess tells you how far away the answer is and which way to head.` }),
    endless
      ? el("p", { textContent: `Endless keeps going with random countries. Missing one costs a life; after ${config.lives}, the run is over. Your score is how many you named.` })
      : el("p", {
          textContent: `There are ${config.prompts} prompts a day, the same for everyone in every server. A right answer scores ${config.guessPoints.join(", ")} for the first, second or third guess, plus up to ${config.speedPoints} for speed.`,
        }),
    el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: () => close() }),
  );
}

/** Shared by both modes: the side panel's leaderboard. */
async function drawBoard(side: HTMLElement, session: Session, scope: "global" | "server" | "infinite", day: number, onScope: (s: "global" | "server" | "infinite") => void, total: number): Promise<void> {
  const list = el("div", { class: "board-list" }, loading());
  side.replaceChildren(
    sectionHead("trophy", "Leaderboard", scope === "infinite" ? "Longest endless runs, all time" : `Geodaily ${day}, today`),
    el(
      "div",
      { class: "tabs-full" },
      tabs(
        [
          ["global", "Everyone"],
          ["server", "Server"],
          ["infinite", "Endless"],
        ],
        scope,
        onScope,
        "Leaderboard",
      ),
    ),
    list,
  );
  try {
    const board = await api<{ scope: string; players: BoardRow[]; rank?: number | null; total?: number }>(`/geodaily/leaderboard?guildId=${ctx.guildId}&scope=${scope}`);
    if (board.scope !== scope) return;
    const rows = board.players.map((p, i) =>
      el(
        "li",
        { class: p.userId === session.user.id ? "me" : "" },
        el("span", { class: "rank mono", textContent: String(i + 1) }),
        avatar(p.userId, p.name),
        el("span", { class: "player-name", textContent: p.name }),
        scope === "infinite"
          ? el("span", { class: "player-score mono", textContent: `${p.best} named` })
          : el("span", { class: "board-right" }, resultSquares(p.results ?? [], total), el("span", { class: "player-score mono", textContent: String(p.score ?? 0) })),
      ),
    );
    const empty = scope === "infinite" ? "Nobody has finished an endless run yet." : scope === "server" ? "Nobody here has finished today's Geodaily yet." : "Nobody has finished today's Geodaily yet.";
    list.replaceChildren(
      ...(scope === "global" && board.total
        ? [el("p", { class: "muted board-note", textContent: board.rank ? `You're number ${board.rank.toLocaleString("en-GB")} of ${board.total.toLocaleString("en-GB")} today.` : `${board.total.toLocaleString("en-GB")} played today.` })]
        : []),
      rows.length ? el("ol", { class: "players board-rows" }, ...rows) : el("p", { class: "muted", textContent: empty }),
    );
  } catch (error) {
    list.replaceChildren(el("p", { class: "muted", textContent: errorMessage(error, "Couldn't load the leaderboard.") }));
  }
}

// --- Daily ----------------------------------------------------------------------------------------

export async function geodaily(session: Session): Promise<void> {
  leavePage();
  app.replaceChildren(loading());
  let data: { state: DayState; stats: Stats; countries: CountryName[]; config: Config; shareResults: boolean };
  try {
    data = await api(`/geodaily?guildId=${ctx.guildId}`);
  } catch (error) {
    message("Couldn't load Geodaily", errorMessage(error, "Try again in a moment."), retryButton(() => void geodaily(session)));
    return;
  }
  const { config, countries } = data;
  let state = data.state;
  let stats = data.stats;
  let skew = state.now - Date.now();
  let busy = false;
  let stopClock = () => {};
  let reveal: Round | null = null;
  let scope: "global" | "server" | "infinite" = "global";

  const stage = el("section", { class: "card geo-main" });
  const side = el("section", { class: "alt-side card" });
  app.replaceChildren(
    el(
      "div",
      { class: "page geodaily" },
      topBar("Geodaily", homeButton(), modeTabs("solo", session), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => helpDialog(config, false) }, icon("help", 16), "How to play")),
      el("div", { class: "alt-layout" }, stage, side),
    ),
  );
  const serverNow = () => Date.now() + skew;

  function progress(): HTMLElement {
    const at = state.current ? state.rounds.length : -1;
    return el(
      "div",
      { class: "alt-progress" },
      resultSquares(state.rounds.map(resultOf), state.total, at),
      el("span", { class: "muted mono", textContent: `${Math.min(state.total, state.rounds.length + (state.current ? 1 : 0))} of ${state.total} · ${state.score} pts` }),
    );
  }

  function draw(): void {
    stopClock();
    if (state.current) return drawPrompt(state.current);
    if (reveal) return drawBetween(reveal);
    if (state.finished) return drawFinished();
    if (!state.rounds.length) return drawIntro();
    drawBetween(state.rounds.at(-1)!);
  }

  function drawIntro(): void {
    stage.replaceChildren(
      el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon" }, icon("globe", 26))),
      el("h2", { class: "alt-title", textContent: `Geodaily ${state.day}` }),
      el("p", { class: "muted alt-lede", textContent: `${state.total} countries, ${config.roundSeconds} seconds and ${config.maxGuesses} guesses each. Name each one from a single clue.` }),
      el("p", { class: "muted alt-small", textContent: "Everyone in every server gets the same five today. Once a prompt opens, its clock keeps running." }),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext() }, icon("play", 16), "Start"),
    );
  }

  function drawPrompt(current: Current): void {
    const used = new Set(current.guesses.map((g) => g.code));
    const box = guessBox(countries, used, (text) => void guess(text, box.form, box.button));
    const c = clock(current.deadline, config.roundSeconds * 1000, serverNow, () => void refresh(true));
    stopClock = c.stop;
    stage.replaceChildren(progress(), el("div", { class: "geo-clockline" }, c.ring, c.bar), clueView(current.clue, null), hintList(current, config.maxGuesses), box.form);
    box.input.focus();
  }

  function drawBetween(r: Round): void {
    reveal = null;
    const next = state.rounds.length + 1;
    stage.replaceChildren(
      progress(),
      clueView(r.clue, r.answer?.code ?? null),
      revealView(r),
      hintList(r, config.maxGuesses),
      state.finished
        ? el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => draw() }, icon("trophy", 16), "See your result")
        : el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext() }, icon("play", 16), next === state.total ? "Last prompt" : `Prompt ${next}`),
    );
  }

  function drawFinished(): void {
    const next = el("strong", { class: "mono" });
    const shareBtn: HTMLButtonElement | null = data.shareResults
      ? el(
          "button",
          {
            class: "btn btn-accent",
            type: "button",
            disabled: state.shared,
            onclick: async () => {
              shareBtn!.disabled = true;
              try {
                const r = await api<{ state: DayState }>("/geodaily/share", { method: "POST", body: { guildId: ctx.guildId, channelId: ctx.channelId } });
                state = r.state;
                toast("Shared. Squares only, never the countries.");
                draw();
              } catch (error) {
                toast(errorMessage(error, "Couldn't share."));
                shareBtn!.disabled = false;
              }
            },
          },
          icon(state.shared ? "check" : "share", 16),
          state.shared ? "Shared to the channel" : "Share to the channel",
        )
      : null;
    const named = state.rounds.filter((r) => r.solved).length;
    stage.replaceChildren(
      el("p", { class: "muted alt-small", textContent: `Geodaily ${state.day}` }),
      el("h2", { class: "alt-final mono", textContent: `${state.score}` }),
      el("p", { class: "muted", textContent: named === state.total ? `All ${named} named. ${state.score} of ${state.maxScore} points.` : `${named} of ${state.total} named. ${state.score} of ${state.maxScore} points.` }),
      resultSquares(state.rounds.map(resultOf), state.total),
      el(
        "ol",
        { class: "alt-rounds geo-rounds" },
        ...state.rounds.map((r) =>
          el(
            "li",
            {},
            r.answer ? el("img", { class: "geo-mini-flag", src: flagUrl(r.answer.code), alt: "" }) : null,
            el("span", { class: "round-prompt muted", textContent: r.clue.label }),
            el("span", { class: "round-answer", textContent: r.answer?.name ?? "" }),
            el("span", { class: `tier-chip ${r.solved ? "geo-chip-right" : "t-miss"}`, textContent: r.solved ? `+${r.points}` : "Missed" }),
          ),
        ),
      ),
      el(
        "div",
        { class: "stat-row" },
        metric("calendar", "Played", String(stats.played)),
        metric("trophy", "Best", String(stats.best)),
        metric("flame", "Streak", String(stats.currentStreak)),
        metric("check", "Perfect days", String(stats.perfect)),
      ),
      el("div", { class: "next" }, icon("clock", 16), el("span", { class: "muted", textContent: "Next Geodaily in" }), next),
      el("div", { class: "alt-actions" }, shareBtn, el("button", { class: "btn btn-ghost", type: "button", onclick: () => void geoEndless(session) }, icon("sync", 16), "Keep going in Endless")),
    );
    countdown(next, state.nextAt);
  }

  async function refresh(timedOut = false): Promise<void> {
    try {
      const r = await api<{ state: DayState; stats: Stats }>(`/geodaily?guildId=${ctx.guildId}`);
      const closed = timedOut && state.current && !r.state.current;
      state = r.state;
      stats = r.stats;
      skew = state.now - Date.now();
      if (closed) reveal = state.rounds.at(-1) ?? null;
      draw();
      if (state.finished) board(true);
    } catch (error) {
      toast(errorMessage(error, "Couldn't reach Dreamliner."));
    }
  }

  async function openNext(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const r = await api<{ state: DayState }>("/geodaily/open", { method: "POST", body: { guildId: ctx.guildId } });
      state = r.state;
      skew = state.now - Date.now();
      draw();
    } catch (error) {
      toast(errorMessage(error, "Couldn't open the prompt."));
      await refresh();
    } finally {
      busy = false;
    }
  }

  async function guess(text: string, form: HTMLFormElement, button: HTMLButtonElement): Promise<void> {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      const r = await api<{ state: DayState; hint: Hint; round: Round; stats: Stats | null }>("/geodaily/guess", { method: "POST", body: { guildId: ctx.guildId, guess: text } });
      state = r.state;
      skew = state.now - Date.now();
      if (r.stats) stats = r.stats;
      if (!state.current) reveal = r.round;
      else if (!r.hint.correct) toast(`Not ${r.hint.name}. ${r.hint.km.toLocaleString("en-GB")} km away.`);
      draw();
      if (state.finished && !reveal) board(true);
    } catch (error) {
      if (error instanceof ApiError && error.data.retry === true) {
        toast(error.message);
        shake(form);
      } else {
        toast(errorMessage(error, "Couldn't check that guess."));
        await refresh(true);
      }
    } finally {
      busy = false;
      if (button.isConnected) button.disabled = false;
    }
  }

  function board(fresh = false): void {
    void fresh;
    void drawBoard(side, session, scope, state.day, (s) => ((scope = s), board()), state.total);
  }

  onLeave(() => stopClock());
  draw();
  board();
  if (!state.rounds.length && !localStorage.getItem("dl-geodaily-help")) {
    localStorage.setItem("dl-geodaily-help", "1");
    helpDialog(config, false);
  }
}

// --- Endless --------------------------------------------------------------------------------------

export async function geoEndless(session: Session): Promise<void> {
  leavePage();
  app.replaceChildren(loading());
  let data: { state: EndlessState; countries: CountryName[]; config: Config };
  try {
    data = await api(`/geodaily/infinite?guildId=${ctx.guildId}`);
  } catch (error) {
    message("Couldn't load Geodaily", errorMessage(error, "Try again in a moment."), retryButton(() => void geoEndless(session)));
    return;
  }
  const { config, countries } = data;
  let state = data.state;
  let skew = state.now - Date.now();
  let busy = false;
  let stopClock = () => {};
  let reveal: Round | null = null;
  let scope: "global" | "server" | "infinite" = "infinite";

  const stage = el("section", { class: "card geo-main" });
  const side = el("section", { class: "alt-side card" });
  app.replaceChildren(
    el(
      "div",
      { class: "page geodaily" },
      topBar("Geodaily endless", homeButton(), modeTabs("infinite", session), el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => helpDialog(config, true) }, icon("help", 16), "How to play")),
      el("div", { class: "alt-layout" }, stage, side),
    ),
  );
  const serverNow = () => Date.now() + skew;

  function lives(): HTMLElement {
    const row = el("span", { class: "geo-lives", ariaLabel: `${state.lives} of ${state.maxLives} lives left` } as Partial<HTMLSpanElement>);
    for (let i = 0; i < state.maxLives; i++) row.append(el("span", { class: i < state.lives ? "on" : "" }, icon("heart", 16)));
    return el("div", { class: "alt-progress" }, row, el("span", { class: "muted mono", textContent: `${state.solved} named` }));
  }

  function draw(): void {
    stopClock();
    if (state.current) return drawPrompt(state.current);
    if (reveal) return drawBetween(reveal);
    if (state.over) return drawOver();
    if (state.started && state.last) return drawBetween(state.last);
    drawIntro();
  }

  function drawIntro(): void {
    stage.replaceChildren(
      el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon" }, icon("sync", 26))),
      el("h2", { class: "alt-title", textContent: "Endless" }),
      el("p", { class: "muted alt-lede", textContent: `Random countries, one after another. ${config.maxGuesses} guesses and ${config.roundSeconds} seconds each. Miss ${config.lives} and the run is over.` }),
      ...(state.best ? [el("p", { class: "muted alt-small", textContent: `Your best: ${state.best} named` })] : []),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext(true) }, icon("play", 16), "Start a run"),
    );
  }

  function drawPrompt(current: Current): void {
    const used = new Set(current.guesses.map((g) => g.code));
    const box = guessBox(countries, used, (text) => void guess(text, box.form, box.button));
    const c = clock(current.deadline, config.roundSeconds * 1000, serverNow, () => void refresh(true));
    stopClock = c.stop;
    stage.replaceChildren(lives(), el("div", { class: "geo-clockline" }, c.ring, c.bar), clueView(current.clue, null), hintList(current, config.maxGuesses), box.form);
    box.input.focus();
  }

  function drawBetween(r: Round): void {
    reveal = null;
    stage.replaceChildren(
      lives(),
      clueView(r.clue, r.answer?.code ?? null),
      revealView(r),
      hintList(r, config.maxGuesses),
      state.over
        ? el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => draw() }, icon("trophy", 16), "See your run")
        : el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext(false) }, icon("play", 16), "Next country"),
    );
  }

  function drawOver(): void {
    stage.replaceChildren(
      el("p", { class: "muted alt-small", textContent: "Out of lives" }),
      el("h2", { class: "alt-final mono", textContent: String(state.solved) }),
      el("p", { class: "muted", textContent: `${state.solved === 1 ? "country" : "countries"} named from ${state.played}. ${state.isBest ? "A new personal best." : `Your best is ${state.best}.`}` }),
      el("div", { class: "stat-row" }, metric("check", "Named", String(state.solved)), metric("globe", "Seen", String(state.played)), metric("trophy", "Best", String(state.best))),
      el(
        "div",
        { class: "alt-actions" },
        el("button", { class: "btn btn-accent", type: "button", onclick: () => openNext(true) }, icon("refresh", 16), "Start another run"),
        el("button", { class: "btn btn-ghost", type: "button", onclick: () => void geodaily(session) }, icon("calendar", 16), "Today's Geodaily"),
      ),
    );
  }

  async function refresh(timedOut = false): Promise<void> {
    try {
      const r = await api<{ state: EndlessState }>(`/geodaily/infinite?guildId=${ctx.guildId}`);
      const closed = timedOut && state.current && !r.state.current;
      state = r.state;
      skew = state.now - Date.now();
      if (closed) reveal = state.last;
      draw();
      if (state.over) board();
    } catch (error) {
      toast(errorMessage(error, "Couldn't reach Dreamliner."));
    }
  }

  async function openNext(fresh: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const r = await api<{ state: EndlessState }>("/geodaily/infinite/open", { method: "POST", body: { guildId: ctx.guildId, fresh } });
      state = r.state;
      skew = state.now - Date.now();
      draw();
    } catch (error) {
      toast(errorMessage(error, "Couldn't open the next country."));
    } finally {
      busy = false;
    }
  }

  async function guess(text: string, form: HTMLFormElement, button: HTMLButtonElement): Promise<void> {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      const r = await api<{ state: EndlessState; hint: Hint }>("/geodaily/infinite/guess", { method: "POST", body: { guildId: ctx.guildId, guess: text } });
      state = r.state;
      skew = state.now - Date.now();
      if (!state.current) reveal = state.last;
      else if (!r.hint.correct) toast(`Not ${r.hint.name}. ${r.hint.km.toLocaleString("en-GB")} km away.`);
      draw();
      if (state.over) board();
    } catch (error) {
      if (error instanceof ApiError && error.data.retry === true) {
        toast(error.message);
        shake(form);
      } else {
        toast(errorMessage(error, "Couldn't check that guess."));
        await refresh(true);
      }
    } finally {
      busy = false;
      if (button.isConnected) button.disabled = false;
    }
  }

  function board(): void {
    void drawBoard(side, session, scope, 0, (s) => ((scope = s), board()), config.prompts);
  }

  onLeave(() => stopClock());
  draw();
  board();
}

// --- Game list ------------------------------------------------------------------------------------

function geoArt(): HTMLElement {
  const holder = el("div", { class: "art-geo" });
  // A simple globe: the circle, two meridians and the equator, with a pin.
  holder.innerHTML =
    '<svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="44"/><ellipse cx="60" cy="60" rx="18" ry="44"/><ellipse cx="60" cy="60" rx="34" ry="44"/><line x1="16" y1="60" x2="104" y2="60"/><line x1="22" y1="38" x2="98" y2="38"/><line x1="22" y1="82" x2="98" y2="82"/></svg>';
  return el("div", { class: "game-art art-geodaily", ariaHidden: "true" } as Partial<HTMLDivElement>, holder, el("span", { class: "art-pin" }, icon("location", 16)));
}

function chooseMode(session: Session): void {
  leavePage();
  const card = (art: HTMLElement, title: string, text: string, button: HTMLElement) =>
    el("article", { class: "game-card" }, art, el("div", { class: "game-body" }, el("div", { class: "game-title" }, el("h2", { textContent: title })), el("p", { class: "muted", textContent: text }), el("div", { class: "game-actions" }, button)));
  const flat = (ic: "calendar" | "sync") => el("div", { class: "game-art art-mode", ariaHidden: "true" } as Partial<HTMLDivElement>, el("span", { class: "game-art-icon" }, icon(ic, 28)));
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name, homeButton()),
      pageHead("Geodaily", "Name the country from a single clue. How do you want to play?"),
      el(
        "div",
        { class: "game-grid" },
        card(flat("calendar"), "Daily", "Today's five countries, the same for everyone. Climb the global leaderboard.", cardButton("Play today's five", "play", () => void geodaily(session))),
        card(flat("sync"), "Endless", "Random countries until you miss three. How far can you get?", cardButton("Start a run", "play", () => void geoEndless(session))),
      ),
    ),
  );
}

export const geodailyGame: GameModule = {
  id: "geodaily",
  tags: ["Daily", "Endless"],
  art: geoArt,
  actions: (session) => [cardButton("Daily", "calendar", () => void geodaily(session)), cardButton("Endless", "sync", () => void geoEndless(session), false)],
  open: (session, mode) => (mode === "solo" ? void geodaily(session) : mode === "infinite" ? void geoEndless(session) : chooseMode(session)),
};
