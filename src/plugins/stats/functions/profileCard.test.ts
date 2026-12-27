import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { dominantColor, formatProfileDate, formatVoiceMinutes, lastSeenLabel, renderProfileCard, snapshotAgeLabel, staticDecorationUrl, summarizeActivity, wrapBio } from "./profileCard.js";

test("the Activity card's numbers", () => {
  assert.equal(summarizeActivity([5], 30), null);
  const last = [0, 4, 10, 10, 0, 6];
  const summary = summarizeActivity([1, 1, 2, 2, 2, 2, ...last], 6)!;
  assert.deepEqual(summary.days, last);
  assert.equal(summary.total, 30);
  assert.equal(summary.average, 5);
  assert.equal(summary.activeDays, 4);
  assert.equal(summary.best, 10);
  assert.equal(summary.bestIndex, 3, "latest day wins a tie");
  assert.equal(summary.changePct, 200, "30 vs 10 the period before");
  // Not enough history, or a silent previous period: no comparison.
  assert.equal(summarizeActivity(last, 6)!.changePct, null);
  assert.equal(summarizeActivity([0, 0, 0, 0, 0, 0, ...last], 6)!.changePct, null);
});

test("avatar decorations load as a static PNG", () => {
  const url = staticDecorationUrl("https://cdn.discordapp.com/avatar-decoration-presets/a_abc.png");
  assert.equal(url, "https://cdn.discordapp.com/avatar-decoration-presets/a_abc.png?size=240&passthrough=false");
  assert.equal(staticDecorationUrl(null), null);
  assert.equal(staticDecorationUrl("not a url"), null);
});

test("snapshot age reads in whole hours", () => {
  const asOf = "2026-11-24T00:00:00.000Z";
  assert.equal(snapshotAgeLabel(asOf, new Date("2026-11-24T00:40:00Z")), "as of less than 1h ago");
  assert.equal(snapshotAgeLabel(asOf, new Date("2026-11-24T01:00:00Z")), "as of 1h ago");
  assert.equal(snapshotAgeLabel(new Date(asOf), new Date("2026-11-24T15:59:00Z")), "as of 15h ago");
  assert.equal(snapshotAgeLabel("bad", new Date()), "as of less than 1h ago");
});

test("voice time reads compactly", () => {
  assert.equal(formatVoiceMinutes(45), "45m");
  assert.equal(formatVoiceMinutes(200), "3h 20m");
  assert.equal(formatVoiceMinutes(180), "3h");
  assert.equal(formatVoiceMinutes(128 * 60 + 5), "128h");
});

test("member-since dates read like Discord's", () => {
  assert.equal(formatProfileDate(new Date(Date.UTC(2017, 0, 21, 23, 30))), "21 Jan 2017");
  assert.equal(formatProfileDate("2026-03-05T10:00:00Z"), "5 Mar 2026");
  assert.equal(formatProfileDate(null), null);
  assert.equal(formatProfileDate("not a date"), null);
});

test("a bio wraps, keeps its line breaks and is cut off with an ellipsis", () => {
  const width = (line: string) => line.length; // one unit a character
  assert.deepEqual(wrapBio("one two three", 7, 5, width), ["one two", "three"]);
  assert.deepEqual(wrapBio("a\r\n\nb", 7, 5, width), ["a", "", "b"], "blank lines are kept");
  assert.deepEqual(wrapBio("abcdefghij", 4, 5, width), ["abcd", "efgh", "ij"], "long words are split");
  assert.deepEqual(wrapBio("one two three four", 5, 2, width), ["one", "two…"]);
  assert.deepEqual(wrapBio("abcde fghij klmno", 5, 2, width), ["abcde", "fghi…"], "the ellipsis fits the width");
});

test("last seen reads like the site's pill", () => {
  const now = new Date(Date.UTC(2026, 8, 30, 12));
  const ago = (ms: number) => new Date(now.getTime() - ms);
  assert.equal(lastSeenLabel(null, now), null);
  assert.deepEqual(lastSeenLabel(ago(60_000), now), { text: "Active now", active: true });
  assert.equal(lastSeenLabel(ago(6 * 60_000), now)?.text, "Last seen 6m ago");
  assert.equal(lastSeenLabel(ago(3 * 3_600_000), now)?.text, "Last seen 3h ago");
  assert.equal(lastSeenLabel(ago(40 * 86_400_000), now)?.text, "Last seen 1mo ago");
});

test("the avatar accent is its most colorful region, not the background", async () => {
  const canvas = createCanvas(64, 64);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#d9d9d9"; // mostly light gray
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = "#e0245e"; // a smaller, saturated region
  ctx.fillRect(16, 16, 24, 24);
  const color = dominantColor(await loadImage(canvas.toBuffer("image/png")));
  assert.equal(color, "#e0245e");
});

test("renders a card with no avatar, banner or badges", async () => {
  const buffer = await renderProfileCard(
    {
      displayName: "Pilot",
      username: "pilot",
      avatarURL: null,
      bannerURL: null,
      accent: "rgb(86, 98, 245)",
      progressionIcons: [],
      lastActiveAt: null,
    },
    { scale: 1 },
  );
  const image = await loadImage(buffer);
  assert.equal(image.width, 760);
  assert.ok(image.height > 250);
});

test("renders the full layout with stats, a bio, a Ghost Mode view and overflowing badges", async () => {
  const art = createCanvas(32, 32).toBuffer("image/png");
  const base = {
    displayName: "A very long display name that has to be truncated somewhere",
    username: "pilot",
    avatarURL: null,
    bannerURL: null,
    accent: "#5662f5",
    progressionIcons: Array.from({ length: 7 }, (_, i) => ({ image: art, sizeRem: 0.8, id: `b${i}`, name: `Badge ${i}`, tierName: null })),
    bio: "I fly planes ✈️ and\nmoderate things.",
    publicServerCount: 3,
    lastActiveAt: new Date(Date.UTC(2026, 8, 30, 11, 59)),
    now: new Date(Date.UTC(2026, 8, 30, 12)),
    accountCreatedAt: new Date(Date.UTC(2017, 0, 21)),
    oneSince: "2026-03-05T10:00:00Z",
  };
  const full = await loadImage(
    await renderProfileCard(
      {
        ...base,
        firstSeenAt: "2024-03-05",
        stats: {
          totalMessages: 123_456_789,
          serverCount: 12,
          globalRank: 3,
          daily: Array.from({ length: 60 }, (_, i) => i),
          voiceDaily: Array.from({ length: 30 }, () => 30),
          hours: Array.from({ length: 24 }, (_, h) => h),
        },
      },
      { scale: 1 },
    ),
  );
  assert.equal(full.width, 760);
  const ghost = await loadImage(
    await renderProfileCard({ ...base, lastActiveAt: null, stats: { hidden: true, totalMessages: 0, serverCount: 0, globalRank: null } }, { scale: 1 }),
  );
  assert.equal(ghost.width, 760);
});

test("the banner shows blurred behind the card's top half and is gone by halfway", async () => {
  const art = createCanvas(300, 100);
  const artCtx = art.getContext("2d");
  artCtx.fillStyle = "#ff0000";
  artCtx.fillRect(0, 0, 300, 100);
  const bannerURL = `data:image/png;base64,${art.toBuffer("image/png").toString("base64")}`;
  const card = await loadImage(
    await renderProfileCard(
      { displayName: "Pilot", username: "pilot", avatarURL: null, bannerURL, accent: "#5662f5", progressionIcons: [], lastActiveAt: null },
      { scale: 1 },
    ),
  );
  const canvas = createCanvas(card.width, card.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(card, 0, 0);
  // The window's padding, left of the profile card, and the far right edge.
  const red = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[0]!;
  const half = Math.round(card.height / 2);
  for (const x of [6, card.width - 6]) {
    assert.ok(red(x, 30) > 90, "tinted at the top");
    assert.ok(red(x, Math.round(half * 0.8)) < red(x, 30), "fading on the way down");
    assert.equal(red(x, half + 4), 0x0d, "plain by halfway");
  }
});
