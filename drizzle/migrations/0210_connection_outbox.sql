-- What automations are still to send. Kept so a restart, or the other end being away, doesn't lose it.
CREATE TABLE `connection_outbox` (
  `id` text PRIMARY KEY NOT NULL,
  `guild_id` text NOT NULL,
  `connection_id` text NOT NULL,
  `action_id` text NOT NULL,
  `created_at` integer NOT NULL,
  `due_at` integer NOT NULL,
  `tries` integer DEFAULT 0 NOT NULL,
  `body` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `connection_outbox_due` ON `connection_outbox` (`due_at`);
