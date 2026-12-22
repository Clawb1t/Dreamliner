CREATE TABLE `quarantines` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `guild_id` text NOT NULL,
  `user_id` text NOT NULL,
  `username` text NOT NULL DEFAULT '',
  `status` text NOT NULL DEFAULT 'active',
  `source` text NOT NULL,
  `reason` text NOT NULL,
  `detail` text,
  `quote_json` text,
  `actor_id` text,
  `case_id` integer,
  `role_ids_json` text NOT NULL DEFAULT '[]',
  `roles_pending` integer NOT NULL DEFAULT 0,
  `hidden_channel_ids_json` text NOT NULL DEFAULT '[]',
  `channel_id` text,
  `channel_delete_at` integer,
  `review_channel_id` text,
  `review_message_id` text,
  `thread_id` text,
  `assignee_id` text,
  `expires_at` integer,
  `reminded_at` integer,
  `left_at` integer,
  `reviewer_id` text,
  `decision_reason` text,
  `decided_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `quarantines_one_active` ON `quarantines` (`guild_id`, `user_id`) WHERE `status` = 'active';
--> statement-breakpoint
CREATE INDEX `quarantines_guild_status` ON `quarantines` (`guild_id`, `status`);
--> statement-breakpoint
CREATE INDEX `quarantines_user` ON `quarantines` (`user_id`);
--> statement-breakpoint
CREATE TABLE `quarantine_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `quarantine_id` integer NOT NULL,
  `kind` text NOT NULL,
  `actor_id` text,
  `body` text,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `quarantine_events_quarantine` ON `quarantine_events` (`quarantine_id`);
--> statement-breakpoint
CREATE TABLE `quarantine_messages` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `quarantine_id` integer NOT NULL,
  `message_id` text NOT NULL,
  `author_id` text NOT NULL,
  `author_name` text NOT NULL,
  `from_member` integer NOT NULL DEFAULT 0,
  `content` text NOT NULL DEFAULT '',
  `attachments` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `quarantine_messages_message` ON `quarantine_messages` (`message_id`);
--> statement-breakpoint
CREATE INDEX `quarantine_messages_quarantine` ON `quarantine_messages` (`quarantine_id`);
--> statement-breakpoint
CREATE TABLE `quarantine_setup` (
  `guild_id` text PRIMARY KEY NOT NULL,
  `role_id` text,
  `category_id` text,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'quarantine.can_quarantine' FROM `guild_permission_roles` WHERE `built_in` = 'moderator';
--> statement-breakpoint
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'quarantine.can_review' FROM `guild_permission_roles` WHERE `built_in` = 'moderator';
--> statement-breakpoint
INSERT OR IGNORE INTO `guild_permission_role_grants` (`role_id`, `grant_key`)
SELECT `id`, 'quarantine.can_view' FROM `guild_permission_roles` WHERE `built_in` = 'moderator';
