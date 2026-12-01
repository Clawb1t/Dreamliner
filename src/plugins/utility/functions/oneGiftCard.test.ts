import { test } from "node:test";
import assert from "node:assert/strict";
import { giftCardCacheKey, giftDateText, giftLengthText, renderGiftCard } from "./oneGiftCard.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("renders a small 1100x360 PNG", async () => {
  const png = await renderGiftCard({ days: 30, preview: false, state: { kind: "open" } });
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE));
  assert.equal(png.readUInt32BE(16), 1100);
  assert.equal(png.readUInt32BE(20), 360);
  assert.ok(png.length < 300 * 1024, `${png.length} bytes`);
});

test("caches every state but claimed", async () => {
  const open = { days: 30, preview: false, state: { kind: "open" as const } };
  assert.equal(renderGiftCard(open), renderGiftCard(open));
  assert.notEqual(giftCardCacheKey(open), giftCardCacheKey({ ...open, preview: true }));
  assert.notEqual(giftCardCacheKey(open), giftCardCacheKey({ ...open, days: null }));
  assert.equal(giftCardCacheKey({ days: 30, preview: false, state: { kind: "claimed", guildName: "A", memberName: "B", until: null } }), null);
});

test("length and date text", () => {
  assert.equal(giftLengthText(30), "30 days");
  assert.equal(giftLengthText(1), "1 day");
  assert.equal(giftLengthText(null), "For good");
  assert.equal(giftDateText("2026-12-31T23:30:00.000Z"), "31 Dec 2026");
});
