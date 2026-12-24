/** Saved reasons: which ones each command offers, and that typing something else always works. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { zInfractionConfig, type InfractionConfig } from "../../../config/schemas/infraction.js";
import { reasonChoices, REASON_COMMANDS } from "./reasonPresets.js";
import { actionCommands } from "../commands/actions.js";
import { manageCommands } from "../commands/manage.js";
import { multiCommands } from "../commands/multi.js";
import { quarantineCommands } from "../../quarantine/commands.js";

const presets: InfractionConfig["reason_presets"] = [
  { text: "Scam ads", types: [] },
  { text: "Posting scam links", types: ["ban", "kick"] },
  { text: "Spamming in chat", types: ["warn", "mute"] },
];

describe("saved reasons", () => {
  it("offers the ones for that punishment", () => {
    assert.deepEqual(reasonChoices(presets, "ban", ""), ["Scam ads", "Posting scam links"]);
    assert.deepEqual(reasonChoices(presets, "warn", ""), ["Scam ads", "Spamming in chat"]);
    assert.deepEqual(reasonChoices(presets, null, "").length, 3);
  });
  it("matches as you type, best first, and always offers what was typed", () => {
    assert.deepEqual(reasonChoices(presets, "ban", "scam"), ["Scam ads", "Posting scam links", "scam"]);
    assert.deepEqual(reasonChoices(presets, "ban", "links SCAM"), ["Posting scam links", "links SCAM"]);
    assert.deepEqual(reasonChoices(presets, "ban", "Being rude to staff"), ["Being rude to staff"]);
    assert.deepEqual(reasonChoices(presets, "ban", "scam ads"), ["Scam ads"], "no copy of an exact match");
    assert.deepEqual(reasonChoices(presets, "ban", "x".repeat(101)), []);
  });
  it("never sends Discord more than 25", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ text: `Reason ${i}`, types: [] }));
    assert.equal(reasonChoices(many, "ban", "").length, 25);
    const typed = reasonChoices(many, "ban", "reason");
    assert.equal(typed.length, 25);
    assert.equal(typed.at(-1), "reason");
  });
  it("starts empty and refuses reasons Discord couldn't show", () => {
    assert.deepEqual(zInfractionConfig.parse({}).reason_presets, []);
    assert.equal(zInfractionConfig.safeParse({ reason_presets: [{ text: "x".repeat(101) }] }).success, false);
    assert.equal(zInfractionConfig.safeParse({ reason_presets: [{ text: "  " }] }).success, false);
  });
  it("is wired up for every command that asks Discord for reason suggestions", () => {
    const withAutocomplete = [...actionCommands, ...manageCommands, ...multiCommands, ...quarantineCommands].filter((command) => JSON.stringify(command.data.toJSON()).includes('"autocomplete":true'));
    assert.deepEqual(withAutocomplete.map((command) => command.data.name).sort(), [...REASON_COMMANDS].sort());
  });
});
