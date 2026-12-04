# Premium gift links and the claim window: shared contract (bot + website)

Copy rules: calm, British spelling, no exclamation marks, no em dashes.

## What it is

- **Gift links:** platform superusers (the people `isDashboardSuperuser` allows) create links that give
  Premium to a server.
  - Each link has a length (days, 1 to 3650, or "forever"), a number of uses (1 to 1000, default 1),
    an optional expiry date, and an optional private note.
  - The link is `https://<site>/gift/<code>`. The code is 20+ random URL-safe characters, and only a
    hash is stored.
  - Opening it shows the **claim window**: a gift-unwrapping animation, then "Choose a server".
    Redeeming gives that server Premium for the gift's length.
  - The redeemer must be signed in and have Manage Server (or Administrator) on the server they
    pick, and Dreamliner must be in it. Each user can redeem a given link once.
  - A server that already has Premium gets the days added on top where the source allows it. If it has
    Premium for good (forever), the window says so and the gift isn't used up.
- **Claim window after a web purchase:** after a successful Stripe checkout the buyer lands on the
  **same claim window** (same animation, "Premium is yours"). They pick a server for each seat
  they bought (seats a checkout already auto-assigned show as done), instead of being sent to
  Settings › Billing. Settings › Billing still works for changes later.

## Database (next free migration number, additive)

- `one_gift_links`:
  - `id` (text), `code_hash` (unique), `created_by`, `created_at`
  - `days` (int; null means forever), `max_uses` (int), `uses` (int, default 0)
  - `expires_at` (nullable), `revoked_at` (nullable), `note` (nullable)
- `one_gift_redemptions`:
  - `link_id`, `user_id`, `guild_id`, `redeemed_at`
  - Unique (`link_id`, `user_id`).
- Grants go through the existing Premium storage in `src/bridge/dreamlinerOne.ts` (the
  "grant" source or the closest existing fit), so every Premium check, badge and the admin list see them
  with no special cases. Record the source as a gift so the admin list can say "Gift".

## Bridge API (Bearer secret; the website passes the signed-in user's id from its session)

| Method and path | Body / query | Does |
|---|---|---|
| `POST /bridge/one/gifts` | `{actorId, days: number\|null, maxUses, expiresAt?: ISO, note?}` | Superuser only (check `actorId`). Returns `{gift: GiftAdmin, code}`. The code is only ever returned here. |
| `GET /bridge/one/gifts?actorId=` | | Superuser only. `{gifts: GiftAdmin[]}`, newest first. |
| `POST /bridge/one/gifts/:id/revoke` | `{actorId}` | Superuser only. |
| `GET /bridge/one/gifts/lookup?code=&userId=` | | Public state for the claim window: `{state: "ok"\|"used_up"\|"expired"\|"revoked"\|"not_found"\|"already_redeemed", days, expiresAt}`. Never reveals the creator or note. Rate limited per user and per code. |
| `POST /bridge/one/gifts/redeem` | `{code, userId, guildId}` | Checks the state, Manage Server live (as Stripe seat assignment does), bot presence and Premium for good. Grants, records the redemption and increments uses in one transaction. Returns `{ok: true, guildId, expiresAt}` or `{error, code: "forever"\|"not_manager"\|"not_in_server"\|...}`. |

`GiftAdmin` = `{id, days, maxUses, uses, expiresAt, revokedAt, note, createdAt, createdBy, redemptions: [{userId, guildId, redeemedAt}]}`.

### Details settled while building the bot side (migration 0170, `src/bridge/oneGifts.ts`)

- **New source kind `"gift"`.** Premium status `sources[].kind` can now be `"gift"` as well as
  `"discord" | "web" | "credits" | "grant"`. A redeemed gift writes the grant row with the note
  `"Gift"`, and that row reports `kind: "gift"` (label it "Gift") in the admin list, public status
  and the store's server picker. Gift days added on top of an already active grant keep that
  grant's note and kind (for example "Store credits"); a forever gift switches the row to "Gift".
- `days` in `GiftAdmin` and lookup: `null` means forever. Redeem's `expiresAt` is `null` for forever.
- `GiftAdmin.redemptions[].userId` is `null` once that person erased their data (the use stays counted).
- Lookup: `userId` is optional (signed-out visitors get the link state without `already_redeemed`).
  State precedence: `not_found`, `already_redeemed`, `revoked`, `expired`, `used_up`, `ok`.
  `days` and `expiresAt` are `null` for `not_found`.
- Revoke returns `{ok: true, gift: GiftAdmin}`; 404 if the id is unknown. Revoking twice keeps the
  first time.
- Redeem error codes and HTTP statuses: `invalid_input` 400, `not_found` 404, `revoked` 410,
  `expired` 410, `used_up` 409, `already_redeemed` 409, `forever` 409, `not_manager` 403,
  `not_in_server` 404. Rate limits answer 429 with `retryAfter` (seconds) and a `Retry-After` header.
- Create errors are 400 `{error}`; `expiresAt` must be in the future; `note` is trimmed to 500 characters.
- A server with Premium through a Discord or web subscription (but no forever grant) can still take a
  gift: the gift's days go on the grant row alongside it.

Seat assignment for the post-checkout claim window reuses the existing Stripe seat routes
(`webOneBilling.ts` and the site's `/api/account/one/billing` and `/api/account/one/seats/[seatId]`).
No new bot routes are needed for it.

## Gift link cards in Discord (utility plugin, `src/plugins/utility/functions/oneGiftLinks.ts`)

- Posting a gift link (`dreamliner.site`, `www.dreamliner.site` or the dev site host) in a server
  channel gets a reply with an embed (the Dreamliner logo emoji, the gift's length and what Premium
  includes) and a "Claim for this server" button (`onegift:claim:<code>`). At most
  3 links per message; bots, webhooks and system messages are ignored; a channel ignores a repeat of
  the same code for 10 minutes.
- Only claimable links get a card. Unknown codes and links already used up, expired or withdrawn
  get no reply at all. The post-time lookup counts against the gift `lookup` limits, the button
  against the `redeem` limits (`src/bridge/rateLimit.ts`).
- The button needs Manage Server or Administrator (owner too) and claims through `redeemGift`. On
  success the embed is edited to "Claimed for <server> by <member>" and "Active until <date>" (a
  Discord timestamp, or "for good") and the button is disabled; used up, expired and withdrawn also
  edit it. (`oneGiftCard.ts` and `render-gift-cards.ts` still draw the earlier image version, unused.)
- Utility config `gift_link_embeds` (default true) turns the cards off; Utility being disabled
  turns off the cards and the button.
- `/gift/preview` is a sample link: the bot posts a sample 30-day card (button `onegift:preview`,
  same Manage Server check, then a claimed state with nothing granted and no database writes;
  repeat window 10 seconds), and the site opens the claim window with a sample gift over the
  person's real server list, without calling the gift routes.
