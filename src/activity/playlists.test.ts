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
type Playlist = { id: number; name: string; trackCount: number; shareCode: string | null; tracks: { id: number; title: string }[] };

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

test("the order can be changed, and only to the same tracks", async () => {
  const made = playlistOf(await call(MIRA, "POST", "", { name: "order", tracks: [track("One"), track("Two"), track("Three")] }));
  const [one, two, three] = made.tracks.map((t) => t.id) as [number, number, number];
  const order = async () => playlistOf(await call(MIRA, "GET", "/order")).tracks.map((t) => t.title);

  assert.equal((await call(MIRA, "PUT", "/order/order", { trackIds: [three, one, two] })).status, 200);
  assert.deepEqual(await order(), ["Three", "One", "Two"]);
  for (const trackIds of [[one, two], [one, two, two], [one, two, 999_999], [one, two, three, 999_999]]) {
    assert.equal((await call(MIRA, "PUT", "/order/order", { trackIds })).status, 409, JSON.stringify(trackIds));
  }
  assert.equal((await call(MIRA, "PUT", "/order/order", { trackIds: "all" })).status, 400);
  assert.equal((await call(THEO, "PUT", "/order/order", { trackIds: [one, two, three] })).status, 404);
  assert.deepEqual(await order(), ["Three", "One", "Two"]);

  // A song added after one was removed still goes at the end.
  await call(MIRA, "DELETE", `/order/tracks/${three}`);
  await call(MIRA, "POST", "/order/tracks", { track: track("Four") });
  assert.deepEqual(await order(), ["One", "Two", "Four"]);
});

test("a share link shows the songs until it's turned off, and never works again after that", async () => {
  await call(MIRA, "POST", "", { name: "shared", tracks: [track("One")] });
  const open = (code: string, user = THEO) => call(user, "GET", "", {}, { path: `/api/playlist-links/${code}` });
  const share = async (method: string, user = MIRA) => (await call(user, method, "/shared/share")).body as { shareCode: string | null };

  const { shareCode } = await share("PUT");
  assert.match(shareCode ?? "", /^[\w-]{22}$/);
  assert.equal((await share("PUT")).shareCode, shareCode, "asking twice keeps the link");
  assert.equal((await listOf(MIRA)).find((p) => p.name === "shared")?.shareCode, shareCode);

  const seen = await open(shareCode!);
  assert.equal(seen.status, 200);
  assert.deepEqual(playlistOf(seen).tracks.map((t) => t.title), ["One"]);
  assert.ok(!JSON.stringify(seen.body).includes(MIRA), "it doesn't say whose it is");
  assert.equal((await call(THEO, "DELETE", "/shared/share")).status, 404, "only the owner can turn it off");

  assert.equal((await share("DELETE")).shareCode, null);
  assert.equal((await open(shareCode!)).status, 404);
  assert.notEqual((await share("PUT")).shareCode, shareCode);
  assert.equal((await open("null")).status, 404);
});

test("only YouTube playlist links can be imported", async () => {
  const load = (url: unknown) => call(MIRA, "POST", "", { url }, { path: "/api/playlist-import" });
  for (const url of [undefined, "", "https://example.com/playlist?list=PL123", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "http://127.0.0.1/?list=PL123"]) {
    assert.equal((await load(url)).status, 400, String(url));
  }
  // A real one gets as far as the music server, which isn't set up here.
  assert.equal((await load("https://music.youtube.com/playlist?list=PL1234567890")).status, 503);
  assert.equal((await call(MIRA, "POST", "", { url: "x" }, { path: "/api/playlist-import", limited: () => true })).status, 429);
});
