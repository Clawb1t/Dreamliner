/** The bridge paths webConnections.ts answers. On its own, so the tests can go through it without starting the bridge. */
export const CONNECTIONS_ROUTE = /^\/bridge\/guilds\/(\d+)\/connections(?:\/(preview|test|activity|automations(?:\/[a-z0-9]{6,16})?|c\/[a-z0-9]{6,16}(?:\/(?:address|mute|panel|action\/[a-z0-9]{4,16}))?))?$/;
