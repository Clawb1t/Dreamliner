import { gunzipSync, gzipSync } from "node:zlib";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { guildConfigs, guildSnapshots, serverAutopilotBackups } from "../db/schema.js";
import { actorFromUpdatedBy } from "./grantableRoleFields.js";
import { loadDefaultConfig } from "./default.js";
import { areasOf, diffSettings, reverseChanges, withoutDefaultDrift, type SettingChange } from "./history.js";
import type { GuildConfig } from "./schemas/guild.js";
import { deepMerge, validateGuildConfig } from "./validator.js";

/**
 * Snapshots of a server's settings. One is saved each time a setting changes
 * (`recordSettingsChange`, called by ConfigManager after every save), holding the settings as they
 * were left and exactly what changed; people can also save or upload one by hand. Restoring and
 * undoing live in snapshotRollback.ts.
 */

/** Snapshots a server keeps. The ones saved by hand are counted apart, so changes never push them out. */
export const SNAPSHOTS_KEPT = { automatic: 100, manual: 50 } as const;

/**
 * change: a setting was changed. rollback: an earlier snapshot was restored, or a change undone.
 * baseline: the settings just before the first recorded change. manual: saved or uploaded by hand.
 * server_autopilot: the settings half of a server backup (shown on the Backups page instead).
 * pre_rollback and auto are from before snapshots were saved on change, and are no longer made.
 */
export type SnapshotReason = "change" | "rollback" | "baseline" | "manual" | "server_autopilot" | "pre_rollback" | "auto";

const REASONS: ReadonlySet<string> = new Set<SnapshotReason>(["change", "rollback", "baseline", "manual", "server_autopilot", "pre_rollback", "auto"]);

export type SnapshotRow = {
  id: number;
  guildId: string;
  label: string | null;
  reason: SnapshotReason;
  createdBy: string | null;
  /** Where the change came from: "member", "server-autopilot", "snapshot-rollback", or the bot's own job ("premium"). */
  source: string | null;
  createdAt: Date;
  changeCount: number;
  areas: string[];
  changes: SettingChange[];
  /** The saved settings that differ from Dreamliner's defaults. */
  overrides: Record<string, unknown>;
};

export type SnapshotSummary = Omit<SnapshotRow, "changes" | "overrides">;

type StoredRow = typeof guildSnapshots.$inferSelect;

function parse<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return (JSON.parse(text) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

const PACKED = "gz:";
/** Settings are mostly repeated text: packed, a snapshot takes about a fifth of the space. */
const pack = (value: unknown) => PACKED + gzipSync(JSON.stringify(value)).toString("base64");

function unpack(text: string | null): Record<string, unknown> {
  if (!text?.startsWith(PACKED)) return parse(text, {});
  try {
    return parse(gunzipSync(Buffer.from(text.slice(PACKED.length), "base64")).toString("utf8"), {});
  } catch {
    return {};
  }
}

function summaryOf(row: Omit<StoredRow, "configJson" | "userConfigJson" | "changes">): SnapshotSummary {
  return {
    id: row.id,
    guildId: row.guildId,
    label: row.label,
    reason: REASONS.has(row.reason) ? (row.reason as SnapshotReason) : "manual",
    createdBy: row.createdBy,
    source: row.source,
    createdAt: row.createdAt,
    changeCount: row.changeCount,
    areas: parse<string[]>(row.areas, []),
  };
}

const rowOf = (row: StoredRow): SnapshotRow => ({ ...summaryOf(row), changes: parse<SettingChange[]>(row.changes, []), overrides: unpack(row.userConfigJson) });

/** The full settings a set of overrides gives today, repaired the same way a save is. */
export function settingsFrom(overrides: Record<string, unknown>): GuildConfig {
  const defaults = loadDefaultConfig();
  const result = validateGuildConfig(deepMerge(defaults as unknown as Record<string, unknown>, overrides), { repair: true });
  return result.success ? result.data : defaults;
}

function insert(input: {
  guildId: string;
  label: string | null;
  reason: SnapshotReason;
  createdBy: string | null;
  source: string | null;
  overrides: Record<string, unknown>;
  changes?: SettingChange[];
}): SnapshotRow {
  const changes = input.changes ?? [];
  const row = getDb()
    .insert(guildSnapshots)
    .values({
      guildId: input.guildId,
      label: input.label,
      reason: input.reason,
      createdBy: input.createdBy,
      source: input.source,
      createdAt: new Date(),
      // The full settings are worked out from the overrides when they're needed (settingsFrom).
      configJson: "",
      userConfigJson: pack(input.overrides),
      changes: changes.length ? JSON.stringify(changes) : null,
      changeCount: changes.length,
      areas: JSON.stringify(areasOf(changes)),
    })
    .returning()
    .get();
  pruneSnapshots(input.guildId);
  return rowOf(row);
}

/** Saves the server's settings as they are now. */
export function createSnapshot(input: { guildId: string; label: string | null; reason: "manual" | "server_autopilot"; createdBy: string | null }): SnapshotRow {
  const current = getDb().select({ user: guildConfigs.userConfigJson }).from(guildConfigs).where(eq(guildConfigs.guildId, input.guildId)).get();
  return insert({ ...input, source: "member", overrides: parse(current?.user, {}) });
}

/** Saves settings that aren't the server's current ones, such as an uploaded file. */
export function createSnapshotFromOverrides(input: { guildId: string; label: string | null; createdBy: string | null; overrides: Record<string, unknown> }): SnapshotRow {
  return insert({ ...input, reason: "manual", source: "member" });
}

// ── Saving on change ────────────────────────────────────────────────────────

/** Says what a save was, when it's more than an ordinary change. */
export type SaveNote = { reason: "rollback"; label: string };

const AUTOMATIC: SnapshotReason[] = ["change", "rollback", "baseline"];

function sourceOf(updatedBy: string): string {
  if (/^\d+$/.test(updatedBy)) return "member";
  return updatedBy.replace(/^system:/, "").replace(/:\d+$/, "").slice(0, 60) || "system";
}

/** Saves that belong together become one snapshot: a page that saves in two goes, or one Autopilot build. */
function joinWindowMs(source: string): number {
  if (source === "server-autopilot") return 10 * 60_000;
  return 5_000;
}

/**
 * Saves a snapshot of settings that have just been saved, if anything changed. Never throws: a
 * problem here mustn't fail the save itself.
 */
export function recordSettingsChange(input: {
  guildId: string;
  updatedBy: string;
  previous: GuildConfig;
  next: GuildConfig;
  previousOverrides: Record<string, unknown>;
  nextOverrides: Record<string, unknown>;
  note?: SaveNote;
}): SnapshotRow | null {
  const { guildId, previousOverrides, nextOverrides } = input;
  const source = sourceOf(input.updatedBy);
  const createdBy = actorFromUpdatedBy(input.updatedBy);
  const changesFrom = (before: unknown) => withoutDefaultDrift(diffSettings(before, input.next), previousOverrides, nextOverrides);
  const changes = changesFrom(input.previous);
  if (!changes.length) return null;

  const db = getDb();
  const latest = db.select().from(guildSnapshots).where(eq(guildSnapshots.guildId, guildId)).orderBy(desc(guildSnapshots.id)).limit(1).get();
  if (
    latest &&
    !input.note &&
    latest.reason === "change" &&
    latest.source === source &&
    latest.createdBy === createdBy &&
    Date.now() - latest.createdAt.getTime() < joinWindowMs(source)
  ) {
    const earlier = parse<SettingChange[]>(latest.changes, []);
    const start = reverseChanges(input.previous, earlier);
    const joined = diffSettings(start, input.next).filter((change) => overlaps(change, [...earlier, ...changes]));
    if (!joined.length) {
      // Changed and changed straight back: nothing happened.
      db.delete(guildSnapshots).where(eq(guildSnapshots.id, latest.id)).run();
      return null;
    }
    const row = db
      .update(guildSnapshots)
      .set({ userConfigJson: pack(nextOverrides), changes: JSON.stringify(joined), changeCount: joined.length, areas: JSON.stringify(areasOf(joined)) })
      .where(eq(guildSnapshots.id, latest.id))
      .returning()
      .get();
    return rowOf(row);
  }

  const started = db
    .select({ id: guildSnapshots.id })
    .from(guildSnapshots)
    .where(and(eq(guildSnapshots.guildId, guildId), inArray(guildSnapshots.reason, AUTOMATIC)))
    .limit(1)
    .get();
  if (!started) insert({ guildId, label: null, reason: "baseline", createdBy: null, source: null, overrides: previousOverrides });

  return insert({ guildId, label: input.note?.label ?? null, reason: input.note?.reason ?? "change", createdBy, source, overrides: nextOverrides, changes });
}

/** Whether a change is at, above or below one of `known` (so a moved default isn't picked up when joining). */
function overlaps(change: SettingChange, known: SettingChange[]): boolean {
  return known.some((other) => {
    const length = Math.min(other.path.length, change.path.length);
    return other.path.slice(0, length).every((key, i) => key === change.path[i]);
  });
}

// ── Reading ─────────────────────────────────────────────────────────────────

const SUMMARY_COLUMNS = {
  id: guildSnapshots.id,
  guildId: guildSnapshots.guildId,
  label: guildSnapshots.label,
  reason: guildSnapshots.reason,
  createdBy: guildSnapshots.createdBy,
  source: guildSnapshots.source,
  createdAt: guildSnapshots.createdAt,
  changeCount: guildSnapshots.changeCount,
  areas: guildSnapshots.areas,
};

/** Every snapshot on the Snapshots page, newest first (a server has at most about 150). */
export function listSnapshots(guildId: string): SnapshotSummary[] {
  return getDb()
    .select(SUMMARY_COLUMNS)
    .from(guildSnapshots)
    .where(and(eq(guildSnapshots.guildId, guildId), notInArray(guildSnapshots.reason, ["server_autopilot"])))
    .orderBy(desc(guildSnapshots.id))
    .all()
    .map(summaryOf);
}

/** Snapshots whose recorded changes mention `text`: a setting's name, or an old or new value. */
export function snapshotsMentioning(guildId: string, text: string): Set<number> {
  const needle = text.toLowerCase();
  const rows = getDb()
    .select({ id: guildSnapshots.id })
    .from(guildSnapshots)
    .where(and(eq(guildSnapshots.guildId, guildId), sql`(instr(lower(${guildSnapshots.changes}), ${needle}) > 0 OR instr(lower(${guildSnapshots.changes}), ${needle.replace(/\s+/g, "_")}) > 0)`))
    .all();
  return new Set(rows.map((row) => row.id));
}

export function getSnapshot(guildId: string, id: number): SnapshotRow | null {
  const row = getDb()
    .select()
    .from(guildSnapshots)
    .where(and(eq(guildSnapshots.guildId, guildId), eq(guildSnapshots.id, id)))
    .get();
  return row ? rowOf(row) : null;
}

export function deleteSnapshot(guildId: string, id: number): boolean {
  return (
    getDb()
      .delete(guildSnapshots)
      .where(and(eq(guildSnapshots.guildId, guildId), eq(guildSnapshots.id, id)))
      .run().changes > 0
  );
}

/**
 * Deletes a server's oldest snapshots past SNAPSHOTS_KEPT. The ones that belong to a backup stay as
 * long as that backup does (a new one gets a few minutes for its backup to be saved).
 */
export function pruneSnapshots(guildId: string): void {
  const db = getDb();
  const rows = db
    .select({ id: guildSnapshots.id, reason: guildSnapshots.reason, createdAt: guildSnapshots.createdAt })
    .from(guildSnapshots)
    .where(eq(guildSnapshots.guildId, guildId))
    .orderBy(desc(guildSnapshots.id))
    .all();
  const manual = rows.filter((row) => row.reason === "manual").slice(SNAPSHOTS_KEPT.manual);
  const automatic = rows.filter((row) => row.reason !== "manual" && row.reason !== "server_autopilot").slice(SNAPSHOTS_KEPT.automatic);
  let orphaned = rows.filter((row) => row.reason === "server_autopilot" && Date.now() - row.createdAt.getTime() > 10 * 60_000);
  if (orphaned.length) {
    const used = new Set(
      db.select({ id: serverAutopilotBackups.configSnapshotId }).from(serverAutopilotBackups).where(eq(serverAutopilotBackups.guildId, guildId)).all().map((row) => row.id),
    );
    orphaned = orphaned.filter((row) => !used.has(row.id));
  }
  const ids = [...manual, ...automatic, ...orphaned].map((row) => row.id);
  if (ids.length) db.delete(guildSnapshots).where(and(eq(guildSnapshots.guildId, guildId), inArray(guildSnapshots.id, ids))).run();
}
