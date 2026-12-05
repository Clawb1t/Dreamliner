import "./styles.css";
import { DiscordSDK } from "@discord/embedded-app-sdk";
import { icon, type IconName } from "./icons";
import { api, app, ctx, el, leavePage, message, nav, pageHead, topBar, type Session } from "./lib";
import { wordliner } from "./wordliner";
import { altitude } from "./altitude";
import { party } from "./party";

/*
 * Dreamliner Minigames: the page Discord loads as the app's Activity. Signs in through the Embedded
 * App SDK, asks the bot which game to open, and runs it. Only works inside Discord; opened anywhere
 * else it says so.
 */

const clientId = document.querySelector<HTMLMetaElement>('meta[name="dl-client-id"]')?.content ?? "";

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
  ctx.token = auth.access_token;
  step = "confirming the sign-in with Discord";
  await sdk.commands.authenticate({ access_token: ctx.token });
  step = "loading this server's games";

  ctx.guildId = sdk.guildId ?? "";
  ctx.channelId = sdk.channelId ?? "";
  ctx.instanceId = sdk.instanceId ?? "";
  if (!ctx.guildId) {
    message("Open this in a server", "Minigames are played in a server with Dreamliner. Use /minigames there.");
    return;
  }
  const session = await api<Session>(`/session?guildId=${ctx.guildId}&channelId=${ctx.channelId}`);
  if (!session.games.length) {
    message("No games here yet", "This server hasn't turned any minigames on.");
    return;
  }
  nav.home = () => picker(session);
  const open = session.open;
  if (open === "wordliner") return void wordliner(session);
  if (open === "altitude" && session.mode) {
    if (session.mode === "solo") return void altitude(session);
    return party(session);
  }
  if (open === "altitude") return altitudeModes(session);
  picker(session);
}

const GAME_ICONS: Record<string, IconName> = { wordliner: "games", altitude: "climb" };
const GAME_TAGS: Record<string, string[]> = { wordliner: ["Daily", "Solo"], altitude: ["Daily", "Solo", "Party"] };

/** A small picture of each game for its card. */
function art(id: string): HTMLElement {
  const box = el("div", { class: "game-art", ariaHidden: "true" } as Partial<HTMLDivElement>);
  if (id === "wordliner") {
    const scores = ["correct", "absent", "present", "absent", "correct"];
    box.append(el("div", { class: "art-tiles" }, ..."plane".split("").map((ch, i) => el("span", { class: `tile ${scores[i]}`, textContent: ch }))));
  } else if (id === "altitude") {
    const steps = ["runway", "cruising", "high", "stratosphere", "space"];
    box.append(
      el("div", { class: "art-climb" }, ...steps.map((t, i) => {
        const bar = el("i", { class: `t-${t}` });
        bar.style.height = `${22 + i * 16}%`;
        return bar;
      })),
      el("span", { class: "art-plane" }, icon("climb", 18)),
    );
  } else box.append(el("span", { class: "game-art-icon" }, icon(GAME_ICONS[id] ?? "games", 30)));
  return box;
}

/** The game list /minigames opens on: one card per game this server has turned on. */
function picker(session: Session): void {
  leavePage();
  const card = (g: Session["games"][number]) => {
    const actions =
      g.id === "altitude"
        ? [
            el("button", { class: "btn btn-light", type: "button", onclick: () => void altitude(session) }, icon("person", 15), "Solo"),
            el("button", { class: "btn btn-ghost", type: "button", onclick: () => party(session) }, icon("people", 15), "Party"),
          ]
        : [el("button", { class: "btn btn-light", type: "button", onclick: () => void wordliner(session) }, icon("play", 14), "Play")];
    return el(
      "article",
      { class: `game-card game-${g.id}` },
      art(g.id),
      el(
        "div",
        { class: "game-body" },
        el("div", { class: "game-title" }, el("h2", { textContent: g.name }), el("span", { class: "game-tags" }, ...(GAME_TAGS[g.id] ?? []).map((t) => el("span", { class: "tag", textContent: t })))),
        el("p", { class: "muted", textContent: g.blurb }),
        el("div", { class: "game-actions" }, ...actions),
      ),
    );
  };
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name),
      pageHead("Minigames", "Play right here in Discord. Pick a game to start."),
      el("div", { class: "group-label" }, "Games", el("span", { class: "count", textContent: String(session.games.length) })),
      el("div", { class: "game-grid" }, ...session.games.map(card)),
    ),
  );
}

/** Altitude opened from a shared post without a mode: solo or party. */
function altitudeModes(session: Session): void {
  leavePage();
  const item = (ic: IconName, title: string, text: string, label: string, go: () => void) =>
    el(
      "article",
      { class: "game-card mode-card" },
      el("div", { class: "game-art", ariaHidden: "true" } as Partial<HTMLDivElement>, el("span", { class: "game-art-icon" }, icon(ic, 28))),
      el("div", { class: "game-body" }, el("div", { class: "game-title" }, el("h2", { textContent: title })), el("p", { class: "muted", textContent: text }), el("div", { class: "game-actions" }, el("button", { class: "btn btn-light", type: "button", onclick: go }, icon("play", 14), label))),
    );
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name, session.games.length > 1 ? el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => picker(session) }, icon("arrowLeft", 16), "All games") : null),
      pageHead("Altitude", "Name something nobody else would. How do you want to play?"),
      el(
        "div",
        { class: "game-grid" },
        item("person", "Solo", "Today's five prompts, the same for everyone. Climb the global leaderboard.", "Play solo", () => void altitude(session)),
        item("people", "Party", "Play live with everyone in this channel. Last one with a seat wins.", "Start a party", () => party(session)),
      ),
    ),
  );
}

/** Errors after start-up (a button that throws, a failed render) go to the bot log too. */
let reported = 0;
function report(where: string, error: unknown): void {
  if (reported++ >= 5) return;
  void fetch("/.proxy/api/client-error", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ step: where, message: errorText(error) }),
  }).catch(() => undefined);
}
window.addEventListener("error", (e) => report("running", e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => report("running", e.reason));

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
