# Minigames (Discord Activity)

Minigames run inside Discord as the app's Activity. There is no way to play them on dreamliner.site;
the dashboard page only explains how to open them and switches each game on or off.

Today there is one game, **Wordliner**: a daily five-letter word, the same for everyone, new at
midnight UTC (puzzle 1 is 1 December 2026).

## How it fits together

- `/minigames <game>` (the `minigames` plugin) checks the plugin is on, the member has
  `minigames.can_play` and the game is enabled, remembers which game was asked for, and answers with
  Discord's "launch Activity" response.
- Discord opens the Activity page, served by the bot itself from `src/activity/server.ts` on
  `ACTIVITY_PORT`. Discord proxies every request through `<application id>.discordsays.com`.
- The page (`activity/`, bundled with esbuild when the server starts) signs in with the Embedded App
  SDK (`identify` scope only), asks `/api/session` which games this server allows, and opens the
  game. Opened from the App Launcher there is no remembered game, so it shows a picker (or opens the
  only enabled game).
- Plays are stored in `wordliner_plays` (migration `0172_wordliner.sql`), one row per member per day.
  Guesses are checked on the server; the answer is never sent until the member has finished.
- "Share to the channel" posts the coloured squares (never letters) as the bot, if sharing is on and
  both the member and the bot can send messages there.

## Setup

1. **Developer Portal, Activities.** Open the application, go to Activities, Settings and turn on
   *Enable Activities*. Discord creates an Entry Point command for the App Launcher; command
   registration carries it over from then on (see `activityEntryPoint` in `src/bot.ts`).
2. **A public HTTPS address for the Activity server.** The server is plain HTTP on `ACTIVITY_PORT`
   (for example 4090). Put it behind HTTPS on a hostname of its own, such as `play.dreamliner.site`,
   with a reverse proxy (Caddy, nginx, the host's own proxy) or a Cloudflare Tunnel. Only `/`,
   `/assets/*` and `/api/*` are served.
3. **Developer Portal, URL Mappings.** Under Activities, URL Mappings, set the root mapping: prefix
   `/`, target the hostname from step 2 without `https://` (for example `play.dreamliner.site`).
4. **Developer Portal, OAuth2.** Make sure there is at least one redirect URI (any of the existing
   dashboard ones is fine; the Activity's sign-in doesn't use it, but Discord requires one).
5. **Environment.** On the bot: `ACTIVITY_PORT=4090`, plus the existing `DISCORD_CLIENT_ID` and
   `DISCORD_CLIENT_SECRET`. The server won't start without all three.
6. **Deploy.** Push and deploy the bot first (it runs migration 0172 and registers `/minigames`
   with commands on start), then deploy the website (it reads the plugin schema from this repo).
7. **Turn it on.** On the dashboard, Fun, Minigames: switch the plugin on. Members can then use
   `/minigames wordliner` or the App Launcher.

## Checking it works

- The bot log shows `Activity server listening on http://0.0.0.0:<port>` after it's ready.
- `https://<your hostname>/` returns the page; opened in a normal browser it says to open it from
  Discord.
- In Discord, `/minigames wordliner` opens the game. If it replies "Couldn't open the game", the
  log line under `minigames` says why (usually Activities aren't turned on for the application).

## Adding a game later

Add it to `MINIGAMES` in `src/plugins/minigames/games.ts` with a `<game>_enabled` switch in
`src/config/schemas/minigames.ts` (its subcommand is made from the list automatically). Then add its API
routes in `src/activity/`, its screen in `activity/src/main.ts`, and a row in `GAMES` in the
website's `MinigamesSetupEditor.tsx`. Keep the slash command count in mind: `/minigames` is one
command however many games it has.
