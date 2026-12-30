# Connections plugin

Gives other systems (servers, scripts, Home Assistant, cameras, monitoring tools) a private web address to send to, shows
what arrives in a channel, and says when a connection goes quiet. Off by default, no slash commands: everything is set up
on the dashboard, by people with Manage Server. 10 connections and 5 automations for free, 50 of each with
Premium. The first ones in the list run; any past the limit are paused.

The user guide is on the website at `/helpcenter/utilities/connections`.

## Sending

Addresses look like `<site>/in/<32-character secret>`.

| Request | What it does |
| --- | --- |
| `POST` or `PUT` to the address | Shows it |
| Any method to `/ping` | Only checks in, posts nothing |
| Any method to `/send` | Same as `POST`, for devices that can only open a link (`/send?title=...&message=...`) |
| `GET` to the address | 405, with a line saying the address works |

The body can be JSON (with or without the right content type), a web form, plain text, a picture, a multipart form with a
picture, or JSON with a base64 picture in it. Slack and Discord webhook messages are understood. Link previews never count.

| Answer | Meaning |
| --- | --- |
| 200 | Posted, checked in, or left out by rules or limits (`posted: false`) |
| 202 | Received; a message that keeps updating changes in a moment |
| 400 / 413 / 415 | Unreadable, too big, or not a picture Discord can show |
| 404 | No such address. Always the same answer, whether it was replaced, deleted or never existed |
| 405 | Wrong method |
| 409 | The plugin or connection is off, or the server is over its limit |
| 422 | It couldn't be posted; the answer says why |
| 429 | Too many requests, with `Retry-After` |

Limits: 4 MB a request, 256 KB of text, pictures up to 5,000 px a side, JSON nested up to 40 deep. 60 messages and 120
check-ins a minute for each connection, 300 messages and 1,500 check-ins a minute for each server.

## From request to message (`functions/`)

1. `receive.ts` checks the address, the method and the limits, then notes the sign of life (`lastSeenAt`).
2. `payload.ts` turns the body into data, and finds the usual parts (`title`, `message`, `status`, `level`, `url`, `image`)
   under the names tools give them.
3. `rules.ts` picks the first rule that fits, from the top. It can change the message or leave it out. `otherwise` decides
   when none fits. `changed` compares with the last thing this connection received.
4. `template.ts` fills in placeholders (`{title}`, `{data.path.to[0].value}`, filters such as `{data.temp|round:1}`) in one
   pass, so text that arrives can't use placeholders of its own.
5. `render.ts` builds the message with the same shape as daily images (`plugins/images/functions/dailyMessage.ts`), and `deliver.ts` posts or edits it.

With `mode: update`, one message is kept up to date, or one for each value of `group_by` (up to 25). Edits are at least 5
seconds apart, only the newest is shown, and edits never ping.

### Placeholders

- **Found in the data:** `{title}`, `{message}`, `{status}`, `{level}`, `{url}`, `{image}`, and anything as `{data.path}`
- **Always there:** `{name}`, `{event}`, `{count}`, `{now}`, `{now_ago}`, `{channel}`, `{guild}` / `{server}`, `{member_count}`
- **In quiet alerts:** `{emoji}`, `{last_seen}`, `{last_seen_at}`, `{down_for}`
- **Filters, up to 8:** `default`, `upper`, `lower`, `capital`, `cut`, `line`, `round`, `number`, `times`, `plus`, `bytes`,
  `duration`, `time`, `date`, `clock`, `ago`, `count`, `list`, `code`, `plain`, `map`

## Going quiet (`functions/checkins.ts`)

A connection with `checkin.enabled` is quiet once nothing has arrived for `after_seconds` (1 minute to 7 days). Looked at
every 15 seconds.

- It starts after the first thing arrives. Anything that arrives counts, not only `/ping`.
- Time the bot was offline, or the connection was off, doesn't count.
- Before an alert, the bot checks that its own address can be reached. If it can't, alerts wait: every connection would
  look quiet at once and none would be at fault.
- Alerts can be paused for up to 7 days.

## Buttons that send something (`functions/press.ts`, `outbound.ts`, `actionStore.ts`)

Up to 5 buttons on a connection can send an HTTPS request out, such as one that restarts a server. They show on messages,
alerts and a button panel (`connection.panel`), which is posted from the dashboard.

- How a button looks and who can press it is in the settings (`connection.actions`). Where it sends to is encrypted in
  `connection_actions` and never given back: the dashboard sees the host, method, header names, body and last result.
  Changing any of it means entering the address and header values again, so nobody can use a key they don't have.
- Manage Server can always press. Others need one of the picked roles. Everything is checked again on each press.
- Limits: the button's own wait (10 seconds to 1 day), 3 a minute for a person, 10 a minute and 60 an hour for a server,
  20 a minute to one IP address and 120 a minute for the whole bot. 5 failures in a row rest a button for 10 minutes.
- Only `https`, never private addresses or Discord, no redirects, 10 seconds, and nothing but the status is read. The
  address is looked up again on each press, and the connection goes to the IP that was checked.
- Each request has `X-Dreamliner-Timestamp`, `X-Dreamliner-Delivery` and
  `X-Dreamliner-Signature: v1=<hex HMAC-SHA256 of "timestamp.body">`. The Documentation page on the dashboard has
  receivers in Node.js and Python.

## Automations (`functions/automations.ts`, `commands.ts`, `details.ts`, `outbox.ts`)

"When this happens, do that", in `plugins.connections.config.automations`. This is what joins connections to the rest of
Dreamliner.

- **When:** something arrives, goes quiet, is back or a button is pressed; a schedule; a member joins, leaves, boosts, is
  banned or verifies; giveaways, tickets, suggestions, cases, Automod, raids, incidents and appeals. Most of these come
  from `core/logging/listeners.ts`, before a server's log settings are looked at.
- **Only if:** the same conditions as rules. One that isn't finished stops the automation, it never means "always".
- **Do this, up to 5:** `press` a connection's button, post a `message`, `rename` a channel, set a custom `counter`, or act
  on a `giveaway` (claim, end, reroll), `ticket` (reply, close), `suggestion` (approve, deny, mark, comment) or member's
  `role`.

What arrives only decides whether it happens, which item or member it's about, and fills in words. What's done, and with
which button, channel or role, is always in the settings. Items are looked up in the same server alone. Roles with staff
permissions are refused when saving and again when it runs, and then also ones that make someone staff in a single channel
or through a Dreamliner Role. Bots are left alone, and nothing can punish anyone. An
automation can set off one more, and then it stops.

Limits: 30 runs a minute for each, 120 runs and 200 steps for a server, 10 runs that haven't finished, 5 messages waiting
for one channel, and an optional gap. Channel names (one change in 5.5 minutes) and
counters always end up on the newest value.

**Sending.** Dreamliner's own events go through `connection_outbox` and are tried again after 1, 5, 30 and 120 minutes with
the same `id`, for up to a day. At most 100 wait for each button, 20 a minute and 300 an hour for a server,
and 2 at the same moment, so a slow receiver only holds up its own server. Deleting the automation drops what waits. Anything else
(arrived, quiet, back, pressed, schedule) is sent once and never again, because restarting something twice does harm: 5 a
minute and 30 an hour for a server. Automations keep to the button's wait, but people don't wait for an automation, or
something that keeps arriving would lock them out.

**Hearing back.** When a request sets off giveaway, ticket, suggestion or role steps, its answer has
`results: [{ do, ok, message }]`.

Custom commands have `connection_press` and `connection_read` steps.

**Autopilot** (`core/ai/wizards/connections.ts`) builds connections, buttons and automations from a chat, and writes
`guide` (next steps and an example with `YOUR_ADDRESS` in it), which the dashboard fills in. It's never given an address: links are cut
short and keys taken out before anything is sent, and code that downloads and runs something or names another host is
dropped. It uses `OPENAI_CONNECTIONS_MODEL` (gpt-4.1), as smaller models get check-ins wrong.

## Security

- The secret is 24 random bytes. The database holds its SHA-256 hash, and a copy encrypted with a key made from
  `DASHBOARD_BRIDGE_SECRET` so the dashboard can show it again. If that secret changes, addresses keep working but can't be
  shown until they're replaced.
- Secrets are never in settings, so they aren't copied into snapshots or backups.
- Only the roles picked in settings can be pinged. Channels are always checked to belong to the server.
- Links in what arrives are never opened by the bot, and the dashboard's preview doesn't load pictures from them.

## What's stored

| Table | Holds | Kept |
| --- | --- | --- |
| `connections` | The address, state, and the last thing received (up to 8,000 characters) | Until 30 days after the connection is deleted, so undoing that keeps its address |
| `connection_events` | What arrived and what was done with it | 14 days, about 100 for each connection |
| `connection_downtime` | Quiet periods | 90 days |
| `connection_actions` | Where buttons send to, encrypted, and when each was last pressed | Until the button is deleted |
| `connection_automations` | When each automation last ran and how it went | Until it's deleted |
| `connection_outbox` | What's waiting to be sent, details included | Until it's sent, at most 24 hours |
| `connection_messages` | Which message is being kept up to date | With the connection |

Pictures are passed on to Discord and never stored.

## Hosting

Addresses use the website by default. Set `CONNECTIONS_BASE_URL` to the public address of the bot's Activity server (see
[activity.md](../activity.md)) to have them go straight to the bot instead. The secret part stays the same, so only the
start of each address changes. The old ones keep working for as long as the website passes them on.

The bridge is `src/bridge/webConnections.ts`.
