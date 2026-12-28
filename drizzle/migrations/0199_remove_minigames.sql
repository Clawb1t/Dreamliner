-- The Minigames plugin (Wordliner, Altitude, Formation, Geodaily) was removed. Deletes everyone's
-- games, scores, streaks and party results, the anonymous answer counts and checked answers, and
-- the permission to play. Servers' saved minigames settings are dropped when their config next loads.
DROP TABLE IF EXISTS `wordliner_plays`;
--> statement-breakpoint
DROP TABLE IF EXISTS `altitude_plays`;
--> statement-breakpoint
DROP TABLE IF EXISTS `altitude_answer_counts`;
--> statement-breakpoint
DROP TABLE IF EXISTS `altitude_judgements`;
--> statement-breakpoint
DROP TABLE IF EXISTS `geodaily_plays`;
--> statement-breakpoint
DROP TABLE IF EXISTS `minigame_bests`;
--> statement-breakpoint
DROP TABLE IF EXISTS `minigame_party_stats`;
--> statement-breakpoint
DELETE FROM `guild_permission_role_grants` WHERE `grant_key` LIKE 'minigames.%';
