import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client } from "discord.js";
import type { Track } from "lavalink-client";

// Isolated scratch DB, set before any getDb() call (see credits.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-music-history-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();

const history = await import("./history.js");
const { getDb } = await import("../../../db/client.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* leftover temp dir is harmless */
  }
});

const T0 = Date.UTC(2026, 5, 1);

function song(guildId: string, n: number, extra: Partial<Parameters<typeof history.recordMusicHistory>[0]> = {}) {
  return {
    guildId,
    encoded: `QAAA-encoded-${n}`,
    title: `Song ${n}`,
    author: "Artist",
    uri: `https://example.com/track/${n}`,
    artworkUrl: null,
    durationMs: 180_000,
    sourceName: "youtube",
    requester: { id: "111111111111111111", username: "pilot", displayName: "Pilot", avatarUrl: "https://cdn/avatar.png" },
    ...extra,
  };
}

describe("music history: record", () => {
  it("stores every field needed to rebuild a web track, newest first", () => {
    const g = "900000000000000001";
    assert.equal(history.recordMusicHistory(song(g, 1), T0), true);
    assert.equal(history.recordMusicHistory(song(g, 2, { requester: null }), T0 + 1_000), true);
    const rows = history.listMusicHistory(g);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.title, "Song 2");
    assert.equal(rows[0]!.requesterId, null);
    const first = rows[1]!;
    assert.equal(first.encoded, "QAAA-encoded-1");
    assert.equal(first.uri, "https://example.com/track/1");
    assert.equal(first.durationMs, 180_000);
    assert.equal(first.sourceName, "youtube");
    assert.equal(first.requesterId, "111111111111111111");
    assert.equal(first.requesterUsername, "pilot");
    assert.equal(first.requesterDisplayName, "Pilot");
    assert.equal(first.requesterAvatarUrl, "https://cdn/avatar.png");
    assert.equal(first.playedAt, T0);
  });

  it("rejects entries with no encoded track or title", () => {
    const g = "900000000000000002";
    assert.equal(history.recordMusicHistory(song(g, 1, { encoded: "" }), T0), false);
    assert.equal(history.recordMusicHistory(song(g, 1, { title: "" }), T0), false);
    assert.equal(history.listMusicHistory(g).length, 0);
  });
});

describe("music history: dedupe", () => {
  it("skips a repeated trackStart for the same song within its length", () => {
    const g = "900000000000000003";
    assert.equal(history.recordMusicHistory(song(g, 1), T0), true);
    assert.equal(history.recordMusicHistory(song(g, 1), T0 + 50), false);
    assert.equal(history.recordMusicHistory(song(g, 1), T0 + 60_000), false);
    // Same uri, different encoded string (re-resolved after a restart): still the same play.
    assert.equal(history.recordMusicHistory(song(g, 1, { encoded: "QAAA-other" }), T0 + 70_000), false);
    assert.equal(history.listMusicHistory(g).length, 1);
  });

  it("counts a song again once its length has passed (repeat), or after a different song", () => {
    const g = "900000000000000004";
    assert.equal(history.recordMusicHistory(song(g, 1), T0), true);
    assert.equal(history.recordMusicHistory(song(g, 1), T0 + 180_000), true);
    assert.equal(history.recordMusicHistory(song(g, 2), T0 + 181_000), true);
    assert.equal(history.recordMusicHistory(song(g, 1), T0 + 182_000), true);
    assert.equal(history.listMusicHistory(g).length, 4);
  });

  it("dedupes per server, not across servers", () => {
    assert.equal(history.recordMusicHistory(song("900000000000000005", 1), T0), true);
    assert.equal(history.recordMusicHistory(song("900000000000000006", 1), T0), true);
  });
});

describe("music history: prune", () => {
  it("keeps only the newest 100 per guild and leaves other guilds alone", async () => {
    const g = "900000000000000007";
    const other = "900000000000000008";
    history.recordMusicHistory(song(other, 1), T0);
    for (let i = 0; i < 130; i++) assert.equal(history.recordMusicHistory(song(g, i), T0 + i * 1_000), true);
    const all = getDb()
      .select()
      .from((await import("../../../db/schema.js")).musicHistory)
      .all()
      .filter((r) => r.guildId === g);
    assert.equal(all.length, history.HISTORY_KEEP_PER_GUILD);
    assert.equal(Math.min(...all.map((r) => r.playedAt)), T0 + 30_000);

    const page = history.listMusicHistory(g);
    assert.equal(page.length, history.HISTORY_PAGE_LIMIT);
    assert.equal(page[0]!.title, "Song 129");
    assert.equal(history.listMusicHistory(other).length, 1);
  });
});

describe("music history: trackStart glue", () => {
  const client = {
    user: { id: "222222222222222222" },
    guilds: { cache: new Map() },
    users: { fetch: async () => null },
  } as unknown as Client;

  function track(n: number, extra: Partial<Track> = {}): Track {
    return {
      encoded: `QAAA-glue-${n}`,
      info: {
        identifier: `id${n}`,
        title: `Glue ${n}`,
        author: "Artist",
        duration: 200_000,
        artworkUrl: null,
        uri: `https://example.com/glue/${n}`,
        sourceName: "youtube",
        isSeekable: true,
        isStream: false,
        isrc: null,
      },
      pluginInfo: {},
      requester: { id: "333333333333333333" },
      ...extra,
    } as Track;
  }

  it("skips radio entries and records real songs (bot/autoplay picks without a requester)", async () => {
    const g = "900000000000000009";
    assert.equal(await history.recordTrackStartHistory(client, g, track(1, { userData: { radio: { stationId: "lofi", kind: "ticket" } } })), false);
    assert.equal(await history.recordTrackStartHistory(client, g, track(2, { userData: { radio: true } })), false);
    assert.equal(await history.recordTrackStartHistory(client, g, track(3)), true);
    assert.equal(await history.recordTrackStartHistory(client, g, track(3)), false);
    assert.equal(await history.recordTrackStartHistory(client, g, track(4, { userData: { autoplay: 1 } })), true);
    assert.equal(await history.recordTrackStartHistory(client, g, track(5, { requester: { id: "222222222222222222" } })), true);
    const rows = history.listMusicHistory(g);
    assert.deepEqual(rows.map((r) => r.title), ["Glue 5", "Glue 4", "Glue 3"]);
    assert.deepEqual(rows.map((r) => r.requesterId), [null, null, "333333333333333333"]);
  });
});

describe("music history: user data", () => {
  it("exports and anonymises a requester's rows, keeping the songs", () => {
    const g = "900000000000000010";
    const userId = "444444444444444444";
    history.recordMusicHistory(song(g, 1, { requester: { id: userId, username: "u", displayName: "U", avatarUrl: null } }), T0);
    history.recordMusicHistory(song(g, 2), T0 + 1_000);
    assert.equal(history.countUserMusicHistory(userId), 1);
    assert.equal(history.exportUserMusicHistory(userId)[0]!.title, "Song 1");
    assert.equal(history.anonymiseUserMusicHistory(userId), 1);
    assert.equal(history.countUserMusicHistory(userId), 0);
    const rows = history.listMusicHistory(g);
    assert.equal(rows.length, 2);
    const anon = rows.find((r) => r.title === "Song 1")!;
    assert.equal(anon.requesterId, null);
    assert.equal(anon.requesterUsername, null);
    assert.equal(anon.requesterDisplayName, null);
    assert.equal(anon.requesterAvatarUrl, null);
  });
});
