-- Whether each server had Premium the last time we looked, so its end (and its return) can be acted
-- on once. `saved` is what was switched off when it ended (JSON), to switch the same things back on
-- if Premium returns. `pending` lists steps still to do (JSON), retried from `next_attempt_at`.
CREATE TABLE `guild_premium_state` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`active` integer NOT NULL,
	`saved` text DEFAULT '{}' NOT NULL,
	`pending` text DEFAULT '[]' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`changed_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
