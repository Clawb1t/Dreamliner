/**
 * Server Ghost Mode: a server's admins can take it off the public Dreamliner website.
 *
 * While it's on, the server is left out of everything a non-member could see:
 * - its public server page, the page's JSON and Discord link preview, and its public leaderboard;
 * - members' public profiles ("As seen in", the Servers tab and activity rows);
 * - the global stats page (top channels) and the home page showcase;
 * - shared Wrapped cards (the server name is replaced).
 * Signed-in members can still see it when `membersCanView` is on (the default). Pages members
 * and would-be members need (appeals, Passport verification, the staff kiosk) keep working but
 * stop being indexed or previewed. Nothing stops being tracked: this only changes what's shown.
 *
 * Every surface asks `guildVisibleTo(guildId, viewer)` (or the batch `hiddenGuildIdsFor`). The
 * list of gated surfaces lives in surfaces.ts (GUILD_PROTECTED_SURFACES).
 */
import type { Client } from "discord.js";
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { guildGhostMode } from "../../db/schema.js";

export type GuildGhostState = {
  enabled: boolean;
  membersCanView: boolean;
  updatedBy: string | null;
  updatedAt: number | null;
};

export const GUILD_GHOST_OFF: GuildGhostState = { enabled: false, membersCanView: true, updatedBy: null, updatedAt: null };

/** Every ghosted server's state, loaded once (the table only holds servers that ever used it). */
let cache: Map<string, GuildGhostState> | null = null;

function load(): Map<string, GuildGhostState> {
  if (cache) return cache;
  const rows = getDb().select().from(guildGhostMode).all();
  cache = new Map(
    rows
      .filter((row) => row.enabled)
      .map((row) => [row.guildId, { enabled: true, membersCanView: row.membersCanView, updatedBy: row.updatedBy, updatedAt: row.updatedAt }]),
  );
  return cache;
}

export function resetGuildGhostCacheForTests(): void {
  cache = null;
}

type Listener = (guildId: string) => void;
const listeners = new Set<Listener>();

/** Called after a server's Ghost Mode changes, so caches holding its public data can drop it. */
export function onGuildGhostModeChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getGuildGhostState(guildId: string): GuildGhostState {
  const live = load().get(guildId);
  if (live) return live;
  const row = getDb().select().from(guildGhostMode).where(eq(guildGhostMode.guildId, guildId)).get();
  return row ? { enabled: false, membersCanView: row.membersCanView, updatedBy: row.updatedBy, updatedAt: row.updatedAt } : { ...GUILD_GHOST_OFF };
}

export function isGuildGhosted(guildId: string): boolean {
  return load().has(guildId);
}

/** All ghosted server ids. */
export function ghostedGuildIds(): Set<string> {
  return new Set(load().keys());
}

export function setGuildGhostMode(
  guildId: string,
  next: { enabled: boolean; membersCanView?: boolean },
  actorId: string | null,
  now = Date.now(),
): GuildGhostState {
  const current = getGuildGhostState(guildId);
  const membersCanView = next.membersCanView ?? current.membersCanView;
  getDb()
    .insert(guildGhostMode)
    .values({ guildId, enabled: next.enabled, membersCanView, updatedBy: actorId, updatedAt: now })
    .onConflictDoUpdate({ target: guildGhostMode.guildId, set: { enabled: next.enabled, membersCanView, updatedBy: actorId, updatedAt: now } })
    .run();
  const state: GuildGhostState = { enabled: next.enabled, membersCanView, updatedBy: actorId, updatedAt: now };
  const map = load();
  if (next.enabled) map.set(guildId, state);
  else map.delete(guildId);
  for (const listener of listeners) {
    try {
      listener(guildId);
    } catch {
      /* a cache hook failing must not fail the save */
    }
  }
  return state;
}

/**
 * Whether `viewerId` (null = signed out) is a member of the server, from the cache first and then
 * Discord. Errors count as "not a member".
 */
export async function isGuildMember(client: Client, guildId: string, viewerId: string | null): Promise<boolean> {
  if (!viewerId) return false;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return false;
  if (guild.members.cache.has(viewerId)) return true;
  try {
    await guild.members.fetch({ user: viewerId, cache: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * The gate: may this viewer see the server on the public website? Always yes when Ghost Mode is
 * off; otherwise only signed-in members, and only while the server lets members see it.
 */
export async function guildVisibleTo(client: Client, guildId: string, viewerId: string | null): Promise<boolean> {
  const state = load().get(guildId);
  if (!state) return true;
  if (!state.membersCanView) return false;
  return isGuildMember(client, guildId, viewerId);
}

/**
 * The ids out of `guildIds` this viewer must not see. `knownMemberOf` lists servers the viewer is
 * already known to share (e.g. the subject's own servers when the viewer is the subject), which
 * skips the member lookups.
 */
export async function hiddenGuildIdsFor(
  client: Client,
  guildIds: readonly string[],
  viewerId: string | null,
  knownMemberOf: ReadonlySet<string> = new Set(),
): Promise<Set<string>> {
  const ghosted = load();
  const hidden = new Set<string>();
  for (const id of guildIds) {
    const state = ghosted.get(id);
    if (!state) continue;
    if (state.membersCanView && (knownMemberOf.has(id) || (await isGuildMember(client, id, viewerId)))) continue;
    hidden.add(id);
  }
  return hidden;
}
