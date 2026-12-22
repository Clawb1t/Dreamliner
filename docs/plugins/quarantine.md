# Quarantine plugin

Hides the whole server from a member while staff decide what to do with them. Their roles are put aside, every
channel is hidden, and they get a private channel telling them their account is under review. Staff get a review
post with the reason, the member's history and buttons to decide.

Quarantine is free and off by default. Everything is set up on the dashboard.

## What happens

1. The member's roles are saved, then swapped for the quarantine role, which is denied View Channel everywhere.
   Channels opened by a role that can't be removed (Server Booster, linked roles) or by a setting on the member are
   hidden from them by name, and what was there before is remembered.
2. A private channel is made for them (`channel`), with the message from `message`.
3. The review goes to `review.channel_id`, and a `quarantine` case is recorded.
4. Staff decide: **release**, **timeout** (released, but timed out), **kick**, **softban** or **ban**.

While it's open, roles anyone gives them come straight off again and are kept for later, and rejoining puts them back
in quarantine (`on_leave`).

### What release gives back

Exactly the access they had. Channels are never opened: only what quarantine hid is unhidden.

- Saved roles come back when `roles.restore` is on. When it's off, roles that only restrict someone (they deny something
  in a channel, open nothing and add no permission) still do, so nobody ends up seeing more than before.
- A channel's setting for the member goes back to what it was. If staff changed or removed it during the review, theirs
  stands.
- `roles.release_roles` are extra, so any channels those open are opened too.

## Starting one

- `/quarantine add`, or the **Quarantine** member menu item. Needs `can_quarantine` and Timeout Members.
- **View Quarantines** on the dashboard.
- Automatically, from other plugins:

| Plugin | Setting |
| --- | --- |
| Automod | a `quarantine` action on a rule's ladder, or `image_scanning.avatar_action` |
| Infractions | a `quarantine` escalation step |
| Impersonation Detection | `auto_action: quarantine` |
| Incident Response | a `quarantine` action in `policy_*` |
| Scam Protect | `action: quarantine` (softbans if Quarantine is off) |
| Passport | `alt_ban_evasion_action: quarantine` |
| Raid Defense Mesh | `watchlist.action: quarantine` |
| Quarantine itself | `joins.new_accounts`, `joins.risk_score` |

The dashboard's **Triggers** page changes all of these in one place.

## Safety

| Guard | Setting |
| --- | --- |
| Trial mode: only posts what would have happened | `safety.trial` |
| Automatic quarantines pause themselves and ping staff after this many in a short time, until a manager turns them back on | `safety.auto_limit` (10), `safety.auto_window_minutes` (10) |
| Each staff member can only do so many an hour by hand (the owner is exempt) | `safety.staff_limit` (10) |
| Staff and chosen roles are never quarantined automatically (Incident Response still can quarantine staff) | `exempt_staff`, `exempt_roles` |
| What to do when it can't go through | `fallback` (`timeout` for an hour, or `none`) |

These always apply:

- The owner, bots, and anyone at or above Dreamliner's role can't be quarantined, nor can anyone who would keep a role
  with Administrator.
- A chosen quarantine role that more than 10 other members already have is refused.
- Reviewers can only do what their own Discord permissions allow, can't decide their own quarantine, and can't release
  someone into a staff role they couldn't give.
- The deadline never kicks or bans anyone while automatic quarantines are paused, if the review never reached staff, or
  straight after Dreamliner was offline when it ran out.
- If Discord refuses a decision, the quarantine stays open.

Managers can pause and resume automatic quarantines, and release several people at once, on the **Safety** page.

## Permissions

| Key | Lets someone |
| --- | --- |
| `can_quarantine` | quarantine members by hand |
| `can_review` | decide, message the member and add notes |
| `can_view` | see quarantines |

Moderator and Admin have all three by default. Dreamliner needs Manage Roles and Manage Channels, plus Timeout, Kick or
Ban Members for the decisions you allow.

## Privacy

Pictures are never stored or posted again. The private channel's conversation is kept as text only, and a profile
picture that was caught is never shown on the review.
