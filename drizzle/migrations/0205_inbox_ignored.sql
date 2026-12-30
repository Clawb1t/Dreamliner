CREATE TABLE `inbox_ignored` (
  `guild_id` text NOT NULL,
  `issue_key` text NOT NULL,
  `ignored_by` text NOT NULL,
  `ignored_at` integer NOT NULL,
  PRIMARY KEY(`guild_id`, `issue_key`)
);
