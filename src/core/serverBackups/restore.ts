/**
 * Putting back the parts of a server backup that aren't roles or channels. Nothing here removes
 * anything, and everything is limited to what the member restoring could do in Discord themselves.
 * Runs inside the restore job (core/serverAutopilot/build.ts).
 */
import { AutoModerationActionType, AutoModerationRuleTriggerType, PermissionFlagsBits, Routes, type Guild } from "discord.js";
import { actorHas, actorRoleProblem, type ActorInfo } from "../actorPermissions.js";
import type { SAStepId } from "../serverAutopilot/types.js";
import { isQuarantined } from "../../core/quarantineState.js";
import { readAsset } from "./assets.js";
import {
  COMMUNITY_FIELDS,
  MEMBERS_MAX,
  RULE_FIELDS,
  EVENT_FIELDS,
  SERVER_FIELDS,
  SERVER_IMAGES,
  allMembers,
  changedServerFields,
  fetchBans,
  matchingRule,
  missingEvents,
  missingExpressions,
  readLiveContents,
  ruleChanged,
  type BackupContents,
  type SavedBan,
  type SavedRule,
} from "./contents.js";
import { expectRestoredBans } from "./quietBans.js";

type Raw = Record<string, unknown>;
export type ListResult = { done: number; failed: number; stopped: boolean };

/** The parts of the restore job these steps use. */
export interface PartJob {
  readonly guild: Guild;
  created: number;
  updated: number;
  items: Record<string, string>;
  begin(id: SAStepId, total: number): void;
  finish(id: SAStepId, note?: string, failed?: boolean): void;
  skip(id: SAStepId, note: string): void;
  problem(id: SAStepId, message: string): void;
  op<T>(id: SAStepId, label: string, fn: () => Promise<T>): Promise<T | null>;
  list<T>(id: SAStepId, items: readonly T[], label: (item: T) => string, fn: (item: T) => Promise<unknown>, options?: { parallel?: number; timeoutMs?: number; stopAfter?: number }): Promise<ListResult>;
}

export type PartContext = {
  job: PartJob;
  actor: ActorInfo;
  /** The backup, with every id replaced by the one it has today. */
  contents: BackupContents;
  /** Role ids safe for Discord to hand out by itself on this member's say-so (onboarding). */
  grantable: (ids: string[]) => string[];
};

const REASON = "Dreamliner server backup restore";
/** Discord allows only a few new emojis an hour once a server has added many. */
const SLOW_MS = 45_000;

// ── Server details ──────────────────────────────────────────────────────────

const IMAGE_FEATURES: Record<string, string> = { banner: "BANNER", splash: "INVITE_SPLASH", discovery_splash: "DISCOVERABLE" };
const IMAGE_OPTIONS = { icon: "icon", banner: "banner", splash: "splash", discovery_splash: "discoverySplash" } as const;

export async function restoreServer({ job, contents, grantable }: PartContext): Promise<void> {
  const { guild } = job;
  const { rest } = guild.client;
  const saved = contents.server;
  const live = (await readLiveContents(guild)).server;
  if (!saved || !live) return job.skip("server", saved ? "Discord didn't send the server's details" : "Not in this backup");
  const fields = changedServerFields(saved, live);
  const isLive = (id: unknown): id is string => typeof id === "string" && guild.channels.cache.has(id);

  const features = guild.features as string[];
  const images = SERVER_IMAGES.filter((field) => fields.includes(field) && (!IMAGE_FEATURES[field] || features.includes(IMAGE_FEATURES[field])));
  const channels = fields.filter((field) => field.endsWith("_channel_id") && (saved.settings[field] === null || isLive(saved.settings[field])));
  const plain = fields.filter((field) => field in SERVER_FIELDS && !field.endsWith("_channel_id") && !(SERVER_IMAGES as readonly string[]).includes(field));
  const extras = fields.filter((field) => field === "widget" || field === "welcome" || field === "onboarding");
  job.begin("server", plain.length + images.length + channels.length + extras.length);

  // One at a time, so one that Discord refuses doesn't hold the others back.
  for (const field of [...plain, ...channels]) {
    const ok = await job.op("server", `Couldn't restore the ${SERVER_FIELDS[field]}`, async () => {
      await rest.patch(Routes.guild(guild.id), { body: { [field]: saved.settings[field] }, reason: REASON });
      return true;
    });
    if (ok) job.updated += 1;
  }
  for (const field of images) {
    const hash = saved.settings[field];
    const ok = await job.op("server", `Couldn't restore the ${SERVER_FIELDS[field]}`, async () => {
      const data = hash === null ? null : readAsset(guild.id, saved.files[field]?.file);
      if (hash !== null && !data) throw new Error("The image isn't in this backup.");
      if (field === "icon" && String(hash).startsWith("a_") && !features.includes("ANIMATED_ICON")) throw new Error("Animated icons need more server boosts.");
      const edited = await guild.edit({ [IMAGE_OPTIONS[field]]: data, reason: REASON });
      const now = edited[IMAGE_OPTIONS[field]];
      if (typeof hash === "string" && now) job.items[hash] = now;
      return true;
    });
    if (ok) job.updated += 1;
  }
  if (extras.includes("widget")) {
    const channel = saved.widget!.channel_id;
    await job.op("server", "Couldn't restore the widget", () => rest.patch(Routes.guildWidgetSettings(guild.id), { body: { enabled: saved.widget!.enabled, channel_id: isLive(channel) ? channel : null }, reason: REASON }));
  }
  if (extras.includes("welcome")) {
    const list = (saved.welcome!.welcome_channels as Raw[] | null) ?? [];
    await job.op("server", "Couldn't restore the welcome screen", () =>
      rest.patch(Routes.guildWelcomeScreen(guild.id), { body: { ...saved.welcome, welcome_channels: list.filter((channel) => isLive(channel.channel_id)) }, reason: REASON }),
    );
  }
  if (extras.includes("onboarding")) await job.op("server", "Couldn't restore onboarding", () => restoreOnboarding(guild, saved.onboarding!, isLive, grantable));

  const offline = !live.community && saved.community && [...COMMUNITY_FIELDS].some((field) => saved.settings[field] !== live.settings[field]);
  if (offline) job.problem("server", "This was a Community server when it was backed up. Turn Community on in Server Settings, then restore the server details again to bring back its rules channel, welcome screen and onboarding.");
  job.finish("server", fields.length ? "" : "Already the same");
}

async function restoreOnboarding(guild: Guild, saved: Raw, isLive: (id: unknown) => id is string, grantable: PartContext["grantable"]): Promise<void> {
  const prompts = ((saved.prompts as Raw[] | null) ?? [])
    .map((prompt) => ({
      ...prompt,
      options: ((prompt.options as Raw[] | null) ?? [])
        .map(({ emoji, ...option }) => {
          const icon = emoji as { id?: string | null; name?: string | null; animated?: boolean } | null;
          const custom = icon?.id && guild.emojis.cache.has(icon.id) ? icon.id : null;
          return {
            ...option,
            channel_ids: ((option.channel_ids as string[] | null) ?? []).filter(isLive),
            // Answering a question gives these roles, so only ones the member restoring could give.
            role_ids: grantable((option.role_ids as string[] | null) ?? []),
            ...(custom ? { emoji_id: custom, emoji_animated: Boolean(icon?.animated) } : icon?.name && !icon.id ? { emoji_name: icon.name } : {}),
          };
        })
        .filter((option) => option.channel_ids.length || option.role_ids.length),
    }))
    .filter((prompt) => prompt.options.length > 0);
  await guild.client.rest.put(Routes.guildOnboarding(guild.id), {
    body: { ...saved, prompts, default_channel_ids: ((saved.default_channel_ids as string[] | null) ?? []).filter(isLive) },
    reason: REASON,
  });
}

// ── Emojis, stickers and sounds ─────────────────────────────────────────────

const image = (guild: Guild, file: string): Buffer => {
  const data = readAsset(guild.id, file);
  if (!data) throw new Error("The file isn't in this backup.");
  return data;
};

export async function restoreExpressions({ job, contents }: PartContext): Promise<void> {
  const { guild } = job;
  const live = await readLiveContents(guild);
  const emojis = missingExpressions(contents.emojis, live.emojis);
  const stickers = missingExpressions(contents.stickers, live.stickers);
  const sounds = missingExpressions(contents.sounds, live.sounds);
  job.begin("expressions", emojis.length + stickers.length + sounds.length);
  const options = { timeoutMs: SLOW_MS };

  const results = [
    await job.list("expressions", emojis, (emoji) => `Couldn't add :${emoji.name}:`, async (emoji) => {
      const roles = emoji.roles.filter((id) => guild.roles.cache.has(id));
      const made = await guild.emojis.create({ attachment: image(guild, emoji.file), name: emoji.name, ...(roles.length ? { roles } : {}), reason: REASON });
      job.items[emoji.id] = made.id;
      job.created += 1;
    }, options),
    await job.list("expressions", stickers, (sticker) => `Couldn't add the sticker ${sticker.name}`, async (sticker) => {
      const made = await guild.stickers.create({ file: { attachment: image(guild, sticker.file), name: sticker.file }, name: sticker.name, tags: sticker.tags, description: sticker.description, reason: REASON });
      job.items[sticker.id] = made.id;
      job.created += 1;
    }, options),
    await job.list("expressions", sounds, (sound) => `Couldn't add the sound ${sound.name}`, async (sound) => {
      const data = image(guild, sound.file);
      const custom = sound.emojiId && guild.emojis.cache.has(sound.emojiId) ? sound.emojiId : (sound.emojiId && job.items[sound.emojiId]) || null;
      const made = await guild.soundboardSounds.create({
        file: data,
        contentType: data.subarray(0, 4).toString("latin1") === "OggS" ? "audio/ogg" : "audio/mpeg",
        name: sound.name,
        volume: sound.volume,
        ...(custom ? { emojiId: custom } : sound.emojiName && !sound.emojiId ? { emojiName: sound.emojiName } : {}),
        reason: REASON,
      });
      job.items[sound.id] = made.soundId;
      job.created += 1;
    }, options),
  ];
  const done = results.reduce((sum, result) => sum + result.done, 0);
  const wanted = emojis.length + stickers.length + sounds.length;
  job.finish("expressions", wanted ? "" : "Nothing was missing", wanted > 0 && done === 0);
}

// ── Discord AutoMod ─────────────────────────────────────────────────────────

export async function restoreRules({ job, actor, contents }: PartContext): Promise<void> {
  const { guild } = job;
  const { rest } = guild.client;
  const live = (await rest.get(Routes.guildAutoModerationRules(guild.id))) as SavedRule[];
  const work = (contents.automod ?? []).map((rule) => ({ rule, current: matchingRule(rule, live) })).filter(({ rule, current }) => !current || ruleChanged(rule, current));
  job.begin("automod", work.length);
  for (const { rule, current } of work) {
    const ok = await job.op("automod", `Couldn't restore the rule ${rule.name}`, async () => {
      const actions = ((rule.actions as Array<{ type: number; metadata?: { channel_id?: string } }> | null) ?? []).filter(
        (action) => action.type !== AutoModerationActionType.SendAlertMessage || guild.channels.cache.has(action.metadata?.channel_id ?? ""),
      );
      if (!actions.length) throw new Error("The channel it sends alerts to is gone.");
      if (actions.some((action) => action.type === AutoModerationActionType.Timeout) && !actorHas(actor, PermissionFlagsBits.ModerateMembers)) throw new Error("It times members out, so you need Timeout Members.");
      const body: Raw = {
        ...Object.fromEntries(RULE_FIELDS.map((field) => [field, rule[field]])),
        actions,
        exempt_roles: ((rule.exempt_roles as string[] | null) ?? []).filter((id) => guild.roles.cache.has(id)),
        exempt_channels: ((rule.exempt_channels as string[] | null) ?? []).filter((id) => guild.channels.cache.has(id)),
      };
      if (rule.trigger_type === AutoModerationRuleTriggerType.Spam) delete body.trigger_metadata;
      if (current) {
        delete body.trigger_type;
        await rest.patch(Routes.guildAutoModerationRule(guild.id, current.id), { body, reason: REASON });
        job.updated += 1;
      } else {
        const made = (await rest.post(Routes.guildAutoModerationRules(guild.id), { body, reason: REASON })) as { id: string };
        job.items[rule.id] = made.id;
        job.created += 1;
      }
      return true;
    });
    if (ok && current && current.id !== rule.id) job.items[rule.id] = current.id;
  }
  job.finish("automod", work.length ? "" : "Already the same");
}

// ── Events ──────────────────────────────────────────────────────────────────

export async function restoreEvents({ job, contents }: PartContext): Promise<void> {
  const { guild } = job;
  const events = missingEvents(contents.events, (await readLiveContents(guild)).events, Date.now());
  job.begin("events", events.length);
  for (const event of events) {
    await job.op("events", `Couldn't restore the event ${event.name}`, async () => {
      const cover = readAsset(guild.id, event.file);
      const body = {
        ...Object.fromEntries(EVENT_FIELDS.filter((field) => event[field] !== null).map((field) => [field, event[field]])),
        ...(cover ? { image: `data:image/png;base64,${cover.toString("base64")}` } : {}),
      };
      const made = (await guild.client.rest.post(Routes.guildScheduledEvents(guild.id), { body, reason: REASON })) as { id: string };
      job.items[event.id] = made.id;
      job.created += 1;
    });
  }
  job.finish("events", events.length ? "" : "No upcoming events were missing");
}

// ── Members' roles ──────────────────────────────────────────────────────────

/**
 * Gives members the roles they lost because the role was deleted. Only roles a restore made again:
 * a role that still exists was taken from someone on purpose, so it isn't handed back.
 */
export async function restoreMemberRoles({ job, contents, actor }: PartContext, remade: Readonly<Record<string, string>>): Promise<void> {
  const { guild } = job;
  const targets = [...new Set(Object.values(remade).filter((id) => guild.roles.cache.has(id)))];
  if (!targets.length) return job.skip("members", "No deleted roles were made again, so nobody lost any");
  // Staff roles too, since the member could hand these out themselves: below their highest role and
  // with no permission they don't have.
  const top = guild.members.me?.roles.highest.position ?? 0;
  const allowed = new Set(
    targets.filter((id) => {
      const role = guild.roles.cache.get(id)!;
      return role.position < top && !actorRoleProblem(actor, { id, name: role.name, position: role.position, managed: role.managed, permissions: role.permissions.bitfield }, guild.id);
    }),
  );
  if (!allowed.size) return job.skip("members", "The roles made again aren't ones you can give");

  const members = await allMembers(guild);
  const work = (contents.members ?? []).flatMap((saved) => {
    const member = members.get(saved.userId);
    // Quarantined members get theirs back when they're let out.
    if (!member || isQuarantined(guild.id, member.id)) return [];
    const roles = saved.roles.map((id) => remade[id]).filter((id): id is string => Boolean(id && allowed.has(id) && !member.roles.cache.has(id)));
    return roles.length ? [{ member, roles: [...new Set(roles)] }] : [];
  });
  job.begin("members", work.length);
  const result = await job.list("members", work, ({ member }) => `Couldn't give ${member.user.username} their roles`, async ({ member, roles }) => {
    for (const role of roles) await member.roles.add(role, REASON);
  }, { parallel: 5, stopAfter: 25 });
  job.updated += result.done;
  job.finish("members", work.length ? `${result.done.toLocaleString("en-GB")} ${result.done === 1 ? "member has" : "members have"} their roles back` : "Everyone already has theirs", work.length > 0 && result.done === 0);
}

// ── Bans ────────────────────────────────────────────────────────────────────

const BAN_BATCH = 200;

/** Bans people the backup had banned. Anyone who is in the server now was let back in, so they're left alone. */
export async function restoreBans({ job, contents }: PartContext): Promise<void> {
  const { guild } = job;
  const banned = new Set((await fetchBans(guild, 50_000)).map((ban) => ban.userId));
  const wanted = (contents.bans ?? []).filter((ban) => !banned.has(ban.userId) && ban.userId !== guild.ownerId);

  const here = new Set<string>();
  if (guild.memberCount <= MEMBERS_MAX) for (const id of (await allMembers(guild)).keys()) here.add(id);
  else for (let i = 0; i < wanted.length; i += 100) for (const id of (await guild.members.fetch({ user: wanted.slice(i, i + 100).map((ban) => ban.userId) })).keys()) here.add(id);

  const missing = wanted.filter((ban) => !here.has(ban.userId));
  const batches = banBatches(missing);
  job.begin("bans", missing.length ? batches.length : 0);
  let done = 0;
  const result = await job.list("bans", batches, (batch) => `Couldn't ban ${batch.ids.length} ${batch.ids.length === 1 ? "person" : "people"}`, async (batch) => {
    expectRestoredBans(guild.id, batch.ids);
    const { bannedUsers } = await guild.bans.bulkCreate(batch.ids, { deleteMessageSeconds: 0, reason: (batch.reason || REASON).slice(0, 400) });
    done += bannedUsers.length;
  }, { stopAfter: 5 });
  job.updated += done;
  const kept = wanted.length - missing.length;
  job.finish(
    "bans",
    [missing.length ? `${done.toLocaleString("en-GB")} of ${missing.length.toLocaleString("en-GB")} put back` : "None were missing", kept ? `${kept} left alone because they're in the server now` : ""].filter(Boolean).join(", "),
    result.failed > 0 && done === 0,
  );
}

/** Discord bans up to 200 people at once, with one reason for all of them. */
export function banBatches(bans: readonly SavedBan[]): Array<{ reason: string; ids: string[] }> {
  const byReason = new Map<string, string[]>();
  for (const ban of bans) byReason.set(ban.reason, [...(byReason.get(ban.reason) ?? []), ban.userId]);
  const out: Array<{ reason: string; ids: string[] }> = [];
  for (const [reason, ids] of byReason) for (let i = 0; i < ids.length; i += BAN_BATCH) out.push({ reason, ids: ids.slice(i, i + BAN_BATCH) });
  return out;
}
