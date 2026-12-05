import { icon } from "../icons";
import { ApiError, api, app, avatar, cardButton, countdown, ctx, dialog, el, errorMessage, feet, homeButton, leavePage, loading, message, metric, onLeave, pageHead, retryButton, sectionHead, tabs, toast, topBar, type GameModule, type Session } from "../lib";
import { party } from "./party";
import { altitudeInfinite } from "./altitudeInfinite";

/*
 * Altitude solo: today's five prompts, the same for everyone in every server. Each prompt's clock
 * runs on the server; the page only shows it. Rarer answers climb higher.
 */

export type Tier = "runway" | "holding" | "cruising" | "high" | "stratosphere" | "space";
type Round = { prompt: string; answer: string | null; tier: Tier | null; tierName: string | null; tierLine: string | null; points: number };
type State = {
  day: number;
  nextAt: number;
  total: number;
  rounds: Round[];
  current: { index: number; prompt: string; deadline: number } | null;
  score: number;
  feet: number;
  finished: boolean;
  shared: boolean;
  now: number;
};
type Stats = { played: number; best: number; average: number; currentStreak: number; bestStreak: number; spaceCount: number };
type TierInfo = { id: Tier; name: string; points: number; line: string };
type Config = { roundSeconds: number; prompts: number; feetPerPoint: number; ceiling: number; tiers: TierInfo[]; landmarks: { feet: number; label: string }[] };
type BoardRow = { userId: string; name: string; score?: number; feet?: number; tiers?: (Tier | null)[]; wins?: number; played?: number };
type Board = { scope: "global" | "server" | "party"; players: BoardRow[]; rank?: number | null; total?: number };

/** One square per prompt, coloured by tier (the same colours as the share post). */
export function squares(tiers: (Tier | null)[], total = tiers.length, now = -1): HTMLElement {
  const out = el("span", { class: "alt-squares", ariaHidden: "true" } as Partial<HTMLSpanElement>);
  for (let i = 0; i < total; i++) out.append(el("i", { class: tiers[i] ? `t-${tiers[i]}` : i < tiers.length ? "t-miss" : i === now ? "now" : "" }));
  return out;
}

export function tierChip(tier: Tier, name: string, points?: number): HTMLElement {
  return el("span", { class: `tier-chip t-${tier}` }, name, points !== undefined ? el("span", { class: "mono", textContent: `+${points}` }) : null);
}

/** The Daily / Infinite / Party switch in the top bar. */
export function modeSwitch(current: "solo" | "infinite" | "party", session: Session): HTMLElement {
  return tabs(
    [
      ["solo", "Daily", "calendar"],
      ["infinite", "Infinite", "sync"],
      ["party", "Party", "people"],
    ],
    current,
    (mode) => (mode === "solo" ? void altitude(session) : mode === "infinite" ? void altitudeInfinite(session) : party(session)),
    "Mode",
  );
}

/** Leaderboards seen in the last 30 seconds, so flicking between tabs is instant. */
const boards = new Map<Board["scope"], { at: number; board: Board }>();
const BOARD_TTL_MS = 30_000;

async function loadBoard(scope: Board["scope"], fresh = false): Promise<Board> {
  const hit = boards.get(scope);
  if (!fresh && hit && Date.now() - hit.at < BOARD_TTL_MS) return hit.board;
  const board = await api<Board>(`/altitude/leaderboard?guildId=${ctx.guildId}&scope=${scope}`);
  boards.set(scope, { at: Date.now(), board });
  return board;
}

const LABELLED = new Set([10_000, 18_000, 29_032, 35_000, 42_000]);

const ordinal = (n: number) => {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
};

export async function altitude(session: Session): Promise<void> {
  leavePage();
  app.replaceChildren(loading());
  let data: { state: State; stats: Stats; config: Config; shareResults: boolean };
  try {
    data = await api(`/altitude?guildId=${ctx.guildId}`);
  } catch (error) {
    message("Couldn't load Altitude", errorMessage(error, "Try again in a moment."), retryButton(() => void altitude(session)));
    return;
  }
  const { config } = data;
  let state = data.state;
  let stats = data.stats;
  /** Server clock minus ours. */
  let skew = state.now - Date.now();
  let busy = false;
  let lastReveal: Round | null = null;
  let timer = 0;
  let boardScope: Board["scope"] = "global";

  const gauge = el("aside", { class: "alt-gauge", ariaLabel: "Altitude" } as Partial<HTMLElement>);
  const stage = el("section", { class: "alt-stage" });
  const side = el("section", { class: "alt-side" });

  const header = topBar(
    "Altitude",
    homeButton(),
    modeSwitch("solo", session),
    el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => help() }, icon("help", 16), "How to play"),
  );
  app.replaceChildren(
    el(
      "div",
      { class: "page altitude" },
      header,
      el("div", { class: "alt-layout" }, el("section", { class: "card alt-main" }, gauge, stage), side),
    ),
  );
  side.classList.add("card");

  const serverNow = () => Date.now() + skew;

  // --- The altimeter ------------------------------------------------------------------------------

  function drawGauge(): void {
    const pct = Math.min(1, state.feet / config.ceiling);
    const fill = el("div", { class: "gauge-fill" });
    fill.style.height = `${pct * 100}%`;
    const marker = el("div", { class: "gauge-marker" }, icon("climb", 14));
    marker.style.bottom = `${pct * 100}%`;
    const ticks = config.landmarks.map((l) => {
      // Labels only where they won't crowd each other; every landmark still gets a tick.
      const labelled = LABELLED.has(l.feet);
      const t = el("div", { class: `gauge-tick${state.feet >= l.feet ? " passed" : ""}`, title: l.label }, labelled ? el("span", { class: "mono", textContent: `${Math.round(l.feet / 1000)}k` }) : null);
      t.style.bottom = `${(l.feet / config.ceiling) * 100}%`;
      return t;
    });
    const passed = [...config.landmarks].reverse().find((l) => state.feet >= l.feet);
    gauge.replaceChildren(
      el("div", { class: "gauge-reading" }, el("strong", { class: "mono", textContent: feet(state.feet) }), el("span", { class: "muted", textContent: passed ? passed.label : "On the ground" })),
      el("div", { class: "gauge-track" }, fill, ...ticks, marker),
    );
  }

  // --- The stage ----------------------------------------------------------------------------------

  function draw(): void {
    window.clearInterval(timer);
    drawGauge();
    if (state.current) return drawPrompt(state.current);
    if (state.finished) return drawFinished();
    if (!state.rounds.length) return drawIntro();
    drawBetween();
  }

  function progress(): HTMLElement {
    const done = state.rounds.map((r) => r.tier);
    return el("div", { class: "alt-progress" }, squares(done, state.total, state.current ? state.current.index : -1), el("span", { class: "muted mono", textContent: `${Math.min(state.total, state.rounds.length + (state.current ? 1 : 0))} of ${state.total}` }));
  }

  function drawIntro(): void {
    stage.replaceChildren(
      el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon" }, icon("climb", 26))),
      el("h2", { class: "alt-title", textContent: "Today's climb" }),
      el("p", { class: "muted alt-lede", textContent: `${state.total} prompts, ${config.roundSeconds} seconds each. Name something nobody else would. The rarer your answer, the higher you climb.` }),
      el("p", { class: "muted alt-small", textContent: "Everyone in every server gets the same prompts today. Once a prompt opens, its clock keeps running." }),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext() }, icon("play", 16), "Start climbing"),
    );
  }

  function reveal(r: Round): HTMLElement {
    if (!r.tier) {
      return el("div", { class: "alt-reveal miss" }, el("span", { class: "reveal-label", textContent: "Out of time" }), el("p", { class: "muted", textContent: "No answer, no climb. On to the next one." }));
    }
    return el(
      "div",
      { class: `alt-reveal t-${r.tier}` },
      el("span", { class: "reveal-answer", textContent: r.answer ?? "" }),
      el("span", { class: "reveal-tier" }, r.tierName ?? ""),
      el("span", { class: "reveal-points mono", textContent: `+${(r.points * config.feetPerPoint).toLocaleString("en-GB")} ft` }),
      el("p", { class: "muted", textContent: r.tierLine ?? "" }),
    );
  }

  function drawBetween(): void {
    const last = lastReveal ?? state.rounds.at(-1)!;
    const next = state.rounds.length + 1;
    stage.replaceChildren(
      progress(),
      el("p", { class: "muted alt-small", textContent: last.prompt }),
      reveal(last),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext() }, icon("play", 16), next === state.total ? "Last prompt" : `Prompt ${next}`),
    );
    lastReveal = null;
  }

  function drawPrompt(current: NonNullable<State["current"]>): void {
    const input = el("input", { class: "alt-input", type: "text", maxLength: 60, placeholder: "Your answer", autocomplete: "off", spellcheck: false, ariaLabel: "Your answer" } as Partial<HTMLInputElement>);
    const send = el("button", { class: "btn btn-accent", type: "submit" }, "Climb");
    const ring = el("div", { class: "alt-clock" }, el("span", { class: "mono" }));
    const bar = el("div", { class: "alt-timebar" }, el("span"));
    const form = el(
      "form",
      {
        class: "alt-form",
        onsubmit: (e: SubmitEvent) => {
          e.preventDefault();
          void submit(input, send);
        },
      } as Partial<HTMLFormElement>,
      input,
      send,
    );
    stage.replaceChildren(progress(), ring, el("h2", { class: "alt-prompt", textContent: current.prompt }), bar, form, el("p", { class: "muted alt-small", textContent: "Not accepted? Try another while the clock runs." }));
    input.focus();

    const total = config.roundSeconds * 1000;
    const tick = () => {
      const left = current.deadline - serverNow();
      const secs = Math.max(0, Math.ceil(left / 1000));
      ring.firstElementChild!.textContent = String(secs);
      ring.classList.toggle("low", left < 5000);
      (bar.firstElementChild as HTMLElement).style.width = `${Math.max(0, Math.min(1, left / total)) * 100}%`;
      if (left < -2600) {
        window.clearInterval(timer);
        void refresh();
      }
    };
    tick();
    timer = window.setInterval(tick, 200);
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
                const r = await api<{ state: State }>("/altitude/share", { method: "POST", body: { guildId: ctx.guildId, channelId: ctx.channelId } });
                state = r.state;
                toast("Shared. Tiers only, never your answers.");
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
    const top = state.feet >= config.ceiling;
    stage.replaceChildren(
      el("p", { class: "muted alt-small", textContent: `Climb ${state.day}` }),
      el("h2", { class: "alt-final mono", textContent: feet(state.feet) }),
      el("p", { class: "muted", textContent: top ? "The ceiling. A perfect climb." : `${state.score} points out of ${state.total * 100}.` }),
      squares(state.rounds.map((r) => r.tier), state.total),
      el(
        "ol",
        { class: "alt-rounds" },
        ...state.rounds.map((r) =>
          el(
            "li",
            {},
            el("span", { class: "round-prompt muted", textContent: r.prompt }),
            el("span", { class: "round-answer", textContent: r.answer ?? "No answer" }),
            r.tier ? tierChip(r.tier, r.tierName ?? "", r.points) : el("span", { class: "tier-chip t-miss", textContent: "Missed" }),
          ),
        ),
      ),
      el(
        "div",
        { class: "stat-row" },
        ...(
          [
            ["calendar", String(stats.played), "Played"],
            ["trophy", feet(stats.best * config.feetPerPoint), "Best"],
            ["flame", String(stats.currentStreak), "Streak"],
            ["globe", String(stats.spaceCount), "Edge of space"],
          ] as const
        ).map(([ic, v, l]) => metric(ic, l, v)),
      ),
      el("div", { class: "next" }, icon("clock", 16), el("span", { class: "muted", textContent: "Next climb in" }), next),
      el(
        "div",
        { class: "alt-actions" },
        shareBtn,
        el("button", { class: "btn btn-ghost", type: "button", onclick: () => void altitudeInfinite(session) }, icon("sync", 16), "Keep climbing in Infinite"),
        el("button", { class: "btn btn-ghost", type: "button", onclick: () => party(session) }, icon("people", 16), "Start a party"),
      ),
    );
    countdown(next, state.nextAt);
  }

  // --- Actions ------------------------------------------------------------------------------------

  async function refresh(): Promise<void> {
    try {
      const r = await api<{ state: State; stats: Stats }>(`/altitude?guildId=${ctx.guildId}`);
      const missed = r.state.rounds.length > state.rounds.length || (state.current && !r.state.current);
      state = r.state;
      stats = r.stats;
      skew = state.now - Date.now();
      if (missed && !state.finished) lastReveal = state.rounds.at(-1) ?? null;
      draw();
      if (state.finished) void drawBoard(true);
    } catch (error) {
      toast(errorMessage(error, "Couldn't reach Dreamliner."));
    }
  }

  async function openNext(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const r = await api<{ state: State }>("/altitude/open", { method: "POST", body: { guildId: ctx.guildId } });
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

  async function submit(input: HTMLInputElement, send: HTMLButtonElement): Promise<void> {
    const answer = input.value.trim();
    if (busy || !answer) return;
    busy = true;
    send.disabled = true;
    try {
      const r = await api<{ state: State; round: Round; stats: Stats | null }>("/altitude/answer", { method: "POST", body: { guildId: ctx.guildId, answer } });
      state = r.state;
      skew = state.now - Date.now();
      if (r.stats) stats = r.stats;
      lastReveal = r.round;
      if (state.finished) {
        // Show the last answer's tier for a moment before the summary.
        window.clearInterval(timer);
        stage.replaceChildren(progress(), el("p", { class: "muted alt-small", textContent: r.round.prompt }), reveal(r.round));
        drawGauge();
        window.setTimeout(() => {
          if (!stage.isConnected) return;
          draw();
          void drawBoard(true);
        }, 2200);
      } else draw();
    } catch (error) {
      if (error instanceof ApiError && error.data.retry === true) {
        toast(error.message);
        input.select();
        input.parentElement?.classList.remove("shake");
        void input.parentElement?.offsetWidth;
        input.parentElement?.classList.add("shake");
      } else {
        toast(errorMessage(error, "Couldn't check that answer."));
        await refresh();
      }
    } finally {
      busy = false;
      if (send.isConnected) send.disabled = false;
    }
  }

  // --- Leaderboards -------------------------------------------------------------------------------

  async function drawBoard(fresh = false): Promise<void> {
    const scopes: [Board["scope"], string][] = [
      ["global", "Everyone"],
      ["server", "Server"],
      ["party", "Party"],
    ];
    const list = el("div", { class: "board-list" }, loading());
    side.replaceChildren(
      sectionHead("trophy", "Leaderboard", boardScope === "party" ? "Party wins in this server, all time" : `Climb ${state.day}, today`),
      el(
        "div",
        { class: "tabs-full" },
        tabs(scopes, boardScope, (scope) => {
          boardScope = scope;
          void drawBoard();
        }, "Leaderboard"),
      ),
      list,
    );
    try {
      const board = await loadBoard(boardScope, fresh);
      if (board.scope !== boardScope) return;
      const rows = board.players.map((p, i) =>
        el(
          "li",
          { class: p.userId === session.user.id ? "me" : "" },
          el("span", { class: "rank mono", textContent: String(i + 1) }),
          avatar(p.userId, p.name),
          el("span", { class: "player-name", textContent: p.name }),
          board.scope === "party"
            ? el("span", { class: "player-score mono", textContent: `${p.wins} win${p.wins === 1 ? "" : "s"}` })
            : el("span", { class: "board-right" }, squares(p.tiers ?? [], config.prompts), el("span", { class: "player-score mono", textContent: `${Math.round((p.feet ?? 0) / 1000)}k` })),
        ),
      );
      const empty =
        board.scope === "party" ? "No party games here yet." : board.scope === "server" ? "Nobody here has finished today's climb yet." : "Nobody has finished today's climb yet.";
      list.replaceChildren(
        ...(board.scope === "global" && board.total
          ? [el("p", { class: "muted board-note", textContent: board.rank ? `You're ${ordinal(board.rank)} of ${board.total.toLocaleString("en-GB")} today.` : `${board.total.toLocaleString("en-GB")} climbed today.` })]
          : []),
        rows.length ? el("ol", { class: "players board-rows" }, ...rows) : el("p", { class: "muted", textContent: empty }),
      );
    } catch (error) {
      list.replaceChildren(el("p", { class: "muted", textContent: errorMessage(error, "Couldn't load the leaderboard.") }));
    }
  }

  // --- Help ---------------------------------------------------------------------------------------

  function help(): void {
    const close = dialog(
      "How to play",
      el("p", { textContent: `Each day there are ${config.prompts} prompts, the same for everyone in every server. You get ${config.roundSeconds} seconds per prompt to name one answer.` }),
      el("p", { textContent: "The fewer people who'd say the same thing, the higher you climb. An answer that doesn't fit can be swapped for another while the clock runs." }),
      el(
        "ul",
        { class: "tier-list" },
        ...config.tiers.map((t) => el("li", {}, tierChip(t.id, t.name), el("span", { class: "mono muted", textContent: `${(t.points * config.feetPerPoint).toLocaleString("en-GB")} ft` }))),
      ),
      el("p", { class: "muted", textContent: "Rarity comes from how everyone else answered. Until enough people have played, Dreamliner estimates it." }),
      el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: () => close() }),
    );
  }

  onLeave(() => window.clearInterval(timer));
  draw();
  void drawBoard();
  if (!state.rounds.length && !localStorage.getItem("dl-altitude-help")) {
    localStorage.setItem("dl-altitude-help", "1");
    help();
  }
}

function altitudeArt(): HTMLElement {
  const steps: Tier[] = ["runway", "cruising", "high", "stratosphere", "space"];
  return el(
    "div",
    { class: "game-art art-altitude", ariaHidden: "true" } as Partial<HTMLDivElement>,
    el(
      "div",
      { class: "art-climb" },
      ...steps.map((t, i) => {
        const bar = el("i", { class: `t-${t}` });
        bar.style.height = `${22 + i * 16}%`;
        return bar;
      }),
    ),
    el("span", { class: "art-plane" }, icon("climb", 16)),
  );
}

/** Altitude opened from a shared post without a mode: solo or party. */
function chooseMode(session: Session): void {
  leavePage();
  const card = (art: HTMLElement, title: string, text: string, button: HTMLElement) =>
    el("article", { class: "game-card" }, art, el("div", { class: "game-body" }, el("div", { class: "game-title" }, el("h2", { textContent: title })), el("p", { class: "muted", textContent: text }), el("div", { class: "game-actions" }, button)));
  const flat = (ic: "person" | "people" | "sync") => el("div", { class: "game-art art-mode", ariaHidden: "true" } as Partial<HTMLDivElement>, el("span", { class: "game-art-icon" }, icon(ic, 28)));
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name, homeButton()),
      pageHead("Altitude", "Name something nobody else would. How do you want to play?"),
      el(
        "div",
        { class: "game-grid" },
        card(flat("person"), "Daily", "Today's five prompts, the same for everyone. Climb the global leaderboard.", cardButton("Play today's climb", "play", () => void altitude(session))),
        card(flat("sync"), "Infinite", "Keep climbing for as long as your fuel lasts. Rare answers refuel the tank.", cardButton("Take off", "play", () => void altitudeInfinite(session))),
        card(flat("people"), "Party", "Play live with everyone in this channel. Last one with a seat wins.", cardButton("Start a party", "play", () => party(session))),
      ),
    ),
  );
}

export const altitudeGame: GameModule = {
  id: "altitude",
  tags: ["Daily", "Infinite", "Party"],
  art: altitudeArt,
  actions: (session) => [
    cardButton("Daily", "calendar", () => void altitude(session)),
    cardButton("Infinite", "sync", () => void altitudeInfinite(session), false),
    cardButton("Party", "people", () => party(session), false),
  ],
  open: (session, mode) =>
    mode === "solo" ? void altitude(session) : mode === "infinite" ? void altitudeInfinite(session) : mode === "party" ? party(session) : chooseMode(session),
};
