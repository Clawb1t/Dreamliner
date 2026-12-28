import "./boot.css";
import { DiscordSDK } from "@discord/embedded-app-sdk";

/*
 * Dreamliner's Discord Activity: the website's music player, full screen inside Discord. This file
 * only signs in through the Embedded App SDK and then hands over to the player, which is built from
 * the website's own source (activity/player, see docs/activity.md). Opened outside Discord it says so.
 */

type Session = { user: { id: string; name: string; avatar: string | null }; guild: { id: string; name: string }; siteUrl: string };

/** What the player needs from this page. Mirrors `ActivityPlayerOptions` in the website's src/activity/player.tsx. */
type PlayerModule = {
  mountPlayer: (
    root: HTMLElement,
    options: {
      token: string;
      apiBase: string;
      guildId: string;
      user: Session["user"];
      siteUrl: string;
      openExternal: (url: string) => void;
      /** Calls back with true while Discord shows the Activity as a small tile. */
      onCompactChange: (listener: (compact: boolean) => void) => void;
    },
  ) => void;
};

/** Discord serves the page from its own domain and passes /.proxy/... on to this server. */
const API = "/.proxy";
const clientId = document.querySelector<HTMLMetaElement>('meta[name="dl-client-id"]')?.content ?? "";
const playerSrc = document.querySelector<HTMLScriptElement>("script[data-player]")?.dataset.player ?? "assets/player.js";
const app = document.getElementById("app")!;

/** Which start-up step is running, shown and reported if starting fails. */
let step = "loading";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}

function message(title: string, text: string, retry = false): void {
  const box = document.createElement("div");
  box.className = "boot-message";
  const heading = document.createElement("h1");
  heading.textContent = title;
  const body = document.createElement("p");
  body.textContent = text;
  box.append(heading, body);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Try again";
    button.onclick = () => location.reload();
    box.append(button);
  }
  app.replaceChildren(box);
}

/** An answer the server gave on purpose ("Music is turned off in this server."), shown as it is. */
class Refused extends Error {}

async function api<T>(path: string, init: { token?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API}/api${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.ok) return data;
  if (res.status === 403 || res.status === 404) throw new Refused(data.error || "The player isn't available here.");
  throw new Error(data.error || "Something went wrong.");
}

async function boot(): Promise<void> {
  let sdk: DiscordSDK;
  try {
    if (!clientId || !new URLSearchParams(location.search).has("frame_id")) throw new Error("outside");
    sdk = new DiscordSDK(clientId);
  } catch {
    message("Open this in Discord", "The Dreamliner music player runs inside Discord. Use /player in a server to open it.");
    return;
  }
  step = "connecting to Discord";
  await sdk.ready();
  if (!sdk.guildId) {
    message("Open this in a server", "The music player controls the music in a server with Dreamliner. Use /player there.");
    return;
  }
  const guildId = sdk.guildId;

  // The tile size can change while signing in, so listen from the start.
  let compact = false;
  let tell: (compact: boolean) => void = () => undefined;
  void sdk
    .subscribe("ACTIVITY_LAYOUT_MODE_UPDATE", ({ layout_mode }) => {
      // 0 is the full view; picture-in-picture and grid tiles are both too small for the player.
      compact = layout_mode === 1 || layout_mode === 2;
      tell(compact);
    })
    .catch(() => undefined);

  step = "asking Discord to sign you in";
  const { code } = await sdk.commands.authorize({ client_id: clientId, response_type: "code", state: "", prompt: "none", scope: ["identify"] });
  step = "signing in";
  const { access_token: token } = await api<{ access_token: string }>("/token", { body: { code } });
  // Discord's confirmation, this server's details and the player itself don't depend on each other.
  step = "loading the player";
  const [, session, player] = await Promise.all([
    sdk.commands.authenticate({ access_token: token }),
    api<Session>(`/session?guildId=${guildId}`, { token }),
    import(new URL(playerSrc, document.baseURI).href) as Promise<PlayerModule>,
  ]);

  app.className = "";
  app.removeAttribute("aria-live");
  app.replaceChildren();
  player.mountPlayer(app, {
    token,
    apiBase: API,
    guildId,
    user: session.user,
    siteUrl: session.siteUrl,
    openExternal: (url) => void sdk.commands.openExternalLink({ url }).catch(() => undefined),
    onCompactChange: (listener) => {
      tell = listener;
      if (compact) listener(true);
    },
  });
}

/** Problems go to the bot log, a few per visit. */
let reported = 0;
function report(where: string, error: unknown): void {
  if (reported++ >= 5) return;
  void fetch(`${API}/api/client-error`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ step: where, message: errorText(error) }),
  }).catch(() => undefined);
}
window.addEventListener("error", (e) => report("running", e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => report("running", e.reason));

boot().catch((error) => {
  if (error instanceof Refused) return message("Music isn't available here", error.message);
  console.error(error);
  report(step, error);
  message("Couldn't start", `${errorText(error) || "Something went wrong"} (while ${step}).`, true);
});
