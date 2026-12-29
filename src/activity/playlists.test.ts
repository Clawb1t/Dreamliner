/** Playlists in the Discord player: making, changing and deleting them, and only ever your own. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "discord.js";
import type { ApiRequest } from "./api.js";

const dir = mkdtempSync(join(tmpdir(), "dl-activity-playlists-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
const { runMigrations } = await import("../scripts/migrate.js");
await runMigrations();
const { handleApi } = await import("./api.js");
const { getDb } = await import("../db/client.js");
after(() => {
  (getDb() as unknown as { $client: { close(): void } }).$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const MIRA = "222222222222222222";
const THEO = "333333333333333333";
type Playlist = { id: number; name: string; trackCount: number; tracks: { id: number; title: string }[] };

function call(user: string, method: string, path: string, body: Record<string, unknown> = {}, over: Partial<ApiRequest> = {}) {
  return handleApi({
    client: {} as Client,
    user: { id: user, username: "member", globalName: null, avatar: null },
    method,
    path: `/api/playlists${path}`,
    query: new URLSearchParams(),
    readBody: async () => body,
    limited: () => false,
    ...over,
  });
}
const track = (title: string) => ({ encoded: `enc-${title}`, title, author: "Someone", uri: null, artworkUrl: null, durationMs: 60_000 });
const playlistOf = (result: { body: unknown }) => (result.body as { playlist: Playlist }).playlist;
const listOf = async (user: string) => ((await call(user, "GET", "")).body as { playlists: Playlist[] }).playlists;

test("a playlist can be made, changed and deleted", async () => {
  const made = await call(MIRA, "POST", "", { name: "Road Trip", tracks: [track("One"), track("Two"), { nope: true }] });
  assert.equal(made.status, 200);
  assert.equal(playlistOf(made).name, "road trip");
  assert.equal(playlistOf(made).trackCount, 2, "anything that isn't a track is left out");

  const added = playlistOf(await call(MIRA, "POST", "/road%20trip/tracks", { track: track("Three") }));
  assert.deepEqual(added.tracks.map((t) => t.title), ["One", "Two", "Three"]);
  const removed = playlistOf(await call(MIRA, "DELETE", `/road%20trip/tracks/${added.tracks[0]!.id}`));
  assert.deepEqual(removed.tracks.map((t) => t.title), ["Two", "Three"]);

  assert.equal((await call(MIRA, "PATCH", "/road%20trip", { name: "Drive" })).status, 200);
  assert.deepEqual((await listOf(MIRA)).map((p) => p.name), ["drive"]);
  assert.equal((await call(MIRA, "DELETE", "/drive")).status, 200);
  assert.equal((await listOf(MIRA)).length, 0);
});

test("nobody can see or change someone else's playlist", async () => {
  const mine = playlistOf(await call(MIRA, "POST", "", { name: "mine", tracks: [track("One")] }));
  assert.equal((await listOf(THEO)).length, 0);
  for (const [method, path, body] of [
    ["GET", "/mine", {}],
    ["PATCH", "/mine", { name: "theirs" }],
    ["DELETE", "/mine", {}],
    ["POST", "/mine/tracks", { track: track("Two") }],
    ["DELETE", `/mine/tracks/${mine.tracks[0]!.id}`, {}],
  ] as const) {
    assert.equal((await call(THEO, method, path, body)).status, 404, `${method} ${path}`);
  }
  // Not even through a playlist of their own.
  await call(THEO, "POST", "", { name: "own", tracks: [track("Other")] });
  await call(THEO, "DELETE", `/own/tracks/${mine.tracks[0]!.id}`);
  assert.equal(playlistOf(await call(MIRA, "GET", "/mine")).trackCount, 1);
});

test("bad requests and too many changes are refused", async () => {
  assert.equal((await call(MIRA, "POST", "", { name: "", tracks: [track("One")] })).status, 400);
  assert.equal((await call(MIRA, "POST", "", { name: "empty", tracks: [] })).status, 400);
  assert.equal((await call(MIRA, "POST", "/mine/tracks", {})).status, 400);
  assert.equal((await call(MIRA, "GET", "/%E0%A4%A")).status, 400);
  assert.equal((await call(MIRA, "PUT", "/mine")).status, 404);
  for (const method of ["POST", "PATCH", "DELETE"]) assert.equal((await call(MIRA, method, "/mine", {}, { limited: () => true })).status, 429, method);
});
