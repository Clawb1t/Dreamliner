-- Minigames > Geodaily (daily country prompts) and endless-run bests for Altitude and Geodaily infinite (docs/minigames.md).
CREATE TABLE IF NOT EXISTS `geodaily_plays` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `geodaily_plays_user_day` ON `geodaily_plays` (`user_id`, `day`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `geodaily_plays_guild_day` ON `geodaily_plays` (`guild_id`, `day`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `minigame_bests` (
	`user_id` text NOT NULL,
	`game` text NOT NULL,
	`best` integer DEFAULT 0 NOT NULL,
	`best_guild_id` text,
	`runs` integer DEFAULT 0 NOT NULL,
	`best_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `game`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `minigame_bests_game_best` ON `minigame_bests` (`game`, `best`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `minigame_bests_guild_game` ON `minigame_bests` (`best_guild_id`, `game`, `best`);
