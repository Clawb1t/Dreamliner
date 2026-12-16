-- Investigations can be about a channel as well as, or instead of, a member.
ALTER TABLE `investigations` ADD COLUMN `channel_id` text;
