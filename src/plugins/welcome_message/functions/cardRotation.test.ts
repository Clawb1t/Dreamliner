/** Image cards with several backgrounds: cycling, shuffling, and keeping each message's place. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-card-rotation-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
{
  const db = new Database(join(scratchDir, "test.db"));
  const migration = join(dirname(fileURLToPath(import.meta.url)), "../../../../drizzle/migrations/0190_welcome_card_rotation.sql");
  db.exec(readFileSync(migration, "utf8"));
  db.close();
}

const { cardImages, nextInRotation, takeNextImage } = await import("./cardRotation.js");
const { zWelcomeCardConfig } = await import("../../../config/schemas/welcome.js");
const { createCanvas, loadImage } = await import("@napi-rs/canvas");
const { renderWelcomeCard } = await import("./cardRenderer.js");
const { getDb } = await import("../../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

function run(count: number, mode: "cycle" | "shuffle", times: number): number[] {
  const seen: number[] = [];
  let state: ReturnType<typeof nextInRotation> | null = null;
  for (let i = 0; i < times; i++) {
    state = nextInRotation(count, mode, state);
    seen.push(state.last);
  }
  return seen;
}

test("a card saved before this keeps its one image and rotates nothing", () => {
  const card = zWelcomeCardConfig.parse({ background_type: "url", background_url: "https://a.test/1.png" });
  assert.deepEqual(card.background_extra_urls, []);
  assert.equal(card.background_rotation, "cycle");
  assert.deepEqual(cardImages(card), ["https://a.test/1.png"]);
});

test("blank image rows are left out", () => {
  assert.deepEqual(cardImages({ background_url: " ", background_extra_urls: ["https://a.test/2.png", "", " https://a.test/3.png "] }), [
    "https://a.test/2.png",
    "https://a.test/3.png",
  ]);
});

test("cycle goes in order and wraps, also after images are removed", () => {
  assert.deepEqual(run(3, "cycle", 7), [0, 1, 2, 0, 1, 2, 0]);
  assert.equal(nextInRotation(2, "cycle", { last: 7, remaining: [] }).last, 0);
});

test("shuffle shows every image once per round and never the same one twice in a row", () => {
  for (const count of [2, 3, 10]) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const seen = run(count, "shuffle", count * 6);
      for (let i = 0; i < seen.length; i += count) {
        assert.equal(new Set(seen.slice(i, i + count)).size, count);
      }
      for (let i = 1; i < seen.length; i++) assert.notEqual(seen[i], seen[i - 1]);
    }
  }
});

test("shuffle copes with images being removed or added mid-round", () => {
  assert.ok(nextInRotation(2, "shuffle", { last: 5, remaining: [6, 9] }).last < 2);
  assert.equal(nextInRotation(4, "shuffle", { last: 0, remaining: [3] }).last, 3);
});

test("each message and server keeps its own saved place", () => {
  assert.deepEqual([0, 0, 0, 0].map(() => takeNextImage("1", "join", 3, "cycle")), [0, 1, 2, 0]);
  assert.equal(takeNextImage("1", "leave", 3, "cycle"), 0);
  assert.equal(takeNextImage("2", "join", 3, "cycle"), 0);
  assert.equal(takeNextImage("1", "join", 3, "cycle"), 1);
});

test("sent cards change image, a preview stays on the first, and a broken image is skipped", async () => {
  const solid = (colour: string) => {
    const canvas = createCanvas(20, 7);
    const g = canvas.getContext("2d");
    g.fillStyle = colour;
    g.fillRect(0, 0, 20, 7);
    return canvas.toDataURL("image/png");
  };
  const card = {
    ...zWelcomeCardConfig.parse({ enabled: true, background_type: "url", show_avatar: false, show_accent_bar: false, greeting_text: "", subtitle_text: "" }),
    background_url: solid("#ff0000"),
    background_extra_urls: [solid("#00ff00"), "data:image/png;base64,AAAA"],
  };
  const main = async (cardSlot?: string) => {
    const image = await loadImage(await renderWelcomeCard(card, { guildId: "3", cardSlot }));
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    const [r, g] = canvas.getContext("2d").getImageData(500, 40, 1, 1).data;
    return r! > g! ? "red" : g! > r! ? "green" : "none";
  };
  assert.deepEqual([await main("join"), await main("join"), await main("join"), await main("join")], ["red", "green", "red", "red"]);
  assert.deepEqual([await main(), await main()], ["red", "red"]);
});
