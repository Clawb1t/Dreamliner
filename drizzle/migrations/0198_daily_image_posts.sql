-- Daily images: how many times each one has posted (for the {count} placeholder) and where its last
-- post is, so "only keep the newest" can delete it.
ALTER TABLE `image_daily_sends` ADD `sent_count` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `image_daily_sends` ADD `last_channel_id` text;
--> statement-breakpoint
ALTER TABLE `image_daily_sends` ADD `last_message_id` text;
