import { test } from "node:test";
import assert from "node:assert/strict";
import { copy } from "./insightCopy.js";

test("insight text carries exactly the numbers put into it", () => {
  const built = copy`${78}% of this window's departures (${843} of ${1081}) fall within 48 hours of a spike.`;
  assert.equal(built.text, "78% of this window's departures (843 of 1,081) fall within 48 hours of a spike.");
  assert.deepEqual(built.figures, [78, 843, 1081], "fixed wording like 48 hours isn't a statistic");
});

test("dates and names are plain words, long windows are fine", () => {
  const built = copy`2025-12-31 was busy: ${90} days, ${"2026-12-19"} vs. ${"Saturday"}`;
  assert.equal(built.text, "2025-12-31 was busy: 90 days, 2026-12-19 vs. Saturday");
  assert.deepEqual(built.figures, [90]);
});
