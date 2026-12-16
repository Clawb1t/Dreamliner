-- Community Health counts the messages already stored in log_messages once, the first time the
-- bot starts with it. A row here means that's been done.
CREATE TABLE IF NOT EXISTS `community_health_backfill` (
	`id` integer PRIMARY KEY NOT NULL,
	`finished_at` integer NOT NULL,
	`messages` integer NOT NULL
);
