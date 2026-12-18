-- Last.fm ("Listening to") and the "Quote to Discofy" message command were removed.
-- Drops the saved Last.fm usernames and the two permission grants. /discofy itself stays.
DROP TABLE IF EXISTS `user_lastfm_connections`;
DELETE FROM `guild_permission_role_grants` WHERE `grant_key` IN ('utility.can_listening_to', 'utility.can_quote_to_discofy');
