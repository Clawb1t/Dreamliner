import "./styles.css";
import { DiscordSDK } from "@discord/embedded-app-sdk";
import { icon, type IconName } from "./icons";
import { api, app, ctx, el, leavePage, logo, message, type Session } from "./lib";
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
  const open = session.open ?? (session.games.length === 1 ? session.games[0].id : null);
  if (open === "wordliner") return void wordliner(session);
  if (open === "altitude") {
    if (session.mode === "solo") return void altitude(session);
    if (session.mode === "party") return party(session);
    return altitudeModes(session);
  }
  picker(session);
}

const GAME_ICONS: Record<string, IconName> = { wordliner: "games", altitude: "climb" };

function picker(session: Session): void {
  leavePage();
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
            { class: "picker-item", type: "button", onclick: () => (g.id === "wordliner" ? void wordliner(session) : altitudeModes(session)) },
            el("span", { class: "picker-icon" }, icon(GAME_ICONS[g.id] ?? "games", 20)),
            el("span", { class: "picker-text" }, el("strong", { textContent: g.name }), el("span", { class: "muted", textContent: g.blurb })),
          ),
        ),
      ),
    ),
  );
}

/** Altitude opened without a mode: solo or party. */
function altitudeModes(session: Session): void {
  leavePage();
  const item = (ic: IconName, title: string, text: string, go: () => void) =>
    el(
      "button",
      { class: "picker-item", type: "button", onclick: go },
      el("span", { class: "picker-icon" }, icon(ic, 20)),
      el("span", { class: "picker-text" }, el("strong", { textContent: title }), el("span", { class: "muted", textContent: text })),
    );
  app.replaceChildren(
    el(
      "div",
      { class: "picker" },
      el("div", { class: "brand" }, logo(), el("div", {}, el("h1", { textContent: "Altitude" }), el("p", { class: "muted", textContent: "Name something nobody else would." }))),
      el(
        "div",
        { class: "picker-list" },
        item("person", "Solo", "Today's five prompts, the same for everyone. Climb the global leaderboard.", () => void altitude(session)),
        item("people", "Party", "Play live with everyone in this channel. Last one with a seat wins.", () => party(session)),
      ),
      session.games.length > 1 ? el("button", { class: "btn btn-ghost btn-sm picker-back", type: "button", onclick: () => picker(session) }, icon("arrowLeft", 16), "All games") : null,
    ),
  );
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
