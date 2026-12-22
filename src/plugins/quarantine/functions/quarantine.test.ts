import { after, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { ChannelType, Collection, OverwriteType, PermissionFlagsBits as P, PermissionsBitField, type Guild, type GuildMember, type User } from "discord.js";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-quarantine-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../db/client.js");
const { configManager } = await import("../../../config/manager.js");
const { zQuarantineConfig } = await import("../../../config/schemas/quarantine.js");
const { isQuarantined, activeQuarantineCount, resetQuarantineState } = await import("../../../core/quarantineState.js");
const { actorFromMember } = await import("../../../core/actorPermissions.js");
const { parseQuarantineId, quarantineButtonId, quarantineModalId, quarantineNewModalId } = await import("../constants.js");
const { startQuarantine, decideQuarantine, decisionProblem, autoQuarantine, releaseMany } = await import("./service.js");
const { handleMemberAdd, handleMemberUpdate, handleMessage, sweepQuarantines } = await import("./events.js");
const { pauseAutomatic, resumeAutomatic, isPaused } = await import("./safety.js");
const { renderChannelName } = await import("./channel.js");
const { buildModal, buildNewQuarantineModal } = await import("./interactions.js");
const store = await import("./store.js");

const raw = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;
after(() => {
  try {
    raw().close();
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* Windows can hold the file a moment longer */
  }
});

// ── A small stand-in for a Discord server that works out permissions the way Discord does ──

let nextId = 500000000000000000n;
const id = () => String(++nextId);
type Overwrite = { id: string; type: OverwriteType; allow: PermissionsBitField; deny: PermissionsBitField };
type OverwriteInput = { id: string; type?: OverwriteType; allow?: bigint[]; deny?: bigint[] };

function makeServer() {
  const guildId = id();
  const ownerId = id();
  const botId = id();
  const roles = new Collection<string, any>();
  const channels = new Collection<string, any>();
  const members = new Collection<string, any>();
  const users = new Collection<string, any>();
  const calls = { bans: [] as string[], unbans: [] as string[], kicks: [] as string[], timeouts: [] as number[], dms: [] as string[] };
  let botTop = 0;

  const addRole = (name: string, permissions: bigint[] = [], extra: object = {}): any => {
    const role: any = { id: id(), name, position: roles.size, managed: false, permissions: new PermissionsBitField(permissions), hexColor: "#000000", ...extra };
    Object.defineProperty(role, "guild", { get: () => guild });
    Object.defineProperty(role, "editable", { get: () => !role.managed && role.position < botTop });
    Object.defineProperty(role, "members", { get: () => members.filter((m) => m.roles.cache.has(role.id)) });
    roles.set(role.id, role);
    return role;
  };
  const everyone = addRole("@everyone", [P.ViewChannel, P.SendMessages], { id: guildId });

  const basePermissions = (member: any) => new PermissionsBitField(member.roles.cache.reduce((bits: bigint, role: any) => bits | role.permissions.bitfield, 0n));
  const addChannel = (name: string, options: { type?: ChannelType; parentId?: string | null; overwrites?: OverwriteInput[]; topic?: string } = {}): any => {
    const cache = new Collection<string, Overwrite>();
    for (const o of options.overwrites ?? []) cache.set(o.id, { id: o.id, type: o.type ?? OverwriteType.Role, allow: new PermissionsBitField(o.allow ?? []), deny: new PermissionsBitField(o.deny ?? []) });
    const sent: any[] = [];
    const channel: any = {
      id: id(), name, guild, guildId, type: options.type ?? ChannelType.GuildText, parentId: options.parentId ?? null, topic: options.topic, sent,
      isThread: () => false, isTextBased: () => channel.type === ChannelType.GuildText, isDMBased: () => false, isSendable: () => true,
      permissionOverwrites: {
        cache,
        edit: async (target: string, change: Record<string, boolean | null>) => {
          const entry = cache.get(target) ?? { id: target, type: roles.has(target) ? OverwriteType.Role : OverwriteType.Member, allow: new PermissionsBitField(), deny: new PermissionsBitField() };
          for (const [key, value] of Object.entries(change)) {
            const bit = P[key as keyof typeof P];
            entry.allow = new PermissionsBitField((entry.allow.bitfield & ~bit) | (value === true ? bit : 0n));
            entry.deny = new PermissionsBitField((entry.deny.bitfield & ~bit) | (value === false ? bit : 0n));
          }
          cache.set(target, entry);
        },
        delete: async (target: string) => void cache.delete(target),
      },
      permissionsFor: (member: any) => {
        const base = basePermissions(member).bitfield;
        if (member.id === ownerId || base & P.Administrator) return new PermissionsBitField(PermissionsBitField.All);
        const apply = (bits: bigint, o?: Overwrite) => (o ? (bits & ~o.deny.bitfield) | o.allow.bitfield : bits);
        let bits = apply(base, cache.get(guildId));
        let allow = 0n;
        let deny = 0n;
        for (const roleId of member.roles.cache.keys()) {
          const o = roleId === guildId ? undefined : cache.get(roleId);
          if (o) { allow |= o.allow.bitfield; deny |= o.deny.bitfield; }
        }
        bits = apply((bits & ~deny) | allow, cache.get(member.id));
        return new PermissionsBitField(bits);
      },
      send: async (payload: any) => {
        const message = { id: id(), payload, pin: async () => null, components: payload.components ?? [], edit: async (next: any) => void (message.payload = next), startThread: async () => null };
        sent.push(message);
        return message;
      },
      messages: { fetch: async (messageId: string) => sent.find((m) => m.id === messageId) ?? null },
      setName: async (next: string) => void (channel.name = next),
      delete: async () => void channels.delete(channel.id),
    };
    channels.set(channel.id, channel);
    return channel;
  };

  const addMember = (username: string, roleIds: string[] = [], options: { id?: string; createdTimestamp?: number } = {}): any => {
    const userId = options.id ?? id();
    const createdTimestamp = options.createdTimestamp ?? Date.now() - 400 * 86_400_000;
    const user: any = users.get(userId) ?? {
      id: userId, username, bot: false, createdTimestamp, createdAt: new Date(createdTimestamp),
      displayAvatarURL: () => "https://cdn.discordapp.com/a.png", defaultAvatarURL: "https://cdn.discordapp.com/embed/avatars/0.png",
      send: async (payload: unknown) => { calls.dms.push(JSON.stringify(payload)); return {}; },
    };
    users.set(userId, user);
    const member: any = { id: userId, user, guild, client, displayName: username, voice: { channelId: null }, displayAvatarURL: user.displayAvatarURL, joinedAt: new Date() };
    const setRoles = (ids: Iterable<string>) => (member.roles.cache = new Collection([guildId, ...ids].map((r) => [r, roles.get(r)])));
    member.roles = {
      set: async (ids: string[]) => { setRoles(ids); return member; },
      add: async (role: any) => { setRoles([...member.roles.cache.keys(), typeof role === "string" ? role : role.id]); return member; },
      get highest() { return member.roles.cache.reduce((top: any, role: any) => (role.position > top.position ? role : top), everyone); },
    };
    setRoles(roleIds);
    Object.defineProperty(member, "permissions", { get: () => (userId === ownerId ? new PermissionsBitField(PermissionsBitField.All) : basePermissions(member)) });
    for (const key of ["manageable", "kickable", "bannable", "moderatable"]) Object.defineProperty(member, key, { get: () => userId !== ownerId && member.roles.highest.position < botTop });
    member.kick = async () => { calls.kicks.push(userId); members.delete(userId); };
    member.timeout = async (ms: number) => void calls.timeouts.push(ms);
    members.set(userId, member);
    return member;
  };

  const client: any = {
    user: { id: botId, username: "Dreamliner", displayAvatarURL: () => "" },
    users: { fetch: async (userId: string) => users.get(userId) ?? null, cache: users },
    channels: { fetch: async (channelId: string) => channels.get(channelId) ?? null, cache: channels },
    emojis: { cache: new Collection() },
    guilds: { cache: new Collection() },
  };
  const guild: any = {
    id: guildId, name: "Northwind", ownerId, client, iconURL: () => null, memberCount: 10,
    roles: { cache: roles, everyone, create: async (o: any) => { const role = addRole(o.name, o.permissions); role.position = 0.5; return role; } },
    channels: {
      cache: channels,
      fetch: async (channelId: string) => channels.get(channelId) ?? null,
      create: async (o: any) => addChannel(o.name, { type: o.type, parentId: o.parent, overwrites: o.permissionOverwrites, topic: o.topic }),
    },
    members: {
      cache: members,
      fetch: async (query: any) => { const found = members.get(typeof query === "string" ? query : query.user); if (!found) throw new Error("Unknown Member"); return found; },
      ban: async (userId: string) => { calls.bans.push(userId); members.delete(userId); },
      unban: async (userId: string) => void calls.unbans.push(userId),
    },
    fetchAuditLogs: async () => ({ entries: new Collection() }),
  };
  client.guilds.cache.set(guildId, guild);

  const helper = addRole("Member", [P.ViewChannel]);
  const booster = addRole("Booster", [], { managed: true });
  const moderator = addRole("Moderator", [P.ViewChannel, P.ModerateMembers, P.KickMembers, P.BanMembers, P.ManageRoles, P.ManageMessages]);
  const admin = addRole("Admin", [P.Administrator]);
  const botRole = addRole("Dreamliner", [P.Administrator, P.ManageRoles, P.ManageChannels, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ViewChannel, P.SendMessages, P.AttachFiles, P.EmbedLinks, P.ReadMessageHistory]);
  botTop = botRole.position;
  addMember("owner", [], { id: ownerId });
  guild.members.me = addMember("Dreamliner", [botRole.id], { id: botId });

  addChannel("general");
  const boosters = addChannel("booster-lounge", { overwrites: [{ id: guildId, deny: [P.ViewChannel] }, { id: booster.id, allow: [P.ViewChannel] }] });
  const rules = addChannel("rules");
  const review = addChannel("quarantine-review", { overwrites: [{ id: guildId, deny: [P.ViewChannel] }, { id: moderator.id, allow: [P.ViewChannel] }] });
  const visibleTo = (member: any) => channels.filter((c) => c.permissionsFor(member).has(P.ViewChannel)).map((c) => c.name as string).sort();
  return { guild: guild as Guild, roles: { helper, booster, moderator, admin }, channels: { boosters, rules, review }, addMember, addChannel, visibleTo, calls, members };
}

let server: ReturnType<typeof makeServer>;
let settings: Record<string, any>;
mock.method(configManager, "getEffectiveConfig", async () => ({
  plugins: { quarantine: { enabled: true, config: zQuarantineConfig.parse(settings) }, infractions: { enabled: true, config: { notify: {} } }, appeals: { enabled: false } },
  emojis: {},
  logging: { events: {} },
}));

const begin = (member: any, extra: object = {}) => startQuarantine({ guild: server.guild, user: member.user as User, member: member as GuildMember, source: "automod", reason: "Nudity in a picture", ...extra });

beforeEach(() => {
  server = makeServer();
  settings = { review: { channel_id: server.channels.review.id } };
  resetQuarantineState();
});

describe("quarantine", () => {
  it("leaves only the member's own channel visible, including past a role that can't be removed", async () => {
    const member = server.addMember("sam", [server.roles.helper.id, server.roles.booster.id]);
    assert.ok(server.visibleTo(member).includes("booster-lounge"));
    const result = await begin(member);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(server.visibleTo(member), ["under-review-sam"]);
    assert.deepEqual(result.record.roleIds, [server.roles.helper.id]);
    assert.equal(server.channels.review.sent.length, 1);
    assert.ok(result.record.caseId);
    assert.ok(isQuarantined(server.guild.id, member.id));
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    assert.ok(server.visibleTo(mod).includes("under-review-sam"), "staff who see the review channel see the private one");
    assert.deepEqual(server.visibleTo(server.addMember("other", [server.roles.helper.id])), ["general", "rules"], "nobody else loses or gains anything");
  });

  it("gives everything back on release and removes the channel", async () => {
    const member = server.addMember("sam", [server.roles.helper.id, server.roles.booster.id]);
    const before = server.visibleTo(member);
    const started = await begin(member);
    assert.ok(started.ok);
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    const result = await decideQuarantine(server.guild, started.record.id, { decision: "release", reviewerId: mod.id, reason: "Looks fine" });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(server.visibleTo(member), before);
    assert.ok(member.roles.cache.has(server.roles.helper.id));
    assert.equal(result.record.status, "released");
    assert.equal(activeQuarantineCount(server.guild.id), 0);
    assert.equal(server.channels.boosters.permissionOverwrites.cache.has(member.id), false);
    assert.equal((await decideQuarantine(server.guild, started.record.id, { decision: "ban", reviewerId: mod.id, reason: null })).ok, false, "can't be decided twice");
    assert.deepEqual(server.calls.bans, []);
  });

  it("keeps chosen channels readable but not writable", async () => {
    settings.roles = { visible_channels: [server.channels.rules.id] };
    const member = server.addMember("sam", [server.roles.helper.id]);
    assert.ok((await begin(member)).ok);
    assert.deepEqual(server.visibleTo(member), ["rules", "under-review-sam"]);
    assert.equal(server.channels.rules.permissionsFor(member).has(P.SendMessages), false);
  });

  it("makes one quarantine out of several hits at once", async () => {
    const member = server.addMember("sam", [server.roles.helper.id]);
    const results = await Promise.all([begin(member), begin(member), begin(member)]);
    assert.equal(new Set(results.map((r) => (r.ok ? r.record.id : null))).size, 1);
    assert.equal(results.filter((r) => r.ok && r.already).length, 2);
    assert.equal(server.channels.review.sent.length, 1);
  });

  it("takes away roles given during the review and hands them back at the end", async () => {
    const member = server.addMember("sam");
    const started = await begin(member);
    assert.ok(started.ok);
    await member.roles.add(server.roles.helper.id);
    await handleMemberUpdate(member);
    assert.equal(member.roles.cache.has(server.roles.helper.id), false);
    assert.deepEqual(server.visibleTo(member), ["under-review-sam"]);
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    await decideQuarantine(server.guild, started.record.id, { decision: "release", reviewerId: mod.id, reason: null });
    assert.ok(member.roles.cache.has(server.roles.helper.id));
  });

  it("puts someone who leaves and rejoins straight back in", async () => {
    const member = server.addMember("sam", [server.roles.helper.id]);
    const started = await begin(member);
    assert.ok(started.ok);
    store.updateQuarantine(started.record.id, { leftAt: new Date() });
    server.members.delete(member.id);
    const back = server.addMember("sam", [], { id: member.id });
    await handleMemberAdd(back);
    assert.deepEqual(server.visibleTo(back), ["under-review-sam"]);
    assert.equal(store.getQuarantine(server.guild.id, started.record.id)?.leftAt, null);
  });

  it("never quarantines staff, exempt roles, admins or the owner by accident", async () => {
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    assert.equal((await begin(mod)).ok, false);
    assert.ok((await begin(mod, { source: "incident_response" })).ok, "a hacked staff account can still be stopped");
    settings.exempt_roles = [server.roles.helper.id];
    assert.equal((await begin(server.addMember("vip", [server.roles.helper.id]))).ok, false);
    assert.equal((await begin(server.members.get(server.guild.ownerId), { source: "incident_response" })).ok, false);
    settings.roles = { keep_roles: [server.roles.admin.id] };
    const admin = await begin(server.addMember("boss", [server.roles.admin.id]), { source: "incident_response" });
    assert.ok(!admin.ok && admin.error.includes("Administrator"));
  });

  it("falls back to a timeout when it can't go through", async () => {
    settings.roles = { role_id: "999999999999999999" };
    const member = server.addMember("sam", [server.roles.helper.id]);
    const outcome = await autoQuarantine({ guild: server.guild, user: member.user, member, source: "automod", reason: "Spam" });
    assert.equal(outcome.caseType, "tempmute");
    assert.equal(server.calls.timeouts.length, 1);
    assert.ok(member.roles.cache.has(server.roles.helper.id));
    settings.fallback = "none";
    assert.equal((await autoQuarantine({ guild: server.guild, user: member.user, member, source: "automod", reason: "Spam" })).caseType, null);
  });

  it("refuses a role that ordinary members already have", async () => {
    settings.roles = { role_id: server.roles.helper.id };
    for (let i = 0; i < 12; i++) server.addMember(`m${i}`, [server.roles.helper.id]);
    const result = await begin(server.addMember("sam"));
    assert.ok(!result.ok && result.error.includes("already have"));
  });

  it("reviewers can only do what they could do themselves", async () => {
    const member = server.addMember("sam", [server.roles.helper.id]);
    const started = await begin(member);
    assert.ok(started.ok);
    const config = zQuarantineConfig.parse(settings);
    const problem = (actor: any, decision: any, record = started.record) => decisionProblem(server.guild, config, record, actorFromMember(actor), decision);
    const plain = server.addMember("plain", [server.roles.helper.id]);
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    assert.match(problem(plain, "ban") ?? "", /Ban Members/);
    assert.equal(problem(plain, "release"), null);
    assert.equal(problem(mod, "ban"), null);
    assert.match(problem(member, "release") ?? "", /your own/);
    const hackedAdmin = { ...started.record, roleIds: [server.roles.admin.id] };
    assert.match(problem(mod, "release", hackedAdmin) ?? "", /@Admin/);
    assert.match(problem(mod, "ban", hackedAdmin) ?? "", /at or above yours/);
  });

  it("bans, and stays open when Discord refuses", async () => {
    const member = server.addMember("sam", [server.roles.helper.id]);
    const started = await begin(member);
    assert.ok(started.ok);
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    const ban = server.guild.members.ban;
    (server.guild.members as any).ban = async () => { throw new Error("Missing Permissions"); };
    assert.equal((await decideQuarantine(server.guild, started.record.id, { decision: "ban", reviewerId: mod.id, reason: null })).ok, false);
    assert.ok(isQuarantined(server.guild.id, member.id));
    server.guild.members.ban = ban;
    assert.ok((await decideQuarantine(server.guild, started.record.id, { decision: "ban", reviewerId: mod.id, reason: null })).ok);
    assert.deepEqual(server.calls.bans, [member.id]);
  });

  it("can release someone who left, and returns their roles when they come back", async () => {
    const member = server.addMember("sam", [server.roles.helper.id]);
    const started = await begin(member);
    assert.ok(started.ok);
    server.members.delete(member.id);
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    assert.ok((await decideQuarantine(server.guild, started.record.id, { decision: "release", reviewerId: mod.id, reason: null })).ok);
    const back = server.addMember("sam", [], { id: member.id });
    await handleMemberAdd(back);
    assert.ok(back.roles.cache.has(server.roles.helper.id));
  });

  it("quarantines brand new accounts when asked to", async () => {
    settings.joins = { new_accounts: { enabled: true, max_age: "1d" } };
    const fresh = server.addMember("new", [], { createdTimestamp: Date.now() - 3_600_000 });
    const old = server.addMember("old");
    await handleMemberAdd(fresh);
    await handleMemberAdd(old);
    assert.ok(isQuarantined(server.guild.id, fresh.id));
    assert.equal(isQuarantined(server.guild.id, old.id), false);
  });

  it("keeps the conversation, text only", async () => {
    const member = server.addMember("sam");
    const started = await begin(member);
    assert.ok(started.ok);
    const message = { id: id(), guild: server.guild, channelId: started.record.channelId, author: member.user, member, content: "It wasn't me", attachments: { size: 2 }, createdAt: new Date() };
    await handleMessage(message as any);
    const [saved] = store.listMessages(started.record.id);
    assert.deepEqual([saved?.content, saved?.attachments, saved?.fromMember], ["It wasn't me", 2, true]);
  });

  it("never shows a caught profile picture on the review", async () => {
    const member = server.addMember("sam");
    assert.ok((await begin(member, { source: "avatar" })).ok);
    const post = JSON.stringify(server.channels.review.sent[0].payload);
    assert.ok(!post.includes("/a.png"));
  });

  it("lists open ones first and counts by status", async () => {
    const mod = server.addMember("mod", [server.roles.moderator.id]);
    const first = await begin(server.addMember("a"));
    const second = await begin(server.addMember("b"));
    assert.ok(first.ok && second.ok);
    await decideQuarantine(server.guild, first.record.id, { decision: "kick", reviewerId: mod.id, reason: null });
    const all = store.listQuarantines(server.guild.id, { status: null, source: null, q: "", limit: 10, offset: 0 });
    assert.deepEqual(all.rows.map((r) => r.id), [second.record.id, first.record.id]);
    assert.equal(all.counts.active, 1);
    assert.equal(all.counts.kicked, 1);
    assert.equal(store.listQuarantines(server.guild.id, { status: "closed", source: null, q: "a", limit: 10, offset: 0 }).total, 1);
  });

  describe("what they can see afterwards", () => {
    const release = async (member: any, during?: (record: any) => unknown) => {
      const started = await begin(member);
      assert.ok(started.ok, JSON.stringify(started));
      await during?.(started.record);
      const mod = server.addMember("mod", [server.roles.moderator.id]);
      const result = await decideQuarantine(server.guild, started.record.id, { decision: "release", reviewerId: mod.id, reason: null });
      assert.ok(result.ok, JSON.stringify(result));
    };

    it("never opens a channel they couldn't see before", async () => {
      server.addChannel("staff-only", { overwrites: [{ id: server.guild.id, deny: [P.ViewChannel] }, { id: server.roles.moderator.id, allow: [P.ViewChannel] }] });
      const member = server.addMember("sam", [server.roles.helper.id, server.roles.booster.id]);
      // Blocked from one channel by name, let into another by name.
      const blocked = server.addChannel("blocked", { overwrites: [{ id: member.id, type: OverwriteType.Member, deny: [P.ViewChannel, P.SendMessages] }] });
      server.addChannel("invited", { overwrites: [{ id: server.guild.id, deny: [P.ViewChannel] }, { id: member.id, type: OverwriteType.Member, allow: [P.ViewChannel, P.SendMessages] }] });
      const before = server.visibleTo(member);
      assert.deepEqual(before, ["booster-lounge", "general", "invited", "rules"]);
      await release(member, () => assert.deepEqual(server.visibleTo(member), ["under-review-sam"]));
      assert.deepEqual(server.visibleTo(member), before);
      assert.equal(blocked.permissionOverwrites.cache.get(member.id)?.deny.has(P.SendMessages), true, "their own setting is untouched");
    });

    it("leaves a channel alone when staff changed it during the review", async () => {
      const member = server.addMember("sam", [server.roles.helper.id]);
      const invited = server.addChannel("invited", { overwrites: [{ id: server.guild.id, deny: [P.ViewChannel] }, { id: member.id, type: OverwriteType.Member, allow: [P.ViewChannel] }] });
      await release(member, () => invited.permissionOverwrites.delete(member.id));
      assert.equal(server.visibleTo(member).includes("invited"), false, "staff took their invite away, so it stays away");
    });

    it("keeps other settings staff put on them during the review", async () => {
      const member = server.addMember("sam", [server.roles.booster.id]);
      await release(member, () => server.channels.boosters.permissionOverwrites.edit(member.id, { SendMessages: false }));
      const own = server.channels.boosters.permissionOverwrites.cache.get(member.id);
      assert.ok(server.visibleTo(member).includes("booster-lounge"));
      assert.equal(own?.deny.has(P.SendMessages), true);
    });

    it("gives back roles that only restrict, even when roles aren't returned", async () => {
      settings.roles = { restore: false };
      const muted = await server.guild.roles.create({ name: "No rules channel", permissions: [] });
      await server.channels.rules.permissionOverwrites.edit(muted.id, { ViewChannel: false });
      const member = server.addMember("sam", [server.roles.helper.id, muted.id]);
      const before = server.visibleTo(member);
      await release(member);
      assert.deepEqual(server.visibleTo(member), before);
      assert.equal(member.roles.cache.has(muted.id), true);
      assert.equal(member.roles.cache.has(server.roles.helper.id), false);
    });
  });

  describe("safety", () => {
    const auto = (member: any) => autoQuarantine({ guild: server.guild, user: member.user, member, source: "automod", reason: "Spam" });
    const texts = () => server.channels.review.sent.map((message: any) => JSON.stringify(message.payload));

    it("stops by itself when too many happen at once, even in one burst", async () => {
      settings.safety = { auto_limit: 3 };
      settings.fallback = "none";
      const people = Array.from({ length: 8 }, (_, i) => server.addMember(`p${i}`));
      await Promise.all(people.map(auto));
      assert.equal(people.filter((m) => isQuarantined(server.guild.id, m.id)).length, 3);
      assert.ok(isPaused(server.guild.id));
      assert.equal(texts().filter((t: string) => t.includes("Automatic quarantines are paused")).length, 1, "staff are told once");
      const mod = server.addMember("mod", [server.roles.moderator.id]);
      assert.ok((await begin(people[6], { source: "manual", actorId: mod.id })).ok, "staff still can by hand");
      resumeAutomatic(server.guild.id);
      await auto(people[7]);
      assert.ok(isQuarantined(server.guild.id, people[7].id), "counts from zero once it's back on");
    });

    it("limits how many one staff member can do, but not the owner", async () => {
      settings.safety = { staff_limit: 2 };
      const mod = server.addMember("mod", [server.roles.moderator.id]);
      const by = (actorId: string, name: string) => begin(server.addMember(name), { source: "manual", actorId });
      assert.ok((await by(mod.id, "a")).ok && (await by(mod.id, "b")).ok);
      const third = await by(mod.id, "c");
      assert.ok(!third.ok && third.error.includes("limit"));
      for (const name of ["d", "e", "f"]) assert.ok((await by(server.guild.ownerId, name)).ok);
    });

    it("trial mode touches nobody and says so", async () => {
      settings.safety = { trial: true };
      const member = server.addMember("sam", [server.roles.helper.id]);
      const before = server.visibleTo(member);
      const outcome = await auto(member);
      await auto(member);
      assert.equal(outcome.caseType, null);
      assert.deepEqual(server.visibleTo(member), before);
      assert.equal(server.calls.timeouts.length, 0, "no fallback either");
      assert.equal(texts().length, 1);
      assert.ok(texts()[0]!.includes("Trial"));
    });

    it("never removes anyone on the clock unless staff had a fair chance", async () => {
      settings.deadline = { after: "1d", action: "ban" };
      const member = server.addMember("sam");
      const started = await begin(member);
      assert.ok(started.ok);
      const due = (ms = 1_000) => store.updateQuarantine(started.record.id, { expiresAt: new Date(Date.now() - ms) });
      const sweep = () => sweepQuarantines(server.guild.client);
      due(); pauseAutomatic(server.guild.id, server.guild.ownerId); await sweep();
      assert.deepEqual(server.calls.bans, [], "not while paused");
      resumeAutomatic(server.guild.id);
      due(5 * 3_600_000); await sweep();
      assert.deepEqual(server.calls.bans, [], "not when the bot was offline at the time");
      due(); store.updateQuarantine(started.record.id, { reviewMessageId: null }); await sweep();
      assert.deepEqual(server.calls.bans, [], "not when staff were never told");
      assert.ok(store.getQuarantine(server.guild.id, started.record.id)?.reviewMessageId, "tells them instead");
      due(); await sweep();
      assert.deepEqual(server.calls.bans, [member.id]);
    });

    it("releases everyone automatic at once, but not staff roles the releaser couldn't give", async () => {
      const mod = server.addMember("mod", [server.roles.moderator.id]);
      const [a, b, c] = ["a", "b", "c"].map((name) => server.addMember(name, [server.roles.helper.id]));
      const boss = server.addMember("boss", [server.roles.admin.id]);
      await begin(a); await begin(b);
      await begin(c, { source: "manual", actorId: mod.id });
      await begin(boss, { source: "incident_response" });
      const result = await releaseMany(server.guild, mod.id, "automatic");
      assert.ok(result.ok && result.count === 3);
      assert.equal((await releaseMany(server.guild, mod.id, "all")).ok, false, "one run at a time");
      for (let i = 0; i < 200 && !texts().some((t: string) => t.includes("Released together")); i++) await new Promise((r) => setTimeout(r, 25));
      const held = [a, b, c, boss].map((m) => isQuarantined(server.guild.id, m.id));
      assert.deepEqual(held, [false, false, true, true]);
    });
  });

  it("reads its own button and form ids", () => {
    assert.deepEqual(parseQuarantineId(quarantineButtonId("ban", 7)), { kind: "button", action: "ban", id: 7 });
    assert.deepEqual(parseQuarantineId(quarantineModalId("note", 7)), { kind: "modal", action: "note", id: 7 });
    assert.deepEqual(parseQuarantineId(quarantineNewModalId("123456789012345678")), { kind: "new", userId: "123456789012345678" });
    for (const bad of ["dl:quar:ban:x", "dl:quar:eat:1", "dl:quar:modal:ban:1:2", "dl:appeal:ban:1"]) assert.equal(parseQuarantineId(bad), null);
  });

  it("builds every form within Discord's limits", async () => {
    const started = await begin(server.addMember("a_very_long_username_of_32_letters"));
    assert.ok(started.ok);
    const config = zQuarantineConfig.parse(settings);
    for (const action of ["release", "timeout", "kick", "softban", "ban", "message", "note", "extend"] as const) buildModal(action, started.record, config).toJSON();
    buildNewQuarantineModal(started.record.userId, started.record.username).toJSON();
  });

  it("names channels safely", () => {
    const record = { id: 3, userId: "1", username: "Sam & Co!" };
    assert.equal(renderChannelName("under-review-{username}", record), "under-review-sam-co");
    assert.equal(renderChannelName("q {id}", record), "q-3");
  });
});
