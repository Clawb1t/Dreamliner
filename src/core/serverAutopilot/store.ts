/** Server Autopilot persistence: generations, build/restore jobs and structure backups. */
import { and, desc, eq, inArray, like, lt, notInArray } from "drizzle-orm";
import { deleteSnapshot } from "../../config/snapshots.js";
import { getDb } from "../../db/client.js";
import { serverAutopilotBackups, serverAutopilotBuilds, serverAutopilotGenerations, serverBackupParts } from "../../db/schema.js";
import { getLogger } from "../logger.js";
import { pruneAssets } from "../serverBackups/assets.js";
import { CONTENT_KEYS, type BackupContents, type ContentKey, type SavedMember } from "../serverBackups/contents.js";
import type { Link } from "../serverBackups/links.js";
import { SA_LIMITS } from "./types.js";

const log = getLogger("server_autopilot");

export type GenerationRow = typeof serverAutopilotGenerations.$inferSelect;
export type BuildRow = typeof serverAutopilotBuilds.$inferSelect;
export type BackupRow = typeof serverAutopilotBackups.$inferSelect;

export const RESTART_MESSAGE = "Dreamliner restarted during the build — run it again; finished steps are kept";
const RESTART_GENERATION_MESSAGE = "Dreamliner restarted while generating. Please generate again.";

// ── Generations ─────────────────────────────────────────────────────────────

export function insertGeneration(values: { guildId: string; answers: string; charged: boolean; createdBy: string }): GenerationRow {
  const row = getDb()
    .insert(serverAutopilotGenerations)
    .values({ ...values, templates: "[]", status: "running", progress: 0, createdAt: new Date() })
    .returning()
    .get();
  pruneGenerations(values.guildId);
  return row;
}

export function getGeneration(guildId: string, id: number): GenerationRow | null {
  return (
    getDb()
      .select()
      .from(serverAutopilotGenerations)
      .where(and(eq(serverAutopilotGenerations.guildId, guildId), eq(serverAutopilotGenerations.id, id)))
      .get() ?? null
  );
}

export function updateGeneration(id: number, patch: Partial<Omit<GenerationRow, "id" | "guildId">>): void {
  getDb().update(serverAutopilotGenerations).set(patch).where(eq(serverAutopilotGenerations.id, id)).run();
}

export function listGenerations(guildId: string): GenerationRow[] {
  return getDb()
    .select()
    .from(serverAutopilotGenerations)
    .where(eq(serverAutopilotGenerations.guildId, guildId))
    .orderBy(desc(serverAutopilotGenerations.createdAt), desc(serverAutopilotGenerations.id))
    .limit(SA_LIMITS.generationsKept)
    .all();
}

export function runningGeneration(guildId: string): GenerationRow | null {
  return (
    getDb()
      .select()
      .from(serverAutopilotGenerations)
      .where(and(eq(serverAutopilotGenerations.guildId, guildId), eq(serverAutopilotGenerations.status, "running")))
      .get() ?? null
  );
}

function pruneGenerations(guildId: string): void {
  const keep = getDb()
    .select({ id: serverAutopilotGenerations.id })
    .from(serverAutopilotGenerations)
    .where(eq(serverAutopilotGenerations.guildId, guildId))
    .orderBy(desc(serverAutopilotGenerations.id))
    .limit(SA_LIMITS.generationsKept)
    .all()
    .map((r) => r.id);
  if (keep.length < SA_LIMITS.generationsKept) return;
  getDb()
    .delete(serverAutopilotGenerations)
    .where(and(eq(serverAutopilotGenerations.guildId, guildId), notInArray(serverAutopilotGenerations.id, keep)))
    .run();
}

// ── Builds ──────────────────────────────────────────────────────────────────

export function insertBuild(values: Omit<typeof serverAutopilotBuilds.$inferInsert, "id">): BuildRow {
  return getDb().insert(serverAutopilotBuilds).values(values).returning().get();
}

export function getBuild(guildId: string, id: number): BuildRow | null {
  return getDb().select().from(serverAutopilotBuilds).where(and(eq(serverAutopilotBuilds.guildId, guildId), eq(serverAutopilotBuilds.id, id))).get() ?? null;
}

export function updateBuild(id: number, patch: Partial<Omit<BuildRow, "id" | "guildId">>): void {
  getDb().update(serverAutopilotBuilds).set(patch).where(eq(serverAutopilotBuilds.id, id)).run();
}

export function cancelRequested(id: number): boolean {
  return Boolean(getDb().select({ c: serverAutopilotBuilds.cancelRequested }).from(serverAutopilotBuilds).where(eq(serverAutopilotBuilds.id, id)).get()?.c);
}

export function listBuilds(guildId: string, limit = 20): BuildRow[] {
  return getDb()
    .select()
    .from(serverAutopilotBuilds)
    .where(eq(serverAutopilotBuilds.guildId, guildId))
    .orderBy(desc(serverAutopilotBuilds.createdAt), desc(serverAutopilotBuilds.id))
    .limit(limit)
    .all();
}

export function activeBuild(guildId: string): BuildRow | null {
  return (
    getDb()
      .select()
      .from(serverAutopilotBuilds)
      .where(and(eq(serverAutopilotBuilds.guildId, guildId), inArray(serverAutopilotBuilds.status, ["queued", "running"])))
      .get() ?? null
  );
}

/** The newest earlier build of the same template that didn't finish, for resuming with its ids. */
export function lastUnfinishedBuild(guildId: string, templateId: string, beforeId: number): BuildRow | null {
  const rows = getDb()
    .select()
    .from(serverAutopilotBuilds)
    .where(and(eq(serverAutopilotBuilds.guildId, guildId), eq(serverAutopilotBuilds.kind, "build"), lt(serverAutopilotBuilds.id, beforeId)))
    .orderBy(desc(serverAutopilotBuilds.id))
    .limit(5)
    .all();
  for (const row of rows) {
    if (row.status !== "failed" && row.status !== "cancelled") continue;
    try {
      if ((JSON.parse(row.template ?? "{}") as { id?: string }).id === templateId) return row;
    } catch {
      /* unreadable row */
    }
  }
  return null;
}

/** The newest restores (which run as builds of their own kind). */
export function listRestores(guildId: string, limit: number): BuildRow[] {
  return getDb()
    .select()
    .from(serverAutopilotBuilds)
    .where(and(eq(serverAutopilotBuilds.guildId, guildId), eq(serverAutopilotBuilds.kind, "restore")))
    .orderBy(desc(serverAutopilotBuilds.id))
    .limit(limit)
    .all();
}

/** Every "made again with a new id" a server's restores have recorded, oldest first. */
export function restoredLinks(guildId: string): Link[] {
  const rows = getDb()
    .select({ idMap: serverAutopilotBuilds.idMap })
    .from(serverAutopilotBuilds)
    .where(and(eq(serverAutopilotBuilds.guildId, guildId), eq(serverAutopilotBuilds.kind, "restore")))
    .orderBy(serverAutopilotBuilds.id)
    .all();
  return rows.flatMap(({ idMap }) => {
    try {
      const map = JSON.parse(idMap) as Partial<Record<"roles" | "channels" | "items", Record<string, string>>>;
      return Object.entries({ ...map.roles, ...map.channels, ...map.items });
    } catch {
      return [];
    }
  });
}

// ── Backups ─────────────────────────────────────────────────────────────────

/** Backups being restored: kept even when a newer one would push them out. */
const held = new Set<number>();
export const holdBackup = (id: number): void => void held.add(id);
export const releaseBackup = (id: number): void => void held.delete(id);
export const isBackupHeld = (id: number): boolean => held.has(id);

export function insertBackup(values: Omit<typeof serverAutopilotBackups.$inferInsert, "id">, contents: BackupContents = {}, files: string[] = []): BackupRow {
  const row = getDb().transaction((tx) => {
    const saved = tx.insert(serverAutopilotBackups).values(values).returning().get();
    const part = (kind: string, data: unknown) => tx.insert(serverBackupParts).values({ backupId: saved.id, guildId: values.guildId, kind, data: JSON.stringify(data) }).run();
    for (const kind of CONTENT_KEYS) if (contents[kind]) part(kind, kind === "members" ? packMembers(contents.members!) : contents[kind]);
    if (files.length) part("files", files);
    return saved;
  });
  pruneBackups(values.guildId, values.reason);
  return row;
}

/** Role ids once, then each member as [user id, positions in that list]: a fraction of the size. */
function packMembers(members: SavedMember[]): { roles: string[]; members: Array<[string, number[]]> } {
  const roles = [...new Set(members.flatMap((member) => member.roles))];
  const index = new Map(roles.map((id, i) => [id, i]));
  return { roles, members: members.map((member) => [member.userId, member.roles.map((id) => index.get(id)!)]) };
}

export function getBackupContents(backupId: number, keys: readonly ContentKey[] = CONTENT_KEYS): BackupContents {
  if (!keys.length) return {};
  const rows = getDb()
    .select()
    .from(serverBackupParts)
    .where(and(eq(serverBackupParts.backupId, backupId), inArray(serverBackupParts.kind, [...keys])))
    .all();
  const contents: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      const data = JSON.parse(row.data) as unknown;
      if (row.kind === "members") {
        const packed = data as ReturnType<typeof packMembers>;
        contents.members = packed.members.map(([userId, at]) => ({ userId, roles: at.map((i) => packed.roles[i]!) }));
      } else contents[row.kind] = data;
    } catch {
      log.warn(`Part ${row.kind} of backup ${backupId} couldn't be read.`);
    }
  }
  return contents as BackupContents;
}

/** Removes the saved files none of a server's backups use. */
function pruneFiles(guildId: string): void {
  const rows = getDb().select({ data: serverBackupParts.data }).from(serverBackupParts).where(and(eq(serverBackupParts.guildId, guildId), eq(serverBackupParts.kind, "files"))).all();
  try {
    pruneAssets(guildId, new Set(rows.flatMap((row) => JSON.parse(row.data) as string[])));
  } catch (error) {
    log.warn(`Couldn't tidy the backup files of ${guildId}:`, error);
  }
}

const memberParts = (userId: string) => and(eq(serverBackupParts.kind, "members"), like(serverBackupParts.data, `%"${userId}"%`));
const memberOverwrites = (userId: string) => like(serverAutopilotBackups.structure, `%"${userId}"%`);

/** How many backups remember this person's roles or their own channel permissions. */
export function countBackupsWithMember(userId: string): number {
  const db = getDb();
  return new Set([
    ...db.select({ id: serverBackupParts.backupId }).from(serverBackupParts).where(memberParts(userId)).all().map((row) => row.id),
    ...db.select({ id: serverAutopilotBackups.id }).from(serverAutopilotBackups).where(memberOverwrites(userId)).all().map((row) => row.id),
  ]).size;
}

/** Takes one person out of every backup's role list and channel permissions ("Erase my data"). Bans stay, like other moderation records. */
export function removeMemberFromBackups(userId: string): number {
  const db = getDb();
  const total = countBackupsWithMember(userId);
  for (const row of db.select().from(serverBackupParts).where(memberParts(userId)).all()) {
    const packed = JSON.parse(row.data) as ReturnType<typeof packMembers>;
    packed.members = packed.members.filter(([id]) => id !== userId);
    db.update(serverBackupParts).set({ data: JSON.stringify(packed) }).where(and(eq(serverBackupParts.backupId, row.backupId), eq(serverBackupParts.kind, "members"))).run();
  }
  for (const row of db.select({ id: serverAutopilotBackups.id, structure: serverAutopilotBackups.structure }).from(serverAutopilotBackups).where(memberOverwrites(userId)).all()) {
    const structure = JSON.parse(row.structure) as { channels?: Array<{ overwrites?: Array<{ id: string }> }> };
    for (const channel of structure.channels ?? []) channel.overwrites = channel.overwrites?.filter((o) => o.id !== userId);
    db.update(serverAutopilotBackups).set({ structure: JSON.stringify(structure) }).where(eq(serverAutopilotBackups.id, row.id)).run();
  }
  return total;
}

export function getBackup(guildId: string, id: number): BackupRow | null {
  return getDb().select().from(serverAutopilotBackups).where(and(eq(serverAutopilotBackups.guildId, guildId), eq(serverAutopilotBackups.id, id))).get() ?? null;
}

export function listBackups(guildId: string): Omit<BackupRow, "structure">[] {
  return getDb()
    .select({
      id: serverAutopilotBackups.id,
      guildId: serverAutopilotBackups.guildId,
      reason: serverAutopilotBackups.reason,
      label: serverAutopilotBackups.label,
      roleCount: serverAutopilotBackups.roleCount,
      channelCount: serverAutopilotBackups.channelCount,
      configSnapshotId: serverAutopilotBackups.configSnapshotId,
      buildId: serverAutopilotBackups.buildId,
      createdBy: serverAutopilotBackups.createdBy,
      createdAt: serverAutopilotBackups.createdAt,
      contents: serverAutopilotBackups.contents,
    })
    .from(serverAutopilotBackups)
    .where(eq(serverAutopilotBackups.guildId, guildId))
    .orderBy(desc(serverAutopilotBackups.createdAt), desc(serverAutopilotBackups.id))
    .all();
}

export function deleteBackup(guildId: string, id: number): boolean {
  const row = getDb().delete(serverAutopilotBackups).where(and(eq(serverAutopilotBackups.guildId, guildId), eq(serverAutopilotBackups.id, id))).returning().get();
  // The settings saved with it are only reachable through the backup.
  if (row?.configSnapshotId) deleteSnapshot(guildId, row.configSnapshotId);
  if (row) {
    getDb().delete(serverBackupParts).where(eq(serverBackupParts.backupId, row.id)).run();
    pruneFiles(guildId);
  }
  return Boolean(row);
}

/** Backups taken by hand and automatic ones are counted apart, so a few builds can't push out your own. */
function pruneBackups(guildId: string, reason: string): void {
  const old = getDb()
    .select({ id: serverAutopilotBackups.id })
    .from(serverAutopilotBackups)
    .where(and(eq(serverAutopilotBackups.guildId, guildId), eq(serverAutopilotBackups.reason, reason)))
    .orderBy(desc(serverAutopilotBackups.id))
    .all()
    .slice(SA_LIMITS.backupsKept);
  for (const { id } of old) if (!held.has(id)) deleteBackup(guildId, id);
}

// ── Restart safety ──────────────────────────────────────────────────────────

/**
 * On boot, nothing can still be running: jobs that were mid-way when the process stopped are
 * marked failed (builds keep their finished steps and created ids, so rerunning continues), and
 * generations that produced nothing give their free use back.
 */
export async function failInterruptedJobs(): Promise<void> {
  const db = getDb();
  const now = new Date();
  const builds = db.select().from(serverAutopilotBuilds).where(inArray(serverAutopilotBuilds.status, ["queued", "running"])).all();
  for (const build of builds) {
    let errors: Array<{ step: string; message: string }> = [];
    let steps: Array<{ status: string; note: string }> = [];
    try {
      errors = JSON.parse(build.errors);
      steps = JSON.parse(build.steps);
    } catch {
      /* keep defaults */
    }
    const running = steps.find((s) => s.status === "running") as ({ id?: string } & { status: string; note: string }) | undefined;
    for (const step of steps) {
      if (step.status === "running") {
        step.status = "failed";
        step.note = "Interrupted by a restart";
      } else if (step.status === "pending") step.status = "skipped";
    }
    errors.push({ step: running?.id ?? "build", message: RESTART_MESSAGE });
    db.update(serverAutopilotBuilds)
      .set({ status: "failed", steps: JSON.stringify(steps), errors: JSON.stringify(errors), finishedAt: now })
      .where(eq(serverAutopilotBuilds.id, build.id))
      .run();
  }
  const generations = db.select().from(serverAutopilotGenerations).where(eq(serverAutopilotGenerations.status, "running")).all();
  for (const generation of generations) {
    let templates: unknown[] = [];
    try {
      templates = JSON.parse(generation.templates) as unknown[];
    } catch {
      /* none */
    }
    db.update(serverAutopilotGenerations)
      .set({ status: templates.length ? "done" : "failed", error: templates.length ? null : RESTART_GENERATION_MESSAGE, progress: 3, finishedAt: now })
      .where(eq(serverAutopilotGenerations.id, generation.id))
      .run();
    if (!templates.length && generation.charged) {
      const { refundFreeAiUse } = await import("../ai/usage.js");
      await refundFreeAiUse(generation.guildId).catch(() => null);
    }
  }
  if (builds.length || generations.length) log.info(`[server_autopilot] Marked ${builds.length} build(s) and ${generations.length} generation(s) as interrupted.`);
}
