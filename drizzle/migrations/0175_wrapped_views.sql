-- Dreamliner Wrapped: which editions each user has opened, for the Wrapped progression badge metrics.
CREATE TABLE IF NOT EXISTS `wrapped_views` (
	`user_id` text NOT NULL,
	`year` integer NOT NULL,
	`first_viewed_at` integer NOT NULL,
	`last_viewed_at` integer NOT NULL,
	`views` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`user_id`, `year`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `wrapped_views_year` ON `wrapped_views` (`year`);
