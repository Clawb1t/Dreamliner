-- Removes the economy (global coins, server currencies, /daily, /exchange) and everything the plane
-- card Hangar had on top of the cards: packs, Parts, liveries, serials, levels, flights, sets, the
-- market and Fleet Value. This deletes their data for good.
--
-- Trading cards stay as a picture, a name and a rarity. Every card people own is carried over, copy
-- for copy. Card ids don't change.
CREATE TABLE IF NOT EXISTS `trading_cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`rarity` text NOT NULL,
	`image_key` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `trading_cards` (`id`, `name`, `rarity`, `image_key`, `enabled`, `created_by`, `created_at`, `updated_at`)
SELECT `id`, `name`, `rarity`, `image_key`, `enabled` AND `retired_at` IS NULL, `created_by`, `created_at`, `updated_at` FROM `plane_card_types`;
--> statement-breakpoint
-- One row per copy someone owns.
CREATE TABLE IF NOT EXISTS `trading_card_copies` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`card_id` integer NOT NULL,
	`obtained_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trading_card_copies_user_card` ON `trading_card_copies` (`user_id`, `card_id`);
--> statement-breakpoint
INSERT INTO `trading_card_copies` (`user_id`, `card_id`, `obtained_at`)
SELECT `owner_id`, `card_type_id`, `acquired_at` FROM `plane_card_copies`
WHERE `card_type_id` IN (SELECT `id` FROM `trading_cards`) ORDER BY `id`;
--> statement-breakpoint
-- When each person last claimed their weekly card. Starts empty, so everyone can claim right away.
CREATE TABLE IF NOT EXISTS `trading_card_claims` (
	`user_id` text PRIMARY KEY NOT NULL,
	`claimed_at` integer NOT NULL
);
--> statement-breakpoint
-- Open trade offers only: a row is removed once it's answered.
CREATE TABLE IF NOT EXISTS `trading_card_trades` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`from_user_id` text NOT NULL,
	`to_user_id` text NOT NULL,
	`give_card_id` integer NOT NULL,
	`want_card_id` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trading_card_trades_from` ON `trading_card_trades` (`from_user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trading_card_trades_to` ON `trading_card_trades` (`to_user_id`);
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_trade_items`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_trades`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_listings`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_flights`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_copy_events`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_copies`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_mint_counters`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_pack_openings`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_packs`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_set_completions`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_set_members`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_sets`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_user_state`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_card_types`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_parts_ledger`;
--> statement-breakpoint
DROP TABLE IF EXISTS `plane_coin_ledger`;
--> statement-breakpoint
DROP TABLE IF EXISTS `economy_global_accounts`;
--> statement-breakpoint
DROP TABLE IF EXISTS `economy_server_accounts`;
--> statement-breakpoint
DROP TABLE IF EXISTS `economy_exchange_daily`;
--> statement-breakpoint
-- What other features did with coins: starboard bonuses, giveaway entry costs and win bonuses.
DROP TABLE IF EXISTS `starboard_bonus_paid`;
--> statement-breakpoint
ALTER TABLE `giveaways` DROP COLUMN `entry_cost`;
--> statement-breakpoint
ALTER TABLE `giveaways` DROP COLUMN `win_bonus`;
--> statement-breakpoint
ALTER TABLE `giveaway_entries` DROP COLUMN `paid`;
--> statement-breakpoint
ALTER TABLE `user_profiles` DROP COLUMN `show_trading_cards`;
--> statement-breakpoint
-- The streaks and Fleet Value leaderboards.
DELETE FROM `leaderboard_cache` WHERE `key` LIKE 'leaderboard:%:streaks' OR `key` LIKE 'leaderboard:%:fleet';
--> statement-breakpoint
-- Everyone can use /cards; the economy's permissions are gone.
DELETE FROM `guild_permission_role_grants` WHERE `grant_key` LIKE 'economy.%';
--> statement-breakpoint
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'utility.can_cards' FROM `guild_permission_roles` WHERE `built_in` = 'member';
