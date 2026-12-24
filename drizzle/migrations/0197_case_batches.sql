-- Cases made together by one /multi command share a batch id, so the Cases page can show and filter them.
ALTER TABLE `mod_cases` ADD COLUMN `batch_id` text;
--> statement-breakpoint
CREATE INDEX `mod_cases_guild_batch` ON `mod_cases` (`guild_id`, `batch_id`);
--> statement-breakpoint
-- The /multi commands act on lots of people at once, so only Admin roles start with them.
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'infractions.can_multi' FROM `guild_permission_roles` WHERE `built_in` = 'admin';
