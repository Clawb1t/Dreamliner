-- Buttons on a connection's messages that send a request somewhere. Where to, and any keys, are encrypted.
CREATE TABLE `connection_actions` (
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `action_id` text NOT NULL,
  `sealed` text NOT NULL,
  `updated_at` integer NOT NULL,
  `last_pressed_at` integer,
  `last_result` text,
  PRIMARY KEY(`guild_id`, `connection_id`, `action_id`)
);
--> statement-breakpoint
ALTER TABLE `connections` ADD `panel_channel_id` text;
--> statement-breakpoint
ALTER TABLE `connections` ADD `panel_message_id` text;
