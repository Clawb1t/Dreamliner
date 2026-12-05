-- Minigames > Altitude (daily climb) and Altitude party (multiplayer) (docs/minigames.md).
CREATE TABLE IF NOT EXISTS `altitude_plays` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`day` integer NOT NULL,
	`rounds` text DEFAULT '[]' NOT NULL,
	`score` integer DEFAULT 0 NOT NULL,
	`finished_at` integer,
	`guild_id` text,
	`shared_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `altitude_plays_user_day` ON `altitude_plays` (`user_id`, `day`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `altitude_plays_guild_day` ON `altitude_plays` (`guild_id`, `day`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `altitude_answer_counts` (
	`prompt_id` text NOT NULL,
	`answer_key` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`prompt_id`, `answer_key`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `altitude_judgements` (
	`prompt_id` text NOT NULL,
	`answer_key` text NOT NULL,
	`valid` integer NOT NULL,
	`display` text,
	`share_percent` integer,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`prompt_id`, `answer_key`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `minigame_party_stats` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`game` text NOT NULL,
	`played` integer DEFAULT 0 NOT NULL,
	`wins` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`, `game`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `minigame_party_stats_guild_game` ON `minigame_party_stats` (`guild_id`, `game`, `wins`);
