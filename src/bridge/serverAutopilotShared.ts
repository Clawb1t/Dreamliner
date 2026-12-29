import type { Client, Guild } from "discord.js";
import { ACTOR_UNRESOLVED_MESSAGE, resolveActor, type ActorInfo } from "../core/actorPermissions.js";
import { initialSteps } from "../core/serverAutopilot/build.js";
import type { BuildRow } from "../core/serverAutopilot/store.js";
import type { SABuild, SAMode, SAPerson } from "../core/serverAutopilot/types.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { SlidingWindowLimiter } from "./rateLimit.js";

// Shared by the Server Autopilot and Backups routes: both run the same background jobs.

export type SABridgeResponse = { status: number; json: Record<string, unknown> };

export class SABridgeError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const ok = (json: Record<string, unknown> = {}, status = 200): SABridgeResponse => ({ status, json: { ok: true, ...json } });

/** Abuse limits per server (free and Premium alike): 6 generations and 6 builds/restores an hour. */
const HOUR = 60 * 60_000;
export const generateLimiter = new SlidingWindowLimiter(6, HOUR);
export const buildLimiter = new SlidingWindowLimiter(6, HOUR);

export function limited(limiter: SlidingWindowLimiter, guildId: string, what: string): void {
  const result = limiter.take(guildId);
  if (!result.ok) {
    const minutes = Math.max(1, Math.ceil(result.retryAfterMs / 60_000));
    throw new SABridgeError(`That's a lot of ${what} for one hour. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`, 429, { code: "rate_limited" });
  }
}

// ── People ──────────────────────────────────────────────────────────────────

export async function resolvePeople(guild: Guild, ids: Iterable<string | null | undefined>): Promise<Map<string, SAPerson>> {
  const unique = [...new Set([...ids].filter((id): id is string => Boolean(id) && /^\d{15,25}$/.test(id!)))];
  const people = new Map<string, SAPerson>();
  const missing = unique.filter((id) => !guild.members.cache.has(id));
  if (missing.length) await guild.members.fetch({ user: missing.slice(0, 100) }).catch(() => null);
  for (const id of unique) {
    const member = guild.members.cache.get(id);
    if (member) {
      people.set(id, { userId: id, name: member.displayName, avatarUrl: member.displayAvatarURL({ size: 64, extension: "png" }) });
      continue;
    }
    const user = guild.client.users.cache.get(id) ?? (await guild.client.users.fetch(id).catch(() => null));
    people.set(id, {
      userId: id,
      name: user?.displayName ?? user?.username ?? `Unknown user (${id.slice(-4)})`,
      avatarUrl: user?.displayAvatarURL({ size: 64, extension: "png" }) ?? null,
    });
  }
  return people;
}

export const personOf = (people: Map<string, SAPerson>, id: string | null) => (id ? (people.get(id) ?? null) : null);
export const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);

export function safeJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function toBuild(row: BuildRow, people: Map<string, SAPerson>): SABuild {
  return {
    id: row.id,
    kind: row.kind === "restore" ? "restore" : "build",
    status: row.status as SABuild["status"],
    mode: (row.mode as SAMode | null) ?? null,
    templateName: row.templateName,
    steps: safeJson(row.steps, initialSteps()),
    errors: safeJson(row.errors, []),
    backupId: row.backupId,
    createdBy: personOf(people, row.createdBy),
    createdAt: row.createdAt.toISOString(),
    finishedAt: iso(row.finishedAt),
    result: safeJson(row.result, null),
  };
}

/**
 * The dashboard user as a member of this guild, from the live cache. Builds and restores are
 * limited to what they could do themselves in Discord; Manage Server alone only opens the page.
 */
export async function actorFor(guild: Guild, userId: string): Promise<ActorInfo> {
  const actor = await resolveActor(guild, userId);
  if (!actor) throw new SABridgeError(ACTOR_UNRESOLVED_MESSAGE, 403, { code: "actor_unresolved" });
  return actor;
}

export function confirmMatches(guild: Guild, value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === guild.name.trim().toLowerCase();
}

export function audit(client: Client, guildId: string, userId: string, title: string, summary: string, payload: Record<string, unknown>): void {
  trackDashboardAction(client, guildId, userId, { eventType: "dashboard_config", title, summary, details: [], payload });
}
