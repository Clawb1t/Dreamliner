-- Repeating giveaways with a proper schedule (days, weeks on chosen weekdays, or a day of the
-- month, in a time zone). `recurrence` keeps saying daily/weekly/monthly; rows without a rule keep
-- repeating every 1 or 7 days in UTC, as they did before.
ALTER TABLE `giveaways` ADD COLUMN `recurrence_rule` text;
--> statement-breakpoint
-- This giveaway's number in its series, counting from 1. NULL is 1.
ALTER TABLE `giveaways` ADD COLUMN `recurrence_run` integer;
--> statement-breakpoint
-- 1 when staff chose to skip the start after this one.
ALTER TABLE `giveaways` ADD COLUMN `recurrence_skip` integer;
--> statement-breakpoint
-- Starts in a row that couldn't be posted. The series stops after a few.
ALTER TABLE `giveaways` ADD COLUMN `recurrence_failures` integer;
--> statement-breakpoint
-- Why the series ended here (finished, or too many failures). NULL while it's still going.
ALTER TABLE `giveaways` ADD COLUMN `recurrence_stopped` text;
