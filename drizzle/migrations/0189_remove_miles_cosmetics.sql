-- Retires Miles (the store currency bought with real money) and every profile cosmetic, and
-- deletes their data. Credits from votes and buying days of Premium with them stay, and credit
-- balances don't change: credits already spent on cosmetics are not refunded, and those purchase
-- rows stay in the ledger.
--
-- 1. The names of every product being removed (plus the Card Themes and Profile Effects retired in
--    0127) are kept, so store history can still name what a credit purchase or refund was for.
CREATE TABLE IF NOT EXISTS `store_retired_products` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO `store_retired_products` (`id`, `name`) VALUES
('theme-night-sky', 'Night Sky'),
('theme-sunset-runway', 'Sunset Runway'),
('theme-aurora', 'Aurora'),
('theme-clouds', 'Above the Clouds'),
('effect-snow', 'Snowfall'),
('effect-sparkles', 'Sparkles'),
('effect-petals', 'Cherry Petals'),
('effect-fireflies', 'Fireflies'),
('effect-stars', 'Shooting Stars');
--> statement-breakpoint
INSERT OR IGNORE INTO `store_retired_products` (`id`, `name`)
SELECT `id`, `name` FROM `store_products` WHERE `type` <> 'one_days';
--> statement-breakpoint
-- 2. Every Miles movement: Discord and Stripe pack payouts (keyed by entitlement or Checkout
--    session id), Miles spent, Miles grants and Miles refunds.
DELETE FROM `store_credit_ledger` WHERE `currency` = 'miles';
--> statement-breakpoint
-- 3. Ownership of anything that isn't Premium days (cosmetics, bundles and their items).
DELETE FROM `store_entitlements` WHERE `product_id` NOT IN (SELECT `id` FROM `store_products` WHERE `type` = 'one_days');
--> statement-breakpoint
-- 4. The cosmetic and bundle products, what members wore, and the store settings (only the
--    credits-per-Mile rate and the Miles entitlement cursor).
DELETE FROM `store_products` WHERE `type` <> 'one_days';
--> statement-breakpoint
DROP TABLE IF EXISTS `user_cosmetics_equipped`;
--> statement-breakpoint
DROP TABLE IF EXISTS `store_settings`;
--> statement-breakpoint
ALTER TABLE `store_products` DROP COLUMN `price_miles`;
