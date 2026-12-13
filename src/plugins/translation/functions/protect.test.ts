import { test } from "node:test";
import assert from "node:assert/strict";
import { onlyProtected, protectText, restoreText } from "./protect.js";
import { autoTargets, channelLanguage } from "./autoTranslate.js";
import { languageForFlag } from "../../../core/languages.js";

test("protects mentions, emoji, links, code and timestamps", () => {
  const raw = "Hola <@123456789012345678>, mira <:wave:123456789012345678> https://example.com `npm i` <t:1700000000:R> @everyone";
  const guarded = protectText(raw);
  assert.equal(guarded.parts.length, 6);
  assert.ok(!guarded.text.includes("<@"));
  assert.ok(!guarded.text.includes("https://"));
  // A translator that only changes the words and drops spaces round markers (as it does in CJK).
  const translated = guarded.text.replace("Hola", "Hi").replace("mira", "look").replace(/ ⟦/g, "⟦");
  assert.equal(
    restoreText(translated, guarded.parts),
    "Hi<@123456789012345678>, look<:wave:123456789012345678>https://example.com`npm i`<t:1700000000:R>@everyone",
  );
});

test("restore fails when a marker is lost or duplicated", () => {
  const guarded = protectText("hola <@123456789012345678> y <#123456789012345678>");
  assert.equal(restoreText("hello ⟦0⟧ and", guarded.parts), null);
  assert.equal(restoreText("hello ⟦0⟧ ⟦0⟧ ⟦1⟧", guarded.parts), null);
  assert.equal(restoreText("hello ⟦ 0 ⟧ and ⟦1⟧", guarded.parts), "hello <@123456789012345678> and <#123456789012345678>");
});

test("text with only protected parts has nothing to translate", () => {
  assert.equal(onlyProtected(protectText("<@123456789012345678> https://x.y")), true);
  assert.equal(onlyProtected(protectText("hola <@123456789012345678>")), false);
});

test("messages that already contain marker characters are left alone", () => {
  const guarded = protectText("⟦0⟧ <@123456789012345678>");
  assert.equal(guarded.parts.length, 0);
});

test("channel languages beat the server language, through threads and categories", () => {
  const config = { channel_languages: { "200": "es", "900": "fr" }, extra_languages: ["de"] };
  assert.equal(channelLanguage(config, "en", { id: "100" }), "en");
  assert.equal(channelLanguage(config, "en", { id: "200" }), "es");
  // A thread inside #200
  assert.equal(channelLanguage(config, "en", { id: "300", parentId: "200" }), "es");
  // A channel inside category 900
  assert.equal(channelLanguage(config, "en", { id: "400", parentId: "900" }), "fr");
  assert.deepEqual(autoTargets(config, "en", { id: "100" }), ["en", "de"]);
  assert.deepEqual(autoTargets({ channel_languages: {}, extra_languages: ["en", "es"] }, "en", { id: "1" }), ["en", "es"]);
});

test("country flags map to languages", () => {
  assert.equal(languageForFlag("🇪🇸"), "es");
  assert.equal(languageForFlag("🇺🇸"), "en");
  assert.equal(languageForFlag("🇧🇷"), "pt");
  assert.equal(languageForFlag("👍"), null);
  assert.equal(languageForFlag(null), null);
});
