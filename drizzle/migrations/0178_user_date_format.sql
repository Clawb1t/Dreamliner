-- Date and time format a user picked on the website (Settings > Language & region), so the bot's
-- replies to them use the same order and clock. No row = follow their Discord language.
CREATE TABLE IF NOT EXISTS `user_date_formats` (
	`user_id` text PRIMARY KEY NOT NULL,
	`date_order` text,
	`clock` text,
	`updated_at` integer NOT NULL
);
