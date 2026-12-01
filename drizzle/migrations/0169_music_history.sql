-- Server listening history for the music web player: the newest songs each server played, so
-- members can see what was on and queue it again. Pruned to the newest 100 rows per guild on
-- insert (src/plugins/music/functions/history.ts). Requester fields are part of the user data
-- export and are anonymised (set to NULL) on erase; the track itself stays in the server's history.
CREATE TABLE IF NOT EXISTS `music_history` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `guild_id` text NOT NULL,
  `encoded` text NOT NULL,
  `title` text NOT NULL,
  `author` text,
  `uri` text,
  `artwork_url` text,
  `duration_ms` integer NOT NULL DEFAULT 0,
  `source_name` text NOT NULL,
  `requester_id` text,
  `requester_username` text,
  `requester_display_name` text,
  `requester_avatar_url` text,
  `played_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `music_history_guild_time` ON `music_history` (`guild_id`, `played_at`);
CREATE INDEX IF NOT EXISTS `music_history_requester` ON `music_history` (`requester_id`);
