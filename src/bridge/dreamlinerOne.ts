import type { Client } from "discord.js";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { guildOneSubscriptions } from "../db/schema.js";
import {
  getActiveStripeSeatForGuild,
  guildHasOtherActiveSeat,
  listActiveStripeSeatGuilds,
  type ActiveStripeSeat,
} from "../core/billing/stripeOne.js";
import {
  getActiveDiscordEntitlement,
  listActiveDiscordEntitlements,
  refreshGuildDiscordOne,
} from "./oneEntitlements.js";

export const DREAMLINER_ONE_REQUIRED =
  "Custom Branding requires Premium.";

export type DreamlinerOnePublicStatus = {
  active: boolean;
  forever: boolean;
  expiresAt: string | null;
  /** When the current subscription started (manual grant date, or the Discord entitlement's
   *  `startsAt`) — null if inactive or unknown. Public-safe: no admin identity, just a date.
   *  Mirrors the admin status's `grantedAt` — see `toPublicStatus`. */
  since: string | null;
  note: string | null;
  /** Every way the server has One right now (a server can have several at once). */
  sources: OneSource[];
  /** The next renewal of a subscription source (web first, then Discord), or null. */
  renewsAt: string | null;
};

/** discord: a Discord app subscription. web: a seat of a Stripe subscription bought on the
 *  website. credits: days bought with store credits. gift: a redeemed gift link (oneGifts.ts).
 *  grant: a manual or code grant. */
export type OneSourceKind = "discord" | "web" | "credits" | "gift" | "grant";

export type OneSource = {
  kind: OneSourceKind;
  /** When this source ends or next renews (null = no end). */
  until: string | null;
  renews: boolean;
};

// Deliberately not `DreamlinerOnePublicStatus & {...}`: the admin shape already carries `since`'s
// underlying value as `grantedAt` (plus who granted it), so `toPublicStatus` derives `since` from
// that at the public boundary instead of every admin-status object needing its own redundant copy.
export type DreamlinerOneAdminStatus = Omit<DreamlinerOnePublicStatus, "since"> & {
  status: "none" | "active" | "expired" | "revoked";
  grantedBy: string | null;
  grantedAt: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
  revokedAt: string | null;
};

type SubscriptionRow = typeof guildOneSubscriptions.$inferSelect;

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function deriveStatus(row: SubscriptionRow | undefined, now = Date.now()): DreamlinerOneAdminStatus {
  if (!row) {
    return {
      active: false,
      forever: false,
      expiresAt: null,
      note: null,
      status: "none",
      grantedBy: null,
      grantedAt: null,
      updatedBy: null,
      updatedAt: null,
      revokedAt: null,
      sources: [],
      renewsAt: null,
    };
  }

  const forever = row.expiresAt == null;
  const expiresAt = toIso(row.expiresAt);
  const revokedAt = toIso(row.revokedAt);
  const note = row.note?.trim() ? row.note.trim() : null;

  if (row.revokedAt) {
    return {
      active: false,
      forever: false,
      expiresAt,
      note,
      status: "revoked",
      grantedBy: row.grantedBy,
      grantedAt: toIso(row.grantedAt),
      updatedBy: row.updatedBy,
      updatedAt: toIso(row.updatedAt),
      revokedAt,
      sources: [],
      renewsAt: null,
    };
  }

  const expired = row.expiresAt != null && row.expiresAt.getTime() <= now;
  if (expired) {
    return {
      active: false,
      forever: false,
      expiresAt,
      note,
      status: "expired",
      grantedBy: row.grantedBy,
      grantedAt: toIso(row.grantedAt),
      updatedBy: row.updatedBy,
      updatedAt: toIso(row.updatedAt),
      revokedAt: null,
      sources: [],
      renewsAt: null,
    };
  }

  return {
    active: true,
    forever,
    expiresAt,
    note,
    status: "active",
    grantedBy: row.grantedBy,
    grantedAt: toIso(row.grantedAt),
    updatedBy: row.updatedBy,
    updatedAt: toIso(row.updatedAt),
    revokedAt: null,
    sources: [{ kind: grantSourceKind(note), until: expiresAt, renews: false }],
    renewsAt: null,
  };
}

/** The note store-credit purchases write on the grant row (core/store/products.ts). */
const STORE_CREDITS_NOTE = "Store credits";
/** The note a redeemed gift link writes on the grant row (oneGifts.ts). */
export const GIFT_NOTE = "Gift";

/** Which source the grant row stands for, from the note its writer leaves on it. */
function grantSourceKind(note: string | null | undefined): OneSourceKind {
  if (note === STORE_CREDITS_NOTE) return "credits";
  if (note === GIFT_NOTE) return "gift";
  return "grant";
}

function mergeOneStatus(
  manual: DreamlinerOneAdminStatus,
  entitlement:
    | {
        userId: string | null;
        startsAt: Date | null;
        endsAt: Date | null;
        updatedAt: Date;
      }
    | undefined,
): DreamlinerOneAdminStatus {
  if (!entitlement) return manual;
  const endsAt = toIso(entitlement.endsAt);
  return {
    active: true,
    forever: false,
    expiresAt: toIso(entitlement.endsAt),
    note: manual.note ?? "Discord guild subscription",
    status: "active",
    grantedBy: entitlement.userId ?? "discord",
    grantedAt: toIso(entitlement.startsAt) ?? toIso(entitlement.updatedAt),
    updatedBy: entitlement.userId ?? "discord",
    updatedAt: toIso(entitlement.updatedAt),
    revokedAt: null,
    sources: [{ kind: "discord", until: endsAt, renews: true }, ...manual.sources],
    renewsAt: endsAt,
  };
}

/** Adds a web (Stripe) seat to a status that already combines the grant row and Discord. */
export function mergeStripeSeat(status: DreamlinerOneAdminStatus, seat: ActiveStripeSeat | null | undefined): DreamlinerOneAdminStatus {
  if (!seat) return status;
  const seatEnd = new Date(seat.periodEnd && seat.periodEnd > Date.now() ? seat.periodEnd : seat.until).toISOString();
  const source: OneSource = { kind: "web", until: seatEnd, renews: seat.renews };
  const sources = [source, ...status.sources];
  const renewsAt = seat.renews ? seatEnd : status.renewsAt;
  if (!status.active) {
    return {
      ...status,
      active: true,
      forever: false,
      expiresAt: seatEnd,
      note: "Premium on the web",
      status: "active",
      grantedBy: seat.ownerUserId ?? "stripe",
      grantedAt: seat.assignedAt ? new Date(seat.assignedAt).toISOString() : null,
      updatedBy: seat.ownerUserId ?? "stripe",
      revokedAt: null,
      sources,
      renewsAt,
    };
  }
  const later =
    status.forever || !status.expiresAt ? status.expiresAt : seatEnd > status.expiresAt ? seatEnd : status.expiresAt;
  return { ...status, expiresAt: status.forever ? null : later, sources, renewsAt };
}

export function toPublicStatus(admin: DreamlinerOneAdminStatus): DreamlinerOnePublicStatus {
  return {
    active: admin.active,
    forever: admin.forever,
    expiresAt: admin.expiresAt,
    since: admin.grantedAt,
    note: admin.note,
    sources: admin.sources,
    renewsAt: admin.renewsAt,
  };
}

export async function getDreamlinerOneRow(guildId: string): Promise<SubscriptionRow | undefined> {
  return getDb()
    .select()
    .from(guildOneSubscriptions)
    .where(eq(guildOneSubscriptions.guildId, guildId))
    .get();
}

export async function getDreamlinerOneAdminStatus(guildId: string): Promise<DreamlinerOneAdminStatus> {
  const [row, entitlement] = await Promise.all([
    getDreamlinerOneRow(guildId),
    getActiveDiscordEntitlement(guildId),
  ]);
  return mergeStripeSeat(mergeOneStatus(deriveStatus(row), entitlement), getActiveStripeSeatForGuild(guildId));
}

export async function getDreamlinerOnePublicStatus(guildId: string): Promise<DreamlinerOnePublicStatus> {
  return toPublicStatus(await getDreamlinerOneAdminStatus(guildId));
}

export async function isDreamlinerOneActive(guildId: string): Promise<boolean> {
  if (await getActiveDiscordEntitlement(guildId)) return true;
  const status = deriveStatus(await getDreamlinerOneRow(guildId));
  if (status.active) return true;
  // Third source: a seat of a Stripe subscription bought on the website.
  if (getActiveStripeSeatForGuild(guildId)) return true;
  return refreshGuildDiscordOne(guildId);
}

/**
 * Same "is it active" check as `isDreamlinerOneActive` (including the live-Discord-entitlement
 * refresh fallback when nothing cached is active yet), but returns the full public status —
 * including `since` — instead of just a boolean, in one call. Used by the public bridge endpoints
 * (server-home/leaderboard payloads) so the website can show how long a server has had One
 * without a second round trip.
 */
const oneRefreshedAt = new Map<string, number>();
const ONE_REFRESH_INTERVAL_MS = 10 * 60_000;

export async function getDreamlinerOnePublicStatusWithRefresh(guildId: string): Promise<DreamlinerOnePublicStatus> {
  const [entitlement, row] = await Promise.all([
    getActiveDiscordEntitlement(guildId),
    getDreamlinerOneRow(guildId),
  ]);
  const manual = deriveStatus(row);
  const seat = getActiveStripeSeatForGuild(guildId);
  if (entitlement) return toPublicStatus(mergeStripeSeat(mergeOneStatus(manual, entitlement), seat));
  if (manual.active || seat) return toPublicStatus(mergeStripeSeat(manual, seat));

  // Most servers don't have One, so this branch is the common one: a live Discord request for every
  // leaderboard or server page view. Entitlement changes also arrive by event, so re-asking Discord
  // more than once per 10 minutes per server only adds a slow request to the page.
  const lastRefresh = oneRefreshedAt.get(guildId) ?? 0;
  if (Date.now() - lastRefresh < ONE_REFRESH_INTERVAL_MS) return toPublicStatus(manual);
  oneRefreshedAt.set(guildId, Date.now());
  if (oneRefreshedAt.size > 5000) oneRefreshedAt.clear();

  const refreshed = await refreshGuildDiscordOne(guildId);
  if (!refreshed) return toPublicStatus(manual);
  // refreshGuildDiscordOne persists whatever it found live, so re-reading picks that up.
  const liveEntitlement = await getActiveDiscordEntitlement(guildId);
  return toPublicStatus(mergeStripeSeat(mergeOneStatus(manual, liveEntitlement), seat));
}

/**
 * The ways a server already has One, other than `userId`'s own web seats: what the seat picker
 * warns about before someone pays for the same server twice.
 */
export async function getOtherOneSources(guildId: string, userId: string): Promise<OneSourceKind[]> {
  const [entitlement, row] = await Promise.all([getActiveDiscordEntitlement(guildId), getDreamlinerOneRow(guildId)]);
  const kinds: OneSourceKind[] = [];
  if (entitlement) kinds.push("discord");
  const manual = deriveStatus(row);
  if (manual.active) kinds.push(grantSourceKind(manual.note));
  if (guildHasOtherActiveSeat(guildId, userId)) kinds.push("web");
  return kinds;
}

/**
 * Every guild with an active subscription, mapped to when it started — used by the bridge status
 * endpoint (dashboardBridge.ts's guildSnapshot) so the dashboard's server list/picker and sidebar
 * can show the same "subscribed for X" One badge tooltip the public server/leaderboard pages do,
 * without a second per-guild status call for each row.
 */
let oneSinceMemo: { value: Map<string, string>; until: number } | null = null;

/** Every server with an active Premium, and since when. Asked for on nearly every status,
 *  profile and leaderboard request, so the answer is reused for a few seconds. */
export async function listActiveOneGuildsSince(): Promise<Map<string, string>> {
  if (oneSinceMemo && oneSinceMemo.until > Date.now()) return oneSinceMemo.value;
  const value = await computeActiveOneGuildsSince();
  oneSinceMemo = { value, until: Date.now() + 15_000 };
  return value;
}

/** Drops the remembered list, so a change shows on the next request. */
export function forgetActiveOneGuilds(): void {
  oneSinceMemo = null;
}

/** The same list read straight from the database (listActiveOneGuildsSince reuses its answer). */
export async function computeActiveOneGuildsSince(): Promise<Map<string, string>> {
  const since = new Map<string, string>();
  for (const row of await listActiveDiscordEntitlements()) {
    since.set(row.guildId, toIso(row.startsAt) ?? toIso(row.updatedAt) ?? new Date(0).toISOString());
  }
  const now = Date.now();
  const manuals = await getDb().select().from(guildOneSubscriptions).all();
  for (const row of manuals) {
    if (!row.revokedAt && (row.expiresAt == null || row.expiresAt.getTime() > now) && !since.has(row.guildId)) {
      since.set(row.guildId, toIso(row.grantedAt) ?? new Date(0).toISOString());
    }
  }
  for (const [guildId, seat] of listActiveStripeSeatGuilds(now)) {
    if (!since.has(guildId)) since.set(guildId, new Date(seat.assignedAt ?? now).toISOString());
  }
  return since;
}

export async function listPlatformDreamlinerOne(client: Client): Promise<{
  guilds: Array<{
    id: string;
    name: string;
    icon: string | null;
    memberCount: number;
    one: DreamlinerOneAdminStatus;
  }>;
}> {
  const rows = await getDb().select().from(guildOneSubscriptions).all();
  const byGuild = new Map(rows.map((row) => [row.guildId, row]));
  const discordByGuild = new Map(
    (await listActiveDiscordEntitlements()).map((row) => [row.guildId, row]),
  );
  const now = Date.now();
  const seats = listActiveStripeSeatGuilds(now);

  const guilds = [...client.guilds.cache.values()]
    .map((guild) => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      memberCount: guild.memberCount,
      one: mergeStripeSeat(mergeOneStatus(deriveStatus(byGuild.get(guild.id), now), discordByGuild.get(guild.id)), seats.get(guild.id)),
    }))
    .sort((a, b) => {
      const rank = (status: DreamlinerOneAdminStatus["status"]) => {
        if (status === "active") return 0;
        if (status === "expired") return 1;
        if (status === "revoked") return 2;
        return 3;
      };
      const delta = rank(a.one.status) - rank(b.one.status);
      if (delta !== 0) return delta;
      return a.name.localeCompare(b.name);
    });

  return { guilds };
}

export async function upsertDreamlinerOne(input: {
  guildId: string;
  actorId: string;
  expiresAt: Date | null;
  note?: string | null;
}): Promise<DreamlinerOneAdminStatus> {
  const now = new Date();
  const note =
    typeof input.note === "string" && input.note.trim() ? input.note.trim().slice(0, 500) : null;
  const existing = await getDreamlinerOneRow(input.guildId);

  if (existing) {
    // Premium that had ended starts again now (as in core/store/oneGrant.ts); a change to a running
    // grant keeps its start date.
    const restarts = deriveStatus(existing, now.getTime()).active ? {} : { grantedBy: input.actorId, grantedAt: now };
    await getDb()
      .update(guildOneSubscriptions)
      .set({
        ...restarts,
        expiresAt: input.expiresAt,
        note,
        updatedBy: input.actorId,
        updatedAt: now,
        revokedAt: null,
      })
      .where(eq(guildOneSubscriptions.guildId, input.guildId));
  } else {
    await getDb().insert(guildOneSubscriptions).values({
      guildId: input.guildId,
      expiresAt: input.expiresAt,
      note,
      grantedBy: input.actorId,
      grantedAt: now,
      updatedBy: input.actorId,
      updatedAt: now,
      revokedAt: null,
    });
  }

  return getDreamlinerOneAdminStatus(input.guildId);
}

export async function revokeDreamlinerOne(
  guildId: string,
  actorId: string,
): Promise<DreamlinerOneAdminStatus | null> {
  const existing = await getDreamlinerOneRow(guildId);
  if (!existing) return null;

  const now = new Date();
  await getDb()
    .update(guildOneSubscriptions)
    .set({
      revokedAt: existing.revokedAt ?? now,
      updatedBy: actorId,
      updatedAt: now,
    })
    .where(eq(guildOneSubscriptions.guildId, guildId));

  return getDreamlinerOneAdminStatus(guildId);
}

export function parseExpiresAt(raw: unknown): Date | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date;
}
