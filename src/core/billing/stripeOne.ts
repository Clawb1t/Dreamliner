/**
 * Dreamliner One bought on the website through Stripe.
 *
 * Where things happen:
 * - The website holds the Stripe keys. It creates Checkout and Customer Portal sessions, verifies
 *   every webhook signature, re-reads the subscription from the Stripe API and forwards a
 *   normalised snapshot to the bridge (`POST /bridge/billing/stripe/sync`). The bot never talks
 *   to Stripe and never sees a Stripe secret.
 * - This module is the bot's record of those snapshots: which Discord user owns which Stripe
 *   customer and subscription, how many seats (the subscription quantity) each has, and which
 *   server each seat gives Dreamliner One to. `isDreamlinerOneActive` (bridge/dreamlinerOne.ts)
 *   asks `getActiveStripeSeatForGuild` as its third source, beside Discord entitlements and
 *   credit/manual days.
 *
 * Rules:
 * - A seat gives One while its subscription does: active/trialing until the period end (plus a
 *   short leeway for the renewal webhook), canceled until the paid period ends, past_due/unpaid
 *   for a grace period from when the payment first failed, never for incomplete/paused.
 * - Lowering the quantity removes empty seats first, then the newest assignments (the oldest
 *   assignment is kept).
 * - A seat can move to a different server at most once per cooldown; putting it back on the
 *   server it last had, or giving an empty seat its first server, is always allowed.
 */
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { stripeCustomers, stripeEvents, stripeOneSeats, stripeSubscriptions } from "../../db/schema.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const STRIPE_ONE_LIMITS = {
  /** Most seats one subscription can hold (the website's checkout caps a single purchase at 25). */
  maxSeatsPerSubscription: 100,
  /** A seat may change server once per this long. */
  moveCooldownMs: DAY_MS,
  /** After the period end, how long an active subscription keeps One while the renewal lands. */
  renewalLeewayMs: 2 * DAY_MS,
} as const;

/** past_due/unpaid keep One for this long after the first failed payment (STRIPE_PAST_DUE_GRACE_DAYS, default 3). */
export function pastDueGraceMs(): number {
  const raw = Number(process.env.STRIPE_PAST_DUE_GRACE_DAYS ?? "3");
  const days = Number.isFinite(raw) && raw >= 0 && raw <= 30 ? raw : 3;
  return days * DAY_MS;
}

export type StripeSubscriptionSnapshot = {
  subscriptionId: string;
  customerId: string;
  /** `discord_user_id` from the subscription or customer metadata. Only used when the customer
   *  isn't linked yet; a linked customer's owner always wins. */
  metadataUserId: string | null;
  status: string;
  priceId: string | null;
  interval: "month" | "year" | null;
  quantity: number;
  /** Unix ms. */
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: number | null;
  /** When the website read this from Stripe (unix ms). */
  fetchedAt: number;
};

type SubscriptionRow = typeof stripeSubscriptions.$inferSelect;
type SeatRow = typeof stripeOneSeats.$inferSelect;

type OneWindowInput = Pick<SubscriptionRow, "status" | "currentPeriodEnd" | "pastDueSince">;

/**
 * Until when (unix ms) a subscription in this state gives its seats Dreamliner One, or null when
 * it gives none. Pure, so the state transitions are easy to test.
 */
export function subscriptionOneUntil(sub: OneWindowInput, now = Date.now(), graceMs = pastDueGraceMs()): number | null {
  const periodEnd = sub.currentPeriodEnd ? sub.currentPeriodEnd.getTime() : null;
  let until: number | null = null;
  switch (sub.status) {
    case "active":
    case "trialing":
      until = (periodEnd ?? now) + STRIPE_ONE_LIMITS.renewalLeewayMs;
      break;
    case "past_due":
    case "unpaid": {
      const since = sub.pastDueSince ? sub.pastDueSince.getTime() : now;
      until = since + graceMs;
      break;
    }
    case "canceled":
      // Canceled (now or at the period end): One stays until the paid period is over.
      until = periodEnd;
      break;
    default:
      // incomplete, incomplete_expired, paused and anything new: no One.
      until = null;
  }
  return until !== null && until > now ? until : null;
}

/** Whether the subscription still renews by itself (what Settings shows as "Renews" vs "Ends"). */
export function subscriptionRenews(sub: Pick<SubscriptionRow, "status" | "cancelAtPeriodEnd">): boolean {
  return (sub.status === "active" || sub.status === "trialing" || sub.status === "past_due") && !sub.cancelAtPeriodEnd;
}

function validSnowflake(value: unknown): value is string {
  return typeof value === "string" && /^\d{15,22}$/.test(value);
}

/** Validates the website's snapshot body. */
export function parseSubscriptionSnapshot(raw: unknown): StripeSubscriptionSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = (v: unknown, prefix: string) => typeof v === "string" && v.startsWith(prefix) && v.length <= 255;
  if (!id(r.subscriptionId, "sub_") || !id(r.customerId, "cus_")) return null;
  if (typeof r.status !== "string" || !/^[a-z_]{1,40}$/.test(r.status)) return null;
  const quantity = Number(r.quantity);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 10_000) return null;
  const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);
  const fetchedAt = ms(r.fetchedAt);
  if (!fetchedAt) return null;
  return {
    subscriptionId: r.subscriptionId as string,
    customerId: r.customerId as string,
    metadataUserId: validSnowflake(r.metadataUserId) ? r.metadataUserId : null,
    status: r.status,
    priceId: typeof r.priceId === "string" && r.priceId.length <= 255 ? r.priceId : null,
    interval: r.interval === "month" || r.interval === "year" ? r.interval : null,
    quantity,
    currentPeriodEnd: ms(r.currentPeriodEnd),
    cancelAtPeriodEnd: r.cancelAtPeriodEnd === true,
    canceledAt: ms(r.canceledAt),
    fetchedAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------------------------

export function getStripeCustomerId(userId: string): string | null {
  const row = getDb().select().from(stripeCustomers).where(eq(stripeCustomers.userId, userId)).get();
  return row?.customerId ?? null;
}

/**
 * Links a Stripe customer the website just created to the user. If the user already has one
 * (two checkouts racing), the existing customer wins and is returned, so the website uses it.
 */
export function linkStripeCustomer(userId: string, customerId: string, now = Date.now()): string {
  return getDb().transaction((tx) => {
    const existing = tx.select().from(stripeCustomers).where(eq(stripeCustomers.userId, userId)).get();
    if (existing) return existing.customerId;
    const taken = tx.select().from(stripeCustomers).where(eq(stripeCustomers.customerId, customerId)).get();
    if (taken) {
      // A customer that belonged to someone else (or was anonymised) is never handed to a new user.
      if (taken.userId && taken.userId !== userId) throw new Error("That Stripe customer belongs to another account.");
      if (!taken.userId) throw new Error("That Stripe customer is no longer linked to an account.");
      return taken.customerId;
    }
    tx.insert(stripeCustomers).values({ customerId, userId, createdAt: new Date(now) }).run();
    return customerId;
  });
}

// ---------------------------------------------------------------------------------------------
// Webhook snapshots
// ---------------------------------------------------------------------------------------------

export type ApplySnapshotResult = {
  duplicate: boolean;
  /** The subscription's owner after this snapshot, or null if it couldn't be tied to a user. */
  userId: string | null;
  /** True when this snapshot was older than the stored one and was ignored. */
  stale: boolean;
  /** Servers whose seats were removed because the quantity went down. */
  removedGuildIds: string[];
};

/**
 * Brings the stored subscription (and its seat rows) in line with a snapshot from Stripe. With
 * an `eventId`, a redelivered event is recognised and skipped; the event is only recorded once
 * the snapshot has been applied, in the same transaction.
 */
export function applySubscriptionSnapshot(
  snapshot: StripeSubscriptionSnapshot,
  options: { eventId?: string | null; eventType?: string | null; now?: number } = {},
): ApplySnapshotResult {
  const now = options.now ?? Date.now();
  return getDb().transaction((tx) => {
    if (options.eventId) {
      const seen = tx.select().from(stripeEvents).where(eq(stripeEvents.eventId, options.eventId)).get();
      if (seen) return { duplicate: true, userId: null, stale: false, removedGuildIds: [] };
    }

    // Owner: the linked customer's user. Metadata only fills in a customer nobody owns yet
    // (and never a user who already has a different customer, or an anonymised customer).
    const customer = tx.select().from(stripeCustomers).where(eq(stripeCustomers.customerId, snapshot.customerId)).get();
    let userId: string | null = customer?.userId ?? null;
    if (!customer && snapshot.metadataUserId) {
      const userHasCustomer = tx.select().from(stripeCustomers).where(eq(stripeCustomers.userId, snapshot.metadataUserId)).get();
      if (!userHasCustomer) {
        tx.insert(stripeCustomers).values({ customerId: snapshot.customerId, userId: snapshot.metadataUserId, createdAt: new Date(now) }).run();
      }
      userId = snapshot.metadataUserId;
    }

    const existing = tx.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.subscriptionId, snapshot.subscriptionId)).get();
    const markEvent = () => {
      if (options.eventId) {
        tx.insert(stripeEvents).values({ eventId: options.eventId, type: options.eventType ?? "unknown", processedAt: new Date(now) }).run();
      }
    };

    if (existing && existing.syncedAt.getTime() > snapshot.fetchedAt) {
      markEvent();
      return { duplicate: false, userId: existing.userId, stale: true, removedGuildIds: [] };
    }
    const failing = snapshot.status === "past_due" || snapshot.status === "unpaid";
    const pastDueSince = failing ? (existing?.pastDueSince ?? new Date(now)) : null;
    const values = {
      customerId: snapshot.customerId,
      userId,
      status: snapshot.status,
      priceId: snapshot.priceId,
      interval: snapshot.interval,
      quantity: snapshot.quantity,
      currentPeriodEnd: snapshot.currentPeriodEnd ? new Date(snapshot.currentPeriodEnd) : null,
      cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
      canceledAt: snapshot.canceledAt ? new Date(snapshot.canceledAt) : null,
      pastDueSince,
      syncedAt: new Date(snapshot.fetchedAt),
      updatedAt: new Date(now),
    };
    if (existing) {
      tx.update(stripeSubscriptions).set(values).where(eq(stripeSubscriptions.subscriptionId, snapshot.subscriptionId)).run();
    } else {
      tx.insert(stripeSubscriptions).values({ subscriptionId: snapshot.subscriptionId, createdAt: new Date(now), ...values }).run();
    }

    const removedGuildIds = reconcileSeats(tx, snapshot.subscriptionId, snapshot.quantity, now);
    markEvent();
    return { duplicate: false, userId, stale: false, removedGuildIds };
  });
}

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** Makes the seat rows match the quantity. Returns the servers that lost their seat. */
function reconcileSeats(tx: Tx, subscriptionId: string, quantity: number, now: number): string[] {
  const target = Math.max(0, Math.min(quantity, STRIPE_ONE_LIMITS.maxSeatsPerSubscription));
  const seats = tx.select().from(stripeOneSeats).where(eq(stripeOneSeats.subscriptionId, subscriptionId)).all();
  if (seats.length < target) {
    for (let i = seats.length; i < target; i++) {
      tx.insert(stripeOneSeats).values({ subscriptionId, createdAt: new Date(now) }).run();
    }
    return [];
  }
  if (seats.length === target) return [];
  const removeOrder = pickSeatsToRemove(seats, seats.length - target);
  if (removeOrder.length) tx.delete(stripeOneSeats).where(inArray(stripeOneSeats.id, removeOrder.map((s) => s.id))).run();
  return removeOrder.flatMap((s) => (s.guildId ? [s.guildId] : []));
}

/** Empty seats go first (newest first), then the newest assignments, so the oldest stay. */
export function pickSeatsToRemove<T extends Pick<SeatRow, "id" | "guildId" | "assignedAt">>(seats: T[], count: number): T[] {
  const empty = seats.filter((s) => !s.guildId).sort((a, b) => b.id - a.id);
  const assigned = seats
    .filter((s) => s.guildId)
    .sort((a, b) => (b.assignedAt?.getTime() ?? 0) - (a.assignedAt?.getTime() ?? 0) || b.id - a.id);
  return [...empty, ...assigned].slice(0, Math.max(0, count));
}

// ---------------------------------------------------------------------------------------------
// One per server
// ---------------------------------------------------------------------------------------------

export type ActiveStripeSeat = {
  subscriptionId: string;
  ownerUserId: string | null;
  /** Unix ms until which this seat gives One (before a renewal moves it on). */
  until: number;
  periodEnd: number | null;
  renews: boolean;
  interval: "month" | "year" | null;
  assignedAt: number | null;
};

function seatJoinRows(guildId?: string) {
  const query = getDb()
    .select({ seat: stripeOneSeats, sub: stripeSubscriptions })
    .from(stripeOneSeats)
    .innerJoin(stripeSubscriptions, eq(stripeOneSeats.subscriptionId, stripeSubscriptions.subscriptionId));
  return guildId ? query.where(eq(stripeOneSeats.guildId, guildId)).all() : query.where(isNotNull(stripeOneSeats.guildId)).all();
}

function toActiveSeat(seat: SeatRow, sub: SubscriptionRow, now: number): ActiveStripeSeat | null {
  const until = subscriptionOneUntil(sub, now);
  if (until === null) return null;
  return {
    subscriptionId: sub.subscriptionId,
    ownerUserId: sub.userId,
    until,
    periodEnd: sub.currentPeriodEnd?.getTime() ?? null,
    renews: subscriptionRenews(sub),
    interval: sub.interval === "month" || sub.interval === "year" ? sub.interval : null,
    assignedAt: seat.assignedAt?.getTime() ?? null,
  };
}

/** The web seat giving this server One right now (the one lasting longest), or null. */
export function getActiveStripeSeatForGuild(guildId: string, now = Date.now()): ActiveStripeSeat | null {
  let best: ActiveStripeSeat | null = null;
  for (const { seat, sub } of seatJoinRows(guildId)) {
    const active = toActiveSeat(seat, sub, now);
    if (active && (!best || active.until > best.until)) best = active;
  }
  return best;
}

/** Whether someone other than `userId` already gives this server One with a web seat. */
export function guildHasOtherActiveSeat(guildId: string, userId: string, now = Date.now()): boolean {
  return seatJoinRows(guildId).some(({ seat, sub }) => sub.userId !== userId && toActiveSeat(seat, sub, now) !== null);
}

/** Every server with an active web seat (the longest-lasting seat per server). */
export function listActiveStripeSeatGuilds(now = Date.now()): Map<string, ActiveStripeSeat> {
  const out = new Map<string, ActiveStripeSeat>();
  for (const { seat, sub } of seatJoinRows()) {
    if (!seat.guildId) continue;
    const active = toActiveSeat(seat, sub, now);
    if (!active) continue;
    const prev = out.get(seat.guildId);
    if (!prev || active.until > prev.until) out.set(seat.guildId, active);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The buyer's view and seat management
// ---------------------------------------------------------------------------------------------

export type StripeSeatView = {
  id: number;
  guildId: string | null;
  lastGuildId: string | null;
  assignedAt: string | null;
  /** When this seat may next move to a different server (null = it can now). */
  canMoveAt: string | null;
};

export type StripeSubscriptionView = {
  id: string;
  status: string;
  interval: "month" | "year" | null;
  priceId: string | null;
  quantity: number;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  renews: boolean;
  /** Whether its seats give One right now, and until when. */
  providesOne: boolean;
  oneUntil: string | null;
  /** past_due/unpaid: when One lapses unless the payment goes through. */
  graceEndsAt: string | null;
  seats: StripeSeatView[];
};

export type StripeBillingView = {
  customerId: string | null;
  subscriptions: StripeSubscriptionView[];
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function seatView(seat: SeatRow, now: number): StripeSeatView {
  const movedAt = seat.movedAt?.getTime() ?? null;
  const canMove = movedAt !== null && now - movedAt < STRIPE_ONE_LIMITS.moveCooldownMs ? movedAt + STRIPE_ONE_LIMITS.moveCooldownMs : null;
  return {
    id: seat.id,
    guildId: seat.guildId,
    lastGuildId: seat.lastGuildId,
    assignedAt: iso(seat.assignedAt),
    canMoveAt: canMove ? new Date(canMove).toISOString() : null,
  };
}

/** The user's own web subscriptions (newest first) with their seats. Ended ones older than 90
 *  days are left out to keep the page about what's current. */
export function getStripeBillingView(userId: string, now = Date.now()): StripeBillingView {
  const db = getDb();
  const subs = db.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.userId, userId)).orderBy(desc(stripeSubscriptions.createdAt)).all();
  const visible = subs.filter((sub) => {
    if (subscriptionOneUntil(sub, now) !== null) return true;
    const end = sub.currentPeriodEnd?.getTime() ?? sub.updatedAt.getTime();
    return now - end < 90 * DAY_MS && sub.status !== "incomplete_expired";
  });
  const seats = visible.length
    ? db.select().from(stripeOneSeats).where(inArray(stripeOneSeats.subscriptionId, visible.map((s) => s.subscriptionId))).orderBy(stripeOneSeats.id).all()
    : [];
  return {
    customerId: getStripeCustomerId(userId),
    subscriptions: visible.map((sub) => {
      const until = subscriptionOneUntil(sub, now);
      const failing = sub.status === "past_due" || sub.status === "unpaid";
      return {
        id: sub.subscriptionId,
        status: sub.status,
        interval: sub.interval === "month" || sub.interval === "year" ? sub.interval : null,
        priceId: sub.priceId,
        quantity: sub.quantity,
        currentPeriodEnd: iso(sub.currentPeriodEnd),
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        renews: subscriptionRenews(sub),
        providesOne: until !== null,
        oneUntil: until ? new Date(until).toISOString() : null,
        graceEndsAt: failing && until ? new Date(until).toISOString() : null,
        seats: seats.filter((s) => s.subscriptionId === sub.subscriptionId).map((s) => seatView(s, now)),
      };
    }),
  };
}

export type SeatChangeResult =
  | { ok: true; seat: StripeSeatView }
  | { ok: false; status: number; code: string; error: string; retryAt?: string; sources?: string[] };

function ownSeat(userId: string, seatId: number): { seat: SeatRow; sub: SubscriptionRow } | null {
  const row = getDb()
    .select({ seat: stripeOneSeats, sub: stripeSubscriptions })
    .from(stripeOneSeats)
    .innerJoin(stripeSubscriptions, eq(stripeOneSeats.subscriptionId, stripeSubscriptions.subscriptionId))
    .where(eq(stripeOneSeats.id, seatId))
    .get();
  // Someone else's seat looks exactly like a missing one.
  if (!row || !row.sub.userId || row.sub.userId !== userId) return null;
  return row;
}

/**
 * Puts one of the user's seats on a server. The caller has already checked, live, that the bot
 * is in the server and the user has Manage Server there, and passes the server's other One
 * sources (Discord, credits, someone else's web seat): with any of those the user must confirm,
 * since they'd be paying twice.
 */
export function assignStripeSeat(input: {
  userId: string;
  seatId: number;
  guildId: string;
  /** Other ways this server already has One (from getOneSourcesForGuild). */
  existingSources: string[];
  confirm?: boolean;
  now?: number;
}): SeatChangeResult {
  const now = input.now ?? Date.now();
  return getDb().transaction((tx) => {
    const found = ownSeat(input.userId, input.seatId);
    if (!found) return { ok: false, status: 404, code: "not_found", error: "That seat isn't on your account." };
    const { seat, sub } = found;
    if (seat.guildId === input.guildId) return { ok: true, seat: seatView(seat, now) };
    if (subscriptionOneUntil(sub, now) === null) {
      return { ok: false, status: 409, code: "inactive", error: "This subscription isn't active, so its seats can't be assigned." };
    }

    // One seat per server per person: the user's other seats.
    const mine = tx
      .select({ id: stripeOneSeats.id })
      .from(stripeOneSeats)
      .innerJoin(stripeSubscriptions, eq(stripeOneSeats.subscriptionId, stripeSubscriptions.subscriptionId))
      .where(and(eq(stripeOneSeats.guildId, input.guildId), eq(stripeSubscriptions.userId, input.userId)))
      .all()
      .filter((r) => r.id !== seat.id);
    if (mine.length) return { ok: false, status: 409, code: "already_assigned", error: "One of your seats is already on this server." };

    if (input.existingSources.length && !input.confirm) {
      return {
        ok: false,
        status: 409,
        code: "already_one",
        error: "This server already has Dreamliner One. Adding a seat here would pay for it twice.",
        sources: input.existingSources,
      };
    }

    // Moving to a server other than the one the seat last had: once per cooldown.
    const isMove = seat.lastGuildId !== null && seat.lastGuildId !== input.guildId;
    if (isMove && seat.movedAt && now - seat.movedAt.getTime() < STRIPE_ONE_LIMITS.moveCooldownMs) {
      const retryAt = new Date(seat.movedAt.getTime() + STRIPE_ONE_LIMITS.moveCooldownMs).toISOString();
      return {
        ok: false,
        status: 409,
        code: "cooldown",
        error: "A seat can move to a different server once a day. You can move this one again later.",
        retryAt,
      };
    }

    const next = {
      guildId: input.guildId,
      lastGuildId: input.guildId,
      assignedBy: input.userId,
      assignedAt: new Date(now),
      movedAt: isMove ? new Date(now) : seat.movedAt,
    };
    tx.update(stripeOneSeats).set(next).where(eq(stripeOneSeats.id, seat.id)).run();
    return { ok: true, seat: seatView({ ...seat, ...next }, now) };
  });
}

/** Takes one of the user's seats off its server. The seat remembers the server, so putting it
 *  back there stays free of the move cooldown. */
export function unassignStripeSeat(userId: string, seatId: number, now = Date.now()): SeatChangeResult {
  const found = ownSeat(userId, seatId);
  if (!found) return { ok: false, status: 404, code: "not_found", error: "That seat isn't on your account." };
  if (!found.seat.guildId) return { ok: true, seat: seatView(found.seat, now) };
  getDb().update(stripeOneSeats).set({ guildId: null, assignedAt: null }).where(eq(stripeOneSeats.id, seatId)).run();
  return { ok: true, seat: seatView({ ...found.seat, guildId: null, assignedAt: null }, now) };
}

/** The user's first empty seat on a subscription (for the auto-assign after checkout). */
export function firstEmptySeat(userId: string, subscriptionId: string): number | null {
  const sub = getDb().select().from(stripeSubscriptions).where(eq(stripeSubscriptions.subscriptionId, subscriptionId)).get();
  if (!sub || sub.userId !== userId) return null;
  const seat = getDb()
    .select()
    .from(stripeOneSeats)
    .where(eq(stripeOneSeats.subscriptionId, subscriptionId))
    .orderBy(stripeOneSeats.id)
    .all()
    .find((s) => !s.guildId);
  return seat?.id ?? null;
}

// ---------------------------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------------------------

export function exportStripeBilling(userId: string): Array<Record<string, unknown>> {
  const db = getDb();
  const customers = db.select().from(stripeCustomers).where(eq(stripeCustomers.userId, userId)).all();
  const subs = db.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.userId, userId)).all();
  const seats = subs.length
    ? db.select().from(stripeOneSeats).where(inArray(stripeOneSeats.subscriptionId, subs.map((s) => s.subscriptionId))).all()
    : [];
  return [
    ...customers.map((row) => ({ kind: "stripe_customer", ...row })),
    ...subs.map((row) => ({ kind: "subscription", ...row })),
    ...seats.map((row) => ({ kind: "seat", ...row })),
  ];
}

/**
 * "Erase my data": billing records stay (they back invoices Stripe keeps for accounting), but once
 * nothing is live the link to the Discord account is removed: the customer and subscriptions lose
 * their user id and seats forget who assigned them. A live subscription keeps its link, since its
 * seats are still giving servers One; the user can cancel in the Customer Portal and erase again.
 */
export function anonymiseStripeBilling(userId: string, now = Date.now()): { anonymised: number; keptLive: boolean } {
  return getDb().transaction((tx) => {
    const subs = tx.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.userId, userId)).all();
    const live = subs.some((sub) => subscriptionOneUntil(sub, now) !== null || ["active", "trialing", "past_due", "unpaid"].includes(sub.status));
    if (live) return { anonymised: 0, keptLive: true };
    let anonymised = 0;
    if (subs.length) {
      anonymised += tx
        .update(stripeOneSeats)
        .set({ assignedBy: null })
        .where(inArray(stripeOneSeats.subscriptionId, subs.map((s) => s.subscriptionId)))
        .run().changes;
      anonymised += tx.update(stripeSubscriptions).set({ userId: null, updatedAt: new Date(now) }).where(eq(stripeSubscriptions.userId, userId)).run().changes;
    }
    anonymised += tx.update(stripeCustomers).set({ userId: null, anonymisedAt: new Date(now) }).where(eq(stripeCustomers.userId, userId)).run().changes;
    return { anonymised, keptLive: false };
  });
}
