-- Dreamliner One is now Premium. Renames the seeded store product (0125) where it still carries the
-- seeded text, so anything an admin already edited in the store catalog is left alone.
UPDATE `store_products` SET `name` = 'Premium', `updated_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE `id` = 'dreamliner-one' AND `name` = 'Dreamliner One';
--> statement-breakpoint
UPDATE `store_products` SET `section` = 'Premium'
WHERE `id` = 'dreamliner-one' AND `section` = 'Dreamliner One';
--> statement-breakpoint
UPDATE `store_products` SET `tagline` = 'Unlock every Premium feature'
WHERE `id` = 'dreamliner-one' AND `tagline` = 'Unlock every premium feature for a server';
--> statement-breakpoint
UPDATE `store_products` SET `description` = REPLACE(
  `description`,
  'Dreamliner One unlocks the premium side of Dreamliner for a server you manage.',
  'Premium unlocks the extra side of Dreamliner for a server you manage.'
)
WHERE `id` = 'dreamliner-one' AND `description` LIKE 'Dreamliner One unlocks the premium side of Dreamliner%';
