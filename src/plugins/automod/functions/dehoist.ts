import { PermissionFlagsBits, type Guild, type GuildMember, type User } from "discord.js";
import type { AutomodConfig, AutomodDehoistConfig } from "../../../config/schemas/automod.js";
import { configManager } from "../../../config/manager.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { getLogger } from "../../../core/logger.js";
import { parseAutomodConfig } from "./migrate.js";

/**
 * Dehoisting: members put characters like ! or . at the start of their name to sit at the top of
 * the member list. This renames them (a server nickname) without those characters: on join, when
 * their nickname or Discord display name changes, and once for everyone already in the server when
 * the setting is turned on or changed.
 */

const log = getLogger("automod");
const NICK_MAX = 32;
const REASON = "Automod: dehoisted";
/** A rename Discord refused (e.g. its own name filter) isn't retried for a while. */
const RETRY_AFTER_MS = 10 * 60_000;
const SCAN_BATCH = 5;

const recentFailures = new Map<string, number>();

/** Progress of a server's latest scan, for the dashboard. Finished scans are kept for an hour. */
export type DehoistScanStatus = {
  running: boolean;
  /** Members checked so far, of everyone in the server. */
  checked: number;
  members: number;
  /** Hoisted names found (that Dreamliner may rename), and what happened to them. */
  found: number;
  renamed: number;
  failed: number;
  startedAt: string;
  finishedAt: string | null;
  /** Set when the scan stopped early, e.g. dehoisting was turned off part way. */
  stoppedReason: string | null;
};
const scans = new Map<string, DehoistScanStatus>();
const KEEP_FINISHED_MS = 60 * 60_000;

export function getDehoistScanStatus(guildId: string): DehoistScanStatus | null {
  const status = scans.get(guildId);
  if (!status) return null;
  if (!status.running && status.finishedAt && Date.now() - Date.parse(status.finishedAt) > KEEP_FINISHED_MS) {
    scans.delete(guildId);
    return null;
  }
  return { ...status };
}

/** The name without hoisting characters, or null if it doesn't need changing. Empty string if nothing is left. */
export function dehoistName(name: string, characters: string, mode: AutomodDehoistConfig["mode"]): string | null {
  const chars = new Set([...characters]);
  if (chars.size === 0) return null;
  let cleaned: string;
  if (mode === "anywhere") {
    cleaned = [...name].filter((c) => !chars.has(c)).join("").replace(/\s{2,}/g, " ").trim();
  } else {
    // Strip the characters (and spaces between them) from the start: "! . Bob" becomes "Bob".
    const glyphs = [...name];
    let i = 0;
    while (i < glyphs.length && (chars.has(glyphs[i]!) || /\s/.test(glyphs[i]!))) i += 1;
    cleaned = glyphs.slice(i).join("").trim();
  }
  return cleaned === name.trim() ? null : cleaned;
}

/** What to rename a member to, or null when their name is fine. */
export function dehoistedNameFor(
  names: { displayName: string; username: string },
  settings: Pick<AutomodDehoistConfig, "characters" | "mode" | "fallback_name">,
): string | null {
  const cleaned = dehoistName(names.displayName, settings.characters, settings.mode);
  if (cleaned === null) return null;
  let next = cleaned;
  if (!next) next = dehoistName(names.username, settings.characters, settings.mode) ?? names.username;
  if (!next || dehoistName(next, settings.characters, settings.mode) !== null) next = settings.fallback_name.trim() || "Dehoisted";
  next = [...next].slice(0, NICK_MAX).join("");
  return next === names.displayName ? null : next;
}

/** Dehoisting settings when Automod and dehoisting are both on, else null. Cheap: the parse is cached per config object. */
const parsedConfigs = new WeakMap<object, AutomodConfig>();
async function dehoistSettings(guildId: string): Promise<{ automod: AutomodConfig; settings: AutomodDehoistConfig } | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (guildConfig.plugins.automod?.enabled !== true) return null;
  let automod = parsedConfigs.get(guildConfig);
  if (!automod) {
    automod = parseAutomodConfig(getPluginSettings(guildConfig, "automod"));
    parsedConfigs.set(guildConfig, automod);
  }
  return automod.dehoist.enabled ? { automod, settings: automod.dehoist } : null;
}

function skipMember(member: GuildMember, automod: AutomodConfig, settings: AutomodDehoistConfig): boolean {
  if (member.user.bot && !settings.include_bots) return true;
  if (member.id === member.guild.ownerId) return true; // Discord doesn't let anyone rename the owner.
  if (!member.manageable) return true; // Their top role is above Dreamliner's.
  if (!member.guild.members.me?.permissions.has(PermissionFlagsBits.ManageNicknames)) return true;
  const ignored = [...automod.ignored_roles, ...settings.ignored_roles];
  return ignored.some((roleId) => member.roles.cache.has(roleId));
}

async function rename(member: GuildMember, settings: AutomodDehoistConfig): Promise<"renamed" | "fine" | "failed"> {
  const next = dehoistedNameFor({ displayName: member.displayName, username: member.user.username }, settings);
  if (next === null) return "fine";
  const key = `${member.guild.id}:${member.id}`;
  const failedAt = recentFailures.get(key);
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_MS) return "failed";
  try {
    await member.setNickname(next, REASON);
    recentFailures.delete(key);
    return "renamed";
  } catch (error) {
    recentFailures.set(key, Date.now());
    if (recentFailures.size > 5000) {
      const cutoff = Date.now() - RETRY_AFTER_MS;
      for (const [k, at] of recentFailures) if (at < cutoff) recentFailures.delete(k);
    }
    log.debug(`Couldn't dehoist ${member.id} in ${member.guild.id}:`, error);
    return "failed";
  }
}

/** Joins and nickname changes. */
export async function dehoistMember(member: GuildMember): Promise<void> {
  if (!member.guild) return;
  const loaded = await dehoistSettings(member.guild.id);
  if (!loaded || skipMember(member, loaded.automod, loaded.settings)) return;
  await rename(member, loaded.settings);
}

/** A member's Discord display name changed: check them in every server they share with Dreamliner. */
export async function dehoistUserEverywhere(user: User): Promise<void> {
  for (const guild of user.client.guilds.cache.values()) {
    const member = guild.members.cache.get(user.id);
    if (member && !member.nickname) await dehoistMember(member);
  }
}

/** Why a scan can't start right now, or null when it can. */
export async function dehoistScanBlocker(guild: Guild): Promise<string | null> {
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  if (guildConfig.plugins.automod?.enabled !== true) return "Turn on Automod first.";
  if (!(await dehoistSettings(guild.id))) return "Turn on dehoisting first.";
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageNicknames)) {
    return "Dreamliner needs the Manage Nicknames permission to rename members.";
  }
  if (scans.get(guild.id)?.running) return "A dehoist is already running in this server.";
  return null;
}

/**
 * Renames everyone already in the server who's hoisting, a few at a time. Runs once per server at a
 * time, and stops early if dehoisting is turned off part way. Progress is readable with
 * getDehoistScanStatus while it runs.
 */
export async function scanGuildForHoisters(guild: Guild): Promise<{ renamed: number; failed: number } | null> {
  if (scans.get(guild.id)?.running) return null;
  // Registered before the first await, so a second start can't slip in and the dashboard sees it at once.
  const previous = scans.get(guild.id);
  const status: DehoistScanStatus = {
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
  scans.set(guild.id, status);
  const first = await dehoistSettings(guild.id).catch(() => null);
  if (!first) {
    if (previous) scans.set(guild.id, previous);
    else scans.delete(guild.id);
    return null;
  }
  try {
    const members = await guild.members.fetch().catch(() => guild.members.cache);
    status.members = members.size;
    const targets = [];
    for (const m of members.values()) {
      status.checked += 1;
      if (!skipMember(m, first.automod, first.settings) && dehoistedNameFor({ displayName: m.displayName, username: m.user.username }, first.settings) !== null) {
        targets.push(m);
      }
    }
    status.found = targets.length;
    for (let i = 0; i < targets.length; i += SCAN_BATCH) {
      const current = await dehoistSettings(guild.id);
      if (!current) {
        status.stoppedReason = "Dehoisting was turned off, so the rest were left as they are.";
        break;
      }
      const results = await Promise.all(targets.slice(i, i + SCAN_BATCH).map((m) => rename(m, current.settings)));
      for (const result of results) if (result !== "fine") status[result] += 1;
    }
    if (targets.length) log.info(`Dehoisted ${status.renamed} member(s) in guild ${guild.id}${status.failed ? ` (${status.failed} couldn't be renamed)` : ""}.`);
    return { renamed: status.renamed, failed: status.failed };
  } catch (error) {
    status.stoppedReason = "Something went wrong part way. Try again in a minute.";
    throw error;
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
  }
}

/** Starts a scan when dehoisting has just been turned on, or its settings changed while on. */
export function scanIfDehoistChanged(guild: Guild | undefined, before: AutomodDehoistConfig | undefined, after: AutomodDehoistConfig | undefined): void {
  if (!guild || !after?.enabled) return;
  const same = before?.enabled && JSON.stringify(before) === JSON.stringify(after);
  if (same) return;
  void scanGuildForHoisters(guild).catch((error) => log.error("Dehoist scan failed:", error));
}

/** The dashboard's "Dehoist current members" button: starts a scan in the background. */
export async function startDehoistScan(guild: Guild): Promise<{ ok: true; status: DehoistScanStatus } | { ok: false; error: string }> {
  const blocker = await dehoistScanBlocker(guild);
  if (blocker) return { ok: false, error: blocker };
  void scanGuildForHoisters(guild).catch((error) => log.error("Dehoist scan failed:", error));
  const status = getDehoistScanStatus(guild.id);
  return status ? { ok: true, status } : { ok: false, error: "Turn on dehoisting first." };
}
