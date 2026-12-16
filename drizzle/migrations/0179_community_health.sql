-- Community Health Index: daily counts of how people speak to each other. Counts only, never
-- message text. One row per server, per channel and per member per UTC day (entity_type).
CREATE TABLE IF NOT EXISTS `community_health_daily` (
	`guild_id` text NOT NULL,
	`stat_date` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`scanned` integer DEFAULT 0 NOT NULL,
	`insults` integer DEFAULT 0 NOT NULL,
	`slurs` integer DEFAULT 0 NOT NULL,
	`threats` integer DEFAULT 0 NOT NULL,
	`harassment` integer DEFAULT 0 NOT NULL,
	`targeted` integer DEFAULT 0 NOT NULL,
	`kind` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`guild_id`, `stat_date`, `entity_type`, `entity_id`)
);
CREATE INDEX IF NOT EXISTS `community_health_daily_entity` ON `community_health_daily` (`entity_type`, `entity_id`);
CREATE INDEX IF NOT EXISTS `automod_hits_guild_rule_created` ON `automod_hits` (`guild_id`, `rule_id`, `created_at`);
