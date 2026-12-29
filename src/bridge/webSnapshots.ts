import type { Client, Guild } from "discord.js";
import { loadDefaultConfig } from "../config/default.js";
import { describeChanges } from "../config/history.js";
import { changesIfRestored, rollbackToSnapshot, undoSnapshotChanges, undoableChanges } from "../config/snapshotRollback.js";
import {
  SNAPSHOTS_KEPT,
  createSnapshot,
  createSnapshotFromOverrides,
  deleteSnapshot,
  getSnapshot,
  listSnapshots,
  settingsFrom,
  snapshotsMentioning,
  type SnapshotSummary,
} from "../config/snapshots.js";
import { computeUserOverrides, validateGuildConfig } from "../config/validator.js";
import { configManager } from "../config/manager.js";
import type { SAPerson } from "../core/serverAutopilot/types.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { personOf, resolvePeople } from "./serverAutopilotShared.js";

// The dashboard's Snapshots page: every settings change with what it changed, and restoring from one.

/** Uploaded files are small JSON exports: anything bigger is refused before it's parsed. */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const LABEL_MAX = 100;
const PAGE_MAX = 50;
/** Changes named on each row of the list. */
const NAMED = 3;
const DAY = 24 * 60 * 60_000;
const TREND_DAYS = 30;

type Response = { status: number; json: Record<string, unknown> };
const ok = (json: Record<string, unknown> = {}): Response => ({ status: 200, json: { ok: true, ...json } });
const fail = (status: number, error: string): Response => ({ status, json: { error } });

/** The page's filter chips, and which snapshots each one shows. */
const KINDS: Record<string, ReadonlySet<SnapshotSummary["reason"]>> = {
  changes: new Set(["change"]),
  restores: new Set(["rollback", "pre_rollback"]),
  manual: new Set(["manual"]),
  timed: new Set(["auto"]),
};

const view = (row: SnapshotSummary, people: Map<string, SAPerson>) => ({
  id: row.id,
  label: row.label,
  reason: row.reason,
  source: row.source,
  createdBy: row.createdBy,
  person: personOf(people, row.createdBy),
  createdAt: row.createdAt.toISOString(),
  changeCount: row.changeCount,
  areas: row.areas,
});

async function listRoute(guild: Guild, query: URLSearchParams): Promise<Response> {
  const all = listSnapshots(guild.id);
  const text = query.get("q")?.trim().slice(0, 100) ?? "";
  const kind = KINDS[query.get("kind") ?? ""];
  const area = query.get("area")?.trim();
  const actor = query.get("actor")?.trim();
  const number = /^#?(\d{1,10})$/.exec(text)?.[1];
  const mentioned = text ? snapshotsMentioning(guild.id, text) : null;
  const rows = all.filter(
    (row) =>
      (!kind || kind.has(row.reason)) &&
      (!area || row.areas.includes(area)) &&
      (!actor || row.createdBy === actor) &&
      (!mentioned || mentioned.has(row.id) || row.id === Number(number) || row.label?.toLowerCase().includes(text.toLowerCase())),
  );
  if (query.get("sort") === "oldest") rows.reverse();
  if (query.get("sort") === "biggest") rows.sort((a, b) => b.changeCount - a.changeCount);

  const whole = (name: string, fallback: number, max: number) => Math.min(max, Math.max(0, Math.trunc(Number(query.get(name) ?? fallback)) || 0));
  const limit = whole("limit", 25, PAGE_MAX) || 25;
  const offset = whole("offset", 0, 1_000_000);
  const page = rows.slice(offset, offset + limit);
  const people = await resolvePeople(guild, page.map((row) => row.createdBy));
  const snapshots = page.map((row) => {
    const named = row.changeCount ? describeChanges(getSnapshot(guild.id, row.id)?.changes ?? [], NAMED) : null;
    return { ...view(row, people), named: named?.changes.map(({ area, steps }) => ({ area, steps })) ?? [] };
  });
  return ok({ snapshots, total: rows.length, limit, offset, stats: statsOf(all) });
}

function statsOf(rows: SnapshotSummary[]) {
  const now = Date.now();
  const since = (days: number) => rows.filter((row) => now - row.createdAt.getTime() < days * DAY);
  const areas = new Map<string, number>();
  for (const row of rows) for (const area of row.areas) areas.set(area, (areas.get(area) ?? 0) + 1);
  const perDay = new Map<string, number>();
  for (const row of rows) perDay.set(row.createdAt.toISOString().slice(0, 10), (perDay.get(row.createdAt.toISOString().slice(0, 10)) ?? 0) + 1);
  return {
    total: rows.length,
    byKind: Object.fromEntries(Object.entries(KINDS).map(([kind, reasons]) => [kind, rows.filter((row) => reasons.has(row.reason)).length])),
    last7d: since(7).length,
    last30d: since(30).length,
    settingsChanged30d: since(30).reduce((sum, row) => sum + row.changeCount, 0),
    people30d: new Set(since(30).flatMap((row) => (row.createdBy ? [row.createdBy] : []))).size,
    areas: [...areas].sort((a, b) => b[1] - a[1]).map(([area, count]) => ({ area, count })),
    /** Snapshots per day (UTC), oldest first. */
    daily: Array.from({ length: TREND_DAYS }, (_, i) => {
      const date = new Date(now - (TREND_DAYS - 1 - i) * DAY).toISOString().slice(0, 10);
      return perDay.get(date) ?? 0;
    }),
    kept: SNAPSHOTS_KEPT,
  };
}

async function oneRoute(guild: Guild, id: number): Promise<Response> {
  const row = getSnapshot(guild.id, id);
  // The settings half of a backup belongs to the Backups page.
  if (!row || row.reason === "server_autopilot") return fail(404, "That snapshot no longer exists.");
  const undo = undoableChanges(row.changes, await configManager.getEffectiveConfig(guild.id));
  const all = listSnapshots(guild.id);
  const at = all.findIndex((other) => other.id === id);
  return ok({
    snapshot: view(row, await resolvePeople(guild, [row.createdBy])),
    changed: describeChanges(row.changes),
    /** How many of its changes can still be undone, are back already, or were changed again since. */
    undo: { undoable: undo.undoable.length, alreadyBack: undo.alreadyBack.length, changedSince: undo.changedSince.length },
    /** What restoring all of it would change now. */
    restore: describeChanges(await changesIfRestored(guild.id, row.overrides)),
    newerId: all[at - 1]?.id ?? null,
    olderId: all[at + 1]?.id ?? null,
  });
}

/**
 * Saves an uploaded export as a snapshot. The file is only ever parsed as JSON and then goes through
 * the same validate-and-repair step as every other save, so unknown or broken settings are left out.
 */
function importRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Response {
  if (typeof body.configJson !== "string" || !body.configJson.trim()) return fail(400, "configJson is required");
  if (Buffer.byteLength(body.configJson, "utf8") > MAX_UPLOAD_BYTES) return fail(400, "That file is too large (2 MB at most).");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.configJson);
  } catch {
    return fail(400, "That file isn't valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail(400, "That doesn't look like a Dreamliner snapshot.");
  const validated = validateGuildConfig(parsed, { repair: true });
  if (!validated.success) return fail(400, validated.errors[0] ?? "That file isn't a valid Dreamliner snapshot.");
  const row = createSnapshotFromOverrides({ guildId: guild.id, label: labelOf(body), createdBy: userId, overrides: computeUserOverrides(validated.data, loadDefaultConfig()) });
  audit(client, guild.id, userId, "Snapshot uploaded", `Snapshot #${row.id} was added from a file.`, { snapshotId: row.id });
  return ok({ snapshot: view(row, new Map()) });
}

const labelOf = (body: Record<string, unknown>) => (typeof body.label === "string" ? body.label.trim().slice(0, LABEL_MAX) || null : null);

function audit(client: Client, guildId: string, userId: string, title: string, summary: string, payload: Record<string, unknown>): void {
  trackDashboardAction(client, guildId, userId, { eventType: "dashboard_config", title, summary, details: [], payload });
}

/**
 * Routes under /bridge/guilds/:guildId/snapshots: list and save, `import`, `:id` (GET, DELETE),
 * `:id/download`, `:id/rollback` and `:id/undo`. The bridge has already checked Manage Server.
 */
export async function handleSnapshotsBridge(client: Client, guild: Guild, method: string, segments: string[], query: URLSearchParams, body: Record<string, unknown>, userId: string): Promise<Response> {
  const [first, action] = segments;
  if (!first) {
    if (method === "GET") return listRoute(guild, query);
    if (method === "POST") {
      const row = createSnapshot({ guildId: guild.id, label: labelOf(body), reason: "manual", createdBy: userId });
      audit(client, guild.id, userId, "Snapshot saved", `Snapshot #${row.id} was saved by hand.`, { snapshotId: row.id });
      return ok({ snapshot: view(row, new Map()) });
    }
    return fail(405, "Method not allowed");
  }
  if (first === "import" && !action) return method === "POST" ? importRoute(client, guild, body, userId) : fail(405, "Method not allowed");
  if (!/^\d{1,12}$/.test(first)) return fail(404, "Not found");
  const id = Number(first);

  if (!action && method === "GET") return oneRoute(guild, id);
  if (!action && method === "DELETE") {
    const row = getSnapshot(guild.id, id);
    if (!row || row.reason === "server_autopilot" || !deleteSnapshot(guild.id, id)) return fail(404, "That snapshot no longer exists.");
    audit(client, guild.id, userId, "Snapshot deleted", `Snapshot #${id} was deleted.`, { snapshotId: id });
    return ok();
  }
  if (action === "download" && method === "GET") {
    const row = getSnapshot(guild.id, id);
    return row ? ok({ configJson: JSON.stringify(settingsFrom(row.overrides), null, 2) }) : fail(404, "That snapshot no longer exists.");
  }
  if (action === "rollback" && method === "POST") {
    const row = getSnapshot(guild.id, id);
    if (row && !(await changesIfRestored(guild.id, row.overrides)).length) return fail(400, "Your settings already match this snapshot.");
    const result = await rollbackToSnapshot(guild.id, id, userId);
    if (!result.ok) return fail(400, result.error);
    audit(client, guild.id, userId, "Settings restored", `All settings went back to snapshot #${id}.`, { snapshotId: id });
    return ok();
  }
  if (action === "undo" && method === "POST") {
    const result = await undoSnapshotChanges(guild.id, id, userId);
    if (!result.ok) return fail(400, result.error);
    audit(client, guild.id, userId, "Settings change undone", `Undid ${result.undone} change${result.undone === 1 ? "" : "s"} from snapshot #${id}.`, { snapshotId: id });
    return ok({ undone: result.undone, skipped: result.skipped });
  }
  return fail(404, "Not found");
}
