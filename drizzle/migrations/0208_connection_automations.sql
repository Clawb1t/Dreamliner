-- When each connection automation last ran, and how it went. What it does is in the settings.
CREATE TABLE `connection_automations` (
  `guild_id` text NOT NULL,
  `automation_id` text NOT NULL,
  `created_at` integer NOT NULL,
  `last_run_at` integer,
  `last_ok` integer,
  `last_result` text,
  `runs` integer DEFAULT 0 NOT NULL,
  `slot` text,
  PRIMARY KEY(`guild_id`, `automation_id`)
);
