/**
 * Server Autopilot build runner: executes a plan (or a restore) against Discord, one operation at
 * a time. Progress, errors and every created id are written to the build row as they happen, so
 * the dashboard can poll it and a rerun after a restart picks up the ids it already made.
 *
 * Safety order: backup first; creates and updates next; deletes (fresh mode) only at the very
 * end and only when every create succeeded. Cancelling stops before the next operation.
 */
import {
  ChannelFlags,
  ChannelType,
  DiscordAPIError,
  OverwriteType,
  type CategoryChannel,
  type Client,
  type ForumChannel,
  type Guild,
  type GuildChannel,
  type GuildChannelCreateOptions,
  type OverwriteResolvable,
  type RoleColorsResolvable,
} from "discord.js";
import { configManager } from "../../config/manager.js";
import { permissionRoleManager } from "../../config/permissionRoleManager.js";
import { repointSettings, rollbackToSnapshot } from "../../config/snapshotRollback.js";
import { createSnapshot } from "../../config/snapshots.js";
import { getLogger } from "../logger.js";
import { ACTOR_UNRESOLVED_MESSAGE, actorAboveHierarchy, actorRoleProblem, resolveActor, type ActorInfo } from "../actorPermissions.js";
import { autoGrantableRoleIds } from "../roles.js";
import { readAsset } from "../serverBackups/assets.js";
import { collectContents, countsOf, type ContentsSummary } from "../serverBackups/contents.js";
import { currentIds, remapIds } from "../serverBackups/links.js";
import { partProblem, type RestorePart } from "../serverBackups/parts.js";
import { restoreBans, restoreEvents, restoreExpressions, restoreMemberRoles, restoreRules, restoreServer, type ListResult, type PartContext, type PartJob } from "../serverBackups/restore.js";
import {
  EXTRA_WORDS,
  backupCounts,
  computeRestorePlan,
  parseBackupStructure,
  serializeBackup,
  type BackupOverwrite,
  type RestoreChannelAction,
  type RestorePlan,
  type RestoreRoleAction,
  type SABackupStructure,
} from "./backup.js";
import { postStarterMessage } from "./messages.js";
import { computePlan, pluginLabel, type ChannelAction, type IdMap, type StoredOverwrite } from "./plan.js";
import { isStaffPreset } from "./permissions.js";
import { configurePlugin } from "./plugins.js";
import { protectedChannelIds, snapshotGuild, type GuildSnapshot, type SnapKind } from "./snapshot.js";
import { cancelRequested, getBackup, getBackupContents, getBuild, holdBackup, insertBackup, lastUnfinishedBuild, releaseBackup, restoredLinks, updateBuild, type BackupRow, type BuildRow } from "./store.js";
import { templateChannels } from "./template.js";
import { STEP_LABELS, type SABuildResult, type SAMode, type SAStep, type SAStepId, type SATemplate } from "./types.js";

const log = getLogger("server_autopilot");

const BUILD_STEPS: SAStepId[] = ["backup", "roles", "categories", "channels", "permissions", "order", "cleanup", "plugins", "messages"];

export function initialSteps(ids: readonly SAStepId[] = BUILD_STEPS): SAStep[] {
  return ids.map((id) => ({ id, label: STEP_LABELS[id], status: "pending", done: 0, total: 0, note: "" }));
}

/** Guilds with a job running in this process (the DB row is the cross-restart record). */
const runningGuilds = new Set<string>();

export function isGuildBusy(guildId: string): boolean {
  return runningGuilds.has(guildId);
}

class Cancelled extends Error {}
/** Discord made one step wait too long (its limits on new emojis can last an hour). */
class TooSlow extends Error {
  constructor() {
    super("Discord is limiting how fast these can be added. Restore this part again later to add the rest.");
  }
}

function apiCode(error: unknown): number | null {
  if (error instanceof DiscordAPIError) return typeof error.code === "number" ? error.code : null;
  const code = (error as { code?: unknown })?.code;
  return typeof code === "number" ? code : null;
}

export function describeError(error: unknown): string {
  switch (apiCode(error)) {
    case 50013:
      return "Dreamliner is missing a permission for this (or the item is above its role).";
    case 50001:
      return "Dreamliner can't see this channel.";
    case 10003:
      return "The channel no longer exists.";
    case 10011:
      return "The role no longer exists.";
    case 30013:
      return "The server has reached Discord's channel limit.";
    case 30005:
      return "The server has reached Discord's role limit.";
    case 50024:
      return "Discord doesn't allow this on that kind of channel.";
    case 50035: {
      const message = error instanceof Error ? error.message.replace(/^Invalid Form Body\s*/i, "").trim() : "";
      return `Discord rejected it${message ? `: ${message.slice(0, 200)}` : "."}`;
    }
    default:
      return error instanceof Error && error.message ? error.message.slice(0, 300) : "Something went wrong.";
  }
}

const RAW_TYPES: Record<string, ChannelType> = {
  category: ChannelType.GuildCategory,
  text: ChannelType.GuildText,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  voice: ChannelType.GuildVoice,
  stage: ChannelType.GuildStageVoice,
};

// ── Job bookkeeping ─────────────────────────────────────────────────────────

/** Problems of a long list that are named one by one; the rest are counted. */
const LISTED_PROBLEMS = 5;

class Job implements PartJob {
  steps: SAStep[];
  errors: Array<{ step: string; message: string }>;
  idMap: IdMap;
  /** Same object as `idMap.items`, so what restores make again is saved with the job. */
  readonly items: Record<string, string>;
  created = 0;
  updated = 0;
  deleted = 0;
  private current: SAStep | null = null;

  constructor(
    readonly row: BuildRow,
    readonly guild: Guild,
  ) {
    this.steps = safeJson<SAStep[]>(row.steps, []);
    if (!this.steps.length) this.steps = initialSteps();
    this.errors = safeJson(row.errors, []);
    const map = safeJson<Partial<IdMap>>(row.idMap, {});
    this.items = map.items ?? {};
    this.idMap = { roles: map.roles ?? {}, channels: map.channels ?? {}, items: this.items };
  }

  save(extra: Partial<BuildRow> = {}): void {
    updateBuild(this.row.id, { steps: JSON.stringify(this.steps), errors: JSON.stringify(this.errors), idMap: JSON.stringify(this.idMap), ...extra });
  }

  step(id: SAStepId): SAStep {
    return this.steps.find((s) => s.id === id)!;
  }

  begin(id: SAStepId, total: number): void {
    const step = this.step(id);
    step.status = "running";
    step.total = total;
    step.done = 0;
    this.current = step;
    this.save();
  }

  finish(id: SAStepId, note = "", failed?: boolean): void {
    const step = this.step(id);
    const failures = this.errors.filter((e) => e.step === id).length;
    step.status = (failed ?? (failures > 0 && failures >= Math.max(1, step.total))) ? "failed" : "done";
    step.note = note || (failures ? `${failures} problem${failures === 1 ? "" : "s"}, see below` : "");
    this.current = null;
    this.save();
  }

  skip(id: SAStepId, note: string): void {
    const step = this.step(id);
    step.status = "skipped";
    step.note = note;
    this.save();
  }

  /** Runs one Discord operation: cancel check first, errors recorded (never thrown). */
  async op<T>(id: SAStepId, label: string, fn: () => Promise<T>): Promise<T | null> {
    if (cancelRequested(this.row.id)) throw new Cancelled();
    try {
      return await fn();
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      this.errors.push({ step: id, message: `${label}: ${describeError(error)}` });
      return null;
    } finally {
      this.step(id).done += 1;
      this.save();
    }
  }

  problem(id: SAStepId, message: string): void {
    this.errors.push({ step: id, message });
  }

  /**
   * Runs `fn` for many items, a few at a time. The first problems are listed and the rest counted,
   * and it gives up when Discord keeps refusing.
   */
  async list<T>(id: SAStepId, items: readonly T[], label: (item: T) => string, fn: (item: T) => Promise<unknown>, options: { parallel?: number; timeoutMs?: number; stopAfter?: number } = {}): Promise<ListResult> {
    const { parallel = 1, timeoutMs = 0, stopAfter = 4 } = options;
    const result: ListResult = { done: 0, failed: 0, stopped: false };
    let inARow = 0;
    let saved = 0;
    const run = async (item: T) => {
      if (!timeoutMs) return fn(item);
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([fn(item), new Promise((_resolve, reject) => (timer = setTimeout(() => reject(new TooSlow()), timeoutMs)))]);
      } finally {
        clearTimeout(timer);
      }
    };
    for (let i = 0; i < items.length && !result.stopped; i += parallel) {
      if (cancelRequested(this.row.id)) throw new Cancelled();
      const batch = items.slice(i, i + parallel);
      const settled = await Promise.allSettled(batch.map(run));
      settled.forEach((outcome, at) => {
        this.step(id).done += 1;
        if (outcome.status === "fulfilled") {
          result.done += 1;
          inARow = 0;
          return;
        }
        result.failed += 1;
        inARow += 1;
        const slow = outcome.reason instanceof TooSlow;
        if (slow) this.problem(id, describeError(outcome.reason));
        else if (result.failed <= LISTED_PROBLEMS) this.problem(id, `${label(batch[at]!)}: ${describeError(outcome.reason)}`);
        if (slow || inARow >= stopAfter) result.stopped = true;
      });
      if (Date.now() - saved > 1_000) {
        saved = Date.now();
        this.save();
      }
    }
    if (result.failed > LISTED_PROBLEMS) this.problem(id, `${(result.failed - LISTED_PROBLEMS).toLocaleString("en-GB")} more couldn't be restored.`);
    this.save();
    return result;
  }

  failCurrent(note: string): void {
    if (this.current) {
      this.current.status = "failed";
      this.current.note = note;
    }
  }

  skipRest(note: string): void {
    for (const step of this.steps) if (step.status === "pending") step.status = "skipped";
    if (this.current?.status === "running") {
      this.current.status = "skipped";
      this.current.note = note;
    }
  }

  stepFailed(...ids: SAStepId[]): boolean {
    return this.errors.some((e) => ids.includes(e.step as SAStepId));
  }
}

function safeJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

// ── Backups ─────────────────────────────────────────────────────────────────

/** Ids of every channel any Dreamliner log setting points at (protected from deletion). */
export async function dreamlinerLogChannelIds(guildId: string): Promise<string[]> {
  const config = (await configManager.getEffectiveConfig(guildId)) as unknown as Record<string, unknown>;
  const ids = new Set<string>();
  for (const key of ["server_log_channel_id", "moderation_log_channel_id", "log_channel_id"]) {
    const v = config[key];
    if (typeof v === "string" && v) ids.add(v);
  }
  const logging = config.logging as { channels?: Record<string, string> } | undefined;
  for (const v of Object.values(logging?.channels ?? {})) if (typeof v === "string" && v) ids.add(v);
  const plugins = (config.plugins ?? {}) as Record<string, { config?: Record<string, unknown> }>;
  for (const section of Object.values(plugins)) {
    const v = section?.config?.log_channel_id;
    if (typeof v === "string" && v) ids.add(v);
  }
  return [...ids];
}

export async function freshSnapshot(guild: Guild): Promise<GuildSnapshot> {
  await guild.channels.fetch().catch(() => null);
  await guild.roles.fetch().catch(() => null);
  await guild.members.fetchMe().catch(() => null);
  return snapshotGuild(guild, await dreamlinerLogChannelIds(guild.id));
}

/** Servers a backup is being taken of right now. */
const backingUp = new Set<string>();
export const isBackingUp = (guildId: string): boolean => backingUp.has(guildId);

/** Saves everything a server can be put back from: roles and channels, its other contents, and Dreamliner's settings. */
export async function createBackup(guild: Guild, input: { reason: "auto" | "manual"; buildId: number | null; userId: string; label?: string | null; snap?: GuildSnapshot }): Promise<BackupRow> {
  backingUp.add(guild.id);
  try {
    const snap = input.snap ?? (await freshSnapshot(guild));
    const structure = serializeBackup(snap, new Date());
    const counts = backupCounts(structure);
    const roleIcons = structure.roles.flatMap((role) => (role.style?.icon && role.style.iconFile && !role.managed ? [{ roleId: role.id, hash: role.style.icon, file: role.style.iconFile }] : []));
    const { contents, missed, files } = await collectContents(guild, roleIcons);
    const summary: ContentsSummary = { counts: countsOf(contents), missed };
    const config = createSnapshot({
      guildId: guild.id,
      label: "Saved with a backup",
      reason: "server_autopilot",
      createdBy: input.userId,
    });
    return insertBackup(
      {
        guildId: guild.id,
        reason: input.reason,
        label: input.label ?? null,
        structure: JSON.stringify(structure),
        roleCount: counts.roles,
        channelCount: counts.channels,
        configSnapshotId: config.id,
        buildId: input.buildId,
        createdBy: input.userId,
        createdAt: new Date(),
        contents: JSON.stringify(summary),
      },
      contents,
      files,
    );
  } finally {
    backingUp.delete(guild.id);
  }
}

/** Ids from a server's past restores (and `also`, from the one running) → the ones that exist today. */
export function currentIdsFor(guild: Guild, also: IdMap | null = null): Record<string, string> {
  const live = new Set<string>([...guild.roles.cache.keys(), ...guild.channels.cache.keys(), ...guild.emojis.cache.keys(), ...guild.stickers.cache.keys()]);
  for (const hash of [guild.icon, guild.banner, guild.splash, guild.discoverySplash, ...guild.roles.cache.map((role) => role.icon)]) if (hash) live.add(hash);
  const links = [...restoredLinks(guild.id), ...(also ? Object.entries({ ...also.roles, ...also.channels, ...also.items }) : [])];
  return currentIds(links, (id) => live.has(id));
}

// ── Overwrites ──────────────────────────────────────────────────────────────

function resolveStored(job: Job, list: StoredOverwrite[]): OverwriteResolvable[] {
  const out: OverwriteResolvable[] = [];
  const me = job.guild.members.me?.id ?? job.guild.client.user.id;
  for (const o of list) {
    const allow = BigInt(o.allow);
    const deny = BigInt(o.deny);
    if (o.target.kind === "everyone") out.push({ id: job.guild.id, type: OverwriteType.Role, allow, deny });
    else if (o.target.kind === "bot") out.push({ id: me, type: OverwriteType.Member, allow, deny });
    else {
      const id = job.idMap.roles[o.target.key];
      if (id && job.guild.roles.cache.has(id)) out.push({ id, type: OverwriteType.Role, allow, deny });
    }
  }
  return out;
}

/** Desired overwrites plus any existing ones Autopilot doesn't manage (other roles, members). */
function mergedOverwrites(channel: GuildChannel, desired: OverwriteResolvable[], managedIds: Set<string>): OverwriteResolvable[] {
  const kept: OverwriteResolvable[] = [...channel.permissionOverwrites.cache.values()]
    .filter((o) => !managedIds.has(o.id))
    .map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
  return [...desired, ...kept];
}

/** A channel's current overwrites, in the shape channel create / set take. */
function currentOverwrites(channel: GuildChannel): OverwriteResolvable[] {
  return [...channel.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
}

function channelOf(guild: Guild, id: string | null | undefined): GuildChannel | null {
  if (!id) return null;
  const channel = guild.channels.cache.get(id);
  return channel && !channel.isThread() ? (channel as GuildChannel) : null;
}

// ── Actor ───────────────────────────────────────────────────────────────────

/**
 * The member a build or restore runs for, from the live guild. Everything the job does is limited
 * to what they could do themselves (see actorPermissions.ts); if they can't be found, nothing runs.
 */
async function jobActor(guild: Guild, userId: string): Promise<ActorInfo> {
  const actor = await resolveActor(guild, userId);
  if (!actor) throw new Error(ACTOR_UNRESOLVED_MESSAGE);
  return actor;
}

/** Highest position roles may be moved to: below the bot and, unless they're the owner, the member. */
async function roleCeiling(guild: Guild, userId: string): Promise<number> {
  const botTop = (guild.members.me?.roles.highest.position ?? 1) - 1;
  // Fresh: creating roles shifts positions, so the member is looked up again here.
  const actor = await resolveActor(guild, userId);
  if (!actor) return 0;
  return actorAboveHierarchy(actor) ? botTop : Math.min(botTop, actor.highestPosition - 1);
}

/** Role ids Dreamliner may hand out for this member: auto-grantable and ones they could give. */
function grantableFor(guild: Guild, actor: ActorInfo, ids: string[]): string[] {
  return autoGrantableRoleIds(guild, ids).filter((id) => {
    const role = guild.roles.cache.get(id);
    return role && !actorRoleProblem(actor, { id: role.id, name: role.name, position: role.position, managed: role.managed, permissions: role.permissions.bitfield }, guild.id);
  });
}

// ── Build ───────────────────────────────────────────────────────────────────

type BuildInputs = { template: SATemplate; mode: SAMode; keep: { channelIds: string[]; roleIds: string[] } };

async function runTemplateBuild(job: Job, client: Client, inputs: BuildInputs): Promise<SABuildResult> {
  const { guild } = job;
  const userId = job.row.createdBy ?? "";

  // Seed ids from an interrupted earlier run of the same template, when they still exist.
  if (!Object.keys(job.idMap.roles).length && !Object.keys(job.idMap.channels).length) {
    const previous = lastUnfinishedBuild(guild.id, inputs.template.id, job.row.id);
    if (previous) {
      const map = safeJson<Partial<IdMap>>(previous.idMap, {});
      job.idMap = { roles: { ...(map.roles ?? {}) }, channels: { ...(map.channels ?? {}) } };
    }
  }

  const snap = await freshSnapshot(guild);
  for (const [key, id] of Object.entries(job.idMap.roles)) if (!guild.roles.cache.has(id)) delete job.idMap.roles[key];
  for (const [key, id] of Object.entries(job.idMap.channels)) if (!guild.channels.cache.has(id)) delete job.idMap.channels[key];
  // Re-checked here, right before anything runs: the member's permissions at execution time.
  const actor = await jobActor(guild, userId);
  const { plan, resolved } = computePlan({ ...inputs, snap, idMap: job.idMap, actor });
  job.save({ plan: JSON.stringify(plan) });
  if (plan.blockers.length) throw new Error(plan.blockers[0]);

  // 1. Backup
  job.begin("backup", 1);
  const backup = await createBackup(guild, { reason: "auto", buildId: job.row.id, userId, snap });
  job.step("backup").done = 1;
  job.save({ backupId: backup.id });
  job.finish("backup", "Structure and Dreamliner settings saved");

  // 2. Roles
  const roleWork = resolved.roles.filter((r) => r.action !== "reuse");
  for (const r of resolved.roles) if (r.action === "reuse" && r.roleId) job.idMap.roles[r.key] = r.roleId;
  job.begin("roles", roleWork.length);
  for (const r of roleWork) {
    if (r.action === "create") {
      if (job.idMap.roles[r.key]) {
        job.step("roles").done += 1;
        continue;
      }
      const role = await job.op("roles", `Couldn't create @${r.name}`, () =>
        guild.roles.create({ name: r.name, color: r.color ?? undefined, hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions), reason: "Server Autopilot" }),
      );
      if (role) {
        job.idMap.roles[r.key] = role.id;
        job.created += 1;
      }
    } else {
      const role = guild.roles.cache.get(r.roleId!);
      job.idMap.roles[r.key] = r.roleId!;
      const done = await job.op("roles", `Couldn't update @${role?.name ?? r.name}`, async () => {
        if (!role) throw new Error("The role no longer exists.");
        await role.edit({
          ...(r.changes.includes("name") ? { name: r.name } : {}),
          ...(r.changes.includes("color") && r.color !== null ? { color: r.color } : {}),
          ...(r.changes.includes("hoist") ? { hoist: r.hoist } : {}),
          ...(r.changes.includes("mentionable") ? { mentionable: r.mentionable } : {}),
          ...(r.changes.includes("permissions") ? { permissions: BigInt(r.permissions) } : {}),
          reason: "Server Autopilot",
        });
        return true;
      });
      if (done) job.updated += 1;
    }
  }
  job.save();
  job.finish("roles");

  const managedIds = new Set<string>([guild.id, guild.members.me?.id ?? "", ...Object.values(job.idMap.roles)]);

  // 3. Categories
  for (const c of resolved.categories) if (c.channelId) job.idMap.channels[c.key] = c.channelId;
  const categoryWork = resolved.categories.filter((c) => c.action === "create" || (c.action === "update" && c.changes.includes("name")));
  job.begin("categories", categoryWork.length);
  for (const c of categoryWork) {
    if (c.action === "create") {
      if (job.idMap.channels[c.key] && guild.channels.cache.has(job.idMap.channels[c.key]!)) {
        job.step("categories").done += 1;
        continue;
      }
      const created = await job.op("categories", `Couldn't create the ${c.name} category`, () =>
        guild.channels.create({ name: c.name, type: ChannelType.GuildCategory, permissionOverwrites: resolveStored(job, c.overwrites), reason: "Server Autopilot" }),
      );
      if (created) {
        job.idMap.channels[c.key] = created.id;
        job.created += 1;
      }
    } else {
      const channel = channelOf(guild, c.channelId);
      const done = await job.op("categories", `Couldn't rename ${channel?.name ?? c.name}`, async () => {
        if (!channel) throw new Error("The category no longer exists.");
        await channel.setName(c.name, "Server Autopilot");
        return true;
      });
      if (done) job.updated += 1;
    }
  }
  job.save();
  job.finish("categories");

  // 4. Channels
  for (const c of resolved.channels) if (c.channelId) job.idMap.channels[c.key] = c.channelId;
  const categoryOverwrites = new Map(resolved.categories.map((c) => [c.key, c.overwrites]));
  const channelWork = resolved.channels.filter((c) => c.action === "create" || (c.action === "update" && c.changes.some((x) => x !== "permissions")));
  job.begin("channels", channelWork.length);
  for (const c of channelWork) {
    const parentId = c.parentKey ? (job.idMap.channels[c.parentKey] ?? null) : null;
    if (c.action === "create") {
      if (job.idMap.channels[c.key] && guild.channels.cache.has(job.idMap.channels[c.key]!)) {
        job.step("channels").done += 1;
        continue;
      }
      // A synced channel copies its category exactly as it is now (a reused category may carry
      // more than the plan), so Discord shows it as synced and it can't end up more open.
      const parent = c.syncWithParent ? channelOf(guild, parentId) : null;
      const overwrites = parent ? currentOverwrites(parent) : resolveStored(job, c.syncWithParent && c.parentKey ? (categoryOverwrites.get(c.parentKey) ?? []) : c.overwrites);
      const options: GuildChannelCreateOptions = {
        name: c.name,
        type: RAW_TYPES[c.type] as GuildChannelCreateOptions["type"],
        parent: parentId ?? undefined,
        permissionOverwrites: overwrites,
        reason: "Server Autopilot",
      };
      if (c.type === "text" || c.type === "announcement" || c.type === "forum") {
        if (c.topic) options.topic = c.topic;
        options.nsfw = c.nsfw;
      }
      if (c.type === "text" || c.type === "forum") options.rateLimitPerUser = c.slowmode;
      if (c.type === "voice") {
        options.userLimit = c.userLimit;
        options.nsfw = c.nsfw;
      }
      const created = await job.op("channels", `Couldn't create ${c.name}`, () => guild.channels.create(options));
      if (created) {
        job.idMap.channels[c.key] = created.id;
        job.created += 1;
      }
    } else {
      const channel = channelOf(guild, c.channelId);
      const done = await job.op("channels", `Couldn't update ${channel?.name ?? c.name}`, async () => {
        if (!channel) throw new Error("The channel no longer exists.");
        const edit: Record<string, unknown> = { reason: "Server Autopilot" };
        if (c.changes.includes("name")) edit.name = c.name;
        if (c.changes.includes("topic")) edit.topic = c.topic;
        if (c.changes.includes("nsfw")) edit.nsfw = c.nsfw;
        if (c.changes.includes("slowmode")) edit.rateLimitPerUser = c.slowmode;
        if (c.changes.includes("user limit")) edit.userLimit = c.userLimit;
        if (c.changes.includes("move")) {
          edit.parent = parentId;
          edit.lockPermissions = false;
        }
        await channel.edit(edit);
        return true;
      });
      if (done) job.updated += 1;
    }
  }
  job.save();
  job.finish("channels");

  // 5. Permissions on reused categories/channels (new ones were created with theirs).
  const permissionWork: ChannelAction[] = [
    ...resolved.categories.filter((c) => c.action === "update" && c.changes.includes("permissions")),
    ...resolved.channels.filter((c) => c.action === "update" && (c.changes.includes("permissions") || (c.changes.includes("move") && c.syncWithParent))),
  ];
  // Channels the plan doesn't place itself, and channels that must never be touched.
  const plannedChannelIds = new Set(resolved.channels.map((c) => job.idMap.channels[c.key]).filter(Boolean));
  const untouchable = new Set<string>([...protectedChannelIds(snap), ...inputs.keep.channelIds]);
  job.begin("permissions", permissionWork.length);
  for (const c of permissionWork) {
    const channel = channelOf(guild, c.channelId);
    await job.op("permissions", `Couldn't set permissions on ${channel?.name ?? c.name}`, async () => {
      if (!channel) throw new Error("The channel no longer exists.");
      if (!c.isCategory && c.syncWithParent && channel.parent) {
        await channel.lockPermissions();
        return true;
      }
      // Discord doesn't push a category's new permissions to its channels: remember which were
      // synced so they follow it (otherwise a category made private leaves them public).
      const followers = c.isCategory
        ? [...guild.channels.cache.values()]
            .filter((ch) => !ch.isThread())
            .map((ch) => ch as GuildChannel)
            .filter((ch) => ch.parentId === channel.id && !plannedChannelIds.has(ch.id) && !untouchable.has(ch.id) && ch.permissionsLocked === true)
        : [];
      const desired = resolveStored(job, c.syncWithParent && c.parentKey ? (categoryOverwrites.get(c.parentKey) ?? []) : c.overwrites);
      await channel.permissionOverwrites.set(mergedOverwrites(channel, desired, managedIds), "Server Autopilot");
      for (const follower of followers) await follower.lockPermissions().catch(() => null);
      return true;
    });
  }
  job.save();
  job.finish("permissions");

  // 6. Order
  job.begin("order", 3);
  await job.op("order", "Couldn't reorder channels", async () => {
    await guild.channels.fetch();
    const positions: Array<{ channel: string; position: number }> = [];
    // Community, system, log and keep-list channels are never touched, not even moved.
    const placed = new Set<string>([...protectedChannelIds(snap), ...inputs.keep.channelIds]);
    let index = 0;
    for (const key of resolved.channelOrder[""] ?? []) {
      const id = job.idMap.channels[key];
      if (id && !placed.has(id)) {
        positions.push({ channel: id, position: index++ });
        placed.add(id);
      }
    }
    const categoryIds = resolved.categoryOrder.map((key) => job.idMap.channels[key]).filter((id): id is string => Boolean(id));
    const otherCategories = [...guild.channels.cache.values()]
      .filter((c): c is CategoryChannel => c.type === ChannelType.GuildCategory && !categoryIds.includes(c.id))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((c) => c.id);
    [...categoryIds, ...otherCategories].forEach((id, i) => {
      if (!placed.has(id)) positions.push({ channel: id, position: i });
    });
    for (const catKey of resolved.categoryOrder) {
      let pos = 0;
      for (const key of resolved.channelOrder[catKey] ?? []) {
        const id = job.idMap.channels[key];
        if (id && !placed.has(id)) {
          positions.push({ channel: id, position: pos });
          placed.add(id);
        }
        pos += 1;
      }
    }
    if (positions.length) await guild.channels.setPositions(positions);
  });
  await job.op("order", "Couldn't reorder roles", async () => {
    const top = await roleCeiling(guild, userId);
    const ids = resolved.roleOrder.map((key) => job.idMap.roles[key]).filter((id): id is string => Boolean(id));
    const movable = ids.filter((id) => {
      const role = guild.roles.cache.get(id);
      return role && !role.managed && role.position < top + 1;
    });
    if (movable.length < 2 || top < 1) return;
    await guild.roles.setPositions(movable.map((id, i) => ({ role: id, position: Math.max(1, top - i) })));
  });
  // Last check after all the moving: every channel meant to follow its category is synced to it.
  await job.op("order", "Couldn't sync some channels with their categories", async () => {
    await guild.channels.fetch();
    for (const c of resolved.channels) {
      if (!c.syncWithParent || c.action === "reuse") continue;
      const channel = channelOf(guild, job.idMap.channels[c.key]);
      if (!channel?.parent || untouchable.has(channel.id) || channel.permissionsLocked !== false) continue;
      await channel.lockPermissions();
    }
  });
  job.finish("order");

  // 7. Cleanup (fresh only, never after a failed create)
  if (resolved.deleteChannels.length || resolved.deleteRoles.length) {
    if (job.stepFailed("roles", "categories", "channels")) {
      job.skip("cleanup", "Skipped: some roles or channels couldn't be created, so nothing was removed.");
    } else {
      job.begin("cleanup", resolved.deleteChannels.length + resolved.deleteRoles.length);
      for (const d of resolved.deleteChannels) {
        const done = await job.op("cleanup", `Couldn't delete ${d.name}`, async () => {
          const channel = guild.channels.cache.get(d.id);
          if (!channel) return true;
          await channel.delete("Server Autopilot (fresh build)");
          return true;
        });
        if (done) job.deleted += 1;
      }
      for (const d of resolved.deleteRoles) {
        const done = await job.op("cleanup", `Couldn't delete @${d.name}`, async () => {
          const role = guild.roles.cache.get(d.id);
          if (!role) return true;
          await role.delete("Server Autopilot (fresh build)");
          return true;
        });
        if (done) job.deleted += 1;
      }
      job.finish("cleanup");
    }
  } else job.skip("cleanup", inputs.mode === "fresh" ? "Nothing to remove" : "Nothing is removed in this mode");

  // 8. Plugins
  const plugins: string[] = [];
  const channelId = (key: string | null) => (key ? (job.idMap.channels[key] ?? null) : null);
  const roleId = (key: string | null) => (key ? (job.idMap.roles[key] ?? null) : null);
  const flat = templateChannels(inputs.template);
  const targets = {
    channelId,
    roleId,
    roleIds: (keys: string[]) => keys.map((k) => roleId(k)).filter((id): id is string => Boolean(id)),
    channelByPurpose: (purposes: string[]) => {
      for (const purpose of purposes) {
        const hit = flat.find((f) => f.channel.purpose === purpose && channelId(f.channel.key));
        if (hit) return channelId(hit.channel.key);
      }
      return null;
    },
    staffRoleIds: inputs.template.roles.filter((r) => isStaffPreset(r.preset)).map((r) => roleId(r.key)).filter((id): id is string => Boolean(id)),
    grantable: (ids: string[]) => grantableFor(guild, actor, ids),
  };
  if (resolved.plugins.length) {
    job.begin("plugins", resolved.plugins.length);
    for (const setup of resolved.plugins) {
      const summary = await job.op("plugins", `Couldn't set up ${pluginLabel(setup.plugin)}`, () => configurePlugin(guild, setup, targets, userId));
      if (summary !== null) plugins.push(setup.plugin);
    }
    job.finish("plugins");
  } else job.skip("plugins", "No plugins in this template");

  // 9. Messages
  let messages = 0;
  if (resolved.messages.length) {
    job.begin("messages", resolved.messages.length);
    for (const message of resolved.messages) {
      const ok = await job.op("messages", `Couldn't post "${message.title}"`, async () => {
        await postStarterMessage({
          client,
          guild,
          message,
          roles: inputs.template.roles,
          channelId: (key) => channelId(key),
          roleId: (key) => roleId(key),
          grantable: (ids) => grantableFor(guild, actor, ids),
          actor: userId,
        });
        return true;
      });
      if (ok) messages += 1;
    }
    job.finish("messages");
  } else job.skip("messages", "No starter messages in this template");

  return {
    created: job.created,
    updated: job.updated,
    deleted: job.deleted,
    channels: flat
      .map((f) => ({ key: f.channel.key, id: job.idMap.channels[f.channel.key] ?? "", name: guild.channels.cache.get(job.idMap.channels[f.channel.key] ?? "")?.name ?? "" }))
      .filter((c) => c.id),
    messages,
    plugins,
  };
}

// ── Restore ─────────────────────────────────────────────────────────────────

export type RestoreOptions = {
  backupId: number;
  removeAdded: boolean;
  restoreConfig: boolean;
  /** Missing in restores asked for by a website from before parts could be picked: roles and channels only. */
  parts?: RestorePart[];
};

/** discord.js options for a channel's extra settings, for all of them or only the ones that changed. */
function extraOptions(guild: Guild, c: RestoreChannelAction, live: GuildChannel | null): Record<string, unknown> {
  const { extra } = c;
  if (!extra) return {};
  const wants = (key: keyof typeof EXTRA_WORDS) => !live || c.changes.includes(EXTRA_WORDS[key]);
  const emoji = (e: { emojiId: string | null; emojiName: string | null }) => (e.emojiId ? (guild.emojis.cache.has(e.emojiId) ? { id: e.emojiId, name: null } : null) : e.emojiName ? { id: null, name: e.emojiName } : null);
  const out: Record<string, unknown> = {};
  const voice = c.kind === "voice" || c.kind === "stage";
  if (voice) {
    if (wants("region")) out.rtcRegion = extra.region ?? (live ? null : undefined);
    if (wants("video") && extra.video) out.videoQualityMode = extra.video;
    return out;
  }
  if (c.kind === "category") return out;
  if (wants("archive") && extra.archive) out.defaultAutoArchiveDuration = extra.archive;
  if (c.kind !== "announcement" && wants("threadSlowmode")) out.defaultThreadRateLimitPerUser = extra.threadSlowmode;
  if (c.kind !== "forum") return out;
  if (wants("tags")) {
    const current = new Map(((live as unknown as { availableTags?: Array<{ id: string; name: string }> } | null)?.availableTags ?? []).map((tag) => [tag.name, tag.id]));
    out.availableTags = extra.tags.map((tag) => ({ ...(current.has(tag.name) ? { id: current.get(tag.name) } : {}), name: tag.name, moderated: tag.moderated, emoji: emoji(tag) }));
  }
  if (wants("reaction")) out.defaultReactionEmoji = extra.reaction ? emoji(extra.reaction) : null;
  if (wants("sort")) out.defaultSortOrder = extra.sort;
  if (wants("layout") && c.rawType === ChannelType.GuildForum) out.defaultForumLayout = extra.layout;
  if (live && wants("requireTag")) out.flags = extra.requireTag ? live.flags.bitfield | ChannelFlags.RequireTag : live.flags.bitfield & ~ChannelFlags.RequireTag;
  return out;
}

/** A role's colours and icon as discord.js takes them, limited to what the server's boosts allow. */
function roleLook(guild: Guild, r: RestoreRoleAction, perks: GuildSnapshot["perks"], all: boolean): { colors: RoleColorsResolvable; icon?: Buffer | null; unicodeEmoji?: string | null } {
  const { style } = r;
  const look: ReturnType<typeof roleLook> = {
    colors: { primaryColor: r.color, ...(style?.secondary != null && perks?.gradients ? { secondaryColor: style.secondary, ...(style.tertiary != null ? { tertiaryColor: style.tertiary } : {}) } : {}) },
  };
  if (!style || !perks?.roleIcons || !(all || r.changes.includes("icon"))) return look;
  const icon = style.icon ? readAsset(guild.id, style.iconFile) : null;
  if (icon) look.icon = icon;
  else if (style.emoji) look.unicodeEmoji = style.emoji;
  else if (!style.icon && !all) Object.assign(look, { icon: null, unicodeEmoji: null });
  return look;
}

async function runRestore(job: Job, options: RestoreOptions): Promise<SABuildResult> {
  const { guild } = job;
  const userId = job.row.createdBy ?? "";
  const row = getBackup(guild.id, options.backupId);
  const parsed = row ? parseBackupStructure(row.structure) : null;
  if (!row || !parsed) throw new Error("That backup no longer exists.");
  const parts = new Set<RestorePart>(options.parts ?? ["structure"]);

  const snap = await freshSnapshot(guild);
  // Things an earlier restore made again are found by their new id, not made a second time.
  const known = currentIdsFor(guild);
  const backup = remapIds(parsed, known);
  // Re-checked here, right before anything runs: the member's permissions at execution time.
  const actor = await jobActor(guild, userId);
  const plan = parts.has("structure") ? computeRestorePlan(backup, snap, options.removeAdded, actor) : null;
  if (plan?.blockers.length) throw new Error(plan.blockers[0]);
  for (const part of parts) {
    const problem = part === "structure" ? null : partProblem(part, guild, actor);
    if (problem) throw new Error(problem);
  }
  for (const warning of plan?.warnings ?? []) job.errors.push({ step: "roles", message: warning });

  job.begin("backup", 1);
  const safety = await createBackup(guild, { reason: "auto", buildId: job.row.id, userId, snap });
  job.step("backup").done = 1;
  job.save({ backupId: safety.id });
  job.finish("backup", "Your server as it is now was saved first");

  if (plan) await restoreStructure(job, backup, plan, options, snap);

  // Roles, channels and emojis made again so far, for whatever mentions them.
  const remap = () => currentIdsFor(guild, job.idMap);
  const saved = getBackupContents(row.id);
  const context = (): PartContext => ({ job, actor, contents: { ...remapIds({ ...saved, members: undefined }, remap()), members: saved.members }, grantable: (ids) => grantableFor(guild, actor, ids) });
  // One part failing outright (Discord not answering, say) doesn't stop the ones after it.
  const attempt = async (part: Exclude<RestorePart, "structure">, run: () => Promise<void>) => {
    if (!parts.has(part)) return;
    try {
      await run();
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      job.problem(part, describeError(error));
      job.finish(part, "", true);
    }
  };
  await attempt("server", () => restoreServer(context()));
  await attempt("expressions", () => restoreExpressions(context()));
  if (plan && Object.keys(job.items).length) await restoreTagEmojis(job, parsed, remap());
  await attempt("automod", () => restoreRules(context()));
  await attempt("events", () => restoreEvents(context()));

  const plugins: string[] = [];
  const remade = remap();
  if (options.restoreConfig && row.configSnapshotId) {
    job.begin("plugins", 1);
    const ok = await job.op("plugins", "Couldn't restore Dreamliner settings", async () => {
      const result = await rollbackToSnapshot(guild.id, row.configSnapshotId!, userId, (overrides) => remapIds(overrides, remade));
      if (!result.ok) throw new Error(result.error);
      permissionRoleManager.followRemadeRoles(guild.id, remade);
      return true;
    });
    if (ok) plugins.push("config");
    job.finish("plugins", ok ? "Dreamliner settings restored" : "");
  } else if (plan) {
    job.begin("plugins", 1);
    const moved = await job.op("plugins", "Couldn't point Dreamliner settings at the restored channels and roles", async () => {
      const roles = permissionRoleManager.followRemadeRoles(guild.id, remade);
      return (await repointSettings(guild.id, remade, userId)) || roles > 0;
    });
    job.finish("plugins", moved ? "Settings now use the restored channels and roles" : moved === false ? "Dreamliner settings were left as they are" : "");
  } else if (options.restoreConfig) job.skip("plugins", "This backup has no settings with it");

  await attempt("members", () => restoreMemberRoles(context(), remade));
  await attempt("bans", () => restoreBans(context()));

  return {
    created: job.created,
    updated: job.updated,
    deleted: job.deleted,
    channels: [...(plan?.categories ?? []), ...(plan?.channels ?? [])]
      .filter((c) => c.action === "create" && job.idMap.channels[c.backupId])
      .map((c) => ({ key: c.backupId, id: job.idMap.channels[c.backupId]!, name: c.name })),
    messages: 0,
    plugins,
  };
}

/** Forum tags are made before the emojis are, so ones with a custom emoji get it here. */
async function restoreTagEmojis(job: Job, parsed: SABackupStructure, map: Record<string, string>): Promise<void> {
  const { guild } = job;
  for (const saved of parsed.channels) {
    const wanted = new Map((saved.extra?.tags ?? []).flatMap((tag) => (tag.emojiId && job.items[tag.emojiId] ? [[tag.name, job.items[tag.emojiId]!] as const] : [])));
    const channel = channelOf(guild, map[saved.id] ?? saved.id) as unknown as ForumChannel | null;
    if (!wanted.size || !channel?.availableTags) continue;
    const tags = channel.availableTags.map((tag) => (!tag.emoji && wanted.has(tag.name) ? { ...tag, emoji: { id: wanted.get(tag.name)!, name: null } } : tag));
    await channel.setAvailableTags(tags, "Dreamliner backup restore").catch((error: unknown) => job.problem("expressions", `Couldn't put the emojis back on the tags of ${saved.name}: ${describeError(error)}`));
  }
}

async function restoreStructure(job: Job, backup: SABackupStructure, plan: RestorePlan, options: RestoreOptions, snap: GuildSnapshot): Promise<void> {
  const { guild } = job;
  const userId = job.row.createdBy ?? "";

  // Roles: backup role id → live id.
  const roleIdFor = (backupId: string): string | null => job.idMap.roles[backupId] ?? (guild.roles.cache.has(backupId) ? backupId : null);
  const roleWork = plan.roles.filter((r) => r.action !== "skip");
  job.begin("roles", roleWork.length);
  for (const r of roleWork) {
    if (r.action === "create") {
      if (job.idMap.roles[r.backupId]) {
        job.step("roles").done += 1;
        continue;
      }
      const role = await job.op("roles", `Couldn't recreate @${r.name}`, () =>
        guild.roles.create({ name: r.name, ...roleLook(guild, r, snap.perks, true), hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions), reason: "Dreamliner backup restore" }),
      );
      if (role) {
        job.idMap.roles[r.backupId] = role.id;
        if (r.style?.icon && role.icon) job.items[r.style.icon] = role.icon;
        job.created += 1;
      }
    } else {
      const role = guild.roles.cache.get(r.roleId!);
      const done = await job.op("roles", `Couldn't restore @${r.name}`, async () => {
        if (!role) throw new Error("The role no longer exists.");
        const reason = "Dreamliner backup restore";
        if (r.everyone) {
          await role.edit({ permissions: BigInt(r.permissions), reason });
          return true;
        }
        const edited = await role.edit({ name: r.name, ...roleLook(guild, r, snap.perks, false), hoist: r.hoist, mentionable: r.mentionable, permissions: BigInt(r.permissions), reason });
        if (r.style?.icon && r.changes.includes("icon") && edited.icon) job.items[r.style.icon] = edited.icon;
        return true;
      });
      if (done) job.updated += 1;
    }
  }
  job.save();
  job.finish("roles");

  const mapOverwrites = (list: BackupOverwrite[]): OverwriteResolvable[] => {
    const out: OverwriteResolvable[] = [];
    for (const o of list) {
      if (o.type === "member") {
        out.push({ id: o.id, type: OverwriteType.Member, allow: BigInt(o.allow), deny: BigInt(o.deny) });
        continue;
      }
      const id = o.id === backup.guildId ? guild.id : roleIdFor(o.id);
      if (id) out.push({ id, type: OverwriteType.Role, allow: BigInt(o.allow), deny: BigInt(o.deny) });
    }
    return out;
  };
  const channelIdFor = (backupId: string | null): string | null =>
    backupId ? (job.idMap.channels[backupId] ?? (guild.channels.cache.has(backupId) ? backupId : null)) : null;
  const setOverwrites = async (channel: GuildChannel, list: BackupOverwrite[]) => {
    try {
      await channel.permissionOverwrites.set(mapOverwrites(list), "Dreamliner backup restore");
    } catch {
      // Members who left can't have overwrites: retry with roles only.
      await channel.permissionOverwrites.set(mapOverwrites(list.filter((o) => o.type === "role")), "Dreamliner backup restore");
    }
  };

  const restoreChannels = async (stepId: SAStepId, list: typeof plan.channels) => {
    const work = list.filter((c) => c.action !== "skip");
    job.begin(stepId, work.length);
    for (const c of work) {
      if (c.action === "create") {
        if (job.idMap.channels[c.backupId]) {
          job.step(stepId).done += 1;
          continue;
        }
        // Announcement channels need Community; a text channel keeps everything else about it.
        const plain = c.kind === "announcement" && !guild.features.includes("COMMUNITY");
        const known = c.rawType === ChannelType.GuildMedia || Object.values(RAW_TYPES).includes(c.rawType);
        const options: GuildChannelCreateOptions = {
          name: c.name,
          type: (plain ? ChannelType.GuildText : known ? c.rawType : (RAW_TYPES[c.kind] ?? ChannelType.GuildText)) as GuildChannelCreateOptions["type"],
          ...extraOptions(guild, c, null),
          parent: c.kind === "category" ? undefined : (channelIdFor(c.parentBackupId) ?? undefined),
          permissionOverwrites: mapOverwrites(c.overwrites),
          reason: "Dreamliner backup restore",
        };
        if (c.kind === "text" || c.kind === "announcement" || c.kind === "forum") {
          if (c.topic) options.topic = c.topic;
          options.nsfw = c.nsfw;
        }
        if (c.kind === "text" || c.kind === "forum") options.rateLimitPerUser = c.slowmode;
        if (c.kind === "voice" || c.kind === "stage") {
          options.userLimit = c.userLimit;
          if (c.bitrate) options.bitrate = Math.min(c.bitrate, guild.maximumBitrate);
          if (c.nsfw) options.nsfw = true;
          if (c.slowmode) options.rateLimitPerUser = c.slowmode;
        }
        const created = await job.op(stepId, `Couldn't recreate ${c.name}`, async () => {
          try {
            return await guild.channels.create(options);
          } catch {
            // Members who left can't have overwrites: retry with role overwrites only.
            return await guild.channels.create({ ...options, permissionOverwrites: mapOverwrites(c.overwrites.filter((o) => o.type === "role")) });
          }
        });
        if (created) {
          job.idMap.channels[c.backupId] = created.id;
          job.created += 1;
          // Not something a channel can be made with.
          if (c.extra?.requireTag && c.kind === "forum") await (created as GuildChannel).edit({ flags: ChannelFlags.RequireTag }).catch(() => null);
        }
      } else {
        const channel = channelOf(guild, c.channelId);
        const done = await job.op(stepId, `Couldn't restore ${c.name}`, async () => {
          if (!channel) throw new Error("The channel no longer exists.");
          const edit: Record<string, unknown> = { reason: "Dreamliner backup restore" };
          if (c.changes.includes("name")) edit.name = c.name;
          if (c.changes.includes("topic")) edit.topic = c.topic;
          if (c.changes.includes("nsfw")) edit.nsfw = c.nsfw;
          if (c.changes.includes("slowmode")) edit.rateLimitPerUser = c.slowmode;
          if (c.changes.includes("user limit")) edit.userLimit = c.userLimit;
          if (c.changes.includes("bitrate")) edit.bitrate = Math.min(c.bitrate, guild.maximumBitrate);
          Object.assign(edit, extraOptions(guild, c, channel));
          if (c.changes.includes("move")) {
            edit.parent = channelIdFor(c.parentBackupId);
            edit.lockPermissions = false;
          }
          if (Object.keys(edit).length > 1) await channel.edit(edit);
          return true;
        });
        if (done) job.updated += 1;
      }
    }
    job.save();
    job.finish(stepId);
  };
  await restoreChannels("categories", plan.categories);
  await restoreChannels("channels", plan.channels);

  // Overwrites on channels that still existed.
  const permissionWork = [...plan.categories, ...plan.channels].filter((c) => c.action === "update" && c.changes.includes("permissions"));
  job.begin("permissions", permissionWork.length);
  for (const c of permissionWork) {
    const channel = channelOf(guild, c.channelId);
    await job.op("permissions", `Couldn't restore permissions on ${c.name}`, async () => {
      if (!channel) throw new Error("The channel no longer exists.");
      await setOverwrites(channel, c.overwrites);
      return true;
    });
  }
  job.save();
  job.finish("permissions");

  // Order as in the backup.
  job.begin("order", 2);
  await job.op("order", "Couldn't reorder channels", async () => {
    await guild.channels.fetch();
    const positions = [...plan.categories, ...plan.channels]
      .map((c) => ({ id: channelIdFor(c.backupId), position: c.position, kind: c.kind }))
      .filter((p): p is { id: string; position: number; kind: SnapKind } => Boolean(p.id))
      .sort((a, b) => a.position - b.position)
      .map((p) => ({ channel: p.id, position: p.position }));
    if (positions.length) await guild.channels.setPositions(positions);
  });
  await job.op("order", "Couldn't reorder roles", async () => {
    const top = await roleCeiling(guild, userId);
    const ordered = plan.roles
      .filter((r) => !r.everyone)
      .sort((a, b) => b.position - a.position)
      .map((r) => roleIdFor(r.backupId))
      .filter((id): id is string => {
        const role = id ? guild.roles.cache.get(id) : undefined;
        return Boolean(role && !role.managed && role.position <= top);
      });
    if (ordered.length < 2 || top < 1) return;
    await guild.roles.setPositions(ordered.map((id, i) => ({ role: id, position: Math.max(1, top - i) })));
  });
  job.finish("order");

  // Remove what was added after the backup (only when asked).
  if (options.removeAdded && (plan.deleteChannels.length || plan.deleteRoles.length)) {
    if (job.stepFailed("roles", "categories", "channels")) {
      job.skip("cleanup", "Skipped: some things couldn't be restored, so nothing was removed.");
    } else {
      job.begin("cleanup", plan.deleteChannels.length + plan.deleteRoles.length);
      for (const d of plan.deleteChannels) {
        const done = await job.op("cleanup", `Couldn't delete ${d.name}`, async () => {
          await guild.channels.cache.get(d.id)?.delete("Dreamliner backup restore");
          return true;
        });
        if (done) job.deleted += 1;
      }
      for (const d of plan.deleteRoles) {
        const done = await job.op("cleanup", `Couldn't delete @${d.name}`, async () => {
          await guild.roles.cache.get(d.id)?.delete("Dreamliner backup restore");
          return true;
        });
        if (done) job.deleted += 1;
      }
      job.finish("cleanup");
    }
  } else job.skip("cleanup", options.removeAdded ? "Nothing was added since the backup" : "Things added after the backup are kept");
}

// ── Runner ──────────────────────────────────────────────────────────────────

/** Runs a queued build or restore in the background. */
export function runBuildJob(client: Client, guild: Guild, buildId: number): void {
  const row = getBuild(guild.id, buildId);
  if (!row || runningGuilds.has(guild.id)) return;
  runningGuilds.add(guild.id);
  const job = new Job(row, guild);
  void (async () => {
    job.save({ status: "running", startedAt: new Date() });
    try {
      let result: SABuildResult;
      if (row.kind === "restore") {
        const options = safeJson<RestoreOptions>(row.options, { backupId: 0, removeAdded: false, restoreConfig: false });
        // The backup taken first could otherwise push this one out while it's being read.
        holdBackup(options.backupId);
        try {
          result = await runRestore(job, options);
        } finally {
          releaseBackup(options.backupId);
        }
      } else {
        const template = safeJson<SATemplate | null>(row.template, null);
        if (!template) throw new Error("The build's template couldn't be read.");
        result = await runTemplateBuild(job, client, {
          template,
          mode: (row.mode as SAMode) ?? "add",
          keep: safeJson(row.keep, { channelIds: [], roleIds: [] }),
        });
      }
      job.save({ status: "done", result: JSON.stringify(result), finishedAt: new Date() });
    } catch (error) {
      if (error instanceof Cancelled) {
        job.skipRest("Cancelled");
        job.save({ status: "cancelled", finishedAt: new Date(), result: JSON.stringify(partialResult(job)) });
      } else {
        log.error(`[server_autopilot] Build ${buildId} failed:`, error);
        job.failCurrent(describeError(error));
        job.errors.push({ step: "build", message: describeError(error) });
        job.skipRest("");
        job.save({ status: "failed", finishedAt: new Date(), result: JSON.stringify(partialResult(job)) });
      }
    } finally {
      runningGuilds.delete(guild.id);
    }
  })();
}

function partialResult(job: Job): SABuildResult {
  return { created: job.created, updated: job.updated, deleted: job.deleted, channels: [], messages: 0, plugins: [] };
}
