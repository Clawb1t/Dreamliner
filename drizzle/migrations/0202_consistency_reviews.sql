CREATE TABLE `consistency_reviews` (
  `case_id` integer PRIMARY KEY NOT NULL,
  `guild_id` text NOT NULL,
  `offence` text,
  `verdict` text,
  `note` text,
  `reviewed_by` text NOT NULL,
  `reviewed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `consistency_reviews_guild` ON `consistency_reviews` (`guild_id`);
