-- Minigames > Wordliner: one row per member per daily puzzle (docs/minigames.md).
CREATE TABLE IF NOT EXISTS `wordliner_plays` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`day` integer NOT NULL,
	`guesses` text DEFAULT '[]' NOT NULL,
	`solved` integer DEFAULT 0 NOT NULL,
	`finished_at` integer,
	`guild_id` text,
	`shared_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `wordliner_plays_user_day` ON `wordliner_plays` (`user_id`, `day`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `wordliner_plays_guild_day` ON `wordliner_plays` (`guild_id`, `day`);
--> statement-breakpoint
-- Every member can play: the built-in Member role in existing servers gets the new grant too.
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'minigames.can_play' FROM `guild_permission_roles` WHERE `built_in` = 'member';
