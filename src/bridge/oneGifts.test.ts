import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

// Isolated scratch DB, set before any getDb() call (see core/store/credits.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-gifts-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../scripts/migrate.js");
runMigrations();

const gifts = await import("./oneGifts.js");
const { getDreamlinerOneAdminStatus, getDreamlinerOneRow, upsertDreamlinerOne } = await import("./dreamlinerOne.js");
const { getDb } = await import("../db/client.js");
const { oneGiftLinks, oneGiftRedemptions } = await import("../db/schema.js");
const { eq } = await import("drizzle-orm");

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
const ADMIN = "272397639855898624";
let nextId = 100000000000000000n;
const snowflake = () => String(nextId++);

function create(body: Record<string, unknown>, now = new Date()) {
  const result = gifts.createGiftLink(ADMIN, body, now);
  assert.ok(result.ok, "gift should be created");
  return result as Extract<typeof result, { ok: true }>;
}

function linkRow(id: string) {
  return getDb().select().from(oneGiftLinks).where(eq(oneGiftLinks.id, id)).get()!;
}

describe("creating gift links", () => {
  it("returns a long URL-safe code once and stores only its hash", () => {
    const { gift, code } = create({ days: 30, maxUses: 2, note: "For the beta testers" });
    assert.match(code, /^[A-Za-z0-9_-]{20,}$/);
    const row = linkRow(gift.id);
    assert.equal(row.codeHash, gifts.hashGiftCode(code));
    assert.notEqual(row.codeHash, code);
    assert.ok(!JSON.stringify(row).includes(code));
    assert.deepEqual(
      { days: gift.days, maxUses: gift.maxUses, uses: gift.uses, note: gift.note, createdBy: gift.createdBy },
      { days: 30, maxUses: 2, uses: 0, note: "For the beta testers", createdBy: ADMIN },
    );
    assert.deepEqual(gift.redemptions, []);
  });

  it("defaults to one use and accepts forever", () => {
    const { gift } = create({ days: null });
    assert.equal(gift.days, null);
    assert.equal(gift.maxUses, 1);
  });

  it("rejects bad input", () => {
    const now = new Date();
    for (const body of [
      { days: 0 },
      { days: 3651 },
      { days: 1.5 },
      { days: "30" },
      {},
      { days: 1, maxUses: 0 },
      { days: 1, maxUses: 1001 },
      { days: 1, expiresAt: "not a date" },
      { days: 1, expiresAt: new Date(now.getTime() - 1000).toISOString() },
    ]) {
      const result = gifts.createGiftLink(ADMIN, body, now);
      assert.equal(result.ok, false, JSON.stringify(body));
    }
  });

  it("lists newest first, with redemptions", () => {
    const older = create({ days: 1 }, new Date(Date.UTC(2020, 0, 1)));
    const newer = create({ days: 1 }, new Date(Date.UTC(2030, 0, 1)));
    const list = gifts.listGiftLinks();
    const ids = list.map((g) => g.id);
    assert.ok(ids.indexOf(newer.gift.id) < ids.indexOf(older.gift.id));
    assert.equal(ids[0], newer.gift.id);
  });
});

describe("lookup and redeem", () => {
  it("looks up states and redeems", () => {
    const { gift, code } = create({ days: 7 });
    const user = snowflake();
    const guild = snowflake();
    assert.deepEqual(gifts.lookupGift(code, user), { state: "ok", days: 7, expiresAt: null });
    assert.equal(gifts.lookupGift("x".repeat(24), user).state, "not_found");
    assert.equal(gifts.lookupGift(null, user).state, "not_found");
    // The lookup never reveals the creator or note.
    const lookup = gifts.lookupGift(code, user) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lookup).sort(), ["days", "expiresAt", "state"]);

    const now = new Date();
    const result = gifts.redeemGiftInDb({ code, userId: user, guildId: guild, now });
    assert.ok(result.ok);
    assert.equal(result.guildId, guild);
    assert.equal(result.expiresAt, new Date(now.getTime() + 7 * DAY).toISOString());
    assert.equal(linkRow(gift.id).uses, 1);
    assert.equal(gifts.lookupGift(code, user).state, "already_redeemed");
    assert.equal(gifts.lookupGift(code, snowflake()).state, "used_up");
    assert.equal(gifts.lookupGift(code, null).state, "used_up");
  });

  it("shows a redeemed gift as a Gift source", async () => {
    const { code } = create({ days: 3 });
    const guild = snowflake();
    assert.ok(gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: guild }).ok);
    const status = await getDreamlinerOneAdminStatus(guild);
    assert.equal(status.active, true);
    assert.equal(status.note, "Gift");
    assert.deepEqual(status.sources.map((s) => s.kind), ["gift"]);
  });

  it("refuses a second redeem by the same user, without using another use", () => {
    const { gift, code } = create({ days: 7, maxUses: 5 });
    const user = snowflake();
    assert.ok(gifts.redeemGiftInDb({ code, userId: user, guildId: snowflake() }).ok);
    const again = gifts.redeemGiftInDb({ code, userId: user, guildId: snowflake() });
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.code, "already_redeemed");
    assert.equal(linkRow(gift.id).uses, 1);
    const rows = getDb().select().from(oneGiftRedemptions).where(eq(oneGiftRedemptions.linkId, gift.id)).all();
    assert.equal(rows.length, 1);
  });

  it("gives the last use to exactly one of two users racing for it", async () => {
    const { gift, code } = create({ days: 7, maxUses: 2 });
    assert.ok(gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: snowflake() }).ok);
    const [a, b] = [snowflake(), snowflake()];
    const [guildA, guildB] = [snowflake(), snowflake()];
    // Both passed the claim window's check while one use was left.
    assert.equal(gifts.lookupGift(code, a).state, "ok");
    assert.equal(gifts.lookupGift(code, b).state, "ok");
    const results = await Promise.all([
      Promise.resolve().then(() => gifts.redeemGiftInDb({ code, userId: a, guildId: guildA })),
      Promise.resolve().then(() => gifts.redeemGiftInDb({ code, userId: b, guildId: guildB })),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const loser = results.find((r) => !r.ok);
    assert.equal(loser && !loser.ok && loser.code, "used_up");
    const row = linkRow(gift.id);
    assert.equal(row.uses, 2);
    assert.equal(getDb().select().from(oneGiftRedemptions).where(eq(oneGiftRedemptions.linkId, gift.id)).all().length, 2);
    // Only the winner's server got One.
    const granted = [await getDreamlinerOneRow(guildA), await getDreamlinerOneRow(guildB)].filter(Boolean);
    assert.equal(granted.length, 1);
  });

  it("never lets uses pass max_uses even if a stale row says a use is free", () => {
    const { gift, code } = create({ days: 7, maxUses: 1 });
    // Another process took the last use after this one read the link.
    getDb().update(oneGiftLinks).set({ uses: 1 }).where(eq(oneGiftLinks.id, gift.id)).run();
    const result = gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: snowflake() });
    assert.equal(!result.ok && result.code, "used_up");
    assert.equal(linkRow(gift.id).uses, 1);
  });

  it("refuses expired links", () => {
    const created = new Date(Date.UTC(2026, 0, 1));
    const { gift, code } = create({ days: 7, expiresAt: new Date(created.getTime() + DAY).toISOString() }, created);
    const user = snowflake();
    assert.equal(gifts.lookupGift(code, user, new Date(created.getTime() + DAY / 2)).state, "ok");
    const later = new Date(created.getTime() + 2 * DAY);
    const lookup = gifts.lookupGift(code, user, later);
    assert.equal(lookup.state, "expired");
    assert.equal(lookup.expiresAt, new Date(created.getTime() + DAY).toISOString());
    const result = gifts.redeemGiftInDb({ code, userId: user, guildId: snowflake(), now: later });
    assert.equal(!result.ok && result.code, "expired");
    assert.equal(linkRow(gift.id).uses, 0);
  });

  it("refuses revoked links, and revoking is idempotent", () => {
    const { gift, code } = create({ days: 7 });
    const first = gifts.revokeGiftLink(gift.id, new Date(Date.UTC(2026, 5, 1)));
    assert.ok(first?.revokedAt);
    const second = gifts.revokeGiftLink(gift.id, new Date(Date.UTC(2026, 6, 1)));
    assert.equal(second?.revokedAt, first.revokedAt);
    assert.equal(gifts.revokeGiftLink("00000000-0000-0000-0000-000000000000"), null);
    const user = snowflake();
    assert.equal(gifts.lookupGift(code, user).state, "revoked");
    const result = gifts.redeemGiftInDb({ code, userId: user, guildId: snowflake() });
    assert.equal(!result.ok && result.code, "revoked");
    assert.equal(linkRow(gift.id).uses, 0);
  });

  it("doesn't use up a gift on a server that has One forever", async () => {
    const guild = snowflake();
    await upsertDreamlinerOne({ guildId: guild, actorId: ADMIN, expiresAt: null, note: "Partner" });
    const { gift, code } = create({ days: 30 });
    const user = snowflake();
    const result = gifts.redeemGiftInDb({ code, userId: user, guildId: guild });
    assert.equal(!result.ok && result.code, "forever");
    assert.equal(linkRow(gift.id).uses, 0);
    assert.equal(getDb().select().from(oneGiftRedemptions).where(eq(oneGiftRedemptions.linkId, gift.id)).all().length, 0);
    const row = await getDreamlinerOneRow(guild);
    assert.equal(row?.expiresAt, null);
    assert.equal(row?.note, "Partner");
    // Still usable on another server.
    assert.equal(gifts.lookupGift(code, user).state, "ok");
    assert.ok(gifts.redeemGiftInDb({ code, userId: user, guildId: snowflake() }).ok);
  });

  it("stacks days on top of existing One and keeps its note", async () => {
    const guild = snowflake();
    const now = new Date();
    const existingEnd = new Date(now.getTime() + 10 * DAY);
    await upsertDreamlinerOne({ guildId: guild, actorId: ADMIN, expiresAt: existingEnd, note: "Store credits" });
    const { code } = create({ days: 5 });
    const result = gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: guild, now });
    assert.ok(result.ok);
    // The grant row stores whole seconds.
    const expected = Math.floor(existingEnd.getTime() / 1000) * 1000 + 5 * DAY;
    assert.equal(result.expiresAt, new Date(expected).toISOString());
    const row = await getDreamlinerOneRow(guild);
    assert.equal(row?.expiresAt?.getTime(), expected);
    assert.equal(row?.note, "Store credits");
  });

  it("starts fresh from now on an expired grant", async () => {
    const guild = snowflake();
    const now = new Date();
    await upsertDreamlinerOne({ guildId: guild, actorId: ADMIN, expiresAt: new Date(now.getTime() - DAY) });
    const { code } = create({ days: 2 });
    const result = gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: guild, now });
    assert.ok(result.ok);
    assert.equal(result.expiresAt, new Date(now.getTime() + 2 * DAY).toISOString());
    assert.equal((await getDreamlinerOneRow(guild))?.note, "Gift");
  });

  it("a forever gift makes timed One forever", async () => {
    const guild = snowflake();
    await upsertDreamlinerOne({ guildId: guild, actorId: ADMIN, expiresAt: new Date(Date.now() + 3 * DAY), note: "Store credits" });
    const { code } = create({ days: null });
    const result = gifts.redeemGiftInDb({ code, userId: snowflake(), guildId: guild });
    assert.ok(result.ok);
    assert.equal(result.expiresAt, null);
    const status = await getDreamlinerOneAdminStatus(guild);
    assert.equal(status.forever, true);
    assert.deepEqual(status.sources.map((s) => s.kind), ["gift"]);
  });
});

describe("user data", () => {
  it("exports redemptions and anonymises them on erase", () => {
    const { gift, code } = create({ days: 1 });
    const user = snowflake();
    const guild = snowflake();
    assert.ok(gifts.redeemGiftInDb({ code, userId: user, guildId: guild }).ok);
    const exported = gifts.exportUserGiftRedemptions(user);
    assert.equal(exported.length, 1);
    assert.equal(exported[0]!.guildId, guild);
    assert.equal(gifts.countUserGiftRedemptions(user), 1);

    assert.equal(gifts.anonymiseUserGiftRedemptions(user), 1);
    assert.equal(gifts.countUserGiftRedemptions(user), 0);
    const listed = gifts.listGiftLinks().find((g) => g.id === gift.id)!;
    assert.equal(listed.uses, 1);
    assert.deepEqual(listed.redemptions.map((r) => [r.userId, r.guildId]), [[null, guild]]);
  });
});
