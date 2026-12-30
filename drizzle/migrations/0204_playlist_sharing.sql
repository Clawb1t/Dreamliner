-- A playlist can be shared with a link. The code is in the link; clearing it stops the link working.
ALTER TABLE `music_playlists` ADD COLUMN `share_code` text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `music_playlists_share_code` ON `music_playlists` (`share_code`);
