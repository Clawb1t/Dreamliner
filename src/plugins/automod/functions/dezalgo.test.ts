import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dezalgoName, dezalgoedNameFor, plainFonts } from "./dezalgo.js";

const stack = (letter: string, marks: number[]) => letter + marks.map((cp) => String.fromCodePoint(cp)).join("");

describe("dezalgoName", () => {
  it("turns stacked marks back into the letters underneath", () => {
    const heavy = [...("Zalgo")].map((c, i) => stack(c, [0x0315, 0x031b + i, 0x0340, 0x0341, 0x0358, 0x0321])).join("");
    assert.equal(dezalgoName(heavy), "Zalgo");
    assert.equal(dezalgoName("H\u0335\u0321e\u0338\u031bl\u0337l\u0334o\u0336"), "Hello");
  });

  it("removes strikethrough and enclosing marks even one at a time", () => {
    assert.equal(dezalgoName("J\u0336o\u0336h\u0336n\u0336"), "John");
    assert.equal(dezalgoName("A\u20dd"), "A");
  });

  it("removes light zalgo, where many letters each carry an odd mark", () => {
    assert.equal(dezalgoName("b\u030at\u0311x\u0303k\u0308"), "btxk");
  });

  it("leaves real names alone", () => {
    const real = [
      "José", "Jose\u0301", "Zoë", "Nguyễn Thị Hồng", "Ngo\u0302\u0301", "Ọlámidé", "Łukasz", "Ångström", "Ёлка", "Йосиф",
      "สวัสดีครับ", "น้ำผึ้ง", "हिन्दी", "श्रीकृष्ण", "தமிழ்", "မြန်မာ", "עִבְרִית", "مُحَمَّد", "한국어", "山田太郎", "ありがとう", "བོད་སྐད",
      "Bob", "x_Bob_x", "Bob 👩‍👩‍👧 ❤️", "Player 1️⃣", "™ Brand", "J.R. O'Neil",
    ];
    for (const name of real) assert.equal(dezalgoName(name), null, name);
  });

  it("keeps an accent that belongs, inside a zalgo name", () => {
    assert.equal(dezalgoName("José\u0336\u0337 B\u0336"), "José B");
  });

  it("cuts stacked marks in other scripts down to a real letter", () => {
    assert.equal(dezalgoName("ก็็็็็็็็"), "ก็");
  });

  it("handles names that are only marks", () => {
    assert.equal(dezalgoName("\u0336\u0337\u0338"), "");
    assert.equal(dezalgoedNameFor({ displayName: "\u0336\u0337\u0338", username: "bob" }, { plain_fonts: false, fallback_name: "Member" }), "bob");
    assert.equal(dezalgoedNameFor({ displayName: "\u0336\u0337", username: "\u0336" }, { plain_fonts: false, fallback_name: "" }), "Member");
  });
});

describe("fancy letters", () => {
  it("become plain ones only when asked", () => {
    assert.equal(dezalgoName("𝓑𝓸𝓫"), null);
    for (const name of ["𝓑𝓸𝓫", "𝐁𝐨𝐛", "𝔅𝔬𝔟", "Ⓑⓞⓑ", "Ｂｏｂ", "ℬℴ𝒷"]) assert.equal(dezalgoName(name, { plain_fonts: true }), "Bob", name);
    assert.equal(plainFonts("ʙᴏʙ"), "bob");
    assert.equal(plainFonts("🅱🅾🅱"), "BOB");
    assert.equal(plainFonts("🄱🄾🄱"), "BOB");
  });

  it("leave everything else as it is", () => {
    for (const name of ["Bob ™", "山田", "ﷺ", "½ life", "Bob 🅱️", "🇬🇧 Bob", "№ 5", "Привет", "①"]) assert.equal(plainFonts(name), name);
  });
});
