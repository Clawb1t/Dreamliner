import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChannelType, Collection, type Guild, type GuildMember, type PermissionsString } from "discord.js";
import { zTicketCategory, type TicketCategory, type TicketPanel } from "../../../config/schemas/tickets.js";
import { addedManagedChannelIds } from "../../../config/managedChannelFields.js";
import {
  THREAD_CHANNEL_PERMISSIONS,
  checkThreadChannel,
  createTicketContainer,
  newThreadChannelProblems,
  threadChannelEntries,
  threadChannelProblemMessage,
} from "./channels.js";

const GUILD_ID = "110000000000000001";
const OTHER_GUILD_ID = "110000000000000002";
const THREAD_CHANNEL = "410000000000000001";
const CATEGORY = "410000000000000002";
const LEGACY_TEXT = "410000000000000003";
const FOREIGN_CHANNEL = "410000000000000004";
const ANNOUNCEMENTS = "410000000000000005";

const me = { id: "bot" } as unknown as GuildMember;
const opener = { id: "210000000000000001", user: { username: "pilot", tag: "pilot" } } as unknown as GuildMember;

type FakeChannel = {
  id: string;
  guildId: string;
  type: ChannelType;
  name: string;
  parentId: string | null;
  missing: PermissionsString[];
  created: string[];
};

function fakeChannel(id: string, type: ChannelType, opts: Partial<FakeChannel> = {}) {
  const channel: FakeChannel & Record<string, unknown> = {
    id,
    guildId: GUILD_ID,
    type,
    name: `chan-${id.slice(-1)}`,
    parentId: null,
    missing: [],
    created: [],
    ...opts,
  };
  channel.permissionsFor = () => ({ missing: (perms: readonly PermissionsString[]) => perms.filter((p) => channel.missing.includes(p)) });
  if (type !== ChannelType.GuildCategory) {
    channel.threads = {
      create: async (o: { name: string }) => {
        channel.created.push(o.name);
        return { id: `thread-in-${id}`, members: { add: async () => null } };
      },
    };
  }
  return channel;
}

function fakeGuild(channels: Array<ReturnType<typeof fakeChannel>>): Guild {
  const all = new Collection(channels.map((c) => [c.id, c] as const));
  const inGuild = all.filter((c) => c.guildId === GUILD_ID);
  return {
    id: GUILD_ID,
    client: { channels: { cache: all, fetch: async (id: string) => all.get(id) ?? null } },
    members: { me, fetchMe: async () => me },
    channels: { cache: inGuild, fetch: async (id: string) => inGuild.get(id) ?? null },
    roles: { fetch: async () => null, everyone: { id: GUILD_ID } },
  } as unknown as Guild;
}

function category(overrides: Partial<TicketCategory> = {}): TicketCategory {
  return zTicketCategory.parse({
    id: "11111111-1111-4111-8111-111111111111",
    label: "Support",
    category_channel_id: CATEGORY,
    mode: "thread",
    ...overrides,
  });
}

describe("ticket thread channel check", () => {
  it("accepts a text channel with every permission", () => {
    const check = checkThreadChannel(fakeChannel(THREAD_CHANNEL, ChannelType.GuildText), me);
    assert.equal(check.ok, true);
  });

  it("reports a missing channel", () => {
    const check = checkThreadChannel(null, me);
    assert.deepEqual(check, { ok: false, problem: { code: "missing" } });
  });

  it("rejects channels that can't hold private threads", () => {
    for (const type of [ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildCategory, ChannelType.GuildVoice]) {
      const check = checkThreadChannel(fakeChannel(THREAD_CHANNEL, type, { name: "news" }), me);
      assert.deepEqual(check, { ok: false, problem: { code: "not_text", channelName: "news" } });
    }
  });

  it("lists the permissions Dreamliner is missing, by their Discord names", () => {
    const channel = fakeChannel(THREAD_CHANNEL, ChannelType.GuildText, { name: "help", missing: ["CreatePrivateThreads", "SendMessagesInThreads"] });
    const check = checkThreadChannel(channel, me);
    assert.equal(check.ok, false);
    if (check.ok) return;
    assert.deepEqual(check.problem, { code: "missing_permissions", channelName: "help", missing: ["Create Private Threads", "Send Messages in Threads"] });
    assert.equal(
      threadChannelProblemMessage(check.problem),
      "Dreamliner is missing Create Private Threads and Send Messages in Threads in #help, so it can't create private ticket threads there.",
    );
  });

  it("treats an unknown bot member as missing everything", () => {
    const check = checkThreadChannel(fakeChannel(THREAD_CHANNEL, ChannelType.GuildText), null);
    assert.equal(check.ok, false);
    if (check.ok || check.problem.code !== "missing_permissions") return assert.fail("expected missing permissions");
    assert.equal(check.problem.missing.length, THREAD_CHANNEL_PERMISSIONS.length);
  });
});

describe("ticket thread channel resolution", () => {
  it("creates the thread in the chosen thread channel, not the category", async () => {
    const thread = fakeChannel(THREAD_CHANNEL, ChannelType.GuildText);
    const legacy = fakeChannel(LEGACY_TEXT, ChannelType.GuildText, { parentId: CATEGORY });
    const guild = fakeGuild([thread, legacy, fakeChannel(CATEGORY, ChannelType.GuildCategory)]);
    const result = await createTicketContainer(guild, category({ thread_channel_id: THREAD_CHANNEL }), opener, 7, []);
    assert.deepEqual(result, { ok: true, container: { channelId: THREAD_CHANNEL, threadId: `thread-in-${THREAD_CHANNEL}`, mode: "thread" } });
    assert.deepEqual(thread.created, ["ticket-7"]);
    assert.deepEqual(legacy.created, []);
  });

  it("falls back to the first text channel in the category when no thread channel is set", async () => {
    const legacy = fakeChannel(LEGACY_TEXT, ChannelType.GuildText, { parentId: CATEGORY });
    const guild = fakeGuild([fakeChannel(CATEGORY, ChannelType.GuildCategory), legacy]);
    const result = await createTicketContainer(guild, category(), opener, 3, []);
    assert.deepEqual(result, { ok: true, container: { channelId: LEGACY_TEXT, threadId: `thread-in-${LEGACY_TEXT}`, mode: "thread" } });
  });

  it("keeps using a category_channel_id that already points at a text channel", async () => {
    const legacy = fakeChannel(LEGACY_TEXT, ChannelType.GuildText);
    const guild = fakeGuild([legacy]);
    const result = await createTicketContainer(guild, category({ category_channel_id: LEGACY_TEXT }), opener, 4, []);
    assert.equal(result.ok && result.container.channelId, LEGACY_TEXT);
  });

  it("ignores thread_channel_id in channel mode", async () => {
    const created: unknown[] = [];
    const guild = fakeGuild([fakeChannel(THREAD_CHANNEL, ChannelType.GuildText)]);
    (guild as unknown as { channels: { create: (o: unknown) => Promise<unknown> } }).channels.create = async (o) => {
      created.push(o);
      return { id: "new-channel" };
    };
    const result = await createTicketContainer(guild, category({ mode: "channel", thread_channel_id: THREAD_CHANNEL }), opener, 5, []);
    assert.deepEqual(result, { ok: true, container: { channelId: "new-channel", threadId: null, mode: "channel" } });
    assert.equal((created[0] as { parent: string }).parent, CATEGORY);
  });

  it("refuses a thread channel from another server without falling back", async () => {
    const foreign = fakeChannel(FOREIGN_CHANNEL, ChannelType.GuildText, { guildId: OTHER_GUILD_ID });
    const legacy = fakeChannel(LEGACY_TEXT, ChannelType.GuildText, { parentId: CATEGORY });
    const guild = fakeGuild([foreign, legacy, fakeChannel(CATEGORY, ChannelType.GuildCategory)]);
    const result = await createTicketContainer(guild, category({ thread_channel_id: FOREIGN_CHANNEL }), opener, 6, []);
    assert.deepEqual(result, { ok: false, problem: { code: "missing" } });
    assert.deepEqual(foreign.created, []);
    assert.deepEqual(legacy.created, []);
  });

  it("refuses a thread channel where Dreamliner lacks permissions", async () => {
    const thread = fakeChannel(THREAD_CHANNEL, ChannelType.GuildText, { name: "help", missing: ["ManageThreads"] });
    const result = await createTicketContainer(fakeGuild([thread]), category({ thread_channel_id: THREAD_CHANNEL }), opener, 8, []);
    assert.deepEqual(result, { ok: false, problem: { code: "missing_permissions", channelName: "help", missing: ["Manage Threads"] } });
    assert.deepEqual(thread.created, []);
  });
});

describe("dashboard save checks", () => {
  const panel = (categories: TicketCategory[]) => ({ id: "p", name: "Help", categories }) as unknown as TicketPanel;

  it("only collects thread channels from thread-mode categories", () => {
    const entries = threadChannelEntries({
      panels: [panel([category({ thread_channel_id: THREAD_CHANNEL }), category({ id: "22222222-2222-4222-8222-222222222222", mode: "channel", thread_channel_id: ANNOUNCEMENTS })])],
    });
    assert.deepEqual(entries.map((e) => e.channelId), [THREAD_CHANNEL]);
  });

  it("reports newly picked bad channels and skips ones already saved", async () => {
    const guild = fakeGuild([fakeChannel(ANNOUNCEMENTS, ChannelType.GuildAnnouncement, { name: "news" })]);
    const next = { panels: [panel([category({ thread_channel_id: ANNOUNCEMENTS })])] };
    const problems = await newThreadChannelProblems(guild, next, { panels: [] });
    assert.deepEqual(problems, ["Support: #news isn't a text channel. Private ticket threads can only be created in a text channel."]);
    assert.deepEqual(await newThreadChannelProblems(guild, next, next), []);
  });

  it("puts a newly picked thread channel through the Manage Channels save check, in thread mode only", () => {
    const config = (mode: string) => ({
      plugins: { tickets: { config: { panels: [{ categories: [{ mode, category_channel_id: "", thread_channel_id: THREAD_CHANNEL }] }] } } },
    });
    assert.deepEqual(addedManagedChannelIds({}, config("thread")), [THREAD_CHANNEL]);
    assert.deepEqual(addedManagedChannelIds({}, config("channel")), []);
  });
});

describe("ticket category schema", () => {
  it("lets a thread-mode category use a thread channel instead of a channel category", () => {
    assert.equal(zTicketCategory.safeParse({ id: "11111111-1111-4111-8111-111111111111", label: "Support", mode: "thread", thread_channel_id: THREAD_CHANNEL }).success, true);
  });

  it("still needs a channel category in channel mode, or when thread mode has no thread channel", () => {
    const base = { id: "11111111-1111-4111-8111-111111111111", label: "Support" };
    assert.equal(zTicketCategory.safeParse({ ...base, mode: "channel", thread_channel_id: THREAD_CHANNEL }).success, false);
    assert.equal(zTicketCategory.safeParse({ ...base, mode: "thread" }).success, false);
  });
});
