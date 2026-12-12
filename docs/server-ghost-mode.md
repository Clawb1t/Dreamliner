# Server Ghost Mode

A server's admins (Manage Server, the owner, or a platform superuser) can take the server off the
public Dreamliner website. It's set on the dashboard under **Server > Server settings > Privacy**
and saves straight away. State lives in the `guild_ghost_mode` table (migration 0177), not in the
guild config, so config snapshots and rollbacks never change it.

## What it hides

While it's on, nobody who isn't allowed sees the server:

| Surface | Behaviour |
|---|---|
| Public server page (`/server/:id`), its JSON (`/api/public/servers/:id`) and Discord link preview | The bridge answers 404 `{ ghostMode: true }`; the site shows "This server is private" with no name, icon or indexing |
| Server leaderboard (`/server/:id/leaderboard`, board API, old share links) | Same 404; the warmer skips the server |
| Members' public profiles ("As seen in", Servers tab, activity rows, profile JSON) | Left out by `listUserGuildSummaries` |
| Global stats page top channels | Skipped |
| Home page showcase | Skipped |
| `/bridge/status` snapshot | Carries `ghostMode`, used by the server lookup and the clips server page title |
| Wrapped share card | Top server shows as "A private server" (the user's own deck still names it) |
| Appeals, Passport and kiosk pages | Keep working (people need them), but titles and previews leave the name out; the kiosk hides name, icon and banner until a member signs in |

**Members can still see it** (on by default): signed-in members of the server still get the page,
the leaderboard and the server on each other's profiles. Turned off, it's hidden from everyone. A
person always sees their own servers on their own profile.

Exempt on purpose: published case links (staff chose to share them), Raid Mesh (opt-in links
between servers), member-only pickers and platform tooling. Tracking never pauses.

## Code

- Gate: `src/core/privacy/guildGhostMode.ts` (`guildVisibleTo`, `hiddenGuildIdsFor`,
  `isGuildGhosted`, `ghostedGuildIds`, `setGuildGhostMode`).
- Every surface that can name a server to non-members is listed in `GUILD_PROTECTED_SURFACES`
  (`src/core/privacy/surfaces.ts`); `guildGhostMode.test.ts` fails if one stops asking the gate.
- Bridge: `GET/PUT /bridge/guilds/:id/ghost-mode?userId=` (Manage Server). Public page and board
  routes take `?viewer=<session user id>` from the website.
- A change drops the server's cached public page, profile server lists, global stats, showcase
  and status snapshot, and marks its boards stale.
