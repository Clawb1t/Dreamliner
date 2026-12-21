import { PermissionFlagsBits, type Guild, type GuildMember, type User } from "discord.js";
import type { AutomodConfig, AutomodDehoistConfig, AutomodDezalgoConfig } from "../../../config/schemas/automod.js";
import { configManager } from "../../../config/manager.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { getLogger } from "../../../core/logger.js";
import { dehoistedNameFor } from "./dehoist.js";
import { dezalgoedNameFor } from "./dezalgo.js";
import { parseAutomodConfig } from "./migrate.js";

/**
 * Automod's Name Protection: Dezalgo (stacked marks back to normal letters) and Dehoisting (no ! or .
 * at the start). Both rename with a server nickname: on join, when a nickname or Discord display
 * name changes, and for everyone already in the server when the setting is turned on or changed, or
 * from the dashboard's button. They're worked out together, so a member is renamed once.
 */

const log = getLogger("automod");
/** A rename Discord refused (e.g. its own name filter) isn't retried for a while. */
const RETRY_AFTER_MS = 10 * 60_000;
const SCAN_BATCH = 5;
const KEEP_FINISHED_MS = 60 * 60_000;

const RENAME_REASON = "Automod: name protection";

const recentFailures = new Map<string, number>();

/** Progress of a server's latest scan, for the dashboard. Finished scans are kept for an hour. */
export type NameScanStatus = {
  running: boolean;
  /** Members checked so far, of everyone in the server. */
  checked: number;
  members: number;
  /** Names that need changing (that Dreamliner may rename), and what happened to them. */
  found: number;
  renamed: number;
  failed: number;
  startedAt: string;
  finishedAt: string | null;
  /** Set when the scan stopped early, e.g. the setting was turned off part way. */
  stoppedReason: string | null;
};
const scans = new Map<string, NameScanStatus>();

export function getNameScanStatus(guildId: string): NameScanStatus | null {
  const status = scans.get(guildId);
  if (!status) return null;
  if (!status.running && status.finishedAt && Date.now() - Date.parse(status.finishedAt) > KEEP_FINISHED_MS) {
    scans.delete(guildId);
    return null;
  }
  return { ...status };
}

type Cleanup = { dezalgo?: AutomodDezalgoConfig | null; dehoist?: AutomodDehoistConfig | null };

/** What to rename a member to with whichever clean-ups apply to them, or null when their name is fine. */
export function cleanedNameFor(names: { displayName: string; username: string }, cleanup: Cleanup): string | null {
  let name = names.displayName;
  // Dezalgo first: marks on a leading "!" would otherwise hide it from dehoisting.
  if (cleanup.dezalgo) name = dezalgoedNameFor({ displayName: name, username: names.username }, cleanup.dezalgo) ?? name;
  if (cleanup.dehoist) name = dehoistedNameFor({ displayName: name, username: names.username }, cleanup.dehoist) ?? name;
  return name === names.displayName ? null : name;
}

/** The server's Automod settings when it's on, else null. Cheap: the parse is cached per config object. */
const parsedConfigs = new WeakMap<object, AutomodConfig>();
async function activeAutomod(guildId: string): Promise<AutomodConfig | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (guildConfig.plugins.automod?.enabled !== true) return null;
  let automod = parsedConfigs.get(guildConfig);
  if (!automod) {
    automod = parseAutomodConfig(getPluginSettings(guildConfig, "automod"));
    parsedConfigs.set(guildConfig, automod);
  }
  return automod;
}

const isOn = (automod: AutomodConfig | null | undefined): automod is AutomodConfig => Boolean(automod?.dehoist.enabled || automod?.dezalgo.enabled);

/** Which clean-ups apply to this member (none if Dreamliner can't or shouldn't rename them). */
function cleanupFor(member: GuildMember, automod: AutomodConfig): Cleanup | null {
  if (!isOn(automod)) return null;
  if (member.id === member.guild.ownerId) return null; // Discord doesn't let anyone rename the owner.
  if (!member.manageable) return null; // Their top role is above Dreamliner's.
  if (!member.guild.members.me?.permissions.has(PermissionFlagsBits.ManageNicknames)) return null;
  const has = (roles: string[]) => roles.some((roleId) => member.roles.cache.has(roleId));
  if (has(automod.ignored_roles)) return null;
  const applies = <T extends AutomodDehoistConfig | AutomodDezalgoConfig>(settings: T): T | null =>
    settings.enabled && (settings.include_bots || !member.user.bot) && !has(settings.ignored_roles) ? settings : null;
  const cleanup = { dezalgo: applies(automod.dezalgo), dehoist: applies(automod.dehoist) };
  return cleanup.dezalgo || cleanup.dehoist ? cleanup : null;
}

const namesOf = (member: GuildMember) => ({ displayName: member.displayName, username: member.user.username });

async function rename(member: GuildMember, automod: AutomodConfig): Promise<"renamed" | "fine" | "failed"> {
  const cleanup = cleanupFor(member, automod);
  const next = cleanup && cleanedNameFor(namesOf(member), cleanup);
  if (!cleanup || next === null) return "fine";
  const key = `${member.guild.id}:${member.id}`;
  const failedAt = recentFailures.get(key);
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_MS) return "failed";
  try {
    await member.setNickname(next, RENAME_REASON);
    recentFailures.delete(key);
    return "renamed";
  } catch (error) {
    recentFailures.set(key, Date.now());
    if (recentFailures.size > 5000) {
      const cutoff = Date.now() - RETRY_AFTER_MS;
      for (const [k, at] of recentFailures) if (at < cutoff) recentFailures.delete(k);
    }
    log.debug(`Couldn't clean up the name of ${member.id} in ${member.guild.id}:`, error);
    return "failed";
  }
}

/** Joins and nickname changes. */
export async function cleanMemberName(member: GuildMember): Promise<void> {
  if (!member.guild) return;
  const automod = await activeAutomod(member.guild.id);
  if (automod) await rename(member, automod);
}

/** A member's Discord display name changed: check them in every server they share with Dreamliner. */
export async function cleanUserNameEverywhere(user: User): Promise<void> {
  for (const guild of user.client.guilds.cache.values()) {
    const member = guild.members.cache.get(user.id);
    if (member && !member.nickname) await cleanMemberName(member);
  }
}

/** Why a scan can't start right now, or null when it can. */
async function scanBlocker(guild: Guild): Promise<string | null> {
  const automod = await activeAutomod(guild.id);
  if (!automod) return "Turn on Automod first.";
  if (!isOn(automod)) return "Turn on Dehoisting or Dezalgo first.";
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageNicknames)) {
    return "Dreamliner needs the Manage Nicknames permission to rename members.";
  }
  if (scans.get(guild.id)?.running) return "Names are already being fixed in this server.";
  return null;
}

/**
 * Renames everyone already in the server whose name needs it, a few at a time. Runs once per server
 * at a time, and stops early if both features are turned off part way. Progress is readable with
 * getNameScanStatus while it runs.
 */
export async function scanGuildNames(guild: Guild): Promise<{ renamed: number; failed: number } | null> {
  const key = guild.id;
  const previous = scans.get(key);
  if (previous?.running) return null;
  // Registered before the first await, so a second start can't slip in and the dashboard sees it at once.
  const status: NameScanStatus = {
    running: true,
    checked: 0,
    members: guild.memberCount,
    found: 0,
    renamed: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    stoppedReason: null,
  };
  scans.set(key, status);
  const first = await activeAutomod(guild.id).catch(() => null);
  if (!isOn(first)) {
    if (previous) scans.set(key, previous);
    else scans.delete(key);
    return null;
  }
  try {
    const members = await guild.members.fetch().catch(() => guild.members.cache);
    status.members = members.size;
    const targets: GuildMember[] = [];
    for (const member of members.values()) {
      status.checked += 1;
      const cleanup = cleanupFor(member, first);
      if (cleanup && cleanedNameFor(namesOf(member), cleanup) !== null) targets.push(member);
    }
    status.found = targets.length;
    for (let i = 0; i < targets.length; i += SCAN_BATCH) {
      const current = await activeAutomod(guild.id);
      if (!isOn(current)) {
        status.stoppedReason = "Name Protection was turned off, so the rest were left as they are.";
        break;
      }
      const results = await Promise.all(targets.slice(i, i + SCAN_BATCH).map((member) => rename(member, current)));
      for (const result of results) if (result !== "fine") status[result] += 1;
    }
    if (targets.length) {
      log.info(`Fixed the names of ${status.renamed} member(s) in guild ${guild.id}${status.failed ? ` (${status.failed} couldn't be renamed)` : ""}.`);
    }
    return { renamed: status.renamed, failed: status.failed };
  } catch (error) {
    status.stoppedReason = "Something went wrong part way. Try again in a minute.";
    throw error;
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
  }
}

/** Starts a run when either feature has just been turned on, or changed while on. */
export function scanIfNameSettingsChanged(guild: Guild | undefined, before: AutomodConfig | undefined, after: AutomodConfig | undefined): void {
  if (!guild || !after) return;
  const changed = (["dezalgo", "dehoist"] as const).some(
    (kind) => after[kind].enabled && !(before?.[kind].enabled && JSON.stringify(before[kind]) === JSON.stringify(after[kind])),
  );
  if (changed) void scanGuildNames(guild).catch((error) => log.error("Name scan failed:", error));
}

/** The dashboard's "Current members" button. */
export async function startNameScan(guild: Guild): Promise<{ ok: true; status: NameScanStatus } | { ok: false; error: string }> {
  const blocker = await scanBlocker(guild);
  if (blocker) return { ok: false, error: blocker };
  void scanGuildNames(guild).catch((error) => log.error("Name scan failed:", error));
  const status = getNameScanStatus(guild.id);
  return status ? { ok: true, status } : { ok: false, error: "Turn on Dehoisting or Dezalgo first." };
}
