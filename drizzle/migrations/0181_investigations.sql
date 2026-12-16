-- Evidence: a title and staff note on a capture ("<capture id>") or uploaded file ("file-<id>").
CREATE TABLE IF NOT EXISTS `evidence_details` (
	`guild_id` text NOT NULL,
	`event_id` text NOT NULL,
	`title` text,
	`note` text,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `event_id`)
);
-- Investigations: a moderator's question and the report Autopilot wrote from the server's own
-- records. Reports quote messages, so they're deleted after 42 days like evidence is.
CREATE TABLE IF NOT EXISTS `investigations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`created_by` text NOT NULL,
	`question` text NOT NULL,
	`subject_id` text,
	`status` text NOT NULL,
	`step` text,
	`report_json` text,
	`error` text,
	`charged` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer
);
CREATE INDEX IF NOT EXISTS `investigations_guild_created` ON `investigations` (`guild_id`, `created_at`);
