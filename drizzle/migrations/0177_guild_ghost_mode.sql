-- Server Ghost Mode: a server's admins can take it off the public website (its server page and
-- leaderboard, members' public profiles, the global stats page and the home page showcase).
-- Kept out of the guild config so config snapshots and rollbacks never flip it back on.
CREATE TABLE IF NOT EXISTS `guild_ghost_mode` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT 0 NOT NULL,
	`members_can_view` integer DEFAULT 1 NOT NULL,
	`updated_by` text,
	`updated_at` integer NOT NULL
);
