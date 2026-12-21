/** Dehoisting: which names change, and what to. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dehoistName, dehoistedNameFor } from "./dehoist.js";

const settings = { characters: "!.", mode: "start" as const, fallback_name: "Dehoisted" };

describe("dehoisting", () => {
  it("removes hoisting characters from the start only", () => {
    assert.equal(dehoistName("!!Bob", "!.", "start"), "Bob");
    assert.equal(dehoistName(".Bob", "!.", "start"), "Bob");
    assert.equal(dehoistName("! . Bob", "!.", "start"), "Bob");
    assert.equal(dehoistName("J.R. Smith", "!.", "start"), null);
    assert.equal(dehoistName("Bob!", "!.", "start"), null);
    assert.equal(dehoistName("Bob", "!.", "start"), null);
  });

  it("can remove them from the whole name", () => {
    assert.equal(dehoistName("!J.R. Smith!", "!.", "anywhere"), "JR Smith");
    assert.equal(dehoistName("Bob", "!.", "anywhere"), null);
  });

  it("falls back to the username, then the fallback name, when nothing is left", () => {
    assert.equal(dehoistedNameFor({ displayName: "!!!", username: "bob" }, settings), "bob");
    assert.equal(dehoistedNameFor({ displayName: "...", username: ".!" }, settings), "Dehoisted");
    assert.equal(dehoistedNameFor({ displayName: "!.!", username: "!sam" }, settings), "sam");
  });

  it("leaves fine names alone and keeps nicknames within Discord's 32 characters", () => {
    assert.equal(dehoistedNameFor({ displayName: "Alice", username: "alice" }, settings), null);
    const long = `!${"a".repeat(40)}`;
    assert.equal(dehoistedNameFor({ displayName: long, username: "x" }, settings)?.length, 32);
  });
});
