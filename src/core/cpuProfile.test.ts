/** The CPU profile summary finds where the time went. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { summariseProfile } from "./cpuProfile.js";

function burnCpuForTest(ms: number): number {
  const end = performance.now() + ms;
  let x = 0;
  while (performance.now() < end) x += Math.sqrt(x + 1);
  return x;
}

describe("cpu profile", () => {
  it("summarises a real profile by function and area", async () => {
    const session = new Session();
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 500 });
    await session.post("Profiler.start");
    burnCpuForTest(400);
    const { profile } = (await session.post("Profiler.stop")) as { profile: Parameters<typeof summariseProfile>[0] };
    session.disconnect();

    const summary = summariseProfile(profile, 1);
    assert.ok(summary.busyPct > 50, `busy ${summary.busyPct}%`);
    const burn = summary.functions.find((f) => f.name === "burnCpuForTest");
    assert.ok(burn, JSON.stringify(summary.functions.slice(0, 5)));
    assert.match(burn.where, /core\/cpuProfile\.test\.ts:\d+/);
    assert.ok(burn.totalPct > 50);
    assert.ok(summary.areas.some((a) => a.area === "core"));
  });
});
