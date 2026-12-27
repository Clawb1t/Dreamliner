import { test } from "node:test";
import assert from "node:assert/strict";
import type { DreamlinerOnePublicStatus } from "../../../bridge/dreamlinerOne.js";
import { defaultTranslator } from "../../../i18n/index.js";
import { buildPremiumEmbed } from "./premium.js";

const none: DreamlinerOnePublicStatus = { active: false, forever: false, expiresAt: null, since: null, note: null, sources: [], renewsAt: null };
const END = "2027-01-24T12:00:00.000Z";
const unix = Date.parse(END) / 1000;

/** The reply is a single text block; returns its lines. */
function lines(status: Partial<DreamlinerOnePublicStatus>): string[] {
  const { components } = buildPremiumEmbed({ ...none, ...status }, defaultTranslator).toContainerComponent();
  assert.equal(components.length, 1);
  return (components[0] as { content: string }).content.split("\n");
}

test("without Premium: the price and what you get, in two lines", () => {
  const [title, pitch, ...rest] = lines({});
  assert.match(title!, /\*\*Premium\*\* · \$1\.99 a month$/);
  assert.match(pitch!, /avatar and banner/);
  assert.equal(rest.length, 0);
});

test("with Premium: says whether it renews, ends or lasts", () => {
  const active = { active: true, expiresAt: END };
  assert.match(lines(active)[0]!, /Premium is active/);
  assert.equal(lines(active)[1], `Ends <t:${unix}:D> (<t:${unix}:R>)`);
  assert.equal(lines({ ...active, renewsAt: END })[1], `Renews <t:${unix}:D> (<t:${unix}:R>)`);
  assert.equal(lines({ active: true, forever: true })[1], "Doesn't expire");
  assert.equal(lines({ active: true }).length, 1);
});
