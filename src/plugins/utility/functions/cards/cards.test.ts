import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "dreamliner-cards-test-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
const { runMigrations } = await import("../../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../../db/client.js");
const cards = await import("./store.js");
const web = await import("../../../../bridge/webCards.js");
const { cardImage, isCardImage } = await import("./images.js");
const { handleCardPageButton, handleCardTradeButton } = await import("../../commands/cards.js");

const client = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;
after(() => {
  client().close();
  rmSync(dir, { recursive: true, force: true });
});

const A = "100000000000000001";
const B = "100000000000000002";
const C = "100000000000000003";
const NOW = new Date("2026-12-21T12:00:00Z");
const DAY = 86_400_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);

let blue: number, red: number, gold: number;
const give = (userId: string, cardId: number) => client().prepare("INSERT INTO trading_card_copies (user_id, card_id, obtained_at) VALUES (?, ?, 1)").run(userId, cardId);
const owns = (userId: string, cardId: number) => cards.countCopies(userId).get(cardId) ?? 0;

beforeEach(() => {
  for (const table of ["trading_cards", "trading_card_copies", "trading_card_claims", "trading_card_trades"]) client().exec(`DELETE FROM ${table}`);
  const add = (name: string, rarity: (typeof cards.RARITIES)[number]) => cards.createCard({ name, rarity, imageKey: "737.png", enabled: true }, "staff").id;
  blue = add("Blue", "common");
  red = add("Red", "common");
  gold = add("Gold", "mythic");
});

describe("the weekly card", () => {
  it("gives one card, then none until seven days have passed", () => {
    const first = cards.claimWeeklyCard(A, NOW);
    assert.ok(first.ok);
    assert.equal(first.owned, 1);
    const early = cards.claimWeeklyCard(A, later(7 * DAY - 1000));
    assert.deepEqual(early, { ok: false, reason: "wait", nextAt: later(7 * DAY) });
    assert.ok(cards.claimWeeklyCard(A, later(7 * DAY)).ok);
    assert.equal([...cards.countCopies(A).values()].reduce((a, b) => a + b, 0), 2);
    assert.ok(cards.claimWeeklyCard(B, NOW).ok, "each person has their own week");
  });

  it("never gives a retired card, and doesn't use up the week when there are none", () => {
    cards.updateCard(blue, { enabled: false });
    cards.updateCard(red, { enabled: false });
    const result = cards.claimWeeklyCard(A, NOW);
    assert.ok(result.ok && result.card.id === gold);
    cards.updateCard(gold, { enabled: false });
    assert.deepEqual(cards.claimWeeklyCard(B, NOW), { ok: false, reason: "no_cards" });
    assert.equal(cards.nextClaimAt(B, NOW), null);
  });

  it("follows the rarity weights, whatever the number of cards in each", () => {
    const list = cards.listCards();
    const draws = 20_000;
    let state = 1;
    const random = () => ((state = (state * 48271) % 2147483647) - 1) / 2147483646;
    let mythic = 0;
    for (let i = 0; i < draws; i++) if (cards.pickCard(list, random)?.rarity === "mythic") mythic++;
    const expected = cards.RARITY_META.mythic.weight / (cards.RARITY_META.mythic.weight + cards.RARITY_META.common.weight);
    assert.ok(Math.abs(mythic / draws - expected) < 0.01, `${mythic / draws} vs ${expected}`);
    assert.ok(cards.pickCard(list, () => 0));
    assert.ok(cards.pickCard(list, () => 0.999999999));
    assert.equal(cards.pickCard([], () => 0.5), null);
  });
});

describe("collections", () => {
  it("list every card with how many you have, rarest first", () => {
    give(A, blue);
    give(A, blue);
    assert.deepEqual(
      cards.listCollection(A).map((card) => [card.name, card.owned]),
      [["Gold", 0], ["Blue", 2], ["Red", 0]],
    );
  });

  it("keep retired cards for the people who have them", () => {
    give(A, blue);
    cards.updateCard(blue, { enabled: false });
    assert.ok(cards.listCollection(A).some((card) => card.id === blue));
    assert.ok(!cards.listCollection(B).some((card) => card.id === blue));
  });
});

describe("trades", () => {
  const offer = (now = NOW) => cards.createTrade({ fromUserId: A, toUserId: B, giveCardId: blue, wantCardId: red }, now);

  it("swap one card for one card", () => {
    give(A, blue);
    give(A, blue);
    give(B, red);
    const made = offer();
    assert.ok(made.ok);
    assert.equal(cards.completeTrade(made.trade), true);
    assert.deepEqual([owns(A, blue), owns(A, red), owns(B, blue), owns(B, red)], [1, 1, 1, 0]);
    assert.equal(cards.completeTrade(made.trade), false, "the same offer can't be accepted twice");
    assert.deepEqual([owns(A, blue), owns(B, blue)], [1, 1]);
  });

  it("need both people to have their card, when offered and when accepted", () => {
    assert.deepEqual(offer(), { ok: false, reason: "not_yours" });
    give(A, blue);
    assert.deepEqual(offer(), { ok: false, reason: "not_theirs" });
    give(B, red);
    assert.deepEqual(cards.createTrade({ fromUserId: A, toUserId: B, giveCardId: blue, wantCardId: blue }), { ok: false, reason: "same_card" });
    const first = offer();
    const second = offer();
    assert.ok(first.ok && second.ok);
    assert.equal(cards.completeTrade(first.trade), true);
    assert.equal(cards.completeTrade(second.trade), false, "both cards have already gone");
    assert.deepEqual([owns(A, red), owns(B, blue)], [1, 1]);
    assert.equal(cards.getOpenTrade(second.trade.id, NOW), null, "a failed offer is closed");
  });

  it("expire after a day, and at most five can wait at once", () => {
    give(A, blue);
    give(B, red);
    const first = offer();
    assert.ok(first.ok);
    assert.ok(cards.getOpenTrade(first.trade.id, later(DAY - 1000)));
    assert.equal(cards.getOpenTrade(first.trade.id, later(DAY)), null);
    for (let i = 1; i < cards.MAX_OPEN_TRADES; i++) assert.ok(offer().ok);
    assert.deepEqual(offer(), { ok: false, reason: "too_many" });
    assert.ok(offer(later(2 * DAY)).ok, "expired offers don't count");
    assert.equal(client().prepare("SELECT COUNT(*) AS n FROM trading_card_trades").pluck().get(), 1);
  });
});

describe("the buttons on an offer", () => {
  function press(userId: string, action: string, tradeId: number, admin = true) {
    const said: string[] = [];
    const record = (kind: string) => async (payload: unknown) => void said.push(`${kind}: ${JSON.stringify(payload)}`);
    const interaction = {
      customId: `cardtrade:${action}:${tradeId}`,
      user: { id: userId },
      guildId: "1",
      member: { id: userId, guild: { id: "1", ownerId: admin ? userId : "9" }, roles: { cache: new Map() }, permissions: { has: () => admin } },
      client: { user: null, application: null, guilds: { cache: new Map() } },
      inCachedGuild: () => true,
      reply: record("private"),
      update: record("update"),
    };
    return handleCardTradeButton(interaction as never).then((handled) => ({ handled, said: said.join("\n") }));
  }
  const open = () => {
    give(A, blue);
    give(B, red);
    const made = cards.createTrade({ fromUserId: A, toUserId: B, giveCardId: blue, wantCardId: red });
    assert.ok(made.ok);
    return made.trade.id;
  };

  it("only the person asked can accept", async () => {
    const id = open();
    assert.match((await press(A, "accept", id)).said, /^private: .*isn't for you/);
    assert.match((await press(C, "accept", id)).said, /^private: .*isn't for you/);
    assert.match((await press(C, "decline", id)).said, /^private: .*isn't for you/);
    assert.equal(owns(A, blue), 1);
    assert.match((await press(B, "accept", id)).said, /^update: .*traded \*\*Blue\*\*/);
    assert.deepEqual([owns(A, red), owns(B, blue)], [1, 1]);
    assert.match((await press(B, "accept", id)).said, /expired/);
    assert.deepEqual([owns(A, red), owns(B, blue)], [1, 1]);
  });

  it("the person asked can decline and whoever offered can cancel", async () => {
    const first = open();
    assert.match((await press(B, "decline", first)).said, /declined/);
    assert.equal(cards.getOpenTrade(first), null);
    const second = open();
    assert.match((await press(A, "decline", second)).said, /cancelled/);
    assert.equal(cards.getOpenTrade(second), null);
    assert.equal(owns(B, red), 2, "nothing moved");
  });

  it("leaves buttons it doesn't know alone", async () => {
    assert.equal((await press(B, "nonsense", 1)).handled, false);
  });
});

describe("the website's side", () => {
  it("shows a collection and claims once", () => {
    const before = web.userCards(A);
    assert.equal(before.nextClaimAt, null);
    assert.equal(before.cards.length, 3);
    assert.equal(web.claimUserCard(A).status, 200);
    assert.equal(web.claimUserCard(A).status, 409);
    assert.ok(web.userCards(A).nextClaimAt);
  });

  it("checks cards that staff add or change", () => {
    const good = { name: "  New   card ", rarity: "rare", imageKey: "737.png" };
    const made = web.createAdminCard(good, "staff");
    assert.equal((made.body.card as { name: string }).name, "New card");
    assert.equal(web.createAdminCard(good, "staff").status, 400, "the name is taken");
    for (const bad of [{ name: "" }, { rarity: "prototype" }, { imageKey: "../../.env" }, { imageKey: "missing.png" }, { name: undefined }]) {
      assert.equal(web.createAdminCard({ ...good, name: "Another", ...bad }, "staff").status, 400, JSON.stringify(bad));
    }
    assert.equal(web.updateAdminCard(blue, { enabled: false }).status, 200);
    assert.equal(cards.getCard(blue)?.enabled, false);
    assert.equal(cards.getCard(blue)?.name, "Blue", "only what was sent changes");
    assert.equal(web.updateAdminCard(blue, { name: "blue" }).status, 200, "a card can keep its own name");
    assert.equal(web.updateAdminCard(999_999, {}).status, 404);
  });

  it("serves small pictures and only from the cards folder", async () => {
    const picture = await cardImage("737.png");
    assert.ok(picture && picture.length < 400_000, `${picture?.length} bytes`);
    assert.equal(await cardImage("../../package.json"), null);
    assert.equal(isCardImage("..\\..\\x.png"), false);
    assert.equal((await web.uploadAdminCardImage(Buffer.from("not a picture").toString("base64"))).status, 400);
  });
});

describe("personal data", () => {
  it("is exported and erased completely", () => {
    give(B, red);
    assert.ok(cards.claimWeeklyCard(A, NOW).ok);
    client().exec("DELETE FROM trading_card_copies WHERE user_id = '" + A + "'");
    give(A, blue);
    assert.ok(cards.createTrade({ fromUserId: B, toUserId: A, giveCardId: red, wantCardId: blue }).ok);
    const data = cards.exportUserCards(A);
    assert.deepEqual([data.cards.length, data.openTrades.length, data.lastClaim?.getTime()], [1, 1, NOW.getTime()]);
    assert.equal(cards.deleteUserCards(A), 3);
    assert.deepEqual(cards.exportUserCards(A), { cards: [], lastClaim: null, openTrades: [] });
    assert.equal(owns(B, red), 1);
  });
});

describe("migration 0193", () => {
  it("keeps every card and copy, and removes the economy", () => {
    const folder = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "drizzle", "migrations");
    const db = new Database(":memory:");
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".sql")).sort()) {
      if (file.startsWith("0193")) {
        const card = db.prepare("INSERT INTO plane_card_types (id, key, name, rarity, image_key, enabled, retired_at, created_by, created_at, updated_at) VALUES (?, ?, ?, 'rare', 'a.png', ?, ?, 's', 1, 1)");
        card.run(905, "a", "A", 1, null);
        card.run(909, "b", "B", 1, 100);
        const copy = db.prepare("INSERT INTO plane_card_copies (card_type_id, serial, owner_id, obtained_via, minted_at, acquired_at) VALUES (?, ?, ?, 'pack', 50, 50)");
        copy.run(905, 1, "u1");
        copy.run(905, 2, "u1");
        copy.run(909, 1, "u2");
        db.exec("INSERT INTO economy_global_accounts (user_id, balance, created_at, updated_at) VALUES ('u1', 10, 0, 0)");
        db.exec("INSERT INTO guild_permission_roles (id, guild_id, name, built_in, created_at, updated_at) VALUES (1, 'g', 'Member', 'member', 0, 0), (2, 'g', 'Admin', 'admin', 0, 0)");
        db.exec("INSERT INTO guild_permission_role_grants (role_id, grant_key) VALUES (1, 'economy.can_daily'), (1, 'stats.can_user')");
      }
      db.exec(readFileSync(join(folder, file), "utf8"));
    }
    assert.deepEqual(db.prepare("SELECT id, name, enabled FROM trading_cards WHERE id > 900 ORDER BY id").raw().all(), [[905, "A", 1], [909, "B", 0]]);
    assert.deepEqual(db.prepare("SELECT user_id, card_id, obtained_at FROM trading_card_copies ORDER BY id").raw().all(), [["u1", 905, 50], ["u1", 905, 50], ["u2", 909, 50]]);
    assert.deepEqual(db.prepare("SELECT role_id, grant_key FROM guild_permission_role_grants WHERE role_id = 1 ORDER BY grant_key").raw().all(), [[1, "stats.can_user"], [1, "utility.can_cards"]]);
    const left = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'economy%' OR name LIKE 'plane_%' OR name = 'starboard_bonus_paid'").pluck().all();
    assert.deepEqual(left, []);
    db.exec("INSERT INTO user_profiles (user_id, updated_at) VALUES ('u1', 1)");
    db.close();
  });
});

describe("paging through a collection", () => {
  function press(userId: string, customId: string) {
    const said: string[] = [];
    const record = (kind: string) => async (payload: unknown) => void said.push(`${kind}: ${JSON.stringify(payload)}`);
    const interaction = {
      customId,
      user: { id: userId },
      client: { users: { fetch: async () => ({ displayName: "Ana" }) } },
      reply: record("private"),
      update: record("update"),
    };
    return handleCardPageButton(interaction as never).then((handled) => ({ handled, said: said.join("\n") }));
  }

  it("shows one card a page, rarest first, and wraps round both ways", async () => {
    give(A, blue);
    give(A, gold);
    give(A, gold);
    const first = await press(A, `cardpage:${A}:${A}:0`);
    assert.ok(first.handled);
    assert.match(first.said, /### Gold ×2/);
    assert.match(first.said, /Card 1 of 2/);
    assert.match(first.said, /cardpage:[0-9:]+:1"/, "Next goes to the second card");
    assert.match((await press(A, `cardpage:${A}:${A}:2`)).said, /### Gold/);
    assert.match((await press(A, `cardpage:${A}:${A}:-1`)).said, /### Blue.*Card 2 of 2/);
  });

  it("only the person who ran the command can page", async () => {
    give(A, blue);
    const result = await press(B, `cardpage:${A}:${A}:1`);
    assert.match(result.said, /^private: .*\/cards collection/);
    assert.doesNotMatch(result.said, /update/);
  });
});
