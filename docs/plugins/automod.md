# Automod

Dreamliner’s Automod watches messages (and join bursts), awards points per hit, and runs one or more actions from a per-rule escalation ladder. Actions can create real moderation cases through the infractions system.

Automod is **off by default**. Enable it in the dashboard and **Save** before anything applies.

## Setup (dashboard)

1. Open the guild dashboard → **Automod**.
2. Turn the plugin **Enabled**, then click **Save** in the sidebar (same as other plugins).
3. Optionally apply a preset (**Light** / **Standard** / **Strict**). Presets update the editor only until you Save.
4. Open **Configure** on any filter to set:
   1. **Trigger** — thresholds / custom words / blocked domains  
   2. **Actions** — one or more actions on the first hit (delete, warn, timeout, kick, softban, tempban, ban, staff note)  
   3. **Escalation** — extra steps after more points in a rolling window  
   4. **Exceptions** — channels and roles this rule should skip  
5. Set server-wide ignores under **Settings**, then Save.

Changes in the Automod UI are not live until you press **Save**.

## Server settings

| Setting | What it does |
| --- | --- |
| **Ignored channels** | Automod never runs in these channels (snowflake picker). |
| **Ignored roles** | Members with any of these roles bypass Automod. |
| **Log channel** | Optional channel for Automod hit logs. Falls back to the server moderation log channel. |
| **DM members on warn** | Default for warn DMs when a rule does not set its own notify toggle. |

## Configuring a rule

### Trigger

Each rule has its own detector settings, for example:

- Spam: messages allowed + time window  
- Caps: percent + minimum length  
- Links: link count + optional always-blocked domains  
- Custom filters: your own words, phrases, or regex patterns  
- Raid: join count + join window  

Built-in packs (profanity, slurs, invites, `@everyone` / `@here`) need no numeric thresholds. In the dashboard, **Profanity**, **Excessive swearing**, and **Slur detection** include a **View built-in word list** control so you can see exactly which terms are matched (not editable there; add extras under Custom filters).

Word-pack matching is fuzzy: leetspeak (`sh1t`, `a$$`), spacing/punctuation (`F - UCK`, `f.u.c.k`), and elongation (`fuuuuck`) are normalized before compare. Innocent words like `classic` / `assessment` are not matched as `ass`.

### Actions (multi-select)

On the first trigger you can enable **any combination** of:

| Action | Notes |
| --- | --- |
| **Delete message** | Removes the offending message. |
| **Warn** | Creates a warn case. |
| **Timeout** | Discord timeout; set duration in minutes. |
| **Kick** | Kicks the member. |
| **Softban** | Ban then unban; optional delete history days (0–7). |
| **Tempban** | Temporary ban; set hours + optional delete history days. |
| **Ban** | Permanent ban; optional delete history days. |
| **Staff note** | Internal note case only. |

If no punishment actions are selected, Automod only logs (optionally with delete).

Shared rule options:

| Option | What it does |
| --- | --- |
| **Points per hit** | Each trigger adds this many points toward escalation (default `1`). |
| **Case points** | Optional points stored on case metadata (defaults to points per hit). |
| **Case reason** | Optional reason override on created cases. |
| **DM the member** | Notify them when a case action runs. |

### Escalation

Hits are counted per user **per rule** in a rolling window (`strike_window_ms`, shown as minutes in the UI).

Score used for the ladder:

```text
score = hitCount × points_per_hit
```

Each ladder step has an **after N points** threshold and its own multi-action set. The highest matching step runs (not every step below it).

### Per-rule exceptions

In addition to server defaults, a rule can ignore specific channels and roles.

## Rules catalog

### Content filters

| Rule | Description |
| --- | --- |
| Profanity | Built-in swear word pack |
| Slur detection | Hate-speech / slur terms |
| Excessive swearing | Many swears in one message |
| Custom filters | Your words, phrases, and regex (replaces Censor) |

### Spam & noise

| Rule | Description |
| --- | --- |
| Spam | Too many messages in a short window |
| Emoji spam | Too many emoji / emotes |
| Duplicate messages | Same user repeating the same message |
| Copypasta | Same text pasted across the server |
| Sticker & GIF spam | Rapid stickers / GIFs |
| Attachment spam | Rapid file uploads |
| Newline spam | Excessive line breaks |
| Wall of text | Extremely long messages |
| Repeated characters | Floods like `aaaaaaa` |

### Mentions & links

| Rule | Description |
| --- | --- |
| Mass mentions | Too many unique user mentions |
| @everyone / @here | Unauthorized everyone/here pings |
| Invite links | Discord invite links |
| Link spam | Too many links, or blocked domains |

### Presentation

| Rule | Description |
| --- | --- |
| Excessive caps | High % of capital letters |
| Zalgo / obfuscation | Abuse of combining marks |

### AI detection

| Rule | Description |
| --- | --- |
| AI-written text | Messages that read like ChatGPT or another AI wrote them |

**How it works:** Dreamliner's own writing-style model reads each long enough message and gives
it a 0 to 100% likelihood of being AI-written. It runs entirely on the bot: no message is sent to
an outside service. The model looks at signals like chat-assistant phrasing ("I hope this
helps"), vocabulary AI models overuse, unusually even sentence lengths, textbook-perfect
punctuation, list and heading formatting, and the absence of casual chat habits (slang,
emoji, lowercase shortcuts, typing slips). It was trained on thousands of older Reddit comments
written before AI chatbots were around, against answers from several ChatGPT-family models,
including replies they were asked to make sound casual.

**Settings:**

- **Confidence needed** (default 85%): how sure the model must be before the rule fires. The
  sensitivity preset shifts it (Lenient +7, Strict -10).
- **Minimum words** (default 40): shorter messages are skipped, since there isn't enough writing
  to judge.

Code blocks, quotes, links and mentions are ignored. The automod log shows the likelihood and
the top reasons for every hit, and the rule editor has a **Try a message** box that scores any
text with the same model.

**It is a likelihood, not proof.** Careful human writers can score high and lightly edited AI
text can score low, so the rule starts as log-only (no delete, no punishment) for staff to
review. Consider ignoring roles like staff who write formal announcements.

Off by default. Enable it explicitly per rule the same as any other.

### Image scanning

Its own page on the dashboard: **Automod → Image scanning**. Four rules, each with its own actions,
ladder and exceptions. They share one download and one look at each image.

| Rule | Id | Catches |
| --- | --- | --- |
| Known scam images | `image_scan` | Matches on the shared, platform-wide scam list (below) |
| Nudity | `image_nudity` | Nudity and sexual images, drawings and GIFs. `min_score` (50 to 99, default 80) is how sure it must be. Skips age-restricted channels unless `skip_age_restricted` is off |
| QR codes | `image_qr` | Discord login codes always, plus dangerous links and (`invites`) Discord invites. `mode: any` catches every QR code |
| Blocked images | `image_blocked` | The server's own list, up to 200 blocked and allowed images |

**What gets looked at:** uploads (up to 10 per message, 20 MB each), stickers, link previews (only
through Discord's own image proxy) and the same in forwarded messages. Up to four frames of an
animation are checked. Videos aren't. `image_scanning.scan_stickers` and `scan_links` turn those off.

**Profile pictures:** `image_scanning.scan_avatars` (off by default) runs the same checks on the
picture of everyone who joins. There's no message to delete, so `avatar_action` decides what happens:
`alert` (default), `mute` for `avatar_timeout_minutes`, `kick` or `ban`. Pictures changed after joining
aren't checked.

**Staff alerts:** `image_scanning.alert_channel_id` gets a post per hit saying who, where, what was
found and what Automod did, with buttons to delete the message (Manage Messages there), block the
image or allow it (Manage Server). The image is never reposted. `alert_role_id` is pinged, and each
rule's `alert_staff` can be turned off.

**Matching** uses a 64-bit frequency fingerprint, so resized and recompressed copies still match.
`phash_max_distance` (0 to 20, default 5) is how different a copy may be. An image on the allowed list
is skipped by every check. Pictures too plain to recognise can't be added.

**Nudity** runs a small model inside the bot (`assets/models/nsfw-image-detection`), in a worker
thread that stops after ten idle minutes. No image leaves the bot or is saved. The model gives an
estimate, not proof: below about 65, plain graphics such as QR codes can be caught too.

**Test an image** on the page shows what every check makes of an upload, using the settings on screen.

### Join protection

| Rule | Description |
| --- | --- |
| Raid detection | Burst of member joins |

## Name Protection

**Automod → Name Protection** renames members with a server nickname. Both features are off by default,
work together in one rename, and never touch the owner or anyone whose top role is above Dreamliner's.

- **Dehoisting** (`dehoist`) removes `characters` (default `!.`) from the start of a name, or from
  anywhere in it.
- **Dezalgo** (`dezalgo`) turns names covered in stacked marks back into the letters underneath. Real
  accents and other scripts are left alone. `plain_fonts` also turns fancy letters into plain ones.

Names are checked on join, when they change, and for everyone when the settings change. The **Fix names**
button does the same on demand, with progress. Needs Manage Nicknames.

## Presets

| Preset | Intent |
| --- | --- |
| **Light** | Few rules, lenient thresholds, light punishments |
| **Standard** | Balanced coverage for most servers |
| **Strict** | More rules, stricter thresholds, faster escalation |

Custom filter entries, image scanning and Name Protection are kept when you apply a preset.

## Discord commands

- `/automod status` — overview (includes ignored roles)
- `/automod test` — dry-run sample text against content rules (uses **saved** config)
- `/automod preset` — apply Light / Standard / Strict
- `/automod toggle` — enable/disable a rule
- `/automod filters list|add|remove` — manage custom filter entries
- `/automod ignore-channel` / `ignore-role` — server-wide bypasses
- `/automod native status` — show which rules are synced into Discord's own native AutoMod
- `/automod native sync` — force a resync now (also happens automatically on Save and at boot)

Dashboard **Test a message** also uses the last saved bot config. Both it and `/automod test` work on
sample text, so they skip the image checks: use **Test an image** on the Image scanning page.

## Managing the scam-image blocklist

The Known scam images check's list is shared across every server and can only be
managed by a platform superuser, from **the dashboard → Scam Images** (`/dashboard/scam-images`,
not part of any per-guild dashboard). There is no Discord command for it. The page has its
own instructions, summarized here:

1. Open **Scam Images** on the platform dashboard (superuser only).
2. **Add an entry** either by:
   - Uploading the scam image file directly, or
   - Pasting a direct image URL, or
   - Pasting a raw 16-character hex pHash if you already computed one elsewhere.
   Add a short **label** (e.g. "Fake MrBeast $500 giveaway template") so the automod hit log
   is readable later.
3. The server computes (or accepts) the perceptual hash and adds it to the shared list.
   Every guild with Known scam images enabled starts matching against it immediately (subject
   to the ~2 minute in-memory cache each bot process keeps).
4. **Remove** an entry from the same page once it's stale or was added by mistake.

Add the *original* scam image, not a screenshot-of-a-screenshot. Extra recompression/cropping
widens the fingerprint's distance from future reposts and can push real matches past the
configured **Difference allowed** threshold. Adding the image itself (rather than a raw hash) also
stores a second, sturdier fingerprint, so prefer that.

### Test an image

The same page has a **Test an image** tool: upload a file or paste a URL and it runs the
exact same hash-and-compare pipeline the live automod rule uses, then shows you the computed
pHash and the distance to every blocklist entry, closest first, without posting anything in
Discord or needing to check bot logs. Use it to confirm an entry you just added actually
matches a repost, or to sanity-check a suspicious image before deciding whether to block it.

## How hits become cases

1. A detector matches (unless the channel or role is ignored).  
2. A hit is stored in `automod_hits`.  
3. Recent hits in the rule’s window become a **score** (`hits × points`).  
4. The matching ladder step’s **actions** run (can be several at once).  
5. Case-creating actions call the infractions system and post case logs.  
6. An Automod moderation log entry is sent (rule log channel or server mod log).

Case metadata includes `source: "automod"`, `ruleId`, `hitCount`, `points`, and `score`.

## Permissions

Base `can_*` flags — grant them to a Dreamliner Role on the dashboard's **Roles** page (or
`/permissions role grant`), see [permissions.md](../permissions.md):

- `can_status` — check Automod status  
- `can_test` — run Automod tests  
- `can_configure` — configure Automod in Discord  

## Migration

- Legacy automod (`enabled_rules`, global `action`, etc.) is converted on config load.
- Former **Censor** rules (`censor_rules` + `plugins.censor`) are imported into Automod → **Custom filters**.
