# Clips v2: shared contract (bot + website)

The Clips overhaul is built by several people at once. This file is the contract between the bot
(`Dreamliner`) and the website (`Dreamliner Website`). Change it only by agreement, and update it in
the same change. Copy rules: calm, British spelling, no exclamation marks, no em dashes.

## Features

1. **Real clip video.** The mp4 is a real video: the participants' avatars on a calm background.
   Each avatar lights up (a soft ring and slight scale) while that person speaks. Captions from the
   transcript appear along the bottom. The first export is quick, with no captions. Once
   transcription finishes, the bot re-renders the video with captions and swaps the file.
2. **Per-speaker audio (stems).** Every export also saves each speaker's audio for the window as its
   own file (`data/guild-assets/<guild>/clips/<clipId>/<userId>.ogg`, Opus), plus `speech.json`:
   each speaker's talk intervals `[{userId, startMs, endMs}]`, used for the video and the editor's
   lanes. Every edit re-renders from the stems, so edits are never destructive.
3. **Discord buttons.** When recording starts (by command or automatically), the bot posts a
   recording panel in the voice channel's text chat: "Clip 30s / 1m / 2m / 5m" buttons (only lengths
   up to `clip_max_seconds`) and "Stop recording". The panel updates or is removed when recording
   stops. Pressing a button counts as `/clip` with the same permission (`can_clip`). A user context
   menu "Clip this call" exports the default length for the voice channel that member is in.
4. **Auto-record (opt-in per server).** With `auto_record` on, recording starts by itself when at
   least `auto_record_min_members` non-bot members are in a voice channel listed in
   `auto_record_channels` (empty means any). It stops when the channel empties. It uses the same
   panel as above.
5. **Opt out of recording.** Each member can turn off being recorded everywhere (a user setting).
   The bot drops their audio at receive time, so they never appear in any buffer, stem or clip, and
   they are not listed as a participant.
6. **Remove myself from a clip.** Anyone listed in a clip can take their voice out of it. The bot
   re-renders without their stem, marks them removed (they disappear from the participant list and
   avatars), and their stem file is deleted.
7. **Trim and edit (website).** The owner can trim the start and end, mute speakers, and rename.
   This is stored as edit settings on the clip; the bot re-renders. "Reset" brings back the
   original.
8. **Search transcripts.** Search the clips you own or appear in by what was said; results give
   the clip and the matching segment's time.
9. **Favourites and collections.** Any viewer who can see a clip can star it. Owners of collections
   can put any clip they can see into a named collection (private to them).
10. **Downloads.** Video (mp4, current version), audio only (mp3), and per-speaker audio (owner only:
    a zip of the stems, or one stem). Generated on request and cached on disk until the next edit.
11. **Server clip channel.** With `clip_channel_id` set (and `post_public_clips` on), every new
    **public** clip is posted there with the video attached (or a link if it's over the upload
    limit), its title, length and who's in it.
12. **Reactions and views.** Signed-in viewers can react with one of a fixed set of emoji
    (`["👍","😂","🔥","😮","❤️","💀"]`), one of each per user, toggle on and off. A view is counted
    once per viewer (or per anonymous visitor hash) per clip per 12 hours. The counts show on the
    site.

## Database (migration 0168, additive)

- `voice_clips` gets these new columns:
  - `edit_json` (nullable: `{trimStartMs, trimEndMs, mutedUserIds: string[]}`)
  - `render_state` (`ready | rendering | failed`, default `ready`)
  - `render_version` (integer, default 1, bumped on every render; the site uses it to cache-bust media)
  - `captions_rendered` (boolean)
  - `original_duration_ms` (integer)
  - `view_count` (integer, default 0)
- `voice_clip_participants` gets `removed_at` (timestamp, nullable) and `has_stem` (boolean).
- `voice_clip_favourites`: `user_id`, `clip_id`, `created_at`, unique (`user_id`, `clip_id`).
- `voice_clip_collections`: `id` (text), `user_id`, `name`, `created_at`, `updated_at`.
- `voice_clip_collection_items`: `collection_id`, `clip_id`, `added_at`, unique (`collection_id`, `clip_id`).
- `voice_clip_reactions`: `clip_id`, `user_id`, `emoji`, `created_at`, unique (`clip_id`, `user_id`, `emoji`).
- `voice_clip_views`: `clip_id`, `viewer_key`, `viewed_at`. Prune rows older than 12h; `view_count`
  on the clip is the running total.
- `clip_recording_optouts`: `user_id` (primary key), `created_at`.

## Config (`plugins.clipping`, zod in `src/config/schemas/clipping.ts`)

Existing: `can_record`, `can_clip`, `clip_max_seconds`, `retention_days`. New:
- `auto_record`: boolean, default false
- `auto_record_min_members`: int 1 to 10, default 2
- `auto_record_channels`: string[] of voice channel ids, default [] (any)
- `clip_channel_id`: string or null, default null
- `post_public_clips`: boolean, default true (only matters with a channel set)
- `panel_enabled`: boolean, default true (the recording panel with Clip buttons)

Run `npm run schema:export` after changing this schema.

## Bridge API (all behind the Bearer secret; the website passes the signed-in user's id)

Existing routes keep their paths. Responses add fields; nothing is removed.

`ClipSummary` gains `renderVersion`, `renderState`, `viewCount`, `reactionCounts` (`{emoji: count}`),
`favourited` (for the viewer), `captionsRendered`. `ClipDetail` also gains:
- `edit`: the edit settings, or null
- `originalDurationMs`
- `speakers`: `[{userId, displayName, avatarUrl, hasStem, muted}]`
- `speech`: talk intervals
- `myReactions`: emoji[]
- `canRemoveSelf`: the viewer is a participant and not the owner
- `isParticipant`

New routes:

| Method and path | Body / query | Does |
|---|---|---|
| `POST /bridge/clips/:id/edit` | `{userId, trimStartMs, trimEndMs, mutedUserIds}` | Owner only. Validates (trim inside the original, at least 1s long, muted ids are speakers), saves `edit_json`, starts a re-render, returns `{clip}` with `renderState: "rendering"`. |
| `POST /bridge/clips/:id/edit/reset` | `{userId}` | Owner only. Clears `edit_json`, re-renders. |
| `POST /bridge/clips/:id/remove-me` | `{userId}` | Participant (not owner). Marks removed, deletes their stem, re-renders. |
| `GET /bridge/clips/:id/waveform` | `?viewerId=&passwordVerified=` | Same access as the clip. `{durationMs, bucketsMs: 50, peaks: number[] (0 to 1, mixed), lanes: {userId, peaks}[]}`, computed from the stems of the *original* window, so the trim UI can show everything. |
| `GET /bridge/clips/:id/download` | `?viewerId=&passwordVerified=&format=mp4\|mp3\|stems\|stem&userId=` | Streams the file with `Content-Disposition`. `stems` and `stem` are owner only. |
| `POST /bridge/clips/:id/reactions` | `{userId, emoji}` | Toggles; returns `{reactionCounts, myReactions}`. Needs view access. |
| `POST /bridge/clips/:id/view` | `{viewerKey}` | Counts a view (12h dedupe); returns `{viewCount}`. |
| `POST /bridge/clips/:id/favourite` | `{userId, favourite: boolean}` | Needs view access. |
| `GET /bridge/users/:userId/clips/favourites` | | `{clips: ClipSummary[]}` |
| `GET /bridge/users/:userId/clips/collections` | | `{collections: [{id, name, count, coverClipIds: string[] (up to 4), updatedAt}]}` |
| `POST /bridge/users/:userId/clips/collections` | `{name}` | Create (max 50 per user, name 1 to 60 characters). |
| `PATCH /bridge/users/:userId/clips/collections/:cid` | `{name}` | Rename. |
| `DELETE /bridge/users/:userId/clips/collections/:cid` | | Delete (not the clips). |
| `GET /bridge/users/:userId/clips/collections/:cid` | | `{collection, clips: ClipSummary[]}` |
| `POST /bridge/users/:userId/clips/collections/:cid/items` | `{clipId, add: boolean}` | Needs view access to the clip; max 500 per collection. |
| `GET /bridge/users/:userId/clips/search` | `?q=` (2 to 100 characters) | `{results: [{clip: ClipSummary, matches: [{startMs, endMs, text}]}]}` over clips they own or appear in (not removed), newest first, at most 50. |
| `GET /bridge/users/:userId/clips/recording-optout` | | `{optedOut: boolean}` |
| `PUT /bridge/users/:userId/clips/recording-optout` | `{optedOut}` | Sets it. Takes effect on live sessions immediately. |

Rate limits use the existing `bridgeRateLimit` buckets (add a `clips` bucket for writes). All ids
come from the path or the website's session, never from client bodies the website didn't check.
Removed participants never appear in `participants`, `speakers`, avatars or search.

## Clarifications from the bot build

These fill gaps in the contract above. Nothing above changed meaning.

- **Timelines.** `edit`, `speech`, the waveform and `originalDurationMs` use the original window.
  `transcript` in `ClipDetail` and search `matches` use the current video (trim applied, shifted so
  0 is the video's start, lines only muted speakers said hidden), so a player can seek to them
  directly. `durationMs` is the current (edited) length.
- **`ClipDetail`** carries every `ClipSummary` field too. Its `participants` is the full list (the
  summary's is capped at 5). Removed participants appear nowhere, and lose participant access.
- **Brand-new clips** are saved with `renderState: "rendering"` and `renderVersion: 0` until the
  first render finishes (a few seconds), then `1`. Media returns 404 until then. Every later render
  bumps the version; while one runs, media serves the previous file.
- **Clips made before v2** (`originalDurationMs: null`): `edit`, `edit/reset`, `remove-me`,
  `waveform` and `stems`/`stem` downloads return 409. `canRemoveSelf` is false and `speech` is `[]`.
  On v2 clips, `trimStartMs`/`trimEndMs` sent to the existing `PATCH /bridge/clips/:id` are saved as
  edit settings (original timeline, mutes kept) instead of cutting the file.
- **Responses.** `edit` and `edit/reset` return `{clip}`. `remove-me` returns `{ok: true}` (the
  re-render and a fresh transcription run in the background). `favourite` returns `{favourited}`.
  Collection create and rename return `{collection}` (same shape as the list items), `items`
  returns `{collection}`, delete returns `{ok: true}`. Errors are `{error}` with a status, as before.
- **Password clips.** `reactions`, `favourite` and collection `items` accept an optional
  `passwordVerified: true` in the body (after the website checked the viewer's proof), like the
  `passwordVerified` query on reads. Favourites and collections list password clips for whoever
  saved them; their detail and media still need the proof. Un-starring never needs access.
- **Views.** `POST /view` counts for any existing clip and is rate limited like a read (the site
  limits per IP). The bot stores a hash of `viewerKey`, never the raw value.
- **Downloads.** `stems` is a zip (stored, not compressed: Opus is already compressed) with one
  `<display name>.ogg` per remaining speaker; `stem` needs `userId`. mp3 and zip are cached in the
  clip folder until the next render.
- **Rate limits.** Writes under `/bridge/clips/:id/...` and `/bridge/users/:userId/clips/...` use a
  new `clips` bucket (per user when the user id is in the path or `userId` query, otherwise per clip).
- **Explore.** `GET /bridge/guilds/:id/clips/public` uses its existing `userId` for `favourited`.
- **Clip channel.** The post goes out once the captioned render finishes (or straight after the
  first render when there's no transcript), so the attached video has captions.
