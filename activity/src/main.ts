import "./styles.css";
import { DiscordSDK } from "@discord/embedded-app-sdk";
import { api, ctx, message, nav, type Session } from "./lib";
import { gameById } from "./games";
import { home } from "./home";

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
  ctx.guildId = sdk.guildId ?? "";
  ctx.channelId = sdk.channelId ?? "";
  ctx.instanceId = sdk.instanceId ?? "";
  if (!ctx.guildId) {
    message("Open this in a server", "Minigames are played in a server with Dreamliner. Use /minigames there.");
    return;
  }
  // Discord's confirmation and this server's game list don't depend on each other: ask for both at once.
  step = "loading this server's games";
  const [, session] = await Promise.all([
    sdk.commands.authenticate({ access_token: ctx.token }),
    api<Session>(`/session?guildId=${ctx.guildId}&channelId=${ctx.channelId}`),
  ]);
  if (!session.games.length) {
    message("No games here yet", "This server hasn't turned any minigames on.");
    return;
  }
  nav.home = () => home(session);
  // A shared post's Play button opens its game straight away; everything else starts at the list.
  const asked = gameById(session.open);
  if (asked) asked.open(session, session.mode);
  else home(session);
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
