import { PermissionFlagsBits, type Client, type Guild } from "discord.js";
import type { ActorInfo } from "../core/actorPermissions.js";
import { describeChanges } from "../config/history.js";
import { changesIfRestored } from "../config/snapshotRollback.js";
import { getSnapshot } from "../config/snapshots.js";
import { getLogger } from "../core/logger.js";
import { backupCounts, backupStructureView, computeRestorePlan, parseBackupStructure, type SABackupStructure } from "../core/serverAutopilot/backup.js";
import { createBackup, currentIdsFor, freshSnapshot, initialSteps, isBackingUp, isGuildBusy, runBuildJob, type RestoreOptions } from "../core/serverAutopilot/build.js";
import type { GuildSnapshot } from "../core/serverAutopilot/snapshot.js";
import { activeBuild, deleteBackup, getBackup, getBackupContents, getBuild, insertBuild, isBackupHeld, listBackups, listRestores, type BackupRow } from "../core/serverAutopilot/store.js";
import type { SAPerson } from "../core/serverAutopilot/types.js";
import { compareContents, readLiveContents, type ContentsSummary } from "../core/serverBackups/contents.js";
import { remapIds } from "../core/serverBackups/links.js";
import { PART_CONTENTS, RESTORE_PARTS, parseParts, partProblem, restoreSteps, type RestorePart } from "../core/serverBackups/parts.js";
import { SlidingWindowLimiter } from "./rateLimit.js";
import { SABridgeError, actorFor, audit, buildLimiter, confirmMatches, limited, ok, personOf, resolvePeople, safeJson, toBuild, type SABridgeResponse } from "./serverAutopilotShared.js";

// The dashboard's Server Backups page: everything a server can be put back from (roles, channels,
// permissions, its details, emojis, AutoMod rules, events, who has which role, bans) with its
// Dreamliner settings alongside, restored in full or in parts. Restores run as background jobs the site polls. Server Autopilot
// uses the same backups before each build.

const log = getLogger("backups");

const LABEL_MAX = 100;
/** Settings changes listed on a backup's page. */
const SETTINGS_SHOWN = 60;
/** Each one reads the member list, bans and images from Discord. */
const createLimiter = new SlidingWindowLimiter(12, 60 * 60_000);
const NOTHING_SAVED: ContentsSummary = { counts: {}, missed: [] };

function summary(guildId: string, row: Omit<BackupRow, "structure">, people: Map<string, SAPerson>) {
  const job = row.buildId == null ? null : getBuild(guildId, row.buildId);
  return {
    id: row.id,
    label: row.label,
    reason: row.reason,
    /** What it was taken before, when it wasn't taken by hand. */
    before: row.reason === "manual" ? null : job?.kind === "restore" ? "restore" : "build",
    createdAt: row.createdAt.toISOString(),
    createdBy: personOf(people, row.createdBy),
    roles: row.roleCount,
    channels: row.channelCount,
    buildId: row.buildId,
    /** Everything else in it. Empty for one from before Server Backups saved more than roles and channels. */
    ...safeJson(row.contents, NOTHING_SAVED),
  };
}

async function listRoute(guild: Guild): Promise<SABridgeResponse> {
  const rows = listBackups(guild.id);
  const restores = listRestores(guild.id, 10);
  const people = await resolvePeople(guild, [...rows, ...restores].map((row) => row.createdBy));
  return ok({
    guildName: guild.name,
    backups: rows.map((row) => summary(guild.id, row, people)),
    restores: restores.map((row) => toBuild(row, people)),
    /** A Server Autopilot build or a restore is running, so nothing new can start. */
    busy: Boolean(activeBuild(guild.id)) || isGuildBusy(guild.id),
  });
}

async function createRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  if (isGuildBusy(guild.id)) throw new SABridgeError("Something is already being built or restored. Try again when it has finished.", 409, { code: "busy" });
  if (isBackingUp(guild.id)) throw new SABridgeError("A backup is already being taken. Give it a moment.", 409, { code: "busy" });
  limited(createLimiter, guild.id, "backups");
  const label = typeof body.label === "string" ? body.label.trim().slice(0, LABEL_MAX) || null : null;
  const row = await createBackup(guild, { reason: "manual", buildId: null, userId, label });
  audit(client, guild.id, userId, "Backup created", `Backed up ${row.roleCount} roles and ${row.channelCount} channels.`, { backupId: row.id });
  return ok({ backup: summary(guild.id, row, await resolvePeople(guild, [row.createdBy])) });
}

function load(guild: Guild, id: number): { row: BackupRow; structure: SABackupStructure } {
  const row = getBackup(guild.id, id);
  const structure = row ? parseBackupStructure(row.structure) : null;
  if (!row || !structure) throw new SABridgeError("That backup doesn't exist.", 404);
  return { row, structure };
}

/** The parts of a backup there is something to restore from, and what stops this member restoring each. */
function partsOf(guild: Guild, row: BackupRow, actor: ActorInfo | null, structureProblem: string | null) {
  const { counts } = safeJson(row.contents, NOTHING_SAVED);
  return RESTORE_PARTS.flatMap((id) => {
    const count = id === "structure" ? row.roleCount + row.channelCount : PART_CONTENTS[id].reduce((sum, key) => sum + (counts[key] ?? 0), 0);
    if (!count) return [];
    return [{ id, count, problem: id === "structure" ? structureProblem : actor ? partProblem(id, guild, actor) : "Dreamliner couldn't check your permissions." }];
  });
}

/** How the server differs from a backup now: what restoring it would bring back, change or (if asked) remove. */
export function compareBackup(structure: SABackupStructure, snap: GuildSnapshot) {
  const plan = computeRestorePlan(structure, snap, true);
  const channels = [...plan.categories, ...plan.channels];
  const channelView = (c: (typeof channels)[number]) => ({ name: c.name, kind: c.kind, changes: c.changes });
  const roleView = (r: (typeof plan.roles)[number]) => ({ name: r.name, color: r.color, changes: r.changes });
  const colors = new Map(snap.roles.map((r) => [r.id, r.color]));
  return {
    missingRoles: plan.roles.filter((r) => r.action === "create").map(roleView),
    missingChannels: channels.filter((c) => c.action === "create").map(channelView),
    changedRoles: plan.roles.filter((r) => r.action === "update").map(roleView),
    changedChannels: channels.filter((c) => c.action === "update").map(channelView),
    addedRoles: plan.deleteRoles.map((r) => ({ name: r.name, color: colors.get(r.id) ?? 0, changes: [] })),
    addedChannels: plan.deleteChannels.map((c) => ({ name: c.name, kind: c.kind, changes: [] })),
  };
}

async function oneRoute(guild: Guild, id: number, userId: string): Promise<SABridgeResponse> {
  const { row, structure: saved } = load(guild, id);
  const [snap, live, actor] = await Promise.all([freshSnapshot(guild), readLiveContents(guild), actorFor(guild, userId).catch(() => null)]);
  // What an earlier restore made again counts as still there.
  const remade = currentIdsFor(guild);
  const structure = remapIds(saved, remade);
  const contents = remapIds(getBackupContents(row.id, ["server", "emojis", "stickers", "sounds", "automod", "events"]), remade);
  const plan = actor ? computeRestorePlan(structure, snap, false, actor) : null;

  const config = row.configSnapshotId == null ? null : getSnapshot(guild.id, row.configSnapshotId);
  const settings = config ? describeChanges(await changesIfRestored(guild.id, remapIds(config.overrides, remade)), SETTINGS_SHOWN) : null;
  const blockers = plan?.blockers ?? ["Dreamliner couldn't check your permissions in this server. Try again in a moment."];

  const me = guild.members.me;
  const bot = {
    userId: me?.id ?? guild.client.user.id,
    roleId: me?.roles.botRole?.id ?? null,
    highestPosition: me?.roles.highest.position ?? 0,
    permissions: (me?.permissions.bitfield ?? 0n).toString(),
    administrator: Boolean(me?.permissions.has(PermissionFlagsBits.Administrator)),
  };
  return ok({
    guildName: guild.name,
    backup: { ...summary(guild.id, row, await resolvePeople(guild, [row.createdBy])), ...backupCounts(structure) },
    structure: backupStructureView(structure, bot),
    compare: { ...compareBackup(structure, snap), contents: compareContents(contents, live) },
    parts: partsOf(guild, row, actor, blockers[0] ?? null),
    /** Null when this backup has no settings with it. */
    settings,
    warnings: plan?.warnings ?? [],
    /** What stops this member restoring it, in words (empty when they can). */
    blockers,
    busy: Boolean(activeBuild(guild.id)) || isGuildBusy(guild.id),
  });
}

const PART_WORDS: Record<RestorePart, string> = {
  structure: "roles and channels",
  server: "server details",
  expressions: "emojis, stickers and sounds",
  automod: "AutoMod rules",
  events: "events",
  members: "members' roles",
  bans: "bans",
};

async function restoreRoute(client: Client, guild: Guild, id: number, body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  const { row, structure } = load(guild, id);
  if (activeBuild(guild.id) || isGuildBusy(guild.id)) throw new SABridgeError("Something is already being built or restored on this server.", 409, { code: "busy" });
  const restoreConfig = body.restoreConfig === true;
  // Websites from before parts could be picked send none: roles and channels, as they always did.
  const parts = new Set<RestorePart>(parseParts(body.parts) ?? ["structure"]);
  if (!parts.size && !restoreConfig) throw new SABridgeError("Pick at least one thing to restore.", 400);
  const removeAdded = body.removeAdded === true && parts.has("structure");
  // Limited to what the member could do in Discord themselves, and checked again when it runs.
  const actor = await actorFor(guild, userId);
  for (const part of parts) {
    const problem = part === "structure" ? null : partProblem(part, guild, actor);
    if (problem) throw new SABridgeError(problem, 403, { code: "missing_permissions", blockers: [problem] });
  }
  const snap = await freshSnapshot(guild);
  const plan = parts.has("structure") ? computeRestorePlan(remapIds(structure, currentIdsFor(guild)), snap, removeAdded, actor) : null;
  if (plan?.blockers.length) {
    throw new SABridgeError(plan.blockers[0]!, 403, {
      code: "missing_permissions",
      missing: plan.permissions.filter((p) => !p.met).map((p) => p.label),
      permissions: plan.permissions,
      blockers: plan.blockers,
    });
  }
  if (removeAdded && !confirmMatches(guild, body.confirmName)) {
    throw new SABridgeError("Removing what was added deletes channels and roles. Type the server name to confirm.", 400, { code: "confirm_required" });
  }
  limited(buildLimiter, guild.id, "builds and restores");
  const options: RestoreOptions = { backupId: row.id, removeAdded, restoreConfig, parts: [...parts] };
  const job = insertBuild({
    guildId: guild.id,
    kind: "restore",
    status: "queued",
    mode: null,
    templateName: null,
    options: JSON.stringify(options),
    steps: JSON.stringify(initialSteps(restoreSteps(parts, restoreConfig))),
    errors: "[]",
    idMap: "{}",
    backupId: row.id,
    createdBy: userId,
    createdAt: new Date(),
  });
  runBuildJob(client, guild, job.id);
  const others = [...parts].filter((part) => part !== "structure").map((part) => PART_WORDS[part]);
  const extras = `${others.length ? `, with ${others.join(", ")}` : ""}${removeAdded ? ", removing what was added since" : ""}${restoreConfig ? ", with Dreamliner settings" : ""}`;
  audit(client, guild.id, userId, "Backup restore started", `Restoring backup #${row.id} from ${row.createdAt.toISOString().slice(0, 10)}${extras}.`, { backupId: row.id, buildId: job.id });
  return ok({ buildId: job.id }, 202);
}

async function restoreJobRoute(guild: Guild, id: number): Promise<SABridgeResponse> {
  const row = getBuild(guild.id, id);
  if (!row || row.kind !== "restore") throw new SABridgeError("That restore doesn't exist.", 404);
  return ok({ restore: toBuild(row, await resolvePeople(guild, [row.createdBy])) });
}

function deleteRoute(client: Client, guild: Guild, id: number, userId: string): SABridgeResponse {
  if (isBackupHeld(id)) throw new SABridgeError("This backup is being restored right now. Delete it when that has finished.", 409, { code: "busy" });
  if (!deleteBackup(guild.id, id)) throw new SABridgeError("That backup doesn't exist.", 404);
  audit(client, guild.id, userId, "Backup deleted", `Deleted backup #${id}.`, { backupId: id });
  return ok();
}

/**
 * Routes under /bridge/guilds/:guildId/backups: list and create, `:id` (GET, DELETE), `:id/restore`
 * (POST), and `restores/:id` for a running restore. The bridge has already checked Manage Server;
 * restoring is limited further, to the member's own Discord permissions.
 */
export async function handleBackupsBridge(client: Client, guild: Guild, method: string, segments: string[], body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  try {
    const [first, second] = segments;
    const number = (text: string | undefined) => (text && /^\d{1,12}$/.test(text) ? Number(text) : null);
    if (!first) {
      if (method === "GET") return await listRoute(guild);
      if (method === "POST") return await createRoute(client, guild, body, userId);
    } else if (first === "restores") {
      const id = number(second);
      if (method === "GET" && id !== null) return await restoreJobRoute(guild, id);
    } else {
      const id = number(first);
      if (id !== null && !second) {
        if (method === "GET") return await oneRoute(guild, id, userId);
        if (method === "DELETE") return deleteRoute(client, guild, id, userId);
      }
      if (id !== null && second === "restore" && method === "POST") return await restoreRoute(client, guild, id, body, userId);
    }
    throw new SABridgeError("Not found", 404);
  } catch (error) {
    if (error instanceof SABridgeError) return { status: error.status, json: { error: error.message, ...error.extra } };
    log.error("Bridge request failed:", error);
    return { status: 500, json: { error: "The backup request failed" } };
  }
}
