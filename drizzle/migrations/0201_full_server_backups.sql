-- Server backups also keep the server's details, emojis, events, role members and bans.
ALTER TABLE `server_autopilot_backups` ADD COLUMN `contents` text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `server_backup_parts` (
  `backup_id` integer NOT NULL,
  `guild_id` text NOT NULL,
  `kind` text NOT NULL,
  `data` text NOT NULL,
  PRIMARY KEY (`backup_id`, `kind`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `server_backup_parts_guild` ON `server_backup_parts` (`guild_id`);
