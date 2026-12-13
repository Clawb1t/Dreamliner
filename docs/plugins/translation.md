# Translation plugin

Translate text and messages with `/translate`, and (with Premium) let Dreamliner spot messages in other
languages and translate them in the channel.

No API key is required. Dreamliner uses Google's public translate endpoint via
[`google-translate-api-x`](https://www.npmjs.com/package/google-translate-api-x). That endpoint rate-limits under
heavy use, so each server gets a small paced queue (see "How it's built" below).

## Server language

Set top-level `default_language` (dashboard **Server** settings, or the Translation page), default `en`. It's the
target for `/translate` when no language is chosen, and the language Auto Translate translates into.

## Configuration

```yaml
plugins:
  translation:
    enabled: true
    config:
      auto_translate: false
      mode: reaction          # or automatic
      extra_languages: []     # up to 3, e.g. [es]
      flag_reactions: true
      ignored_channels: []
      ignored_roles: []
      channel_languages: {}   # channel or category ID: language
```

| Field | Description |
|-------|-------------|
| `auto_translate` | Premium. Spot messages that aren't in the channel's language. |
| `mode` | `reaction` adds the language flag and translates when a member presses it. `automatic` posts the translation straight away. |
| `extra_languages` | Up to 3 more languages to offer, for servers with more than one main language. A message in one of them is offered in the others. |
| `flag_reactions` | Premium. Members can press any country flag (🇩🇪, 🇧🇷, 🇯🇵...) on any message to get it in that language, even with `auto_translate` off. |
| `ignored_channels` | Channels or categories where Auto Translate and flag presses are skipped. Covers threads inside them. |
| `ignored_roles` | Messages from members with these roles aren't spotted. |
| `channel_languages` | A channel (or category) expected to be in another language. There, that language replaces the server language, including in threads. |

## Commands

| Command | Permission | Description |
|---------|------------|-------------|
| `/translate` | `can_translate` | Translate `text` or a `message_id` (an ID in this channel, or a message link). A message that's only an embed is translated from the embed. Optional `language`; otherwise the server language. |

Pressing a flag needs `can_translate` too. Grant it on the dashboard's **Roles** page (Members have it by default).

## Auto Translate

Premium only. `/translate` is free.

1. A member posts a message. Very short messages, emoji, links, code and elongated slang ("nooooo") are skipped.
2. Dreamliner detects its language. If it isn't one of the channel's languages, it either adds the flag of each
   language to offer (`reaction`) or posts the translation (`automatic`).
3. The translation is posted as the original author (their server nickname and avatar) through a channel
   webhook, silently, with a "Translated from Spanish with Dreamliner" footer and a link to the original. Without
   **Manage Webhooks** it falls back to a reply from the bot.
4. If the original is edited, the translation is updated. If it's deleted, the translation is deleted too
   (for a day after posting).

Mentions, custom emoji, links, code, timestamps and command mentions are never sent to the translator, so they
come back exactly as written and nobody is pinged by a translation.

## How it's built

- `functions/protect.ts` swaps protected parts for `⟦n⟧` markers before translating and puts them back after.
  If the translator loses a marker, the raw text is translated instead.
- `functions/translate.ts` caches results for an hour (600 entries) and paces requests per server. Spotting
  languages on new messages is background work and is dropped when a server's queue is full; flag presses and
  `/translate` always wait their turn.
- `functions/webhook.ts` caches the channel webhook and posts into threads and forum posts through the parent
  channel's webhook.
- `functions/autoTranslate.ts` remembers posted translations in memory for a day, so a flag pressed twice only
  posts once and edits and deletes of the original reach the translation.
