-- Snapshots are now saved each time a setting changes, with what changed, instead of on a timer.
ALTER TABLE `guild_snapshots` ADD COLUMN `source` text;
--> statement-breakpoint
ALTER TABLE `guild_snapshots` ADD COLUMN `changes` text;
--> statement-breakpoint
ALTER TABLE `guild_snapshots` ADD COLUMN `change_count` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `guild_snapshots` ADD COLUMN `areas` text NOT NULL DEFAULT '[]';
--> statement-breakpoint
DROP TABLE IF EXISTS `guild_snapshot_schedules`;
--> statement-breakpoint
-- Backups can be given a name.
ALTER TABLE `server_autopilot_backups` ADD COLUMN `label` text;
