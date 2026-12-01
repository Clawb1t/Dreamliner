-- Clips v2 (docs/clips-v2.md): real video renders from per-speaker stems, non-destructive edits,
-- remove-me, favourites, collections, reactions, views and the recording opt-out. Additive only.
ALTER TABLE `voice_clips` ADD COLUMN `edit_json` text;
ALTER TABLE `voice_clips` ADD COLUMN `render_state` text NOT NULL DEFAULT 'ready';
ALTER TABLE `voice_clips` ADD COLUMN `render_version` integer NOT NULL DEFAULT 1;
ALTER TABLE `voice_clips` ADD COLUMN `captions_rendered` integer NOT NULL DEFAULT 0;
ALTER TABLE `voice_clips` ADD COLUMN `original_duration_ms` integer;
ALTER TABLE `voice_clips` ADD COLUMN `view_count` integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS `voice_clips_render_state` ON `voice_clips` (`render_state`);

ALTER TABLE `voice_clip_participants` ADD COLUMN `removed_at` integer;
ALTER TABLE `voice_clip_participants` ADD COLUMN `has_stem` integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS `voice_clip_favourites` (
  `user_id` text NOT NULL,
  `clip_id` text NOT NULL,
  `created_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `voice_clip_favourites_user_clip` ON `voice_clip_favourites` (`user_id`, `clip_id`);
CREATE INDEX IF NOT EXISTS `voice_clip_favourites_clip` ON `voice_clip_favourites` (`clip_id`);

CREATE TABLE IF NOT EXISTS `voice_clip_collections` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `name` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `voice_clip_collections_user` ON `voice_clip_collections` (`user_id`);

CREATE TABLE IF NOT EXISTS `voice_clip_collection_items` (
  `collection_id` text NOT NULL,
  `clip_id` text NOT NULL,
  `added_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `voice_clip_collection_items_unique` ON `voice_clip_collection_items` (`collection_id`, `clip_id`);
CREATE INDEX IF NOT EXISTS `voice_clip_collection_items_clip` ON `voice_clip_collection_items` (`clip_id`);

CREATE TABLE IF NOT EXISTS `voice_clip_reactions` (
  `clip_id` text NOT NULL,
  `user_id` text NOT NULL,
  `emoji` text NOT NULL,
  `created_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `voice_clip_reactions_unique` ON `voice_clip_reactions` (`clip_id`, `user_id`, `emoji`);

CREATE TABLE IF NOT EXISTS `voice_clip_views` (
  `clip_id` text NOT NULL,
  `viewer_key` text NOT NULL,
  `viewed_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `voice_clip_views_clip_viewer` ON `voice_clip_views` (`clip_id`, `viewer_key`);
CREATE INDEX IF NOT EXISTS `voice_clip_views_viewed` ON `voice_clip_views` (`viewed_at`);

CREATE TABLE IF NOT EXISTS `clip_recording_optouts` (
  `user_id` text PRIMARY KEY NOT NULL,
  `created_at` integer NOT NULL
);
