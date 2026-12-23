import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client } from "discord.js";

// Isolated scratch DB, set before any getDb() call (see permissionRoles.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-stripe-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
process.env.STRIPE_PAST_DUE_GRACE_DAYS = "3";

const { runMigrations } = await import("../../scripts/migrate.js");
runMigrations();

const one = await import("./stripeOne.js");
const { getDb } = await import("../../db/client.js");
const schema = await import("../../db/schema.js");
const { isDreamlinerOneActive, getDreamlinerOneAdminStatus, getOtherOneSources, upsertDreamlinerOne, listActiveOneGuildsSince } =
  await import("../../bridge/dreamlinerOne.js");
const billing = await import("../../bridge/webOneBilling.js");
const { bucketFor, bridgeRateLimit } = await import("../../bridge/rateLimit.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* leftover temp dir is harmless */
  }
});

const DAY = 86_400_000;
// Today, not a fixed date: some checks compare against the real clock and would fail once it passed.
const NOW = Math.floor(Date.now() / DAY) * DAY;
const ALICE = "111111111111111111";
const BOB = "222222222222222222";
const G1 = "900000000000000001";
const G2 = "900000000000000002";
const G3 = "900000000000000003";
const G4 = "900000000000000004";

let counter = 0;
function snap(overrides: Partial<import("./stripeOne.js").StripeSubscriptionSnapshot> = {}) {
  counter += 1;
  return {
    subscriptionId: "sub_test1",
    customerId: "cus_alice",
    metadataUserId: ALICE,
    status: "active",
    priceId: "price_month",
    interval: "month" as const,
    quantity: 2,
    currentPeriodEnd: NOW + 20 * DAY,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    fetchedAt: NOW + counter,
    ...overrides,
  };
}

const at = (ms: number | null) => (ms === null ? null : new Date(ms));

describe("subscriptionOneUntil (state transitions)", () => {
  const grace = 3 * DAY;
  it("active: until the period end plus the renewal leeway", () => {
    const until = one.subscriptionOneUntil({ status: "active", currentPeriodEnd: at(NOW + DAY), pastDueSince: null }, NOW, grace);
    assert.equal(until, NOW + DAY + one.STRIPE_ONE_LIMITS.renewalLeewayMs);
    assert.equal(one.subscriptionOneUntil({ status: "active", currentPeriodEnd: at(NOW - 3 * DAY), pastDueSince: null }, NOW, grace), null);
  });
  it("cancel at period end: still active, and One until the paid period ends once canceled", () => {
    assert.ok(one.subscriptionOneUntil({ status: "active", currentPeriodEnd: at(NOW + 5 * DAY), pastDueSince: null }, NOW, grace));
    assert.equal(
      one.subscriptionOneUntil({ status: "canceled", currentPeriodEnd: at(NOW + 5 * DAY), pastDueSince: null }, NOW, grace),
      NOW + 5 * DAY,
    );
    assert.equal(one.subscriptionOneUntil({ status: "canceled", currentPeriodEnd: at(NOW - 1), pastDueSince: null }, NOW, grace), null);
    assert.equal(one.subscriptionRenews({ status: "active", cancelAtPeriodEnd: true }), false);
    assert.equal(one.subscriptionRenews({ status: "active", cancelAtPeriodEnd: false }), true);
  });
  it("past_due: a grace period from the first failure, then it lapses", () => {
    const since = at(NOW - DAY);
    assert.equal(one.subscriptionOneUntil({ status: "past_due", currentPeriodEnd: at(NOW - DAY), pastDueSince: since }, NOW, grace), NOW + 2 * DAY);
    assert.equal(one.subscriptionOneUntil({ status: "past_due", currentPeriodEnd: null, pastDueSince: at(NOW - 4 * DAY) }, NOW, grace), null);
    assert.equal(one.subscriptionOneUntil({ status: "unpaid", currentPeriodEnd: null, pastDueSince: at(NOW - 4 * DAY) }, NOW, grace), null);
  });
  it("incomplete and paused give nothing", () => {
    for (const status of ["incomplete", "incomplete_expired", "paused"]) {
      assert.equal(one.subscriptionOneUntil({ status, currentPeriodEnd: at(NOW + DAY), pastDueSince: null }, NOW, grace), null);
    }
  });
});

describe("parseSubscriptionSnapshot", () => {
  it("accepts a well-formed snapshot and rejects bad ids", () => {
    assert.ok(one.parseSubscriptionSnapshot(snap()));
    assert.equal(one.parseSubscriptionSnapshot({ ...snap(), subscriptionId: "nope" }), null);
    assert.equal(one.parseSubscriptionSnapshot({ ...snap(), customerId: "cus_x", quantity: -1 }), null);
    assert.equal(one.parseSubscriptionSnapshot({ ...snap(), metadataUserId: "../x" })?.metadataUserId, null);
  });
});

describe("applySubscriptionSnapshot", () => {
  it("creates the subscription, links the customer from metadata and makes one seat per quantity", () => {
    const result = one.applySubscriptionSnapshot(snap(), { eventId: "evt_1", eventType: "customer.subscription.created", now: NOW });
    assert.equal(result.userId, ALICE);
    assert.equal(one.getStripeCustomerId(ALICE), "cus_alice");
    const view = one.getStripeBillingView(ALICE, NOW);
    assert.equal(view.subscriptions.length, 1);
    assert.equal(view.subscriptions[0]!.seats.length, 2);
    assert.equal(view.subscriptions[0]!.providesOne, true);
  });

  it("skips a redelivered event", () => {
    const again = one.applySubscriptionSnapshot(snap({ quantity: 5 }), { eventId: "evt_1", now: NOW });
    assert.equal(again.duplicate, true);
    assert.equal(one.getStripeBillingView(ALICE, NOW).subscriptions[0]!.quantity, 2);
  });

  it("ignores a snapshot read before the stored one", () => {
    const result = one.applySubscriptionSnapshot(snap({ quantity: 7, fetchedAt: NOW - DAY }), { now: NOW });
    assert.equal(result.stale, true);
    assert.equal(one.getStripeBillingView(ALICE, NOW).subscriptions[0]!.quantity, 2);
  });

  it("never lets metadata take over a customer that belongs to someone", () => {
    const result = one.applySubscriptionSnapshot(snap({ metadataUserId: BOB }), { now: NOW });
    assert.equal(result.userId, ALICE);
    assert.equal(one.getStripeCustomerId(BOB), null);
  });

  it("keeps the past_due start stable across updates", () => {
    one.applySubscriptionSnapshot(snap({ subscriptionId: "sub_due", customerId: "cus_alice", status: "past_due" }), { now: NOW });
    one.applySubscriptionSnapshot(snap({ subscriptionId: "sub_due", customerId: "cus_alice", status: "past_due" }), { now: NOW + DAY });
    const sub = one.getStripeBillingView(ALICE, NOW + DAY).subscriptions.find((s) => s.id === "sub_due")!;
    assert.equal(sub.graceEndsAt, new Date(NOW + 3 * DAY).toISOString());
    assert.equal(one.getStripeBillingView(ALICE, NOW + 4 * DAY).subscriptions.find((s) => s.id === "sub_due")?.providesOne ?? false, false);
    // Paid again: the grace clock resets.
    one.applySubscriptionSnapshot(snap({ subscriptionId: "sub_due", status: "active" }), { now: NOW + DAY });
    const row = getDb().select().from(schema.stripeSubscriptions).all().find((r) => r.subscriptionId === "sub_due")!;
    assert.equal(row.pastDueSince, null);
    one.applySubscriptionSnapshot(snap({ subscriptionId: "sub_due", status: "incomplete_expired", quantity: 0 }), { now: NOW + DAY });
  });
});

describe("seats", () => {
  const seatIds = () => one.getStripeBillingView(ALICE, NOW).subscriptions.find((s) => s.id === "sub_test1")!.seats.map((s) => s.id);

  it("assigns a seat, and refuses someone else's seat as if it didn't exist", () => {
    const [a] = seatIds();
    const result = one.assignStripeSeat({ userId: ALICE, seatId: a!, guildId: G1, existingSources: [], now: NOW });
    assert.ok(result.ok);
    const bob = one.assignStripeSeat({ userId: BOB, seatId: a!, guildId: G2, existingSources: [], now: NOW });
    assert.deepEqual(bob.ok ? null : [bob.status, bob.code], [404, "not_found"]);
    assert.equal(one.unassignStripeSeat(BOB, a!).ok, false);
  });

  it("allows one of the user's seats per server", () => {
    const [, b] = seatIds();
    const result = one.assignStripeSeat({ userId: ALICE, seatId: b!, guildId: G1, existingSources: [], now: NOW });
    assert.equal(result.ok ? null : result.code, "already_assigned");
  });

  it("warns before paying twice, and goes ahead when confirmed", () => {
    const [, b] = seatIds();
    const warned = one.assignStripeSeat({ userId: ALICE, seatId: b!, guildId: G2, existingSources: ["discord"], now: NOW });
    assert.equal(warned.ok ? null : warned.code, "already_one");
    assert.deepEqual(warned.ok ? null : warned.sources, ["discord"]);
    const confirmed = one.assignStripeSeat({ userId: ALICE, seatId: b!, guildId: G2, existingSources: ["discord"], confirm: true, now: NOW });
    assert.ok(confirmed.ok);
  });

  it("moves a seat once a day, but back to its last server freely", () => {
    const [a] = seatIds();
    const moved = one.assignStripeSeat({ userId: ALICE, seatId: a!, guildId: G3, existingSources: [], now: NOW + 1000 });
    assert.ok(moved.ok);
    const again = one.assignStripeSeat({ userId: ALICE, seatId: a!, guildId: G4, existingSources: [], now: NOW + 2000 });
    assert.equal(again.ok ? null : again.code, "cooldown");
    assert.ok(!again.ok && again.retryAt);
    // Unassigning and re-adding to the same server isn't a move.
    assert.ok(one.unassignStripeSeat(ALICE, a!, NOW + 3000).ok);
    assert.ok(one.assignStripeSeat({ userId: ALICE, seatId: a!, guildId: G3, existingSources: [], now: NOW + 4000 }).ok);
    // A day later it can move again.
    assert.ok(one.assignStripeSeat({ userId: ALICE, seatId: a!, guildId: G4, existingSources: [], now: NOW + 1000 + DAY }).ok);
  });

  it("lowering the quantity keeps the oldest assignment", () => {
    // Seats now: a -> G4 (assigned NOW+1000+DAY), b -> G2 (assigned NOW). Older = G2.
    const result = one.applySubscriptionSnapshot(snap({ quantity: 1 }), { now: NOW + 2 * DAY });
    assert.deepEqual(result.removedGuildIds, [G4]);
    const seats = one.getStripeBillingView(ALICE, NOW + 2 * DAY).subscriptions.find((s) => s.id === "sub_test1")!.seats;
    assert.deepEqual(seats.map((s) => s.guildId), [G2]);
  });

  it("removes empty seats before assigned ones", () => {
    one.applySubscriptionSnapshot(snap({ quantity: 3 }), { now: NOW + 2 * DAY });
    const result = one.applySubscriptionSnapshot(snap({ quantity: 1 }), { now: NOW + 2 * DAY });
    assert.deepEqual(result.removedGuildIds, []);
    assert.equal(one.pickSeatsToRemove([{ id: 1, guildId: "x", assignedAt: new Date(1) }, { id: 2, guildId: null, assignedAt: null }], 1)[0]!.id, 2);
  });

  it("can't assign seats of a subscription that has ended", () => {
    one.applySubscriptionSnapshot(snap({ subscriptionId: "sub_old", quantity: 1, status: "canceled", currentPeriodEnd: NOW - DAY }), { now: NOW });
    const seat = getDb().select().from(schema.stripeOneSeats).all().find((s) => s.subscriptionId === "sub_old")!;
    const result = one.assignStripeSeat({ userId: ALICE, seatId: seat.id, guildId: G3, existingSources: [], now: NOW });
    assert.equal(result.ok ? null : result.code, "inactive");
  });
});

describe("combining One sources", () => {
  it("a web seat makes the server active, with its source and renewal date", async () => {
    assert.equal(await isDreamlinerOneActive(G2), true);
    const status = await getDreamlinerOneAdminStatus(G2);
    assert.equal(status.active, true);
    assert.deepEqual(status.sources.map((s) => s.kind), ["web"]);
    assert.ok(status.renewsAt);
    assert.ok((await listActiveOneGuildsSince()).has(G2));
  });

  it("lists credits and web together, and reports other people's sources for the warning", async () => {
    await upsertDreamlinerOne({ guildId: G2, actorId: BOB, expiresAt: new Date(Date.now() + 5 * DAY), note: "Store credits" });
    const status = await getDreamlinerOneAdminStatus(G2);
    assert.deepEqual(status.sources.map((s) => s.kind).sort(), ["credits", "web"]);
    // Alice's own seat isn't "another" source for her; for Bob it is.
    assert.deepEqual(await getOtherOneSources(G2, ALICE), ["credits"]);
    assert.deepEqual((await getOtherOneSources(G2, BOB)).sort(), ["credits", "web"]);
  });

  it("a canceled subscription keeps One until the period end, then stops", async () => {
    one.applySubscriptionSnapshot(snap({ status: "canceled", cancelAtPeriodEnd: false, quantity: 1, currentPeriodEnd: Date.now() + DAY, fetchedAt: Date.now() + 10 * DAY }));
    assert.ok(one.getActiveStripeSeatForGuild(G2));
    assert.equal(one.getActiveStripeSeatForGuild(G2, Date.now() + 2 * DAY), null);
  });
});

describe("bridge routes", () => {
  function fakeClient(managers: Record<string, string[]>): Client {
    const guilds = new Map(
      Object.entries(managers).map(([id, users]) => [
        id,
        {
          id,
          name: `Guild ${id.slice(-1)}`,
          icon: null,
          ownerId: "0",
          members: {
            fetch: async ({ user }: { user: string }) => {
              if (!users.includes(user)) throw new Error("Unknown Member");
              return { permissions: { has: () => true } };
            },
          },
        },
      ]),
    );
    return { guilds: { cache: guilds } } as unknown as Client;
  }

  it("auto-assigns the first seat after checkout only for the buyer who manages the server", async () => {
    const client = fakeClient({ [G3]: [BOB], [G4]: [BOB] });
    const base = {
      subscriptionId: "sub_bob",
      customerId: "cus_bob",
      metadataUserId: BOB,
      status: "active",
      priceId: "price_year",
      interval: "year",
      quantity: 1,
      currentPeriodEnd: Date.now() + 300 * DAY,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      fetchedAt: Date.now(),
    };
    // Someone claiming to be the buyer in the checkout metadata, but not the owner: skipped.
    const spoof = await billing.syncStripeSubscription(client, {
      eventId: "evt_bob1",
      eventType: "checkout.session.completed",
      subscription: base,
      checkout: { userId: ALICE, guildId: G3 },
    });
    assert.ok(spoof.ok && spoof.autoAssign?.result === "skipped");
    const real = await billing.syncStripeSubscription(client, {
      eventId: "evt_bob2",
      eventType: "checkout.session.completed",
      subscription: { ...base, fetchedAt: Date.now() + 1 },
      checkout: { userId: BOB, guildId: G3 },
    });
    assert.ok(real.ok && real.autoAssign?.result === "assigned");
    const dup = await billing.syncStripeSubscription(client, { eventId: "evt_bob2", subscription: base, checkout: { userId: BOB, guildId: G3 } });
    assert.ok(dup.ok && dup.duplicate && dup.autoAssign === null);
  });

  it("checks Manage Server live before assigning", async () => {
    const client = fakeClient({ [G3]: [BOB], [G4]: [] });
    const seat = billing.getWebOneBilling(client, BOB).subscriptions[0]!.seats[0]!;
    const denied = await billing.assignWebOneSeat(client, BOB, seat.id, G4, false);
    assert.deepEqual(denied.ok ? null : denied.status, 403);
    const missing = await billing.assignWebOneSeat(client, BOB, seat.id, "900000000000000099", false);
    assert.deepEqual(missing.ok ? null : missing.status, 404);
  });

  it("refuses to link a customer that belongs to someone else", () => {
    assert.equal(billing.linkWebStripeCustomer(ALICE, "cus_bob").ok, true); // Alice already has cus_alice: hers wins.
    assert.equal(one.getStripeCustomerId(ALICE), "cus_alice");
    const carol = "333333333333333333";
    const taken = billing.linkWebStripeCustomer(carol, "cus_bob");
    assert.equal(taken.ok, false);
    assert.deepEqual(billing.linkWebStripeCustomer(carol, "cus_carol"), { ok: true, customerId: "cus_carol" });
  });

  it("rate limits session creation per user", () => {
    assert.equal(bucketFor("POST", `/bridge/users/${ALICE}/billing/one/session`), "billing");
    const url = new URL(`http://x/bridge/users/${ALICE}/billing/one/session`);
    let limited = false;
    for (let i = 0; i < 25; i++) if (bridgeRateLimit("POST", url) !== null) limited = true;
    assert.ok(limited);
  });
});

describe("privacy", () => {
  it("exports billing rows, and keeps a live subscription linked on erase", () => {
    assert.ok(one.exportStripeBilling(BOB).some((r) => r.kind === "seat"));
    assert.deepEqual(one.anonymiseStripeBilling(BOB), { anonymised: 0, keptLive: true });
  });

  it("anonymises the link once nothing is live", () => {
    const carol = "333333333333333333";
    one.applySubscriptionSnapshot({ ...snap({ subscriptionId: "sub_carol", customerId: "cus_carol", metadataUserId: carol, status: "canceled", currentPeriodEnd: Date.now() - DAY }) });
    const result = one.anonymiseStripeBilling(carol);
    assert.equal(result.keptLive, false);
    assert.ok(result.anonymised > 0);
    assert.equal(one.getStripeCustomerId(carol), null);
    assert.deepEqual(one.exportStripeBilling(carol), []);
  });
});
