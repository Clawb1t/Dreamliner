-- Quarantine's safety brake. `paused_at` is set when automatic quarantines are stopped, either by a
-- manager or because too many happened at once; `paused_by` is null when Dreamliner did it itself.
-- `auto_since` is when they were last switched back on, so the ones before it don't count again.
ALTER TABLE `quarantine_setup` ADD `paused_at` integer;
--> statement-breakpoint
ALTER TABLE `quarantine_setup` ADD `paused_by` text;
--> statement-breakpoint
ALTER TABLE `quarantine_setup` ADD `paused_reason` text;
--> statement-breakpoint
ALTER TABLE `quarantine_setup` ADD `auto_since` integer;
