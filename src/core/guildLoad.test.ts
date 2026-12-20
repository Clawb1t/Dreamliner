/** Busiest-servers measure: counts gateway events and handler time per server, per minute. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildGuildLoadReport, groupForGatewayEvent, recordGatewayEvent, recordHandlerTime, resetGuildLoadForTests, shardEventsPerMinute } from "./guildLoad.js";

describe("guild load", () => {
  it("ranks servers by events per minute and splits them by kind", () => {
    resetGuildLoadForTests();
    const now = 1_000_000_005_000; // 5s into a bucket
    for (let i = 0; i < 90; i++) recordGatewayEvent({ t: "MESSAGE_CREATE", d: { guild_id: "big" } }, 0, now - (i % 6) * 10_000);
    for (let i = 0; i < 30; i++) recordGatewayEvent({ t: "VOICE_STATE_UPDATE", d: { guild_id: "big" } }, 0, now);
    for (let i = 0; i < 10; i++) recordGatewayEvent({ t: "MESSAGE_CREATE", d: { guild_id: "small" } }, 0, now);
    recordGatewayEvent({ t: "READY", d: {} }, 0, now); // not about a server
    recordGatewayEvent({ t: null, d: { guild_id: "x" } }, 0, now);
    recordHandlerTime("big", 40, now);
    // Older than 5 minutes: ignored.
    recordGatewayEvent({ t: "MESSAGE_CREATE", d: { guild_id: "old" } }, 0, now - 6 * 60_000);

    const report = buildGuildLoadReport(10, now);
    assert.deepEqual(report.guilds.map((g) => g.guildId), ["big", "small"]);
    const big = report.guilds[0]!;
    // 120 events in 55 seconds of the last minute.
    assert.equal(big.eventsPerMin, Math.round((120 / 55_000) * 60_000 * 10) / 10);
    assert.deepEqual(big.groups.map((g) => g.group), ["messages", "voice"]);
    assert.equal(big.groups[0]!.share, 75);
    assert.ok(big.handlerMsPerMin > 0);
    assert.equal(report.totals.guildsActive, 2);
    // Everything above came in on shard 0 (READY too, which has no server), the 6-minute-old one excepted.
    assert.equal(shardEventsPerMinute(now).get(0), Math.round((131 / 55_000) * 60_000));
  });

  it("groups gateway event kinds", () => {
    assert.equal(groupForGatewayEvent("MESSAGE_REACTION_ADD"), "reactions");
    assert.equal(groupForGatewayEvent("MESSAGE_DELETE_BULK"), "messages");
    assert.equal(groupForGatewayEvent("GUILD_MEMBER_UPDATE"), "members");
    assert.equal(groupForGatewayEvent("THREAD_CREATE"), "channels");
    assert.equal(groupForGatewayEvent("GUILD_EMOJIS_UPDATE"), "other");
  });
});
