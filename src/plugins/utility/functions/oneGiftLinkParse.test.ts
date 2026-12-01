import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GIFT_LINK_HOSTS,
  RecentGiftCodes,
  extractGiftCodes,
  extractGiftLinks,
  hostOf,
} from "./oneGiftLinkParse.js";

const HOSTS = [...GIFT_LINK_HOSTS, "localhost:3000"];
const A = "AbCdEfGhIjKlMnOpQrStUv_-"; // 24 characters, like generateGiftCode()
const B = "Zyxwvutsrqponmlkjihgfe12";
const C = "000000000000000000000000";
const D = "1111111111111111111111aa";

test("finds codes on www, non-www and the dev site", () => {
  assert.deepEqual(extractGiftCodes(`https://dreamliner.site/gift/${A}`, HOSTS), [A]);
  assert.deepEqual(extractGiftCodes(`look https://www.dreamliner.site/gift/${A} here`, HOSTS), [A]);
  assert.deepEqual(extractGiftCodes(`http://localhost:3000/gift/${A}`, HOSTS), [A]);
  assert.deepEqual(extractGiftCodes(`HTTPS://WWW.Dreamliner.Site/gift/${A}`, HOSTS), [A]);
  // Dev host only counts when it's passed in.
  assert.deepEqual(extractGiftCodes(`http://localhost:3000/gift/${A}`, GIFT_LINK_HOSTS), []);
});

test("trailing punctuation and wrappers end the code", () => {
  for (const tail of [".", ",", ")", "!", "?", ">", "/", "?ref=x", "#top", "\n"]) {
    assert.deepEqual(extractGiftCodes(`https://dreamliner.site/gift/${A}${tail}`, HOSTS), [A], tail);
  }
  assert.deepEqual(extractGiftCodes(`(<https://dreamliner.site/gift/${A}>)`, HOSTS), [A]);
  assert.deepEqual(extractGiftCodes(`**https://dreamliner.site/gift/${A}**`, HOSTS), [A]);
});

test("multiple links: unique, in order, capped at 3", () => {
  const text = [A, B, A, C, D].map((code) => `https://dreamliner.site/gift/${code}`).join(" and ");
  assert.deepEqual(extractGiftCodes(text, HOSTS), [A, B, C]);
  assert.deepEqual(extractGiftCodes(text, HOSTS, 1), [A]);
  assert.deepEqual(extractGiftCodes(text, HOSTS, 0), []);
});

test("junk is ignored", () => {
  const junk = [
    "",
    "no links here",
    `https://dreamliner.site/gift/short`,
    `https://dreamliner.site/gift/${"a".repeat(65)}`,
    `https://dreamliner.site/gifts/${A}`,
    `https://notdreamliner.site/gift/${A}`,
    `https://dreamliner.site.example.com/gift/${A}`,
    `https://evil.example/dreamliner.site/gift/${A}`,
    `dreamliner.site/gift/${A}`,
    `ftp://dreamliner.site/gift/${A}`,
    `https://dreamliner.site/x/gift/${A}`,
  ];
  for (const text of junk) assert.deepEqual(extractGiftCodes(text, HOSTS), [], text);
  assert.deepEqual(extractGiftCodes(null, HOSTS), []);
  assert.deepEqual(extractGiftCodes(`https://dreamliner.site/gift/${A}`, []), []);
});

test("the preview link is its own kind, never a code", () => {
  assert.deepEqual(extractGiftLinks("https://dreamliner.site/gift/preview", HOSTS), [{ kind: "preview" }]);
  assert.deepEqual(extractGiftLinks("https://www.dreamliner.site/gift/preview.", HOSTS), [{ kind: "preview" }]);
  assert.deepEqual(extractGiftLinks("http://localhost:3000/gift/preview", HOSTS), [{ kind: "preview" }]);
  assert.deepEqual(extractGiftCodes("https://dreamliner.site/gift/preview", HOSTS), []);
  assert.deepEqual(extractGiftLinks("https://dreamliner.site/gift/previewx", HOSTS), []);
  // Repeated preview links count once; mixed with codes, order and the cap still hold.
  const mixed = `https://dreamliner.site/gift/preview https://dreamliner.site/gift/${A} https://dreamliner.site/gift/preview https://dreamliner.site/gift/${B} https://dreamliner.site/gift/${C}`;
  assert.deepEqual(extractGiftLinks(mixed, HOSTS), [
    { kind: "preview" },
    { kind: "code", code: A },
    { kind: "code", code: B },
  ]);
});

test("hostOf keeps the port and rejects junk", () => {
  assert.equal(hostOf("http://localhost:3000"), "localhost:3000");
  assert.equal(hostOf("https://www.dreamliner.site/"), "www.dreamliner.site");
  assert.equal(hostOf("not a url"), null);
});

test("dedupe: per channel, for the window only", () => {
  const recent = new RecentGiftCodes(1000);
  assert.equal(recent.checkAndRemember("c1", A, 0), false);
  assert.equal(recent.checkAndRemember("c1", A, 500), true);
  assert.equal(recent.checkAndRemember("c2", A, 500), false, "another channel is separate");
  assert.equal(recent.checkAndRemember("c1", B, 500), false, "another code is separate");
  assert.equal(recent.checkAndRemember("c1", A, 1000), false, "window passed");
  assert.equal(recent.checkAndRemember("c1", A, 1500), true);
});

test("dedupe: shorter per-call window and forget", () => {
  const recent = new RecentGiftCodes(10_000);
  assert.equal(recent.checkAndRemember("c1", "preview", 0, 100), false);
  assert.equal(recent.checkAndRemember("c1", "preview", 50, 100), true);
  assert.equal(recent.checkAndRemember("c1", "preview", 150, 100), false);
  recent.forget("c1", "preview");
  assert.equal(recent.checkAndRemember("c1", "preview", 160, 100), false);
});

test("dedupe: size stays capped", () => {
  const recent = new RecentGiftCodes(60_000, 10);
  for (let i = 0; i < 50; i++) recent.checkAndRemember("c", `code${i}`, i);
  assert.ok(recent.size <= 10);
  // The newest are kept, the oldest dropped.
  assert.equal(recent.checkAndRemember("c", "code49", 60), true);
  assert.equal(recent.checkAndRemember("c", "code0", 60), false);
});
