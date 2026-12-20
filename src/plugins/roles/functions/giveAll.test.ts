/** /roles give all: confirm, batches, progress with an estimated finish, members who left, and the final report. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { askGiveAll, handleGiveAllButton, isGiveAllRunning, GIVE_ALL_PREFIX } from "./giveAll.js";

const GUILD = "100000000000000001";
const ROLE = "200000000000000002";
const ACTOR = "300000000000000003";

function textOf(payload: unknown): string {
  return JSON.stringify(payload);
}

function fakeGuild(memberCount: number, opts: { leftEvery?: number } = {}) {
  const added: string[] = [];
  const members = new Collection<string, unknown>();
  for (let i = 0; i < memberCount; i += 1) {
    const id = String(400000000000000000n + BigInt(i));
    const roles = new Set<string>();
    members.set(id, {
      id,
      user: { bot: i === 0 },
      roles: {
        cache: { has: (r: string) => roles.has(r) },
        add: async (r: string) => {
          if (opts.leftEvery && i % opts.leftEvery === 1) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
          roles.add(r);
          added.push(id);
        },
      },
    });
  }
  const edits: unknown[] = [];
  const channel = {
    isSendable: () => true,
    send: async (payload: unknown) => {
      edits.push(payload);
      return { edit: async (p: unknown) => void edits.push(p) };
    },
  };
  const guild = {
    id: GUILD,
    ownerId: ACTOR,
    members: { fetch: async () => members, cache: members },
    roles: { cache: { get: () => role, has: () => true } },
    channels: { cache: { get: () => channel } },
  };
  const role = { id: ROLE, toString: () => `<@&${ROLE}>` };
  return { guild, role, added, edits };
}

describe("roles give all", () => {
  it("asks first, then gives the role in batches and reports a finish time and totals", async () => {
    const { guild, role, added, edits } = fakeGuild(26, { leftEvery: 10 });
    let prompt: unknown = null;
    await askGiveAll(async (p) => void (prompt = p), { guild: guild as never, role: role as never, actorId: ACTOR, includeBots: false, channelId: "c" });
    // 26 members, one is a bot.
    assert.match(textOf(prompt), /\*\*25\*\* members/);
    const token = /rolesgiveall:confirm:([\w-]+)/.exec(textOf(prompt))?.[1];
    assert.ok(token);

    // Someone else can't confirm it.
    let otherReply: unknown = null;
    const button = (userId: string, customId: string) => ({
      customId,
      guildId: GUILD,
      guild,
      user: { id: userId, username: "mod" },
      member: { permissions: { has: () => false } },
      inCachedGuild: () => true,
      reply: async (p: unknown) => void (otherReply = p),
      update: async () => undefined,
      editReply: async () => undefined,
    });
    assert.equal(await handleGiveAllButton(button("999", `${GIVE_ALL_PREFIX}confirm:${token}`) as never), true);
    assert.match(textOf(otherReply), /Only the person who ran the command/);

    assert.equal(await handleGiveAllButton(button(ACTOR, `${GIVE_ALL_PREFIX}confirm:${token}`) as never), true);
    for (let i = 0; i < 50 && isGiveAllRunning(GUILD); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(isGiveAllRunning(GUILD), false);

    // Members 1, 11 and 21 left part way; the bot (member 0) was left out.
    assert.equal(added.length, 22);
    const all = edits.map(textOf).join("\n");
    assert.match(all, /Estimated finish: <t:\d+:R>/);
    assert.match(all, /Finished giving/);
    assert.match(textOf(edits.at(-1)), /Given: 22 · Already had it or left: 3/);
  });
});
