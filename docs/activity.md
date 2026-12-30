# The music player inside Discord (the Activity)

The website's music player also runs as a Discord Activity, filling the screen inside Discord. It is
the same player: one set of React components in the website repo, bundled for the Activity.

Members open it with `/player`, the **Open player** button under a now playing message, or the App
Launcher. Anyone in the server can look; what they can change follows the same music permissions as
the website and the commands.

## How it fits together

| Part | Where |
| --- | --- |
| The player itself | website repo, `src/components/musicplayer/` |
| Its start inside Discord | website repo, `src/activity/player.tsx` |
| The bundled player (committed) | `activity/player/`, made by `npm run build:player` |
| Sign-in and Discord's own events | `activity/src/main.ts` |
| Page and API server | `src/activity/` (started by the bot on `ACTIVITY_PORT`) |
| Reading and controlling the music | `src/bridge/musicApi.ts`, shared with the website's bridge |

- The Activity's API answers the same paths as the website, so the player doesn't know the difference.
- Discord only lets the page talk to its own address, so artwork and icons load through
  `/api/picture`, which fetches from a fixed list of hosts (`src/activity/media.ts`). A new music
  source whose artwork lives elsewhere needs its host added there.
- Playlists are a section of the player, so they can be made and changed inside Discord too
  (`/api/playlists`, always the signed-in member's own). They can be dragged into order, shared with a link
  and imported from YouTube. A share link opens on the website, or paste it into Import to open it in Discord.
- Links (settings, a track's page) open in the browser.

## After changing the player

A change to the website's player reaches the website when it deploys, but not Discord. Run this in the
bot repo, with the website's folder next to it (or its path in `DREAMLINER_SITE_DIR`):

```bash
npm run build:player
```

Commit `activity/player/` and deploy the bot. The bot's server never needs the website's source.

## Setup

1. **Developer Portal, Activities.** Open the application, go to Activities, Settings and turn on
   *Enable Activities*. Discord creates an Entry Point command for the App Launcher; command
   registration keeps it from then on (`activityEntryPoint` in `src/bot.ts`).
2. **A public HTTPS address.** The server is plain HTTP on `ACTIVITY_PORT` (for example 4090). Put it
   behind HTTPS on a hostname of its own, such as `play.dreamliner.site`, with a reverse proxy or a
   Cloudflare Tunnel. `ACTIVITY_TLS=on` serves HTTPS with a self-signed certificate instead, for
   Cloudflare's "Full" mode. Only `/`, `/assets/*` and `/api/*` are served.
3. **Developer Portal, URL Mappings.** Set the root mapping: prefix `/`, target the hostname from step 2
   without `https://`.
4. **Developer Portal, OAuth2.** There must be at least one redirect URI. The Activity doesn't use it,
   but Discord requires one.
5. **Environment.** `ACTIVITY_PORT`, `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`. Without all three
   the server doesn't start, and `/player` links to the website instead.

## Checking it works

- The bot log shows `Activity server listening on ...` once it's ready.
- The address opened in a normal browser says to open it from Discord.
- `/player` opens it. If it says Discord didn't open the player, the bot log's `music` line says why
  (usually Activities aren't turned on for the application).
