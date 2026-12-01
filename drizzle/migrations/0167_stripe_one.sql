-- Dreamliner One bought on the website through Stripe. Stripe is the authority; the website
-- verifies each webhook and forwards a fresh subscription snapshot (src/core/billing/stripeOne.ts).
-- Billing records: kept on erase (the customer link is anonymised once nothing is live).
CREATE TABLE IF NOT EXISTS `stripe_customers` (
  `customer_id` text PRIMARY KEY NOT NULL,
  `user_id` text,
  `created_at` integer NOT NULL,
  `anonymised_at` integer
);
CREATE UNIQUE INDEX IF NOT EXISTS `stripe_customers_user` ON `stripe_customers` (`user_id`);

CREATE TABLE IF NOT EXISTS `stripe_subscriptions` (
  `subscription_id` text PRIMARY KEY NOT NULL,
  `customer_id` text NOT NULL,
  `user_id` text,
  `status` text NOT NULL,
  `price_id` text,
  `interval` text,
  `quantity` integer NOT NULL DEFAULT 1,
  `current_period_end` integer,
  `cancel_at_period_end` integer NOT NULL DEFAULT 0,
  `canceled_at` integer,
  `past_due_since` integer,
  `synced_at` integer NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `stripe_subscriptions_user` ON `stripe_subscriptions` (`user_id`);
CREATE INDEX IF NOT EXISTS `stripe_subscriptions_customer` ON `stripe_subscriptions` (`customer_id`);

CREATE TABLE IF NOT EXISTS `stripe_one_seats` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `subscription_id` text NOT NULL,
  `guild_id` text,
  `last_guild_id` text,
  `assigned_by` text,
  `assigned_at` integer,
  `moved_at` integer,
  `created_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `stripe_one_seats_subscription` ON `stripe_one_seats` (`subscription_id`);
CREATE INDEX IF NOT EXISTS `stripe_one_seats_guild` ON `stripe_one_seats` (`guild_id`);

CREATE TABLE IF NOT EXISTS `stripe_events` (
  `event_id` text PRIMARY KEY NOT NULL,
  `type` text NOT NULL,
  `processed_at` integer NOT NULL
);
