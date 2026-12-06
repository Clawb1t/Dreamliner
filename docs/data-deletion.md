# Data deletion

Three ways data leaves Dreamliner. Bot code lives in `src/core/dataDeletion/`, bridge routes in
`src/bridge/dataDeletion.ts`, tables from migration `0176_data_deletion.sql`.

## Erase my data (grace period)

- Settings, Privacy & data, Your data, **Erase my data** schedules the erasure 14 days ahead
  (`pending_account_erasures`) and signs the user out.
- While pending, the account is hidden from everyone else: `canViewCrossServerData` returns
  `hidden`, it is left off every leaderboard, and the profile page and `/profile` treat it as private.
- Signing back in to the website cancels it (`auth.ts` jwt callback calls
  `POST /bridge/users/:id/erasure/cancel`). Nothing was deleted, so everything is back.
- The hourly sweep (`runDueErasures`, started in `bot.ts`) runs `deleteUserPersonalData` once the
  window passes. 14 days keeps it inside GDPR's one month even if a sweep is late.
- **Erase straight away** skips the window (`immediate: true`).

## Server data requests (portal)

- Settings, Privacy & data, **Server data** (`?settings=data-requests`). Lists servers the user owns or
  has Manage Server in, read from Discord itself, including servers Dreamliner has left.
- Owner and Manage Server come from the website's Discord OAuth guild list, never from the request.
- Up to 3 open requests per person, one per server. Requesters can withdraw.

## Superuser deletion

- Dashboard, Platform, **Data Deletion** (`/dashboard/data-deletion`).
- Open requests show the requester next to the server's current owner (live from Discord when
  Dreamliner is still in the server) so they can be cross-checked.
- Look up any server or user ID. The preview shows a warning, the name, ID, owner and owner ID,
  row counts per table and file size. Deleting needs the ID typed back in full.
- Server deletion (`purgeGuildData`): every table with a `guild_id` column, found from the live
  schema, plus the child tables in `CHILD_TABLES`, plus `data/guild-assets/<guildId>/`. Payment
  records and members' own global history stay (`KEPT_GUILD_TABLES`). Optionally leaves the server.
- User deletion runs `deleteUserPersonalData` straight away.
- Every deletion is logged in `data_deletion_requests` (ids, names, counts, who and when, never content).

When adding a table: a `guild_id` column is enough for server deletion. A per-server table without one
needs a `CHILD_TABLES` entry; the test in `dataDeletion.test.ts` checks both lists against the schema.
