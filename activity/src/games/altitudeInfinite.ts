import { icon } from "../icons";
import { ApiError, api, app, avatar, ctx, dialog, el, errorMessage, feet, homeButton, leavePage, loading, message, metric, onLeave, retryButton, sectionHead, toast, topBar, type Session } from "../lib";
import { modeSwitch, tierChip, type Tier } from "./altitude";

/*
 * Altitude infinite: an endless climb on fuel. Each prompt burns a little more fuel than the last;
 * accepted answers refuel by tier. Running dry ends the run. The clock and the tank live on the
 * server; the page draws them.
 */

type Round = { prompt: string; answer: string | null; tier: Tier | null; tierName: string | null; tierLine: string | null; points: number; cost: number; refuel: number };
type State = {
  fuel: number;
  maxFuel: number;
  score: number;
  feet: number;
  flown: number;
  nextCost: number;
  current: { prompt: string; deadline: number; cost: number } | null;
  last: Round | null;
  recent: Round[];
  over: boolean;
  overReason: "fuel" | "prompts" | null;
  best: number;
  isBest: boolean;
  started: boolean;
  now: number;
};
type Config = { roundSeconds: number; feetPerPoint: number; startFuel: number; maxFuel: number; refuel: Record<Tier, number>; tiers: { id: Tier; name: string; points: number }[] };
type BoardRow = { userId: string; name: string; feet: number; runs: number };

export async function altitudeInfinite(session: Session): Promise<void> {
  leavePage();
  app.replaceChildren(loading());
  let data: { state: State; config: Config };
  try {
    data = await api(`/altitude/infinite?guildId=${ctx.guildId}`);
  } catch (error) {
    message("Couldn't load Altitude", errorMessage(error, "Try again in a moment."), retryButton(() => void altitudeInfinite(session)));
    return;
  }
  const { config } = data;
  let state = data.state;
  let skew = state.now - Date.now();
  let busy = false;
  let timer = 0;
  let showReveal: Round | null = null;

  const tank = el("aside", { class: "alt-gauge fuel-gauge", ariaLabel: "Fuel" } as Partial<HTMLElement>);
  const stage = el("section", { class: "alt-stage" });
  const side = el("section", { class: "alt-side card" });
  app.replaceChildren(
    el(
      "div",
      { class: "page altitude" },
      topBar(
        "Altitude infinite",
        homeButton(),
        modeSwitch("infinite", session),
        el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => help() }, icon("help", 16), "How to play"),
      ),
      el("div", { class: "alt-layout" }, el("section", { class: "card alt-main" }, tank, stage), side),
    ),
  );

  const serverNow = () => Date.now() + skew;
  const refuelFt = (n: number) => `${n > 0 ? "+" : ""}${n}`;

  function drawTank(): void {
    const pct = Math.max(0, Math.min(1, state.fuel / state.maxFuel));
    const fill = el("div", { class: `gauge-fill fuel-fill${pct < 0.25 ? " low" : ""}` });
    fill.style.height = `${pct * 100}%`;
    const start = el("div", { class: "gauge-tick passed", title: "A full tank at take-off" }, el("span", { class: "mono", textContent: String(config.startFuel) }));
    start.style.bottom = `${(config.startFuel / state.maxFuel) * 100}%`;
    tank.replaceChildren(
      el("div", { class: "gauge-reading" }, el("strong", { class: "mono", textContent: `${state.fuel} fuel` }), el("span", { class: "muted", textContent: feet(state.feet) })),
      el("div", { class: "gauge-track" }, fill, start),
    );
  }

  function draw(): void {
    window.clearInterval(timer);
    drawTank();
    if (state.current) return drawPrompt(state.current);
    if (state.over) return drawOver();
    if (showReveal ?? (state.started && state.last)) return drawBetween(showReveal ?? state.last!);
    drawIntro();
  }

  function drawIntro(): void {
    stage.replaceChildren(
      el("div", { class: "alt-hero" }, el("span", { class: "alt-hero-icon" }, icon("sync", 26))),
      el("h2", { class: "alt-title", textContent: "Infinite climb" }),
      el(
        "p",
        { class: "muted alt-lede", textContent: `Keep answering for as long as your fuel lasts. Every prompt burns fuel, a little more each time; rare answers refuel the tank. ${config.roundSeconds} seconds a prompt.` },
      ),
      ...(state.best ? [el("p", { class: "muted alt-small", textContent: `Your best: ${feet(state.best)}` })] : []),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext(true) }, icon("play", 16), "Take off"),
    );
  }

  function fuelLine(r: Round): HTMLElement {
    const net = r.refuel - r.cost;
    return el("span", { class: `fuel-net mono${net < 0 ? " down" : " up"}`, textContent: `${refuelFt(net)} fuel` });
  }

  function reveal(r: Round): HTMLElement {
    if (!r.tier) {
      return el(
        "div",
        { class: "alt-reveal miss" },
        el("span", { class: "reveal-label", textContent: "Out of time" }),
        fuelLine(r),
        el("p", { class: "muted", textContent: "No answer, no refuel." }),
      );
    }
    return el(
      "div",
      { class: `alt-reveal t-${r.tier}` },
      el("span", { class: "reveal-answer", textContent: r.answer ?? "" }),
      el("span", { class: "reveal-tier" }, r.tierName ?? ""),
      el("span", { class: "reveal-points mono", textContent: `+${(r.points * config.feetPerPoint).toLocaleString("en-GB")} ft` }),
      fuelLine(r),
    );
  }

  function drawBetween(r: Round): void {
    showReveal = null;
    stage.replaceChildren(
      el("p", { class: "muted alt-small", textContent: `Prompt ${state.flown}` }),
      el("p", { class: "muted alt-small", textContent: r.prompt }),
      reveal(r),
      el("button", { class: "btn btn-accent alt-go", type: "button", onclick: () => openNext(false) }, icon("play", 16), "Next prompt"),
      el("p", { class: "muted alt-small", textContent: `The next one burns ${state.nextCost} fuel.` }),
    );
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
    stage.replaceChildren(
      el("p", { class: "muted alt-small mono", textContent: `Prompt ${state.flown + 1} · burns ${current.cost} fuel` }),
      ring,
      el("h2", { class: "alt-prompt", textContent: current.prompt }),
      bar,
      form,
      el("p", { class: "muted alt-small", textContent: "Not accepted? Try another while the clock runs." }),
    );
    input.focus();
    const total = config.roundSeconds * 1000;
    const tick = () => {
      const left = current.deadline - serverNow();
      ring.firstElementChild!.textContent = String(Math.max(0, Math.ceil(left / 1000)));
      ring.classList.toggle("low", left < 5000);
      (bar.firstElementChild as HTMLElement).style.width = `${Math.max(0, Math.min(1, left / total)) * 100}%`;
      if (left < -2600) {
        window.clearInterval(timer);
        void refresh(true);
      }
    };
    tick();
    timer = window.setInterval(tick, 200);
  }

  function drawOver(): void {
    stage.replaceChildren(
      el("p", { class: "muted alt-small", textContent: state.overReason === "prompts" ? "You've flown every route there is" : "Out of fuel" }),
      el("h2", { class: "alt-final mono", textContent: feet(state.feet) }),
      el("p", { class: "muted", textContent: state.isBest ? "A new personal best." : `Your best is ${feet(state.best)}.` }),
      el(
        "ol",
        { class: "alt-rounds" },
        ...state.recent.map((r) =>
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
        metric("climb", "Prompts", String(state.flown)),
        metric("trophy", "Best", feet(state.best)),
        metric("flame", "Fuel left", String(state.fuel)),
      ),
      el("div", { class: "alt-actions" }, el("button", { class: "btn btn-accent", type: "button", onclick: () => openNext(true) }, icon("refresh", 16), "Fly again")),
    );
  }

  async function refresh(timedOut = false): Promise<void> {
    try {
      const r = await api<{ state: State }>(`/altitude/infinite?guildId=${ctx.guildId}`);
      state = r.state;
      skew = state.now - Date.now();
      if (timedOut && !state.current) showReveal = state.last;
      draw();
      if (state.over) void drawBoard();
    } catch (error) {
      toast(errorMessage(error, "Couldn't reach Dreamliner."));
    }
  }

  async function openNext(fresh: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const r = await api<{ state: State }>("/altitude/infinite/open", { method: "POST", body: { guildId: ctx.guildId, fresh } });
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
      const r = await api<{ state: State; round: Round }>("/altitude/infinite/answer", { method: "POST", body: { guildId: ctx.guildId, answer } });
      state = r.state;
      skew = state.now - Date.now();
      if (state.over) {
        window.clearInterval(timer);
        drawTank();
        stage.replaceChildren(el("p", { class: "muted alt-small", textContent: r.round.prompt }), reveal(r.round));
        window.setTimeout(() => {
          if (!stage.isConnected) return;
          draw();
          void drawBoard();
        }, 2200);
      } else {
        showReveal = r.round;
        draw();
      }
    } catch (error) {
      if (error instanceof ApiError && error.data.retry === true) {
        toast(error.message);
        input.select();
        input.parentElement?.classList.remove("shake");
        void input.parentElement?.offsetWidth;
        input.parentElement?.classList.add("shake");
      } else {
        toast(errorMessage(error, "Couldn't check that answer."));
        await refresh(true);
      }
    } finally {
      busy = false;
      if (send.isConnected) send.disabled = false;
    }
  }

  async function drawBoard(): Promise<void> {
    const list = el("div", { class: "board-list" }, loading());
    side.replaceChildren(sectionHead("trophy", "Highest climbs", "Infinite runs from every server, all time"), list);
    try {
      const board = await api<{ players: BoardRow[] }>(`/altitude/leaderboard?guildId=${ctx.guildId}&scope=infinite`);
      list.replaceChildren(
        el("p", { class: "muted board-note", textContent: state.best ? `Your best: ${feet(state.best)}` : "Finish a run to get on the board." }),
        board.players.length
          ? el(
              "ol",
              { class: "players board-rows" },
              ...board.players.map((p, i) =>
                el(
                  "li",
                  { class: p.userId === session.user.id ? "me" : "" },
                  el("span", { class: "rank mono", textContent: String(i + 1) }),
                  avatar(p.userId, p.name),
                  el("span", { class: "player-name", textContent: p.name }),
                  el("span", { class: "player-score mono", textContent: `${(p.feet / 1000).toFixed(1)}k ft` }),
                ),
              ),
            )
          : el("p", { class: "muted", textContent: "Nobody has finished an infinite run yet." }),
      );
    } catch (error) {
      list.replaceChildren(el("p", { class: "muted", textContent: errorMessage(error, "Couldn't load the leaderboard.") }));
    }
  }

  function help(): void {
    const close = dialog(
      "How Infinite works",
      el("p", { textContent: `You start with ${config.startFuel} fuel. Each prompt burns some (25 at first, rising by 2 a prompt), and you get ${config.roundSeconds} seconds to answer.` }),
      el("p", { textContent: "An accepted answer refuels the tank. The rarer it is, the more fuel you get back and the higher you climb. Running out of time burns the fuel and earns nothing." }),
      el(
        "ul",
        { class: "tier-list" },
        ...config.tiers.map((t) => el("li", {}, tierChip(t.id, t.name), el("span", { class: "mono muted", textContent: `+${config.refuel[t.id]} fuel` }))),
      ),
      el("p", { class: "muted", textContent: `The tank holds ${config.maxFuel}. When it's empty, the run is over and your height counts towards the board.` }),
      el("button", { class: "btn btn-accent", type: "button", textContent: "Got it", onclick: () => close() }),
    );
  }

  onLeave(() => window.clearInterval(timer));
  draw();
  void drawBoard();
  if (!state.started && !localStorage.getItem("dl-altitude-infinite-help")) {
    localStorage.setItem("dl-altitude-infinite-help", "1");
    help();
  }
}
