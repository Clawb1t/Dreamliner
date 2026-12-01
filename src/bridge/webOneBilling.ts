/**
 * Dashboard bridge for Dreamliner One bought on the website (Stripe). See
 * src/core/billing/stripeOne.ts for the model. Every user route takes the signed-in user's id
 * from the website's session (in the path), and seat changes re-check Manage Server live.
 */
import { PermissionFlagsBits, type Client, type Guild } from "discord.js";
import {
  applySubscriptionSnapshot,
  assignStripeSeat,
  firstEmptySeat,
  getStripeBillingView,
  linkStripeCustomer,
  parseSubscriptionSnapshot,
  unassignStripeSeat,
  type SeatChangeResult,
  type StripeBillingView,
} from "../core/billing/stripeOne.js";
import { getLogger } from "../core/logger.js";
import { getOtherOneSources } from "./dreamlinerOne.js";

const log = getLogger("bridge");

type Fail = { ok: false; status: number; error: string; code?: string };

/** The bot is in the server and the user has Manage Server there right now (no cached answer,
 *  and no superuser shortcut: seats only go to servers the buyer really manages). */
export async function liveCanManage(client: Client, guildId: string, userId: string): Promise<{ ok: true; guild: Guild } | Fail> {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return { ok: false, status: 404, code: "bot_missing", error: "Dreamliner isn't in that server." };
  if (guild.ownerId === userId) return { ok: true, guild };
  const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  const allowed = Boolean(
    member?.permissions.has(PermissionFlagsBits.Administrator) || member?.permissions.has(PermissionFlagsBits.ManageGuild),
  );
  return allowed ? { ok: true, guild } : { ok: false, status: 403, code: "not_manager", error: "You need Manage Server in that server." };
}

export type WebOneBilling = StripeBillingView & {
  guilds: Record<string, { name: string; icon: string | null } | null>;
};

/** The user's web subscriptions and seats, with the names of the servers on them. */
export function getWebOneBilling(client: Client, userId: string): WebOneBilling {
  const view = getStripeBillingView(userId);
  const guilds: WebOneBilling["guilds"] = {};
  for (const sub of view.subscriptions) {
    for (const seat of sub.seats) {
      for (const id of [seat.guildId, seat.lastGuildId]) {
        if (!id || id in guilds) continue;
        const guild = client.guilds.cache.get(id);
        guilds[id] = guild ? { name: guild.name, icon: guild.icon } : null;
      }
    }
  }
  return { ...view, guilds };
}

export async function assignWebOneSeat(
  client: Client,
  userId: string,
  seatId: number,
  guildId: string,
  confirm: boolean,
): Promise<SeatChangeResult | Fail> {
  const access = await liveCanManage(client, guildId, userId);
  if (!access.ok) return access;
  const existingSources = await getOtherOneSources(guildId, userId);
  return assignStripeSeat({ userId, seatId, guildId, existingSources, confirm });
}

export function unassignWebOneSeat(userId: string, seatId: number): SeatChangeResult {
  return unassignStripeSeat(userId, seatId);
}

export function linkWebStripeCustomer(userId: string, customerId: unknown): { ok: true; customerId: string } | Fail {
  if (typeof customerId !== "string" || !/^cus_[A-Za-z0-9]{1,250}$/.test(customerId)) {
    return { ok: false, status: 400, error: "customerId is required." };
  }
  try {
    return { ok: true, customerId: linkStripeCustomer(userId, customerId) };
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : "Couldn't link that customer." };
  }
}

export type StripeSyncResult = {
  ok: true;
  duplicate: boolean;
  stale: boolean;
  userId: string | null;
  /** After a checkout that started from a server: what happened to that server. */
  autoAssign: { guildId: string; result: "assigned" | "skipped"; reason?: string } | null;
};

/**
 * One verified Stripe webhook (or an on-demand re-sync), as forwarded by the website. `checkout`
 * is only sent for checkout.session.completed: who paid (the session's client_reference_id) and
 * the server they started from. Neither is trusted on its own: the buyer must own the
 * subscription's customer, and must have Manage Server in that server right now.
 */
export async function syncStripeSubscription(client: Client, body: Record<string, unknown>): Promise<StripeSyncResult | Fail> {
  const snapshot = parseSubscriptionSnapshot(body.subscription);
  if (!snapshot) return { ok: false, status: 400, error: "A valid subscription snapshot is required." };
  const eventId = typeof body.eventId === "string" && /^evt_[A-Za-z0-9]{1,250}$/.test(body.eventId) ? body.eventId : null;
  const eventType = typeof body.eventType === "string" ? body.eventType.slice(0, 80) : null;

  const result = applySubscriptionSnapshot(snapshot, { eventId, eventType });
  if (result.removedGuildIds.length) {
    log.info(`Stripe ${snapshot.subscriptionId}: quantity lowered, seats removed from ${result.removedGuildIds.length} server(s).`);
  }

  let autoAssign: StripeSyncResult["autoAssign"] = null;
  const checkout = body.checkout && typeof body.checkout === "object" ? (body.checkout as Record<string, unknown>) : null;
  const guildId = typeof checkout?.guildId === "string" && /^\d{15,22}$/.test(checkout.guildId) ? checkout.guildId : null;
  const buyer = typeof checkout?.userId === "string" && /^\d{15,22}$/.test(checkout.userId) ? checkout.userId : null;
  if (!result.duplicate && guildId && buyer) {
    autoAssign = await autoAssignAfterCheckout(client, buyer, result.userId, snapshot.subscriptionId, guildId);
  }
  return { ok: true, duplicate: result.duplicate, stale: result.stale, userId: result.userId, autoAssign };
}

async function autoAssignAfterCheckout(
  client: Client,
  buyer: string,
  owner: string | null,
  subscriptionId: string,
  guildId: string,
): Promise<NonNullable<StripeSyncResult["autoAssign"]>> {
  const skip = (reason: string) => ({ guildId, result: "skipped" as const, reason });
  if (!owner || owner !== buyer) return skip("not_owner");
  const seatId = firstEmptySeat(owner, subscriptionId);
  if (seatId === null) return skip("no_empty_seat");
  const access = await liveCanManage(client, guildId, owner);
  if (!access.ok) return skip(access.code ?? "no_access");
  // A server that already has One (e.g. through Discord) isn't given a second, paid seat
  // automatically: the buyer picks in Settings, with the warning.
  const outcome = assignStripeSeat({ userId: owner, seatId, guildId, existingSources: await getOtherOneSources(guildId, owner) });
  return outcome.ok ? { guildId, result: "assigned" } : skip(outcome.code);
}
