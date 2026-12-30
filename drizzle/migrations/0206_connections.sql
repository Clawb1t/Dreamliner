-- Connections: the secret address of each one and how it's doing. Its settings are in the guild config.
CREATE TABLE `connections` (
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `token_hash` text NOT NULL,
  `token_sealed` text NOT NULL,
  `created_at` integer NOT NULL,
  `last_seen_at` integer,
  `received` integer DEFAULT 0 NOT NULL,
  `last_payload` text,
  `last_received_at` integer,
  `status` text DEFAULT 'new' NOT NULL,
  `status_since` integer,
  `alerted_at` integer,
  `alert_channel_id` text,
  `alert_message_id` text,
  `muted_until` integer,
  `last_error` text,
  `last_error_at` integer,
  `removed_at` integer,
  PRIMARY KEY(`guild_id`, `connection_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connections_token` ON `connections` (`token_hash`);
--> statement-breakpoint
-- The messages a connection keeps up to date, one for each thing it's grouped by.
CREATE TABLE `connection_messages` (
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `group_key` text NOT NULL,
  `channel_id` text NOT NULL,
  `message_id` text NOT NULL,
  `shape` text NOT NULL,
  `hash` text NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY(`guild_id`, `connection_id`, `group_key`)
);
--> statement-breakpoint
CREATE TABLE `connection_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `at` integer NOT NULL,
  `kind` text NOT NULL,
  `summary` text NOT NULL,
  `payload` text,
  `channel_id` text,
  `message_id` text
);
--> statement-breakpoint
CREATE INDEX `connection_events_recent` ON `connection_events` (`guild_id`, `connection_id`, `id`);
--> statement-breakpoint
CREATE INDEX `connection_events_at` ON `connection_events` (`at`);
--> statement-breakpoint
CREATE TABLE `connection_downtime` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `started_at` integer NOT NULL,
  `ended_at` integer
);
--> statement-breakpoint
CREATE INDEX `connection_downtime_recent` ON `connection_downtime` (`guild_id`, `connection_id`, `started_at`);
