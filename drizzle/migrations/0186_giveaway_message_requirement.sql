-- Giveaway message requirement: entrants must send this many messages in the server while the
-- giveaway is running (0 = off). Separate from min_messages, which counts every message ever sent.
ALTER TABLE `giveaways` ADD COLUMN `message_requirement` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Messages each member has sent while a giveaway with a message requirement was running. Only
-- counted while the giveaway is active (not scheduled or paused). Deleted with the giveaway.
CREATE TABLE IF NOT EXISTS `giveaway_message_progress` (
	`giveaway_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`giveaway_id`, `user_id`)
);
