-- Blog: posts written by platform superusers on the website dashboard. The post itself (cover,
-- layout and its blocks) is one JSON document; the columns beside it are what lists and lookups need.
CREATE TABLE IF NOT EXISTS `blog_posts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`category` text NOT NULL,
	`status` text NOT NULL,
	`featured` integer DEFAULT 0 NOT NULL,
	`read_minutes` integer DEFAULT 1 NOT NULL,
	`doc_json` text NOT NULL,
	`author_id` text NOT NULL,
	`author_name` text,
	`author_avatar` text,
	`published_at` integer,
	`created_by` text NOT NULL,
	`updated_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `blog_posts_slug` ON `blog_posts` (`slug`);
CREATE INDEX IF NOT EXISTS `blog_posts_status_published` ON `blog_posts` (`status`, `published_at`);
