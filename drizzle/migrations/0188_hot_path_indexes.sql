-- Indexes for the busiest per-message paths.
-- Clearing out a server's old stored messages (edit/delete logs) used to walk every stored message
-- for that server; with this it only touches the expired ones.
CREATE INDEX IF NOT EXISTS `log_messages_guild_updated_idx` ON `log_messages` (`guild_id`, `updated_at`);
-- Clearing out a server's old activity trail rows, likewise.
CREATE INDEX IF NOT EXISTS `guild_user_trail_guild_ended_idx` ON `guild_user_trail` (`guild_id`, `ended_at`);
