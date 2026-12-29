INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'consistency.can_view' FROM `guild_permission_roles` WHERE `built_in` = 'admin';
--> statement-breakpoint
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'consistency.can_review' FROM `guild_permission_roles` WHERE `built_in` = 'admin';
