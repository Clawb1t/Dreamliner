-- Account erasure grace period: "Erase my data" schedules the erasure; signing back in before
-- purge_after cancels it, and the hourly sweep erases everything once it passes.
CREATE TABLE IF NOT EXISTS `pending_account_erasures` (
	`user_id` text PRIMARY KEY NOT NULL,
	`requested_at` integer NOT NULL,
	`purge_after` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pending_account_erasures_due` ON `pending_account_erasures` (`purge_after`);
--> statement-breakpoint
-- Data deletion requests (server owners and managers asking for a server's data to be deleted)
-- and the audit trail of every deletion a superuser carried out, requested or not.
CREATE TABLE IF NOT EXISTS `data_deletion_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL,
	`target_name` text,
	`requester_id` text NOT NULL,
	`requester_is_owner` integer DEFAULT 0 NOT NULL,
	`requester_can_manage` integer DEFAULT 0 NOT NULL,
	`reason` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`reviewed_by` text,
	`reviewed_at` integer,
	`review_note` text,
	`deleted_rows` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `data_deletion_requests_status` ON `data_deletion_requests` (`status`, `created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `data_deletion_requests_requester` ON `data_deletion_requests` (`requester_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `data_deletion_requests_target` ON `data_deletion_requests` (`kind`, `target_id`);
