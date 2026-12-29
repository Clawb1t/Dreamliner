import YAML from "yaml";
import { diffSettings, keepPostedIds, reverseChanges, sameSetting, setValueAt, valueAt, withoutDefaultDrift, type SettingChange } from "./history.js";
import { loadDefaultConfig } from "./default.js";
import { configManager } from "./manager.js";
import { getSnapshot, settingsFrom, type SnapshotRow } from "./snapshots.js";
import { deepEqual } from "./validator.js";
import { remapIds } from "../core/serverBackups/links.js";

export type RollbackResult = { ok: true; snapshot: SnapshotRow } | { ok: false; error: string };

const actorOf = (userId: string) => `system:snapshot-rollback:${userId}`;

/**
 * Puts all of a server's settings back to how a snapshot has them. Goes through the normal save, so
 * the same checks run as for the dashboard's own Save button, settings that no longer exist are
 * left out, and newer ones keep their defaults. The save is recorded as a snapshot of its own, which
 * is what makes a restore undoable. `adjust` can change the settings first (a server backup points
 * them at channels and roles that were made again).
 */
export async function rollbackToSnapshot(guildId: string, snapshotId: number, actorId: string, adjust = (overrides: Record<string, unknown>) => overrides): Promise<RollbackResult> {
  const snapshot = getSnapshot(guildId, snapshotId);
  if (!snapshot) return { ok: false, error: "That snapshot no longer exists." };
  const label = snapshot.reason === "server_autopilot" ? "Restored with a backup" : `Went back to snapshot #${snapshot.id}`;
  const overrides = adjust(snapshot.overrides);
  keepPostedIds(overrides, await configManager.getEffectiveConfig(guildId));
  const result = await configManager.saveGuildConfig(guildId, YAML.stringify(overrides), actorOf(actorId), { reason: "rollback", label });
  if (!result.success) return { ok: false, error: result.errors.join("\n") };
  return { ok: true, snapshot };
}

/** Points the settings at channels and roles that were made again with a new id. False when nothing used the old ones. */
export async function repointSettings(guildId: string, map: Record<string, string>, actorId: string): Promise<boolean> {
  const result = await configManager.rewriteUserOverrides(
    guildId,
    (overrides) => {
      const next = remapIds(overrides, map);
      if (deepEqual(next, overrides)) return false;
      for (const key of Object.keys(overrides)) delete overrides[key];
      Object.assign(overrides, next);
      return true;
    },
    actorOf(actorId),
    { reason: "rollback", label: "Followed restored channels and roles" },
  );
  if (result && !result.success) throw new Error(result.errors.join("\n"));
  return Boolean(result);
}

/** What restoring these saved settings would change right now. Empty when they match. */
export async function changesIfRestored(guildId: string, overrides: Record<string, unknown>): Promise<SettingChange[]> {
  const changes = diffSettings(await configManager.getEffectiveConfig(guildId), settingsFrom(overrides));
  return withoutDefaultDrift(changes, await configManager.getUserOverrides(guildId), overrides);
}

/** Which of a snapshot's changes can still be undone, given the settings now. */
export function undoableChanges(changes: SettingChange[], current: unknown): { undoable: SettingChange[]; alreadyBack: SettingChange[]; changedSince: SettingChange[] } {
  const out = { undoable: [] as SettingChange[], alreadyBack: [] as SettingChange[], changedSince: [] as SettingChange[] };
  for (const change of changes) {
    const now = valueAt(current, change.path);
    if (sameSetting(now, change.after, change.path)) out.undoable.push(change);
    else if (sameSetting(now, change.before, change.path)) out.alreadyBack.push(change);
    else out.changedSince.push(change);
  }
  return out;
}

export type UndoResult = { ok: true; snapshot: SnapshotRow; undone: number; skipped: number } | { ok: false; error: string };

/** Undoes one snapshot's changes and nothing else. A setting that was changed again since is left alone. */
export async function undoSnapshotChanges(guildId: string, snapshotId: number, actorId: string): Promise<UndoResult> {
  const snapshot = getSnapshot(guildId, snapshotId);
  if (!snapshot) return { ok: false, error: "That snapshot no longer exists." };
  if (!snapshot.changes.length) return { ok: false, error: "This snapshot didn't change anything, so there's nothing to undo." };

  let plan = undoableChanges(snapshot.changes, await configManager.getEffectiveConfig(guildId));
  const defaults = loadDefaultConfig();
  const result = await configManager.rewriteUserOverrides(
    guildId,
    (overrides, current) => {
      plan = undoableChanges(snapshot.changes, current);
      const target = reverseChanges(current, plan.undoable);
      for (const { path } of plan.undoable) {
        const value = valueAt(target, path);
        // Back to a default means not set at all, so it keeps following the default.
        setValueAt(overrides, path, deepEqual(value, valueAt(defaults, path)) ? undefined : value);
      }
      keepPostedIds(overrides, current);
      return plan.undoable.length > 0;
    },
    actorOf(actorId),
    { reason: "rollback", label: `Undid snapshot #${snapshot.id}` },
  );
  if (!result) {
    return { ok: false, error: plan.changedSince.length ? "Everything here has been changed again since, so there's nothing left to undo." : "This has already been undone." };
  }
  if (!result.success) return { ok: false, error: result.errors.join("\n") };
  return { ok: true, snapshot, undone: plan.undoable.length, skipped: plan.changedSince.length };
}
