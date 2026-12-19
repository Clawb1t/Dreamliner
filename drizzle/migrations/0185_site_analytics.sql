-- Site analytics: Dreamliner's own first-party analytics for dreamliner.site, managed by platform
-- superusers. Cookieless: a visitor is a hash of their IP and browser with a random salt that
-- changes every day (site_analytics_salts keeps today's and yesterday's only), so nobody can be
-- followed across days and no IP address is ever stored.

-- One visit: pageviews within 30 minutes of each other from the same visitor. Where it came from
-- (source, campaign, reference link) and what it ran on are fixed when it starts.
CREATE TABLE IF NOT EXISTS `site_analytics_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`visitor` text NOT NULL,
	`started_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`pageviews` integer DEFAULT 0 NOT NULL,
	`events` integer DEFAULT 0 NOT NULL,
	`entry_path` text,
	`exit_path` text,
	`source` text NOT NULL,
	`referrer` text,
	`utm_source` text,
	`utm_medium` text,
	`utm_campaign` text,
	`ref_link_id` integer,
	`country` text,
	`device` text NOT NULL,
	`browser` text NOT NULL,
	`os` text NOT NULL,
	`signed_in` integer DEFAULT 0 NOT NULL
);
CREATE INDEX IF NOT EXISTS `site_analytics_sessions_started` ON `site_analytics_sessions` (`started_at`);
CREATE INDEX IF NOT EXISTS `site_analytics_sessions_visitor` ON `site_analytics_sessions` (`visitor`, `last_at`);
CREATE INDEX IF NOT EXISTS `site_analytics_sessions_ref` ON `site_analytics_sessions` (`ref_link_id`, `started_at`);

-- Pageviews ("pageview", with the time spent on the page) and named events (sign-ins, invite
-- clicks, outbound links, reference link clicks...).
CREATE TABLE IF NOT EXISTS `site_analytics_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`visitor` text NOT NULL,
	`ts` integer NOT NULL,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`props` text
);
CREATE INDEX IF NOT EXISTS `site_analytics_events_ts` ON `site_analytics_events` (`ts`, `name`);
CREATE INDEX IF NOT EXISTS `site_analytics_events_name` ON `site_analytics_events` (`name`, `ts`);
CREATE INDEX IF NOT EXISTS `site_analytics_events_session` ON `site_analytics_events` (`session_id`);

-- Reference links: dreamliner.site/r/<slug>, handed to partners so their traffic can be measured.
CREATE TABLE IF NOT EXISTS `site_ref_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`label` text NOT NULL,
	`partner` text,
	`destination` text NOT NULL,
	`notes` text,
	`archived` integer DEFAULT 0 NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS `site_ref_links_slug` ON `site_ref_links` (`slug`);

-- The daily salt for visitor hashes. Older days are deleted, which is what makes a visitor
-- impossible to recognise again the next day.
CREATE TABLE IF NOT EXISTS `site_analytics_salts` (
	`day` text PRIMARY KEY NOT NULL,
	`salt` text NOT NULL
);
