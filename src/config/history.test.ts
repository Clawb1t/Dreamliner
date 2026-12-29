import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { areasOf, describeChanges, diffSettings, keepPostedIds, reverseChanges, withoutDefaultDrift } from "./history.js";

const plugin = (key: string, config: Record<string, unknown>, enabled = true) => ({ plugins: { [key]: { enabled, config } } });

describe("diffSettings", () => {
  it("lists each setting that differs, with whole lists", () => {
    const changes = diffSettings(plugin("tags", { a: 1, list: ["x"], same: true }), plugin("tags", { a: 2, list: ["x", "y"], same: true, extra: "n" }));
    assert.deepEqual(changes, [
      { path: ["plugins", "tags", "config", "a"], before: 1, after: 2 },
      { path: ["plugins", "tags", "config", "list"], before: ["x"], after: ["x", "y"] },
      { path: ["plugins", "tags", "config", "extra"], after: "n" },
    ]);
  });

  it("ignores ids only the bot writes, but still sees real changes next to them", () => {
    const panel = (extra: Record<string, unknown>) => plugin("tickets", { panels: [{ id: "p1", name: "Help", ...extra }] });
    assert.deepEqual(diffSettings(panel({}), panel({ message_id: "9" })), []);
    assert.equal(diffSettings(panel({}), panel({ message_id: "9", name: "Support" })).length, 1);
    assert.deepEqual(diffSettings(plugin("scam_protect", {}), plugin("scam_protect", { channel_id: "5" })), []);
  });

  it("reverses cleanly", () => {
    const before = plugin("tags", { a: 1, gone: { deep: true } });
    const after = plugin("tags", { a: 2, added: [1] });
    assert.deepEqual(reverseChanges(after, diffSettings(before, after)), before);
  });

  it("never reaches outside the settings through an odd key", () => {
    const changes = [{ path: ["__proto__", "polluted"], before: true }];
    reverseChanges({}, changes);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("drops changes that only came from new defaults", () => {
    const changes = diffSettings(plugin("tags", { a: 1, b: 1 }), plugin("tags", { a: 2, b: 2 }));
    assert.deepEqual(withoutDefaultDrift(changes, {}, plugin("tags", { b: 2 })).map((c) => c.path.at(-1)), ["b"]);
  });
});

describe("keepPostedIds", () => {
  it("keeps the current message ids by item, and leaves other items alone", () => {
    const old = plugin("tickets", { panels: [{ id: "a", message_id: "1" }, { id: "b" }, { id: "c", message_id: "3" }] });
    keepPostedIds(old, plugin("tickets", { panels: [{ id: "b", message_id: "22" }, { id: "a", message_id: "11" }] }));
    assert.deepEqual(old.plugins.tickets!.config.panels, [{ id: "a", message_id: "11" }, { id: "b", message_id: "22" }, { id: "c", message_id: "3" }]);
  });
});

describe("describeChanges", () => {
  const of = (before: unknown, after: unknown) => describeChanges(diffSettings(before, after)).changes;

  it("goes inside lists of items, by id rather than place", () => {
    const changes = of(
      plugin("role_panels", { panels: [{ id: "a", name: "Colours", max: 1 }, { id: "b", name: "Games" }] }),
      plugin("role_panels", { panels: [{ id: "c", name: "Pings" }, { id: "a", name: "Colours", max: 3 }] }),
    );
    assert.deepEqual(changes, [
      { area: "role_panels", steps: [{ key: "panels" }, { item: "Pings", index: 0 }], kind: "added", after: { id: "c", name: "Pings" } },
      { area: "role_panels", steps: [{ key: "panels" }, { item: "Colours", index: 1 }, { key: "max" }], kind: "changed", before: 1, after: 3 },
      { area: "role_panels", steps: [{ key: "panels" }, { item: "Games", index: 1 }], kind: "removed", before: { id: "b", name: "Games" } },
    ]);
  });

  it("shows only what was added to or taken from a simple list, and spots a new order", () => {
    assert.deepEqual(of(plugin("automod", { words: ["a", "b"] }), plugin("automod", { words: ["b", "c"] })), [
      { area: "automod", steps: [{ key: "words" }], kind: "list", added: ["c"], removed: ["a"] },
    ]);
    assert.equal(of(plugin("automod", { words: ["a", "b"] }), plugin("automod", { words: ["b", "a"] }))[0]!.kind, "order");
    const items = [{ id: "1", name: "One" }, { id: "2", name: "Two" }];
    const order = of(plugin("tags", { items }), plugin("tags", { items: [...items].reverse() }));
    assert.deepEqual(order.map((c) => [c.kind, c.after]), [["order", ["Two", "One"]]]);
  });

  it("puts server-wide settings in their own area and the busiest area first", () => {
    const changes = diffSettings({ language: "en", ...plugin("tags", { a: 1, b: 1 }) }, { language: "fr", ...plugin("tags", { a: 2, b: 2 }) });
    assert.deepEqual(areasOf(changes), ["tags", "server"]);
    assert.deepEqual(describeChanges(changes, 1), { changes: [{ area: "tags", steps: [{ key: "a" }], kind: "changed", before: 1, after: 2 }], total: 3 });
  });

  it("shows turning a plugin on as its own setting", () => {
    assert.deepEqual(of(plugin("tags", {}, false), plugin("tags", {})), [{ area: "tags", steps: [{ key: "enabled" }], kind: "changed", before: false, after: true }]);
  });
});
