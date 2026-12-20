-- Tracking pauses: a platform superuser can stop activity tracking (stats, message and voice
-- counts, activity rewards, message rewards) for one server for a set time, e.g. while a very
-- large server runs an event. The website shows that server's pages as paused until `until`.
-- Rows past `until` are simply ignored (and cleared on the next change).
CREATE TABLE IF NOT EXISTS `guild_tracking_pauses` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`until` integer NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL
);
