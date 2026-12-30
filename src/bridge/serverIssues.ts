import { ChannelType, GuildExplicitContentFilter, GuildFeature, GuildMFALevel, GuildVerificationLevel, PermissionFlagsBits, type Guild, type GuildMember, type Role } from "discord.js";
import { and, count, eq, gte, gt, inArray, isNotNull, isNull, max, ne, or, sql } from "drizzle-orm";
import { CATEGORY_CHANNEL_FIELDS } from "../config/categoryChannelFields.js";
import { GRANTABLE_ROLE_FIELDS } from "../config/grantableRoleFields.js";
import { configManager } from "../config/manager.js";
import { MANAGED_CHANNEL_FIELDS } from "../config/managedChannelFields.js";
import type { GuildConfig } from "../config/schemas/guild.js";
import { joinList, permissionLabel, permissionLabels, type PermName } from "../core/actorPermissions.js";
import { collectSnowflakeRefs, type SnowflakeRef } from "../core/avia/diagnostics.js";
import { openRequestsForTarget } from "../core/dataDeletion/requests.js";
import { getPluginSettings } from "../core/permissionRoles.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { getPremiumState, type PremiumSaved } from "../core/premiumLapse.js";
import { listBackups } from "../core/serverAutopilot/store.js";
import { getTrackingPause } from "../core/trackingPause.js";
import { getDb } from "../db/client.js";
import {
  blueskyFeeds,
  characters,
  dreamCommandRuns,
  dreamCommands,
  feedSources,
  feedSubscriptions,
  giveaways,
  guildPermissionRoles,
  guildPermissionRoleTargets,
  inboxIgnored,
  incidentLockdowns,
  messageKitSchedules,
  quizzes,
  reactionRoleMappings,
  roleButtonPanels,
} from "../db/schema.js";
import { automationState } from "../plugins/connections/functions/automationStore.js";
import { automationsIn, connectionsIn, getState } from "../plugins/connections/functions/store.js";
import { actionRow } from "../plugins/connections/functions/actionStore.js";
import { MAX_FAILED_RUNS } from "../plugins/giveaways/functions/series.js";
import { getSetup as getQuarantineSetup } from "../plugins/quarantine/functions/store.js";
import { loadTeamControlConfig } from "../plugins/team_control/functions/config.js";
import { configWarnings } from "../plugins/team_control/functions/ranks.js";
import { getDreamlinerOnePublicStatus } from "./dreamlinerOne.js";
import { getOnboardingState } from "./webOnboarding.js";

/**
 * Everything about a server's setup that's broken, about to break or worth finishing, for the
 * inbox's "Needs fixing" list. It only looks: nothing is changed, and nothing is sent to Discord
 * except checking whether a channel Dreamliner can't find has really been deleted.
 *
 *   broken      something that's switched on isn't working
 *   warning     it works, but not fully, or it's a risk
 *   suggestion  nothing's wrong, but the server would be better off with it (never counted)
 */

export type IssueLevel = "broken" | "warning" | "suggestion";

export type ServerIssue = {
  /** Stays the same for the same problem, so ignoring it lasts until it's fixed. */
  key: string;
  level: IssueLevel;
  title: string;
  detail: string;
  /** The plugin it's about, or null when it's about the server itself. */
  plugin: string | null;
  /** Where on the dashboard it's fixed. Null when that's in Discord. */
  link: { section: string; focus?: string } | null;
};

type Config = GuildConfig & Record<string, unknown>;
type Context = { guild: Guild; me: GuildMember; config: Config; enabled: (plugin: string) => boolean; now: number };

const P = PermissionFlagsBits;
const DAY = 86_400_000;

const NAMES: Record<string, string> = {
  activity_rewards: "Activity Rewards",
  applications: "Forms",
  booster_roles: "Booster Roles",
  companion_channels: "Companion Channels",
  dream_commands: "Custom Commands",
  impersonation: "Impersonation Detection",
  incident_response: "Incident Response",
  invite_tracker: "Invite Tracker",
  message_kits: "Message Kits",
  raid_mesh: "Raid Defense Mesh",
  reaction_roles: "Reaction Roles",
  role_buttons: "Role Buttons",
  role_panels: "Role Panels",
  scam_protect: "Scam Protect",
  social: "Notifications",
  team_control: "Team Control",
  tts: "Text to Speech",
  welcome_message: "Welcomer",
};
export const pluginName = (key: string): string => NAMES[key] ?? key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

const short = (text: string, max = 60) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "A, B and 3 more" */
const some = (names: string[], max = 4) => (names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : joinList(names));
const page = (plugin: string, view?: string) => ({ section: `plugin:${plugin}${view ? `/${view}` : ""}` });

// ── Channels and roles that settings point at ───────────────────────────────

/** A field list's paths ("a.*.b") against a setting's path with its list positions left out ("a.b"). */
function fieldMatcher(fields: readonly string[]): (plugin: string, path: string) => boolean {
  const patterns = fields.map((field) => new RegExp(`^${field.replace(/\./g, "\\.").replace(/\\\.\*/g, "(?:\\.[^.]+)?")}(?:\\.role)?$`));
  return (plugin, path) => patterns.some((pattern) => pattern.test(`${plugin}.${path}`));
}
const givesRole = fieldMatcher(GRANTABLE_ROLE_FIELDS);
const managesChannel = fieldMatcher(MANAGED_CHANNEL_FIELDS);
const onlyListens = fieldMatcher(CATEGORY_CHANNEL_FIELDS);
/** Lists that let someone or somewhere through, or leave it out. A deleted entry there does no harm. */
const HARMLESS = /ignor|exempt|exclu|bypass|allow|block|deny|trusted|visible|immune|whitelist|blacklist/;

/** The config with everything that's switched off inside it left out. */
export function onlyEnabled(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(onlyEnabled);
  if (!value || typeof value !== "object") return value;
  if ((value as { enabled?: unknown }).enabled === false) return null;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, onlyEnabled(child)]));
}

const withoutIndexes = (path: string) =>
  path
    .split(".")
    .filter((part) => !/^\d+$/.test(part))
    .join(".");

/** "panels.0.categories.1.category_channel_id" as "Support › Billing › category channel". */
export function describePath(config: unknown, path: string): string {
  const words: string[] = [];
  let at: unknown = config;
  for (const part of path.split(".")) {
    at = at && typeof at === "object" ? (at as Record<string, unknown>)[part] : undefined;
    if (/^\d+$/.test(part)) {
      const item = (at ?? {}) as Record<string, unknown>;
      const name = [item.name, item.label, item.title].find((v): v is string => typeof v === "string" && v.trim() !== "");
      words.pop();
      words.push(name ? short(name.trim(), 40) : `no. ${Number(part) + 1}`);
    } else words.push(part.replace(/_ids?$/, "").replace(/_/g, " "));
  }
  // A list of roles whose entries hold the role itself: "roles", not "roles › role".
  if (words.length > 1 && words.at(-2) === `${words.at(-1)}s`) words.pop();
  return words.join(" › ");
}

/** Channels Discord has confirmed are gone, so they're only asked about now and then. */
const goneUntil = new Map<string, { gone: boolean; until: number }>();

/** Archived threads aren't kept in memory, so a channel that isn't there is checked with Discord first. */
async function isDeleted(guild: Guild, id: string, now: number): Promise<boolean> {
  const hit = goneUntil.get(id);
  if (hit && hit.until > now) return hit.gone;
  let gone = false;
  try {
    gone = !(await guild.channels.fetch(id));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // Anything else (a Discord hiccup, a thread Dreamliner can't open) doesn't prove it's gone.
    if (code !== 10003 && code !== "GuildChannelUnowned") return false;
    gone = true;
  }
  if (goneUntil.size > 5000) goneUntil.clear();
  goneUntil.set(id, { gone, until: now + 10 * 60_000 });
  return gone;
}

type RoleUse = { plugin: string; ids: Set<string> };

/** Why Dreamliner can't give or take a role, or null when it can. */
function roleProblem(guild: Guild, me: GuildMember, role: Role): string | null {
  if (role.id === guild.id) return null;
  if (role.managed) return "It belongs to an app or to boosting, so nobody can give it out. Pick a different role.";
  if (role.position >= me.roles.highest.position) return "It's above Dreamliner's highest role. In Discord, open Server Settings, then Roles, and drag Dreamliner's role above it.";
  return null;
}

async function references({ guild, me, config, enabled, now }: Context): Promise<{ issues: ServerIssue[]; given: RoleUse[] }> {
  const issues: ServerIssue[] = [];
  const given: RoleUse[] = [];
  const sources = Object.keys(config.plugins ?? {})
    .filter(enabled)
    .map((plugin) => ({ plugin, name: pluginName(plugin), config: onlyEnabled(getPluginSettings(config, plugin)) }));

  for (const source of sources) {
    const plugin = source.plugin;
    /** One line per channel or role and what's wrong with it, however many settings use it. */
    const found = new Map<string, { ref: SnowflakeRef; problem: "gone" | "hidden" | "silent" | "role"; name: string | null; detail?: string; places: string[] }>();
    const note = (ref: SnowflakeRef, problem: "gone" | "hidden" | "silent" | "role", name: string | null, detail?: string) => {
      const entry = found.get(`${problem}:${ref.id}`) ?? { ref, problem, name, detail, places: [] };
      const place = describePath(source.config, ref.path);
      if (!entry.places.includes(place)) entry.places.push(place);
      found.set(`${problem}:${ref.id}`, entry);
    };
    const uses: RoleUse = { plugin, ids: new Set() };

    for (const ref of collectSnowflakeRefs(source.config, 600)) {
      const path = withoutIndexes(ref.path);
      if (HARMLESS.test(path) || SAID_BY_OWN_CHECK.test(`${plugin}.${path}`)) continue;
      if (ref.kind === "role") {
        const role = guild.roles.cache.get(ref.id);
        const gives = givesRole(plugin, path);
        if (!role) note(ref, "gone", null);
        else if (gives) {
          uses.ids.add(role.id);
          const problem = roleProblem(guild, me, role);
          if (problem) note(ref, "role", role.name, problem);
        }
        continue;
      }
      const channel = guild.channels.cache.get(ref.id);
      if (!channel) {
        if (await isDeleted(guild, ref.id, now)) note(ref, "gone", null);
        continue;
      }
      // Quarantine and the others with a full check of their own say this better themselves.
      if (OWN_CHECKS.has(plugin)) continue;
      const perms = channel.permissionsFor(me);
      if (!perms?.has(P.ViewChannel)) note(ref, "hidden", channel.name);
      else if (channel.type !== ChannelType.GuildCategory && !channel.isVoiceBased() && channel.isTextBased() && !onlyListens(plugin, path) && !managesChannel(plugin, path)) {
        const missing = [...(perms.has(P.SendMessages) ? [] : ["Send Messages"]), ...(perms.has(P.EmbedLinks) ? [] : ["Embed Links"])];
        if (missing.length) note(ref, "silent", channel.name, missing.join(" and "));
      }
    }
    if (uses.ids.size) given.push(uses);

    for (const { ref, problem, name, detail, places } of found.values()) {
      const where = `Used in: ${some(places, 3)}.`;
      const link = { ...page(plugin), focus: `${plugin}.${withoutIndexes(ref.path).replace(/(^|\.)roles\.role$/, "$1roles")}` };
      const base = { key: `${problem}:${plugin}:${ref.id}`, plugin, link };
      if (problem === "gone") {
        // A role that's only pinged or checked for doesn't stop the rest from working.
        const level = ref.kind === "role" && !givesRole(plugin, withoutIndexes(ref.path)) ? "warning" : "broken";
        issues.push({ ...base, level, title: `A ${ref.kind} used by ${source.name} has been deleted`, detail: `${where} Pick a new one, or clear it.` });
      } else if (problem === "role") {
        issues.push({ ...base, level: "broken", title: `${source.name} can't give out @${short(name!)}`, detail: detail! });
      } else if (problem === "hidden") {
        issues.push({ ...base, level: "broken", title: `${source.name} can't see #${short(name!)}`, detail: `Give Dreamliner View Channel there. ${where}` });
      } else {
        issues.push({ ...base, level: "broken", title: `${source.name} can't post properly in #${short(name!)}`, detail: `Dreamliner needs ${detail} there. ${where}` });
      }
    }
  }
  return { issues, given };
}

/** Where logs are sent, which isn't part of any plugin. */
async function logChannels({ guild, me, config, now }: Context): Promise<ServerIssue[]> {
  const ids = new Map<string, number>();
  const add = (id: unknown) => typeof id === "string" && /^\d{15,25}$/.test(id.trim()) && ids.set(id.trim(), (ids.get(id.trim()) ?? 0) + 1);
  const events = (config.logging?.events ?? {}) as Record<string, boolean>;
  for (const [event, id] of Object.entries(config.logging?.channels ?? {})) if (events[event] !== false) add(id);
  const defaults = [config.moderation_log_channel_id, config.log_channel_id, config.server_log_channel_id];
  defaults.forEach(add);

  const issues: ServerIssue[] = [];
  const link = { section: "logging" };
  for (const id of ids.keys()) {
    const channel = guild.channels.cache.get(id);
    if (!channel) {
      if (await isDeleted(guild, id, now)) {
        issues.push({ key: `gone:logging:${id}`, level: "broken", title: "Logs are being sent to a channel that's been deleted", detail: "Anything that should be logged there is lost. Pick a new channel.", plugin: null, link });
      }
      continue;
    }
    const perms = channel.permissionsFor(me);
    const missing = ([["ViewChannel", P.ViewChannel], ["SendMessages", P.SendMessages], ["EmbedLinks", P.EmbedLinks]] as const).filter(([, flag]) => !perms?.has(flag)).map(([name]) => permissionLabel(name));
    if (missing.length) {
      issues.push({ key: `silent:logging:${id}`, level: "broken", title: `Logs can't be posted in #${short(channel.name)}`, detail: `Dreamliner needs ${joinList(missing)} there.`, plugin: null, link });
    }
  }
  if (!ids.size) {
    issues.push({ key: "setup:logging", level: "suggestion", title: "No log channel is set", detail: "Pick one so your team can see bans, deleted messages and other changes in Discord.", plugin: null, link });
  }
  return issues;
}

// ── Permissions ─────────────────────────────────────────────────────────────

/** Whether a plugin's settings use one of these actions anywhere ("ban", "kick"...). */
function usesAction(config: unknown, names: readonly string[]): boolean {
  if (Array.isArray(config)) return config.some((item) => usesAction(item, names));
  if (!config || typeof config !== "object") return false;
  return Object.entries(config as Record<string, unknown>).some(([key, value]) => {
    if (!/action|punish|decision|response|then/i.test(key)) return usesAction(value, names);
    const flat = Array.isArray(value) ? value : [value];
    return flat.some((item) => typeof item === "string" && names.includes(item)) || usesAction(value, names);
  });
}
const BAN = ["ban", "tempban", "softban"];
const MUTE = ["mute", "timeout", "tempmute"];

type Need = { perm: PermName; when?: (config: unknown) => boolean };
const always = (...perms: PermName[]): Need[] => perms.map((perm) => ({ perm }));
const punishments: Need[] = [
  { perm: "BanMembers", when: (config) => usesAction(config, BAN) },
  { perm: "KickMembers", when: (config) => usesAction(config, ["kick"]) },
  { perm: "ModerateMembers", when: (config) => usesAction(config, MUTE) },
];

/** What each plugin can't do its job without, across the whole server. */
const NEEDS: Record<string, Need[]> = {
  activity_rewards: always("ManageRoles"),
  appeals: always("BanMembers", "ModerateMembers"),
  autodelete: always("ManageMessages"),
  automod: [...always("ManageMessages"), ...punishments],
  autorole: always("ManageRoles"),
  autothreads: always("CreatePublicThreads"),
  booster_roles: always("ManageRoles"),
  companion_channels: always("ManageChannels", "MoveMembers"),
  impersonation: punishments,
  incident_response: punishments,
  infractions: always("BanMembers", "KickMembers", "ModerateMembers"),
  invite_tracker: always("ManageGuild"),
  passport: always("ManageRoles"),
  quarantine: always("ManageRoles", "ManageChannels"),
  raid_mesh: punishments,
  reaction_roles: always("ManageRoles"),
  role_buttons: always("ManageRoles"),
  role_panels: always("ManageRoles"),
  scam_protect: punishments,
  slowmode: always("ManageChannels"),
  team_control: always("ManageRoles"),
};
/** Checks in the plugins' own lists that NEEDS already covers. */
const COVERED_CHECKS = new Set(["enabled", "manage_roles", "unban", "unmute"]);

function permissions({ guild, me, config, enabled }: Context): ServerIssue[] {
  const missing = new Map<PermName, string[]>();
  for (const [plugin, needs] of Object.entries(NEEDS)) {
    if (!enabled(plugin)) continue;
    const settings = onlyEnabled(getPluginSettings(config, plugin));
    for (const { perm, when } of needs) {
      if (me.permissions.has(P[perm]) || (when && !when(settings))) continue;
      missing.set(perm, [...(missing.get(perm) ?? []), pluginName(plugin)]);
    }
  }
  const issues = [...missing].map(([perm, plugins]): ServerIssue => ({
    key: `permission:${perm}`,
    level: "broken",
    title: `Dreamliner needs ${permissionLabel(perm)}`,
    detail: `${some(plugins)} can't work properly without it. In Discord, open Server Settings, then Roles, and switch it on for Dreamliner's role.`,
    plugin: null,
    link: null,
  }));
  if (!me.permissions.has(P.ViewAuditLog)) {
    issues.push({ key: "permission:ViewAuditLog", level: "warning", title: "Dreamliner needs View Audit Log", detail: "Without it, logs can't say who made a change, and nuke detection can't tell who's behind one.", plugin: null, link: null });
  }
  if (me.roles.highest.position <= 1 && guild.roles.cache.size > 3) {
    issues.push({ key: "server:role_position", level: "warning", title: "Dreamliner's role is at the bottom of the list", detail: "It can't manage anyone with a role above its own. In Discord, open Server Settings, then Roles, and drag it higher.", plugin: null, link: null });
  }
  return issues;
}

// ── Plugins with a check of their own ───────────────────────────────────────

const OWN_CHECKS = new Set(["passport", "appeals", "quarantine"]);
/** Settings those checks already look at, so the same problem isn't listed twice. */
const SAID_BY_OWN_CHECK = /^(?:passport\.|appeals\.review\.channel_id$|quarantine\.review\.channel_id$|quarantine\.roles\.role_id$)/;
/** The checks are worded as things that should be true. These say what's wrong instead. */
const CHECK_TITLES: Record<string, string> = {
  "passport:channel": "Passport's verify channel isn't working",
  "passport:unverified_role": "Passport's unverified role isn't working",
  "passport:grant_roles": "Passport's reward roles aren't working",
  "passport:gate": "Passport isn't holding new members back properly",
  "passport:kick": "Passport can't kick people who don't verify",
  "passport:nickname": "Passport can't set nicknames",
  "appeals:review_channel": "Appeals has no working review channel",
  "appeals:threads": "Appeals can't start discussion threads",
  "appeals:invite": "Appeals can't invite people back",
  "quarantine:roles": "Quarantine can't take and return roles",
  "quarantine:channels": "Quarantine can't hide channels",
  "quarantine:review_channel": "Quarantine has no working review channel",
  "quarantine:decisions": "Quarantine can't carry out every decision",
  "quarantine:position": "Some roles are out of Quarantine's reach",
  "quarantine:safety": "Quarantine is in trial mode",
};
const plain = (text: string) => text.replace(/\*\*/g, "").replace(/→/g, "›");

async function ownChecks({ guild, config, enabled }: Context): Promise<ServerIssue[]> {
  const issues: ServerIssue[] = [];
  const add = (plugin: string, id: string, label: string, detail: string, level: IssueLevel) =>
    issues.push({ key: `check:${plugin}:${id}`, level, title: CHECK_TITLES[`${plugin}:${id}`] ?? `${pluginName(plugin)}: ${label.charAt(0).toLowerCase()}${label.slice(1)}`, detail: plain(detail), plugin, link: page(plugin) });

  if (enabled("passport")) {
    const { runPassportDiagnostics } = await import("./webPassport.js");
    for (const check of (await runPassportDiagnostics(guild)).checks) {
      if (check.status !== "ok" && !COVERED_CHECKS.has(check.id)) add("passport", check.id, check.label, check.detail, check.status === "fail" ? "broken" : "suggestion");
    }
  }
  if (enabled("appeals")) {
    const { appealDiagnostics } = await import("./webAppeals.js");
    const { checks } = await appealDiagnostics(guild);
    const noChannel = checks.some((check) => check.id === "review_channel" && !check.ok);
    for (const check of checks) {
      // Without the channel there's nowhere to start a thread: that's one problem, not two.
      if (check.ok || COVERED_CHECKS.has(check.id) || (check.id === "threads" && noChannel)) continue;
      add("appeals", check.id, check.label, check.detail, "warning");
    }
  }
  if (enabled("quarantine")) {
    const { quarantineDiagnostics } = await import("./webQuarantine.js");
    const me = guild.members.me;
    const setup = getQuarantineSetup(guild.id);
    for (const check of (await quarantineDiagnostics(guild)).checks) {
      if (check.ok || (check.id === "safety" && setup.pausedAt)) continue;
      if ((check.id === "roles" && !me?.permissions.has(P.ManageRoles)) || (check.id === "channels" && !me?.permissions.has(P.ManageChannels))) continue;
      // Leaving owners and admins above Dreamliner is normal, so this is only worth knowing.
      add("quarantine", check.id, check.label, check.detail, check.id === "position" || check.id === "safety" ? "suggestion" : "warning");
    }
    if (setup.pausedAt) {
      issues.push({
        key: `quarantine:paused:${setup.pausedAt.getTime()}`,
        level: "warning",
        title: "Automatic quarantines are paused",
        detail: setup.pausedReason ? plain(setup.pausedReason) : "Nobody is quarantined automatically until they're switched back on.",
        plugin: "quarantine",
        link: page("quarantine", "safety"),
      });
    }
  }
  if (enabled("team_control")) {
    const seen = new Set<string>();
    for (const warning of configWarnings(guild, loadTeamControlConfig(config))) {
      // The ones about Manage Roles and deleted or out of reach roles are found above.
      if (/Manage Roles|no longer exists|above Dreamliner/.test(warning) || seen.has(warning)) continue;
      seen.add(warning);
      issues.push({ key: `team_control:${short(warning, 80)}`, level: "warning", title: "Team Control isn't fully set up", detail: warning, plugin: "team_control", link: page("team_control") });
    }
  }
  return issues;
}

// ── Things that have stopped working ────────────────────────────────────────

function failures({ guild, config, enabled, now }: Context): ServerIssue[] {
  const db = getDb();
  const issues: ServerIssue[] = [];
  const gid = guild.id;

  if (enabled("social")) {
    const subs = db
      .select({ id: feedSubscriptions.id, channelId: feedSubscriptions.channelId, title: feedSources.title, type: feedSources.type, failCount: feedSources.failCount, lastError: feedSources.lastError, disabledReason: feedSources.disabledReason })
      .from(feedSubscriptions)
      .innerJoin(feedSources, eq(feedSources.id, feedSubscriptions.sourceId))
      .where(and(eq(feedSubscriptions.guildId, gid), eq(feedSubscriptions.enabled, true)))
      .all();
    for (const sub of subs) {
      const name = short(sub.title || sub.type);
      if (sub.disabledReason) issues.push({ key: `feed:stopped:${sub.id}`, level: "broken", title: `The ${name} feed has stopped`, detail: sub.disabledReason, plugin: "social", link: page("social", "feeds") });
      else if (sub.failCount >= 3) issues.push({ key: `feed:failing:${sub.id}`, level: "warning", title: `The ${name} feed isn't loading`, detail: `The last ${sub.failCount} checks failed${sub.lastError ? `: ${sub.lastError}` : ""}. Dreamliner keeps trying.`, plugin: "social", link: page("social", "feeds") });
      if (!guild.channels.cache.has(sub.channelId)) issues.push({ key: `feed:channel:${sub.id}`, level: "broken", title: `The ${name} feed has nowhere to post`, detail: "Its channel has been deleted. Pick a new one.", plugin: "social", link: page("social", "feeds") });
    }
  }
  if (enabled("bluesky")) {
    for (const feed of db.select().from(blueskyFeeds).where(and(eq(blueskyFeeds.guildId, gid), eq(blueskyFeeds.enabled, true))).all()) {
      if (!guild.channels.cache.has(feed.discordChannelId)) issues.push({ key: `bluesky:channel:${feed.id}`, level: "broken", title: `Posts from @${short(feed.handle)} have nowhere to go`, detail: "Their channel has been deleted. Pick a new one.", plugin: "bluesky", link: page("bluesky", "accounts") });
    }
  }
  if (enabled("giveaways")) {
    const rows = db
      .select({ id: giveaways.id, title: giveaways.title, lastError: giveaways.lastError, endsAt: giveaways.endsAt, failures: giveaways.recurrenceFailures })
      .from(giveaways)
      .where(and(eq(giveaways.guildId, gid), or(and(isNotNull(giveaways.lastError), ne(giveaways.status, "cancelled")), gt(giveaways.recurrenceFailures, 0)), gte(giveaways.endsAt, new Date(now - 14 * DAY))))
      .all();
    for (const row of rows) issues.push({ key: `giveaway:${row.id}`, level: "broken", title: (row.failures ?? 0) >= MAX_FAILED_RUNS ? `The giveaway “${short(row.title)}” stopped repeating` : `The giveaway “${short(row.title)}” has a problem`, detail: row.lastError ?? "Its last run couldn't be posted. Check the channel, and that Dreamliner can post there.", plugin: "giveaways", link: { section: "giveaways" } });
  }
  if (enabled("connections")) {
    const saved = connectionsIn(config);
    const automations = automationsIn(config).filter((item) => item.enabled);
    const pressed = new Set(automations.flatMap((item) => item.steps.map((step) => (step.type === "press" ? `${step.connection_id}:${step.action_id}` : ""))));
    for (const item of saved) {
      // One that only sets off automations, or only sends things out, does without a channel.
      const silent = !item.checkin.enabled && (item.actions.length > 0 || automations.some(({ when }) => when.on === "arrived" && (!when.connection_id || when.connection_id === item.id)));
      const state = item.enabled ? getState(gid, item.id) : null;
      if (item.enabled && !item.channel_id && !silent) issues.push({ key: `connection:channel:${item.id}`, level: "warning", title: `The connection “${short(item.name)}” has no channel`, detail: "Nothing sent to it is shown until you pick one.", plugin: "connections", link: page("connections") });
      if (!state) continue;
      if (state.status === "down" && item.checkin.enabled) issues.push({ key: `connection:quiet:${item.id}`, level: "warning", title: `“${short(item.name)}” has gone quiet`, detail: "Nothing has arrived from it for longer than you allow. Check that whatever sends to it is still running.", plugin: "connections", link: page("connections") });
      for (const action of item.actions) {
        if (action.enabled && pressed.has(`${item.id}:${action.id}`) && !actionRow(gid, item.id, action.id)) issues.push({ key: `connection:target:${item.id}:${action.id}`, level: "warning", title: `“${short(action.label)}” has nowhere to send to`, detail: "An automation presses it. Open the connection's Buttons and enter an address.", plugin: "connections", link: page("connections") });
      }
      if (state.lastError) issues.push({ key: `connection:error:${item.id}`, level: "broken", title: `Messages from “${short(item.name)}” aren't getting through`, detail: state.lastError, plugin: "connections", link: page("connections") });
    }
  }
  if (enabled("connections")) {
    for (const item of automationsIn(config)) {
      const state = item.enabled ? automationState(gid, item.id) : null;
      if (state?.lastOk === false && state.lastResult) issues.push({ key: `automation:${item.id}`, level: "warning", title: `The automation “${short(item.name)}” didn't work last time`, detail: state.lastResult, plugin: "connections", link: page("connections", "automations") });
    }
  }
  if (enabled("quizzes")) {
    for (const row of db.select({ id: quizzes.id, title: quizzes.title, lastError: quizzes.lastError }).from(quizzes).where(and(eq(quizzes.guildId, gid), eq(quizzes.status, "published"), isNotNull(quizzes.lastError))).all()) {
      if (row.lastError) issues.push({ key: `quiz:${row.id}`, level: "broken", title: `The quiz “${short(row.title)}” has a problem`, detail: row.lastError, plugin: "quizzes", link: page("quizzes") });
    }
  }
  if (enabled("message_kits")) {
    for (const row of db.select().from(messageKitSchedules).where(and(eq(messageKitSchedules.guildId, gid), isNotNull(messageKitSchedules.lastError), sql`${messageKitSchedules.failCount} > 0`)).all()) {
      if (row.lastError) issues.push({ key: `schedule:${row.id}`, level: "broken", title: row.enabled ? "A scheduled message didn't send" : "A scheduled message was switched off", detail: row.enabled ? row.lastError : `It failed too many times in a row: ${row.lastError}`, plugin: "message_kits", link: page("message_kits", "schedules") });
    }
  }
  if (enabled("characters")) {
    for (const row of db.select({ id: characters.id, name: characters.name, reason: characters.reviewReason }).from(characters).where(and(eq(characters.guildId, gid), eq(characters.enabled, true), eq(characters.reviewStatus, "rejected"))).all()) {
      issues.push({ key: `character:${row.id}`, level: "broken", title: `${short(row.name)} can't reply`, detail: row.reason || "This character didn't pass the content check. Edit it to try again.", plugin: "characters", link: page("characters") });
    }
  }
  if (enabled("dream_commands")) {
    const link = page("dream_commands");
    const broken = new Set<string>();
    for (const row of db.select({ name: dreamCommands.name, health: dreamCommands.healthJson }).from(dreamCommands).where(and(eq(dreamCommands.guildId, gid), eq(dreamCommands.enabled, true), isNotNull(dreamCommands.healthJson))).all()) {
      let message = "Open it and save it again.";
      try {
        message = (JSON.parse(row.health!) as { message?: string }).message || message;
      } catch {
        // The standard message says what to do.
      }
      broken.add(row.name);
      issues.push({ key: `command:${row.name}`, level: "broken", title: `/${row.name} needs saving again`, detail: message, plugin: "dream_commands", link });
    }
    const failing = db
      .select({ name: dreamCommandRuns.commandName, n: count(), last: max(dreamCommandRuns.id) })
      .from(dreamCommandRuns)
      .innerJoin(dreamCommands, and(eq(dreamCommands.guildId, dreamCommandRuns.guildId), eq(dreamCommands.name, dreamCommandRuns.commandName), eq(dreamCommands.enabled, true)))
      .where(and(eq(dreamCommandRuns.guildId, gid), eq(dreamCommandRuns.status, "error"), gte(dreamCommandRuns.startedAt, new Date(now - DAY)), sql`${dreamCommandRuns.startedAt} >= ${dreamCommands.updatedAt} * 1000`))
      .groupBy(dreamCommandRuns.commandName)
      .all();
    for (const row of failing) {
      if (broken.has(row.name)) continue;
      const error = row.last ? db.select({ error: dreamCommandRuns.error }).from(dreamCommandRuns).where(eq(dreamCommandRuns.id, row.last)).get()?.error : null;
      issues.push({ key: `command:${row.name}`, level: "warning", title: `/${row.name} is running into errors`, detail: `${plural(row.n, "run")} failed in the last day.${error ? ` The latest: ${short(error, 200)}` : ""}`, plugin: "dream_commands", link });
    }
  }
  return issues;
}

/** Roles handed out by reaction and button menus, which are kept outside the config. */
function menuRoles({ guild, me, enabled }: Context): { issues: ServerIssue[]; given: RoleUse[] } {
  const db = getDb();
  const issues: ServerIssue[] = [];
  const given: RoleUse[] = [];
  const menus = [
    { plugin: "reaction_roles", rows: () => db.selectDistinct({ roleId: reactionRoleMappings.roleId }).from(reactionRoleMappings).where(eq(reactionRoleMappings.guildId, guild.id)).all() },
    { plugin: "role_buttons", rows: () => db.selectDistinct({ roleId: roleButtonPanels.roleId }).from(roleButtonPanels).where(eq(roleButtonPanels.guildId, guild.id)).all() },
  ];
  for (const { plugin, rows } of menus) {
    if (!enabled(plugin)) continue;
    const uses: RoleUse = { plugin, ids: new Set() };
    for (const { roleId } of rows()) {
      const role = guild.roles.cache.get(roleId);
      if (!role) {
        issues.push({ key: `gone:${plugin}:${roleId}`, level: "broken", title: `${pluginName(plugin)} offers a role that's been deleted`, detail: "Members who pick it get nothing. Take it off the menu, or make the menu again.", plugin, link: page(plugin) });
        continue;
      }
      uses.ids.add(roleId);
      const problem = roleProblem(guild, me, role);
      if (problem) issues.push({ key: `role:${plugin}:${roleId}`, level: "broken", title: `${pluginName(plugin)} can't give out @${short(role.name)}`, detail: problem, plugin, link: page(plugin) });
    }
    if (uses.ids.size) given.push(uses);
  }
  return { issues, given };
}

// ── The server itself ───────────────────────────────────────────────────────

const POWERFUL = P.Administrator | P.ManageGuild | P.ManageRoles | P.ManageChannels | P.ManageWebhooks | P.BanMembers | P.KickMembers | P.ManageMessages | P.ModerateMembers;
/** Plugins that give roles to ordinary members, so none of those roles should be a staff one. */
const HANDS_OUT = new Set(["autorole", "role_panels", "reaction_roles", "role_buttons", "activity_rewards", "booster_roles", "birthdays", "passport"]);

function risks({ guild }: Context, given: RoleUse[]): ServerIssue[] {
  const issues: ServerIssue[] = [];
  const everyone = guild.roles.everyone.permissions.bitfield & (POWERFUL | P.MentionEveryone);
  if (everyone) {
    issues.push({
      key: `risk:everyone:${everyone}`,
      level: everyone & POWERFUL ? "broken" : "warning",
      title: `Every member has ${short(some(permissionLabels(everyone), 3), 90)}`,
      detail: "It's switched on for @everyone. In Discord, open Server Settings, then Roles, then Default Permissions, and switch it off.",
      plugin: null,
      link: null,
    });
  }
  const seen = new Set<string>();
  for (const { plugin, ids } of given) {
    if (!HANDS_OUT.has(plugin)) continue;
    for (const id of ids) {
      const role = guild.roles.cache.get(id);
      const power = (role?.permissions.bitfield ?? 0n) & POWERFUL;
      if (!role || !power || seen.has(`${plugin}:${id}`)) continue;
      seen.add(`${plugin}:${id}`);
      issues.push({
        key: `risk:role:${plugin}:${id}`,
        level: "warning",
        title: `${pluginName(plugin)} gives members a role with staff permissions`,
        detail: `@${short(role.name)} has ${some(permissionLabels(power), 3)}. Check that's what you want.`,
        plugin,
        link: page(plugin),
      });
    }
  }

  const server = (key: string, level: IssueLevel, title: string, detail: string) => issues.push({ key: `server:${key}`, level, title, detail, plugin: null, link: null });
  const channels = guild.channels.cache.filter((channel) => !channel.isThread()).size;
  if (channels >= 480) server("channel_limit", channels >= 500 ? "broken" : "warning", `The server has ${channels} of 500 channels`, "Discord doesn't allow more, so tickets, temporary rooms and private channels can't be made once it's full. Delete some you don't need.");
  const roles = guild.roles.cache.size;
  if (roles >= 240) server("role_limit", roles >= 250 ? "broken" : "warning", `The server has ${roles} of 250 roles`, "Discord doesn't allow more. Delete some you don't need.");

  const incidents = guild.incidentsData;
  const invitesPaused = guild.features.includes(GuildFeature.InvitesDisabled) || (incidents?.invitesDisabledUntil?.getTime() ?? 0) > Date.now();
  if (invitesPaused) server("invites_paused", "warning", "Invites are paused", "Nobody new can join. In Discord, open Server Settings, then Invites, to switch them back on.");

  if (guild.verificationLevel === GuildVerificationLevel.None) server("verification", "suggestion", "New members don't need a verified email", "Discord's verification level is set to None. Raising it to Low or higher keeps out a lot of throwaway accounts.");
  if (guild.explicitContentFilter === GuildExplicitContentFilter.Disabled) server("media_filter", "suggestion", "Discord's sensitive content filter is off", "In Discord, open Server Settings, then Safety Setup, to filter messages from all members.");
  if (guild.mfaLevel === GuildMFALevel.None) server("staff_2fa", "suggestion", "Staff don't need two-factor authentication", "The owner can require it in Discord's Safety Setup, so a stolen password isn't enough to ban people or delete channels.");
  return issues;
}

/** Categories where Dreamliner makes channels, once they're nearly full. */
function fullCategories({ guild, config, enabled }: Context): ServerIssue[] {
  const issues: ServerIssue[] = [];
  const seen = new Set<string>();
  for (const plugin of ["tickets", "companion_channels", "quarantine"]) {
    if (!enabled(plugin)) continue;
    for (const ref of collectSnowflakeRefs(onlyEnabled(getPluginSettings(config, plugin)), 600)) {
      const channel = guild.channels.cache.get(ref.id);
      if (channel?.type !== ChannelType.GuildCategory || seen.has(`${plugin}:${ref.id}`) || !managesChannel(plugin, withoutIndexes(ref.path))) continue;
      seen.add(`${plugin}:${ref.id}`);
      const used = guild.channels.cache.filter((child) => child.parentId === channel.id && !child.isThread()).size;
      if (used < 45) continue;
      issues.push({ key: `full:${plugin}:${ref.id}`, level: used >= 50 ? "broken" : "warning", title: `The ${short(channel.name)} category has ${used} of 50 channels`, detail: `${pluginName(plugin)} makes channels there, and Discord won't allow more than 50. Close some, or use another category.`, plugin, link: page(plugin) });
    }
  }
  return issues;
}

/** Lockdowns, pauses, Premium, setup and backups. */
async function state({ guild, config, now }: Context): Promise<ServerIssue[]> {
  const db = getDb();
  const issues: ServerIssue[] = [];

  const locked = db.select({ channelId: incidentLockdowns.channelId, unlockAt: incidentLockdowns.unlockAt }).from(incidentLockdowns).where(and(eq(incidentLockdowns.guildId, guild.id), isNull(incidentLockdowns.unlockedAt))).all().filter((row) => guild.channels.cache.has(row.channelId));
  if (locked.length) {
    const names = locked.map((row) => `#${guild.channels.cache.get(row.channelId)!.name}`);
    const timed = locked.every((row) => row.unlockAt);
    issues.push({ key: `lockdown:${locked.map((row) => row.channelId).sort().join(",").slice(0, 80)}`, level: "warning", title: `${plural(locked.length, "channel is", "channels are")} locked`, detail: `${some(names)} ${locked.length === 1 ? "was" : "were"} locked by Incident Response.${timed ? " They unlock on their own when the time is up." : " Unlock them from the incident when it's over."}`, plugin: "incident_response", link: { section: "incidents" } });
  }

  const pause = getTrackingPause(guild.id);
  if (pause) issues.push({ key: `tracking:${pause.createdAt.getTime()}`, level: "warning", title: "Activity tracking is paused here", detail: `The Dreamliner team paused it for a while${pause.reason ? `: ${pause.reason}` : ""}. Stats and rewards don't count activity until it's back.`, plugin: null, link: { section: "plugin:stats" } });

  if (openRequestsForTarget("guild", guild.id).length) {
    issues.push({ key: "server:deletion_request", level: "warning", title: "Someone has asked for this server's data to be deleted", detail: "The Dreamliner team is looking at the request. If that wasn't meant to happen, get in touch in the support server.", plugin: null, link: null });
  }

  const premium = await getDreamlinerOnePublicStatus(guild.id);
  const premiumLink = { section: "premium" };
  if (premium.active && !premium.forever && premium.expiresAt && !premium.sources.some((source) => source.renews || source.until === null)) {
    const left = Date.parse(premium.expiresAt) - now;
    if (left > 0 && left <= 7 * DAY) {
      const days = Math.ceil(left / DAY);
      issues.push({ key: `premium:ending:${premium.expiresAt.slice(0, 10)}`, level: "warning", title: days <= 1 ? "Premium ends within a day" : `Premium ends in ${days} days`, detail: "When it does, branding goes back to normal and anything over the free limits is paused.", plugin: null, link: premiumLink });
    }
  } else if (!premium.active) {
    const row = getPremiumState(guild.id);
    let saved: PremiumSaved = {};
    try {
      saved = JSON.parse(row?.saved ?? "{}") as PremiumSaved;
    } catch {
      // Nothing to report from a row that can't be read.
    }
    const paused = [
      ...(saved.feeds?.length ? [plural(saved.feeds.length, "feed")] : []),
      ...(saved.bluesky?.length ? [plural(saved.bluesky.length, "Bluesky account")] : []),
      ...(saved.characters?.length ? [plural(saved.characters.length, "character")] : []),
      ...(saved.autoTranslate ? ["automatic translation"] : []),
      ...(saved.branding ? ["custom branding"] : []),
    ];
    if (row && !row.active && paused.length) issues.push({ key: `premium:paused:${row.changedAt.getTime()}`, level: "warning", title: "Some things were paused when Premium ended", detail: `Off for now: ${joinList(paused)}. They come back if you renew.`, plugin: null, link: premiumLink });
  }

  const onboarding = getOnboardingState(guild.id);
  if (onboarding.status === "pending" || onboarding.status === "in_progress") {
    issues.push({ key: "setup:onboarding", level: "suggestion", title: onboarding.status === "pending" ? "Dreamliner hasn't been set up yet" : "Setup isn't finished", detail: "A few questions switch on the right plugins for your server.", plugin: null, link: { section: "onboarding" } });
  }

  const latest = listBackups(guild.id)[0];
  if (!latest) issues.push({ key: "setup:backup", level: "suggestion", title: "There's no backup of this server", detail: "A backup can bring back channels, roles and settings if something goes badly wrong.", plugin: null, link: { section: "backups" } });
  else if (now - latest.createdAt.getTime() > 60 * DAY) issues.push({ key: `setup:backup:${latest.id}`, level: "suggestion", title: "The last backup is over two months old", detail: `It was made ${Math.floor((now - latest.createdAt.getTime()) / DAY)} days ago. Anything changed since isn't in it.`, plugin: null, link: { section: "backups" } });

  const moderator = db.select({ id: guildPermissionRoles.id }).from(guildPermissionRoles).where(and(eq(guildPermissionRoles.guildId, guild.id), inArray(guildPermissionRoles.builtIn, ["moderator", "admin"]))).all();
  if (pluginEnabled(config, "infractions") && moderator.length) {
    const targets = db.select({ id: guildPermissionRoleTargets.targetId, type: guildPermissionRoleTargets.targetType }).from(guildPermissionRoleTargets).where(inArray(guildPermissionRoleTargets.roleId, moderator.map((row) => row.id))).all();
    if (!targets.length) issues.push({ key: "setup:moderators", level: "suggestion", title: "Nobody's been made a moderator", detail: "Only people with Manage Server can use the moderation commands. Pick your moderator role to let your team use them.", plugin: null, link: { section: "permission_roles" } });
    else if (targets.every((target) => target.type === "role" && !guild.roles.cache.has(target.id))) issues.push({ key: "gone:permission_roles", level: "broken", title: "Your moderator roles have been deleted", detail: "Nobody gets moderator access from them any more. Pick new ones.", plugin: null, link: { section: "permission_roles" } });
  }
  return issues;
}

// ── Putting it together ─────────────────────────────────────────────────────

const ORDER: Record<IssueLevel, number> = { broken: 0, warning: 1, suggestion: 2 };
const FRESH_MS = 45_000;
const scans = new Map<string, { at: number; scan: Promise<Scan> }>();
type Scan = { issues: ServerIssue[]; complete: boolean };

async function runScan(guild: Guild): Promise<Scan> {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  // While Discord is having trouble the server isn't fully loaded, and everything would look deleted.
  if (!me || guild.available === false) return { issues: [], complete: false };
  const config = (await configManager.getEffectiveConfig(guild.id)) as Config;
  const context: Context = { guild, me, config, enabled: (plugin) => pluginEnabled(config, plugin), now: Date.now() };

  let complete = true;
  /** One check going wrong shouldn't hide what the others found. */
  const run = async <T>(name: string, check: () => T | Promise<T>, fallback: T): Promise<T> => {
    try {
      return await check();
    } catch (error) {
      complete = false;
      console.error(`[inbox] The ${name} check failed for ${guild.id}:`, error);
      return fallback;
    }
  };
  const nothing = { issues: [] as ServerIssue[], given: [] as RoleUse[] };
  const settings = await run("settings", () => references(context), nothing);
  const menus = await run("role menus", () => menuRoles(context), nothing);
  const issues = [
    ...settings.issues,
    ...menus.issues,
    ...(await run("logging", () => logChannels(context), [])),
    ...(await run("permissions", () => permissions(context), [])),
    ...(await run("plugins", () => ownChecks(context), [])),
    ...(await run("failures", () => failures(context), [])),
    ...(await run("categories", () => fullCategories(context), [])),
    ...(await run("server", () => risks(context, [...settings.given, ...menus.given]), [])),
    ...(await run("state", () => state(context), [])),
  ];
  const seen = new Set<string>();
  return {
    complete,
    issues: issues.filter((issue) => !seen.has(issue.key) && seen.add(issue.key)).sort((a, b) => ORDER[a.level] - ORDER[b.level]),
  };
}

/** What each server's checks found, kept for under a minute: the navbar asks about that often. */
function scanServer(guild: Guild, fresh: boolean): Promise<Scan> {
  const hit = scans.get(guild.id);
  if (hit && Date.now() - hit.at < (fresh ? 5_000 : FRESH_MS)) return hit.scan;
  if (scans.size > 500) scans.clear();
  const scan = runScan(guild);
  scans.set(guild.id, { at: Date.now(), scan });
  scan.catch(() => scans.delete(guild.id));
  return scan;
}

export type ServerIssues = {
  issues: ServerIssue[];
  /** Ones staff chose to ignore that are still there. */
  ignored: ServerIssue[];
  /** Broken things and warnings. Suggestions never count. */
  count: number;
};

/** `fresh` while the inbox is open, so something that's just been fixed soon goes away. */
export async function getServerIssues(guild: Guild, fresh = false): Promise<ServerIssues> {
  const { issues, complete } = await scanServer(guild, fresh);
  const db = getDb();
  const hidden = new Set(db.select({ key: inboxIgnored.issueKey }).from(inboxIgnored).where(eq(inboxIgnored.guildId, guild.id)).all().map((row) => row.key));
  if (complete && hidden.size) {
    // Once it's fixed it's forgotten, so if it breaks again it shows up again.
    const present = new Set(issues.map((issue) => issue.key));
    const fixed = [...hidden].filter((key) => !present.has(key));
    if (fixed.length) db.delete(inboxIgnored).where(and(eq(inboxIgnored.guildId, guild.id), inArray(inboxIgnored.issueKey, fixed))).run();
  }
  const shown = issues.filter((issue) => !hidden.has(issue.key));
  return { issues: shown, ignored: issues.filter((issue) => hidden.has(issue.key)), count: shown.filter((issue) => issue.level !== "suggestion").length };
}

/** Ignores something the checks found, or brings it back. False when there's no such thing. */
export async function setIssueIgnored(guild: Guild, key: string, ignored: boolean, userId: string): Promise<boolean> {
  const db = getDb();
  if (!ignored) {
    db.delete(inboxIgnored).where(and(eq(inboxIgnored.guildId, guild.id), eq(inboxIgnored.issueKey, key))).run();
    return true;
  }
  const { issues } = await scanServer(guild, false);
  if (!issues.some((issue) => issue.key === key)) return false;
  db.insert(inboxIgnored).values({ guildId: guild.id, issueKey: key, ignoredBy: userId, ignoredAt: new Date() }).onConflictDoNothing().run();
  return true;
}
