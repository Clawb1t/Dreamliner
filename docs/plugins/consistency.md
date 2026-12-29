# Consistency plugin

Compares each moderation decision with how the server handled similar ones, and points out where people were treated
differently. It never punishes anyone or changes a case. Free, and off by default. Everything is set up on the dashboard.

## How it compares (`functions/engine.ts`)

1. **Cases become decisions.** A `/multi` command is one decision however many people it hit. Cases from the same
   moderator about the same member within ten minutes are one too, and the strongest counts. Notes, reversals and
   quarantine holds aren't decisions.
2. **Each gets an offence**, from whole words in its reason (`offences[].keywords`) or from what staff set in a review,
   and the member's **history**: earlier cases within `history_days`.
3. **Each gets a place on one scale**: warning 1, mutes 2 to 4.6 by length, kick 5, softban 5.5, tempbans 6 to 8, ban 9.
4. It's compared with the **penalty guide** if the offence has one (`offences[].guide`, `use_guide`). Otherwise with the
   middle half of other decisions for that offence, where the same history counts most. That needs at least 3.
5. Further from that range than `sensitivity` allows (relaxed 2.8, balanced 1.8, strict 1), and it stands out as firmer or
   lighter.
6. When people with the same history got such different outcomes that the usual range spans 3 steps or more, there's no
   usual outcome. Those decisions count against the score instead of being called in line.

A decision is never compared with itself, and a moderator is measured against colleagues only. Overturned cases
(`exclude_overturned`) and reviewed ones don't decide what's usual. What Dreamliner does by itself is left out unless
`count_automatic` is on, but still counts as history.

## Where it shows

| Place | Setting |
| --- | --- |
| A private note to the moderator after a command | `nudge` |
| A post in a staff channel, once per `/multi` | `alerts` |
| Appeal reviews, in Discord and on the dashboard | `show_on_appeals` |
| Quarantine reviews, in Discord and on the dashboard | `show_on_quarantine` |
| Team Control profiles | `show_on_team` |
| The case page | always |

`/infraction similar reason [user]` says what a reason usually leads to, before anyone acts.

## Reviews and access

Staff with `can_review` mark a decision as having a good reason or as one that should have differed, set what it was
for, and add a note (`consistency_reviews`, one row per case, removed with the case). Nobody reviews their own decision
or a case about them, except the server owner. `can_view` opens everyone's figures. The Admin role has both by default.

The bridge is `src/bridge/webConsistency.ts`.
