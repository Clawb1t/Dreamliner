-- Welcome cards with more than one background image: where each message's rotation has got to, so
-- cycling and shuffling carry on where they left off after a restart. `slot` is the message
-- (join, leave, dm, ...), `last` the image used last and `remaining` a shuffle's images still to come.
CREATE TABLE IF NOT EXISTS `welcome_card_rotation` (
	`guild_id` text NOT NULL,
	`slot` text NOT NULL,
	`last` integer NOT NULL,
	`remaining` text DEFAULT '[]' NOT NULL,
	PRIMARY KEY(`guild_id`, `slot`)
);
