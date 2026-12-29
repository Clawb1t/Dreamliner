/**
 * What a server backup holds besides roles and channels: the server's own details, emojis, stickers
 * and sounds, Discord AutoMod rules, upcoming events, who has which role, and the ban list. Read
 * mostly as Discord sends it, so it can be sent back the same way. Messages are never part of it.
 */
import { Routes, type Guild } from "discord.js";
import { getLogger } from "../logger.js";
import { saveAssets, type AssetRequest } from "./assets.js";

const log = getLogger("backups");

export const MEMBERS_MAX = 50_000;
export const BANS_MAX = 10_000;
const MEMBERS_WAIT_MS = 25_000;
const DOWNLOAD_MS = 20_000;

type Raw = Record<string, unknown>;

export type SavedEmoji = { id: string; name: string; animated: boolean; roles: string[]; file: string };
export type SavedSticker = { id: string; name: string; description: string; tags: string; file: string };
export type SavedSound = { id: string; name: string; volume: number; emojiId: string | null; emojiName: string | null; file: string };
export type SavedEvent = Raw & { id: string; name: string; scheduled_start_time: string; file?: string };
export type SavedRule = Raw & { id: string; name: string; trigger_type: number };
export type SavedServer = {
  settings: Raw;
  /** Image field → saved file. */
  files: Record<string, { file: string }>;
  community: boolean;
  widget: Raw | null;
  welcome: Raw | null;
  onboarding: Raw | null;
};
export type SavedMember = { userId: string; roles: string[] };
export type SavedBan = { userId: string; reason: string };

export type BackupContents = {
  server?: SavedServer;
  emojis?: SavedEmoji[];
  stickers?: SavedSticker[];
  sounds?: SavedSound[];
  automod?: SavedRule[];
  events?: SavedEvent[];
  members?: SavedMember[];
  bans?: SavedBan[];
};
export type ContentKey = keyof BackupContents;
export const CONTENT_KEYS: readonly ContentKey[] = ["server", "emojis", "stickers", "sounds", "automod", "events", "members", "bans"];

export type ContentsSummary = {
  counts: Partial<Record<ContentKey, number>>;
  /** What couldn't be saved, in words. */
  missed: string[];
};

export function countsOf(contents: BackupContents): ContentsSummary["counts"] {
  const counts: ContentsSummary["counts"] = {};
  for (const key of CONTENT_KEYS) {
    const value = contents[key];
    if (value) counts[key] = Array.isArray(value) ? value.length : 1;
  }
  return counts;
}

/** Fields of the server itself, with what people call them. Images are saved as files alongside. */
export const SERVER_FIELDS: Record<string, string> = {
  name: "name",
  description: "description",
  icon: "icon",
  banner: "banner",
  splash: "invite background",
  discovery_splash: "discovery image",
  verification_level: "verification level",
  default_message_notifications: "default notifications",
  explicit_content_filter: "media filter",
  afk_channel_id: "inactive channel",
  afk_timeout: "inactive timeout",
  system_channel_id: "system messages channel",
  system_channel_flags: "system messages",
  rules_channel_id: "rules channel",
  public_updates_channel_id: "community updates channel",
  safety_alerts_channel_id: "safety alerts channel",
  preferred_locale: "language",
  premium_progress_bar_enabled: "boost progress bar",
};
export const SERVER_IMAGES = ["icon", "banner", "splash", "discovery_splash"] as const;
/** Only settable while the server is a Community server. */
export const COMMUNITY_FIELDS: ReadonlySet<string> = new Set(["description", "rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id", "preferred_locale"]);

export const RULE_FIELDS = ["name", "event_type", "trigger_type", "trigger_metadata", "actions", "enabled", "exempt_roles", "exempt_channels"] as const;
export const EVENT_FIELDS = ["name", "description", "scheduled_start_time", "scheduled_end_time", "privacy_level", "entity_type", "channel_id", "entity_metadata", "recurrence_rule"] as const;

const pick = (raw: Raw, keys: readonly string[]): Raw => Object.fromEntries(keys.map((key) => [key, raw[key] ?? null]));

/** Everyone in the server: from memory when it's (nearly) all there, since Discord limits asking for the full list. */
export async function allMembers(guild: Guild) {
  if (guild.members.cache.size >= guild.memberCount) return guild.members.cache;
  return guild.members.fetch({ time: MEMBERS_WAIT_MS });
}

export async function fetchBans(guild: Guild, max: number): Promise<SavedBan[]> {
  const bans: SavedBan[] = [];
  let after = "0";
  while (bans.length < max) {
    const page = (await guild.client.rest.get(Routes.guildBans(guild.id), { query: new URLSearchParams({ limit: "1000", after }) })) as Array<{ reason: string | null; user: { id: string } }>;
    for (const ban of page) bans.push({ userId: ban.user.id, reason: ban.reason ?? "" });
    if (page.length < 1000) break;
    after = page[page.length - 1]!.user.id;
  }
  return bans.slice(0, max);
}

async function readServer(guild: Guild, assets: AssetRequest[]): Promise<SavedServer> {
  const { rest } = guild.client;
  const raw = (await rest.get(Routes.guild(guild.id))) as Raw;
  const features = Array.isArray(raw.features) ? (raw.features as string[]) : [];
  const optional = (route: `/${string}`) => (rest.get(route) as Promise<Raw>).catch(() => null);
  const [widget, welcome, onboarding] = await Promise.all([
    optional(Routes.guildWidgetSettings(guild.id)),
    features.includes("COMMUNITY") ? optional(Routes.guildWelcomeScreen(guild.id)) : null,
    features.includes("COMMUNITY") ? optional(Routes.guildOnboarding(guild.id)) : null,
  ]);
  const files: SavedServer["files"] = {};
  for (const field of SERVER_IMAGES) {
    const hash = raw[field];
    if (typeof hash !== "string") continue;
    const animated = hash.startsWith("a_") && (field === "icon" || field === "banner");
    const options = { extension: animated ? "gif" : "png", size: 1024, forceStatic: !animated } as const;
    const url = { icon: () => rest.cdn.icon(guild.id, hash, options), banner: () => rest.cdn.banner(guild.id, hash, options), splash: () => rest.cdn.splash(guild.id, hash, { extension: "png", size: 2048 }), discovery_splash: () => rest.cdn.discoverySplash(guild.id, hash, { extension: "png", size: 2048 }) }[field]();
    const file = `server-${hash}.${animated ? "gif" : "png"}`;
    files[field] = { file };
    assets.push({ file, url });
  }
  return {
    settings: pick(raw, Object.keys(SERVER_FIELDS)),
    files,
    community: features.includes("COMMUNITY"),
    widget: widget && pick(widget, ["enabled", "channel_id"]),
    welcome: welcome && { enabled: features.includes("WELCOME_SCREEN_ENABLED"), ...pick(welcome, ["description", "welcome_channels"]) },
    onboarding: onboarding && pick(onboarding, ["prompts", "default_channel_ids", "enabled", "mode"]),
  };
}

function readEmojis(guild: Guild, assets: AssetRequest[]): SavedEmoji[] {
  const { cdn } = guild.client.rest;
  return [...guild.emojis.cache.values()]
    .filter((emoji) => !emoji.managed)
    .map((emoji) => {
      const extension = emoji.animated ? "gif" : "png";
      const file = `emoji-${emoji.id}.${extension}`;
      assets.push({ file, url: cdn.emoji(emoji.id, extension) });
      return { id: emoji.id, name: emoji.name ?? "emoji", animated: Boolean(emoji.animated), roles: [...emoji.roles.cache.keys()], file };
    });
}

function readStickers(guild: Guild, assets: AssetRequest[]): SavedSticker[] {
  return [...guild.stickers.cache.values()].map((sticker) => {
    // 1 PNG, 2 APNG, 3 Lottie, 4 GIF.
    const file = `sticker-${sticker.id}.${sticker.format === 3 ? "json" : sticker.format === 4 ? "gif" : "png"}`;
    assets.push({ file, url: sticker.url });
    return { id: sticker.id, name: sticker.name, description: sticker.description ?? "", tags: sticker.tags ?? "", file };
  });
}

async function readSounds(guild: Guild, assets: AssetRequest[]): Promise<SavedSound[]> {
  const { rest } = guild.client;
  const { items } = (await rest.get(Routes.guildSoundboardSounds(guild.id))) as { items: Array<{ sound_id: string; name: string; volume: number; emoji_id: string | null; emoji_name: string | null }> };
  return items.map((sound) => {
    const file = `sound-${sound.sound_id}.bin`;
    assets.push({ file, url: rest.cdn.soundboardSound(sound.sound_id) });
    return { id: sound.sound_id, name: sound.name, volume: sound.volume, emojiId: sound.emoji_id, emojiName: sound.emoji_name, file };
  });
}

async function readRules(guild: Guild): Promise<SavedRule[]> {
  const rules = (await guild.client.rest.get(Routes.guildAutoModerationRules(guild.id))) as Raw[];
  return rules.map((rule) => ({ id: String(rule.id), ...pick(rule, RULE_FIELDS) }) as SavedRule);
}

async function readEvents(guild: Guild, assets: AssetRequest[]): Promise<SavedEvent[]> {
  const { rest } = guild.client;
  const events = (await rest.get(Routes.guildScheduledEvents(guild.id))) as Raw[];
  return events.map((event) => {
    const saved = { id: String(event.id), ...pick(event, EVENT_FIELDS) } as SavedEvent;
    if (typeof event.image === "string") {
      saved.file = `event-${event.image}.png`;
      assets.push({ file: saved.file, url: rest.cdn.guildScheduledEventCover(saved.id, event.image, { extension: "png", size: 1024 }) });
    }
    return saved;
  });
}

async function readMembers(guild: Guild): Promise<SavedMember[]> {
  const members = await allMembers(guild);
  return [...members.values()]
    .map((member) => ({ userId: member.id, roles: [...member.roles.cache.values()].filter((role) => role.id !== guild.id && !role.managed).map((role) => role.id) }))
    .filter((member) => member.roles.length > 0);
}

/** What the server has now, for comparing with a backup: no files, member lists or bans. */
export async function readLiveContents(guild: Guild): Promise<BackupContents> {
  const [server, sounds, automod, events] = await Promise.all([
    readServer(guild, []).catch(() => undefined),
    readSounds(guild, []).catch(() => undefined),
    readRules(guild).catch(() => undefined),
    readEvents(guild, []).catch(() => undefined),
  ]);
  return { server, emojis: readEmojis(guild, []), stickers: readStickers(guild, []), sounds, automod, events };
}

/** Role icons to save with the rest of the files. */
export type RoleIcon = { roleId: string; hash: string; file: string };

/** Everything a new backup saves. A part Discord won't hand over is left out and named in `missed`. */
export async function collectContents(guild: Guild, roleIcons: RoleIcon[]): Promise<{ contents: BackupContents; missed: string[]; files: string[] }> {
  const missed: string[] = [];
  const assets: AssetRequest[] = roleIcons.map((icon) => ({ file: icon.file, url: guild.client.rest.cdn.roleIcon(icon.roleId, icon.hash, { extension: "png", size: 256 }) }));
  const part = async <T>(what: string, needs: string | null, read: () => Promise<T> | T): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (needs && (code === 50013 || code === 50001)) missed.push(`${what}: Dreamliner needs ${needs}.`);
      else {
        log.warn(`Couldn't read ${what} for a backup of ${guild.id}:`, error);
        missed.push(`${what}: Discord didn't send them in time. Back up again to include them.`);
      }
      return undefined;
    }
  };
  const [server, emojis, stickers, sounds, automod, events, members, bans] = await Promise.all([
    part("Server details", null, () => readServer(guild, assets)),
    part("Emojis", null, () => readEmojis(guild, assets)),
    part("Stickers", null, () => readStickers(guild, assets)),
    part("Sounds", null, () => readSounds(guild, assets)),
    part("Discord AutoMod rules", "Manage Server", () => readRules(guild)),
    part("Events", "View Channels", () => readEvents(guild, assets)),
    guild.memberCount > MEMBERS_MAX ? undefined : part("Who has which role", null, () => readMembers(guild)),
    part("Bans", "Ban Members", () => fetchBans(guild, BANS_MAX + 1)),
  ]);
  if (guild.memberCount > MEMBERS_MAX) missed.push(`Who has which role: only saved for servers with up to ${MEMBERS_MAX.toLocaleString("en-GB")} members.`);
  if (bans && bans.length > BANS_MAX) {
    bans.length = BANS_MAX;
    missed.push(`Bans: only the first ${BANS_MAX.toLocaleString("en-GB")} are saved.`);
  }

  const have = await saveAssets(guild.id, assets, Date.now() + DOWNLOAD_MS);
  const lost = assets.filter((asset) => !have.has(asset.file)).length;
  if (lost) missed.push(`${lost} ${lost === 1 ? "image or sound" : "images or sounds"} couldn't be downloaded. Back up again to include ${lost === 1 ? "it" : "them"}.`);
  return { contents: { server, emojis, stickers, sounds, automod, events, members, bans }, missed, files: [...have] };
}

// ── Comparing ───────────────────────────────────────────────────────────────

export type ContentKind = "server" | "emoji" | "sticker" | "sound" | "automod" | "event";
export type ContentDifference = { kind: ContentKind; name: string; changes: string[] };

/** JSON with sorted keys, so the same thing always reads the same. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)) ?? "null";
}

/** Rule kinds a server can only have one of: spam, word presets, mention spam, member profiles. */
const SINGLE_RULES: ReadonlySet<number> = new Set([3, 4, 5, 6]);

/** The live rule a saved one belongs to: the same rule, or the only one of its kind. */
export function matchingRule(rule: SavedRule, live: readonly SavedRule[]): SavedRule | null {
  return live.find((other) => other.id === rule.id) ?? live.find((other) => (SINGLE_RULES.has(rule.trigger_type) ? other.trigger_type === rule.trigger_type : other.trigger_type === rule.trigger_type && other.name === rule.name)) ?? null;
}

/** Same id, or (for ones made again by hand) the same name. */
const isThere = (item: { id: string; name: string }, live: ReadonlyArray<{ id: string; name: string }>) => live.some((other) => other.id === item.id || other.name === item.name);

export const missingExpressions = <T extends { id: string; name: string }>(saved: readonly T[] | undefined, live: ReadonlyArray<{ id: string; name: string }> | undefined): T[] =>
  saved && live ? saved.filter((item) => !isThere(item, live)) : [];

const upcoming = (event: SavedEvent, now: number) => Date.parse(event.scheduled_start_time) > now;
export const missingEvents = (saved: readonly SavedEvent[] | undefined, live: readonly SavedEvent[] | undefined, now: number): SavedEvent[] =>
  saved && live ? saved.filter((event) => upcoming(event, now) && !live.some((other) => other.id === event.id || (other.name === event.name && Date.parse(other.scheduled_start_time) === Date.parse(event.scheduled_start_time)))) : [];

export const ruleChanged = (saved: SavedRule, live: SavedRule): boolean => RULE_FIELDS.some((field) => stable(saved[field]) !== stable(live[field]));

/** Onboarding without the ids Discord gives each question and answer. */
function onboardingShape(raw: Raw | null): string {
  const prompts = Array.isArray(raw?.prompts) ? (raw.prompts as Raw[]) : [];
  return stable({
    ...raw,
    prompts: prompts.map(({ id: _id, options, ...prompt }) => ({ ...prompt, options: (Array.isArray(options) ? (options as Raw[]) : []).map(({ id: _option, ...option }) => option) })),
  });
}

/** Names of the server fields that differ (keys of SERVER_FIELDS, plus widget, welcome and onboarding). */
export function changedServerFields(saved: SavedServer, live: SavedServer): string[] {
  const fields = Object.keys(SERVER_FIELDS).filter((field) => stable(saved.settings[field] ?? null) !== stable(live.settings[field] ?? null) && (live.community || !COMMUNITY_FIELDS.has(field)));
  if (saved.widget && stable(saved.widget) !== stable(live.widget)) fields.push("widget");
  if (live.community && saved.welcome && stable(saved.welcome) !== stable(live.welcome)) fields.push("welcome");
  if (live.community && saved.onboarding && onboardingShape(saved.onboarding) !== onboardingShape(live.onboarding)) fields.push("onboarding");
  return fields;
}

const FIELD_WORDS: Record<string, string> = { ...SERVER_FIELDS, widget: "widget", welcome: "welcome screen", onboarding: "onboarding" };

/** How the server's contents differ from a backup's (already translated to today's ids). */
export function compareContents(saved: BackupContents, live: BackupContents, now = Date.now()): { missing: ContentDifference[]; changed: ContentDifference[] } {
  const gone = (kind: ContentKind) => (item: { name: string }) => ({ kind, name: item.name, changes: [] as string[] });
  const missing = [
    ...missingExpressions(saved.emojis, live.emojis).map(gone("emoji")),
    ...missingExpressions(saved.stickers, live.stickers).map(gone("sticker")),
    ...missingExpressions(saved.sounds, live.sounds).map(gone("sound")),
    ...missingEvents(saved.events, live.events, now).map(gone("event")),
  ];
  const changed: ContentDifference[] = [];
  if (saved.server && live.server) {
    const fields = changedServerFields(saved.server, live.server);
    if (fields.length) changed.push({ kind: "server", name: String(live.server.settings.name ?? "Server"), changes: fields.map((field) => FIELD_WORDS[field] ?? field) });
  }
  if (saved.automod && live.automod) {
    for (const rule of saved.automod) {
      const other = matchingRule(rule, live.automod);
      if (!other) missing.push({ kind: "automod", name: rule.name, changes: [] });
      else if (ruleChanged(rule, other)) changed.push({ kind: "automod", name: rule.name, changes: [] });
    }
  }
  return { missing, changed };
}
