# Minigames (Discord Activity)

Minigames run inside Discord as the app's Activity. There is no way to play them on dreamliner.site;
the dashboard page only explains how to open them and switches each game on or off.

There are four games:

- **Wordliner**: a daily five-letter word, the same for everyone, new at midnight UTC (puzzle 1 is
  1 December 2026).
- **Altitude**: name something nobody else would. Three modes:
  - **Daily** (solo): five prompts a day, the same for everyone in every server, 20 seconds each. The rarer
    the answer, the higher you climb (84 ft a point, 42,000 ft for a perfect climb). Leaderboards:
    everyone today, this server today, party wins and highest Infinite climbs.
  - **Infinite**: keep climbing on a fuel tank. Start with 100 (tank holds 150); each prompt burns
    25, rising 2 a prompt to 45; an accepted answer refuels by tier (runway 5, holding 10, cruising
    25, high 40, stratosphere 55, space 70). A timeout burns the fuel and earns nothing. Empty tank
    ends the run; the best height (feet) goes on an all-time board. Never uses today's daily prompts.
  - **Party**: a live game for everyone in the channel's Activity. Players take turns answering; a
    hidden gate timer takes a seat from whoever holds the turn when it closes; rare answers fill an
    upgrade meter that wins a seat back; last one with a seat wins.
- **Formation**: four in a row on a 7 x 6 grid (named so to steer clear of the board game's trademark).
  - **vs Dreamliner**: easy, medium or hard. The moves are worked out in the page
    (`activity/src/games/formationAi.ts`, negamax with alpha-beta, depth 4 on medium and 7 on hard);
    the record is kept in the member's browser.
  - **Two players**: a live room per Activity instance over `/api/rt`. Two seats, 30 seconds a move
    (running out or standing up forfeits), Play again swaps who goes first, and a series score runs
    while the same two stay seated. Results go to `minigame_party_stats` as `formation-party` and are
    posted to the channel if sharing is on.
- **Geodaily**: name the country. Five prompts a day for everyone (Geodaily 1 is 5 December 2026),
  each an outline, flag, capital, dialling code, neighbours or native name, with 3 guesses and a
  30 second server clock. 80/50/25 points for a first/second/third-guess answer, plus up to 20 for
  speed (500 is perfect). Wrong guesses show the distance, a compass arrow and whether it borders the
  answer. **Endless** mode is random countries with 3 lives; the board counts countries named.

## Altitude

- Prompts and known answers live in `config/minigames/altitude-prompts.txt` (the file explains its
  format). Each known answer has an authored tier.
- Judging (`src/plugins/minigames/altitude/judge.ts`): known answers first, with a loose autocorrect
  (plurals, spellings, swapped letters, one slip from 4 to 8 letters, two from 9; a typo that's
  equally close to two answers isn't corrected). Unknown answers go to the AI judge (gpt-4.1-mini via
  `generateStructured`) once each, cached in `altitude_judgements`; it also reads past obvious typos.
  Capped at `ALTITUDE_AI_DAILY_CAP` calls a day (default 3000). Without `OPENAI_API_KEY`, only known
  answers count.
- Once a prompt has 60 accepted answers, real shares (`altitude_answer_counts`) replace the authored
  and AI tiers.
- Solo clocks run on the server (`altitude_plays`); a prompt's text is only sent when it opens.
- Party runs over a WebSocket at `/api/rt` (`src/activity/realtime.ts`), one room per Discord
  Activity instance, in memory. Wins go to `minigame_party_stats`. Party rounds never use today's
  solo prompts.
- Ghost Mode members are left off every leaderboard except their own view.
- `/minigames` opens the Activity on its game list; picking Altitude asks Daily, Infinite or Party.
  Play buttons on shared posts open their game and mode directly.
- Infinite and Endless runs are held in memory (`src/plugins/minigames/runs.ts`, `RunStore`, 30 minutes
  idle) and only the best is stored, in `minigame_bests` (migration 0174).

## Geodaily

- Countries (`src/plugins/minigames/geodaily/countries.ts`): the 193 UN members plus Vatican City,
  Palestine, Taiwan and Kosovo. Shapes come from `world-atlas` (1:50m, or 1:10m for countries under
  120,000 km²), drawn with `d3-geo` on an equal-area projection centred on each country. Names,
  capitals and dialling codes from `countries-list`, flags from `flag-icons`.
- A clue is only offered if it points at one country: outlines need 1,500 km², dialling codes and
  neighbour sets must be unique, capitals can't contain the country's name and native names must
  differ from the English one.
- Flags are sent as data URIs with their ids, titles and comments stripped so the page source doesn't
  name the answer. Once a round is over the page loads `/api/geodaily/flag/:cc` instead.
- Daily plays live in `geodaily_plays` (migration 0174). Days deal countries from a shuffled cycle,
  so none repeats until every one has had a turn.

## Invites

- In an Altitude party lobby or a Formation room, "Invite the channel" calls `POST /api/invite`
  (`src/activity/partyApi.ts`). The bot posts a message with a Join button (`mg:play:<game>:party`);
  pressing it launches the Activity in that channel, so the clicker lands in the same live room.
- Needs `party_invites` on (default) and the member and bot able to send messages there. One invite
  per game per channel every 90 seconds.

## How it fits together

- `/minigames` (the `minigames` plugin, no subcommands) checks the plugin is on, the member has
  `minigames.can_play` and at least one game is enabled, and answers with Discord's "launch Activity"
  response. Play buttons on shared posts remember which game (and mode) was asked for first.
- Discord opens the Activity page, served by the bot itself from `src/activity/server.ts` on
  `ACTIVITY_PORT`. Discord proxies every request through `<application id>.discordsays.com`.
- The page (`activity/`, bundled with esbuild when the server starts) signs in with the Embedded App
  SDK (`identify` scope only), asks `/api/session` which games this server allows, and shows the game
  list. Only a shared post's Play button opens a game straight away.
- Serving (`src/activity/assets.ts`): the built files are held in memory, pre-compressed with Brotli
  and gzip (the bundle goes from about 209 KB to 57 KB), with ETags and `?v=<hash>` stamps in
  `index.html`, so stamped files are cached for good and a new build is picked up at once. The two
  Latin font files are preloaded.
- API (`src/activity/routes.ts`): a table of `get()`/`post()` routes, each with an optional
  per-member limit. `api.ts` exports `coreRoutes` and `wordlinerRoutes`, `altitudeApi.ts` exports
  `altitudeRoutes`, `geodailyApi.ts` `geodailyRoutes`, `partyApi.ts` `partyRoutes`, and `server.ts` serves them all through `routeTable()`, which refuses duplicates.
- Page (`activity/src/`): each game is a `GameModule` (`lib.ts`) in `games/`, listed in
  `games/index.ts`. `home.ts` builds the game list from that registry (art, tags, buttons), and
  `main.ts` opens whichever game a Play button asked for.
- Wordliner plays are stored in `wordliner_plays` (migration `0172_wordliner.sql`), one row per member per day.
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
   `/assets/*` and `/api/*` are served. The proxy must allow WebSockets (Cloudflare does by default)
   for Altitude parties and Formation.
3. **Developer Portal, URL Mappings.** Under Activities, URL Mappings, set the root mapping: prefix
   `/`, target the hostname from step 2 without `https://` (for example `play.dreamliner.site`).
4. **Developer Portal, OAuth2.** Make sure there is at least one redirect URI (any of the existing
   dashboard ones is fine; the Activity's sign-in doesn't use it, but Discord requires one).
5. **Environment.** On the bot: `ACTIVITY_PORT=4090`, plus the existing `DISCORD_CLIENT_ID` and
   `DISCORD_CLIENT_SECRET`. The server won't start without all three.
6. **Deploy.** Push and deploy the bot first (it runs migrations 0172 to 0174 and registers `/minigames`
   with commands on start), then deploy the website (it reads the plugin schema from this repo).
7. **Turn it on.** On the dashboard, Fun, Minigames: switch the plugin on. Members can then use
   `/minigames` or the App Launcher.

## Checking it works

- The bot log shows `Activity server listening on http://0.0.0.0:<port>` after it's ready.
- `https://<your hostname>/` returns the page; opened in a normal browser it says to open it from
  Discord.
- In Discord, `/minigames` opens the game list. If it replies "Couldn't open the games", the
  log line under `minigames` says why (usually Activities aren't turned on for the application).

## Adding a game later

1. Add it to `MINIGAMES` in `src/plugins/minigames/games.ts` with a `<game>_enabled` switch in
   `src/config/schemas/minigames.ts`. The session then lists it for servers that have it on.
2. Write its API as a `Route[]` in a file in `src/activity/` and add that list to `ROUTES` in
   `server.ts`.
3. Write its page as a `GameModule` in `activity/src/games/<game>.ts` (id, tags, `art()`,
   `actions()`, `open()`) and add it to `GAMES` in `activity/src/games/index.ts`. The game list,
   Play buttons and start-up pick it up from there.
4. Add a row to `GAMES` in the website's `MinigamesSetupEditor.tsx`.

`/minigames` stays one slash command however many games there are.
