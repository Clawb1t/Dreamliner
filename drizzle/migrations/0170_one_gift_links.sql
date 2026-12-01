-- Dreamliner One gift links (docs/one-gifts.md). Platform superusers create a link; whoever opens it
-- picks a server they manage and that server gets One through the grant row (note "Gift").
-- Only a SHA-256 hash of each link's code is stored. Redemptions are part of the user data export;
-- on erase the redeemer's id is cleared (the server keeps its days and the link keeps its count).
CREATE TABLE IF NOT EXISTS `one_gift_links` (
  `id` text PRIMARY KEY NOT NULL,
  `code_hash` text NOT NULL,
  `created_by` text NOT NULL,
  `created_at` integer NOT NULL,
  `days` integer,
  `max_uses` integer NOT NULL DEFAULT 1,
  `uses` integer NOT NULL DEFAULT 0,
  `expires_at` integer,
  `revoked_at` integer,
  `note` text
);
CREATE UNIQUE INDEX IF NOT EXISTS `one_gift_links_code_hash` ON `one_gift_links` (`code_hash`);
CREATE INDEX IF NOT EXISTS `one_gift_links_created` ON `one_gift_links` (`created_at`);

CREATE TABLE IF NOT EXISTS `one_gift_redemptions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `link_id` text NOT NULL,
  `user_id` text,
  `guild_id` text NOT NULL,
  `redeemed_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `one_gift_redemptions_link_user` ON `one_gift_redemptions` (`link_id`, `user_id`);
CREATE INDEX IF NOT EXISTS `one_gift_redemptions_user` ON `one_gift_redemptions` (`user_id`);
