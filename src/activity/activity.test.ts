/** The Discord Activity's API: who gets in, which pictures it fetches, and how lyrics are read. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "discord.js";
import { handleApi, type ApiRequest } from "./api.js";
import { lyricsCandidates, parseLrc } from "./lyrics.js";
import { allowedPictureUrl, getRadioPicture } from "./media.js";

const GUILD = "111111111111111111";
const MEMBER = "222222222222222222";

/** A client in one server, with one member in it. */
function fakeClient(): Client {
  const guild = {
    id: GUILD,
    name: "Test",
    members: {
      cache: new Map(),
      fetch: async (arg: unknown) => {
        const id = typeof arg === "string" ? arg : (arg as { user: string }).user;
        if (id !== MEMBER) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
        return { id, displayName: "Member" };
      },
    },
  };
  return { guilds: { cache: new Map([[GUILD, guild]]) } } as unknown as Client;
}

function call(method: string, path: string, over: Partial<ApiRequest> = {}) {
  return handleApi({
    client: fakeClient(),
    user: { id: MEMBER, username: "member", globalName: null, avatar: null },
    method,
    path,
    query: new URLSearchParams(),
    readBody: async () => ({}),
    limited: () => false,
    ...over,
  });
}

test("someone who isn't in the server can't see or control its music", async () => {
  const user = { id: "333333333333333333", username: "outsider", globalName: null, avatar: null };
  for (const [method, action] of [["GET", ""], ["GET", "/history"], ["GET", "/radios"], ["GET", "/search"], ["POST", "/skip"], ["POST", "/stop"], ["POST", "/queue"], ["POST", "/radio/tune"]] as const) {
    const result = await call(method, `/api/guilds/${GUILD}/music${action}`, { user });
    assert.equal(result.status, 403, `${method} ${action}`);
  }
  assert.equal((await call("GET", "/api/session", { user, query: new URLSearchParams({ guildId: GUILD }) })).status, 403);
});

test("servers Dreamliner isn't in and unknown paths are refused", async () => {
  assert.equal((await call("GET", "/api/guilds/999999999999999999/music")).status, 404);
  assert.equal((await call("GET", "/api/session", { query: new URLSearchParams({ guildId: "../x" }) })).status, 404);
  for (const [method, path] of [["GET", "/api/guilds"], ["GET", `/api/guilds/${GUILD}/music/skip`], ["POST", `/api/guilds/${GUILD}/music/history`], ["DELETE", `/api/guilds/${GUILD}/music`], ["POST", `/api/guilds/${GUILD}/music/nope`]] as const) {
    assert.equal((await call(method, path)).status, 404, `${method} ${path}`);
  }
});

test("controls are limited per member before anything runs", async () => {
  const keys: string[] = [];
  const limited = (key: string) => (keys.push(key), true);
  assert.equal((await call("POST", `/api/guilds/${GUILD}/music/skip`, { limited })).status, 429);
  assert.equal((await call("GET", `/api/guilds/${GUILD}/music/search`, { limited })).status, 429);
  assert.deepEqual(keys, ["control", "search"]);
});

test("only the player's picture hosts are fetched", async () => {
  for (const url of ["https://cdn.discordapp.com/icons/1/a.png?size=64", "https://i.ytimg.com/vi/abc/hq.jpg", "https://i.scdn.co/image/abc", "https://i1.sndcdn.com/a.jpg"]) {
    assert.ok(allowedPictureUrl(url), url);
  }
  for (const url of ["", "not a url", "http://i.ytimg.com/a.jpg", "https://localhost/a.png", "https://127.0.0.1/a.png", "https://169.254.169.254/latest", "https://evil.example/i.ytimg.com.png", "https://i.ytimg.com.evil.example/a.png", "https://evilytimg.com/a.png", "https://i.ytimg.com:8443/a.png", "https://user:pass@i.ytimg.com/a.png", "file:///etc/passwd", "data:image/png;base64,AAAA"]) {
    assert.equal(allowedPictureUrl(url), null, url);
  }
  assert.equal(await getRadioPicture("/api/radios/../../secret"), null);
});

test("lyrics: LRC lines and the searches worth trying", () => {
  assert.deepEqual(parseLrc("[00:02.50]Second\n[00:01.00][00:04]First\nno stamp"), [
    { timeMs: 1000, text: "First" },
    { timeMs: 2500, text: "Second" },
    { timeMs: 4000, text: "First" },
  ]);
  assert.deepEqual(lyricsCandidates("Artist - Song (Official Video)", "SomeChannelVEVO")[0], { track: "Song", artist: "Artist" });
});
