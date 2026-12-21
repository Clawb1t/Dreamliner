-- Each server's own image lists for Automod's image scanning: pictures staff blocked (`block`) and
-- pictures they marked as fine after a wrong flag (`allow`). Only a perceptual fingerprint is kept.
CREATE TABLE IF NOT EXISTS `guild_image_hashes` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`phash` text NOT NULL,
	`kind` text NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`added_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `guild_image_hashes_guild_idx` ON `guild_image_hashes` (`guild_id`);
