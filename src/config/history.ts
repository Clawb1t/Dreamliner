/**
 * What changed between two versions of a server's settings, for the dashboard's Snapshots page.
 * Pure: nothing here reads or writes the database (see snapshots.ts).
 *
 * `diffSettings` gives the raw changes, stored with each snapshot, with lists kept whole so a change
 * can be put back exactly. `describeChanges` turns those into the finer view people read: which
 * item in a list, which field on it, what was added or taken away.
 */
import { deepEqual } from "./validator.js";

export type SettingChange = { path: string[]; before?: unknown; after?: unknown };

/** One step on the way to a changed value: a setting's key, or an item in a list (its name, or its place). */
export type ChangeStep = { key: string } | { item: string; index: number };

export type ChangeView = {
  /** Plugin key, or "server" for server-wide settings. */
  area: string;
  steps: ChangeStep[];
  /** `list`: values added to or taken from a simple list. `order`: the same items in a new order. */
  kind: "added" | "removed" | "changed" | "list" | "order";
  before?: unknown;
  after?: unknown;
  added?: unknown[];
  removed?: unknown[];
};

export const SERVER_AREA = "server";

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (value: Dict, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/**
 * Message and channel ids the bot fills in by itself after posting something. Nobody chose them, so
 * they never count as a change. `*` is any item of a list.
 */
const BOT_WRITTEN: ReadonlyArray<readonly string[]> = [
  ["plugins", "scam_protect", "config", "channel_id"],
  ["plugins", "scam_protect", "config", "warning_message_id"],
  ["plugins", "tickets", "config", "panels", "*", "message_id"],
  ["plugins", "applications", "config", "openings", "*", "message_id"],
];

/** `value` (found at `path`) without the ids the bot writes. */
function withoutBotWritten(value: unknown, path: string[]): unknown {
  let out = value;
  for (const pattern of BOT_WRITTEN) {
    if (pattern.length < path.length || !path.every((key, i) => pattern[i] === "*" || pattern[i] === key)) continue;
    out = without(out, pattern.slice(path.length));
  }
  return out;
}

function without(value: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return undefined;
  if (head === "*") return Array.isArray(value) ? value.map((item) => without(item, rest)) : value;
  if (!isDict(value) || !has(value, head)) return value;
  const copy = { ...value };
  if (rest.length) copy[head] = without(copy[head], rest);
  else delete copy[head];
  return copy;
}

/** Whether two values of the same setting match, leaving out the ids the bot writes. */
export function sameSetting(a: unknown, b: unknown, path: string[]): boolean {
  return deepEqual(a, b) || deepEqual(withoutBotWritten(a, path), withoutBotWritten(b, path));
}

/**
 * Keeps today's posted message ids in `overrides` that are about to be restored, in place. An older
 * copy has older ids (or none), and the bot would lose track of the panels and forms it has posted.
 */
export function keepPostedIds(overrides: Dict, current: unknown): void {
  for (const pattern of BOT_WRITTEN) {
    const star = pattern.indexOf("*");
    const field = pattern[pattern.length - 1]!;
    if (star === -1) continue; // Single ids are kept by every save (BOT_OWNED_FIELDS in manager.ts).
    const items = valueAt(overrides, pattern.slice(0, star));
    const live = valueAt(current, pattern.slice(0, star));
    if (!Array.isArray(items) || !Array.isArray(live)) continue;
    for (const item of items) {
      if (!isDict(item)) continue;
      const now = live.find((other) => isDict(other) && other.id === item.id) as Dict | undefined;
      if (now && has(now, field)) item[field] = now[field];
    }
  }
}

/** Every setting that differs. Lists are compared whole. */
export function diffSettings(before: unknown, after: unknown, path: string[] = []): SettingChange[] {
  if (deepEqual(before, after)) return [];
  if (isDict(before) && isDict(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((key) => diffSettings(before[key], after[key], [...path, key]));
  }
  if (sameSetting(before, after, path)) return [];
  return [{ path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }];
}

export function valueAt(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const key of path) {
    if (!isDict(current) || !has(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

/** Sets (or, with undefined, removes) a value in place, making the objects on the way. */
export function setValueAt(root: Dict, path: readonly string[], value: unknown): void {
  let current = root;
  for (const key of path.slice(0, -1)) {
    // Own keys only, so a hand-edited key such as "__proto__" can't reach outside the settings.
    if (!has(current, key) || !isDict(current[key])) {
      if (value === undefined) return;
      Object.defineProperty(current, key, { value: {}, writable: true, enumerable: true, configurable: true });
    }
    current = current[key] as Dict;
  }
  const last = path[path.length - 1];
  if (last === undefined) return;
  if (value === undefined) delete current[last];
  else Object.defineProperty(current, last, { value, writable: true, enumerable: true, configurable: true });
}

/** The settings as they were before `changes` were made. */
export function reverseChanges(settings: unknown, changes: SettingChange[]): Dict {
  const root = structuredClone(isDict(settings) ? settings : {});
  for (const change of changes) setValueAt(root, change.path, structuredClone(change.before));
  return root;
}

/**
 * Drops changes nobody made: a value that neither save set comes from Dreamliner's own defaults, so
 * it only moved because a default did.
 */
export function withoutDefaultDrift(changes: SettingChange[], previousOverrides: unknown, nextOverrides: unknown): SettingChange[] {
  return changes.filter((change) => valueAt(previousOverrides, change.path) !== undefined || valueAt(nextOverrides, change.path) !== undefined);
}

/** The plugins (and "server") that a set of changes touches, most changed first. */
export function areasOf(changes: SettingChange[]): string[] {
  const counts = new Map<string, number>();
  for (const change of changes) {
    const { area } = areaOf(change.path);
    counts.set(area, (counts.get(area) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([area]) => area);
}

function areaOf(path: string[]): { area: string; rest: string[] } {
  if (path[0] !== "plugins" || !path[1]) return { area: SERVER_AREA, rest: path };
  return { area: path[1], rest: path[2] === "config" ? path.slice(3) : path.slice(2) };
}

// ── The readable view ───────────────────────────────────────────────────────

/** What can tell the items of a list apart, best first. */
const IDENTITY_KEYS = ["id", "key", "role_id", "role", "channel_id", "channel", "user_id", "emoji", "name", "label", "title"];
const NAME_KEYS = ["name", "title", "label", "question", "text", "role_id", "role", "channel_id", "channel", "user_id", "emoji", "id", "key"];

const isPlain = (value: unknown): value is string | number | boolean => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

function identityKey(...lists: Dict[][]): string | null {
  return (
    IDENTITY_KEYS.find((key) =>
      lists.every((list) => {
        const values = list.map((item) => item[key]);
        return values.every((value) => (typeof value === "string" && value !== "") || typeof value === "number") && new Set(values).size === values.length;
      }),
    ) ?? null
  );
}

function itemName(item: unknown): string {
  if (!isDict(item)) return "";
  for (const key of NAME_KEYS) {
    const value = item[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 100);
  }
  return "";
}

/** What's in `list` beyond `other`, counting repeats. */
function extras(list: unknown[], other: unknown[]): unknown[] {
  const left = [...other];
  return list.filter((value) => {
    const at = left.findIndex((candidate) => deepEqual(candidate, value));
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

function describe(area: string, steps: ChangeStep[], before: unknown, after: unknown): ChangeView[] {
  if (deepEqual(before, after)) return [];
  if (isDict(before) && isDict(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((key) => describe(area, [...steps, { key }], before[key], after[key]));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if ([...before, ...after].every(isPlain)) {
      const added = extras(after, before);
      const removed = extras(before, after);
      return [added.length || removed.length ? { area, steps, kind: "list", added, removed } : { area, steps, kind: "order", before, after }];
    }
    if (before.every(isDict) && after.every(isDict)) {
      const key = identityKey(before, after);
      if (key) {
        const out: ChangeView[] = [];
        const old = new Map(before.map((item) => [item[key], item]));
        const next = new Map(after.map((item) => [item[key], item]));
        after.forEach((item, index) => {
          const was = old.get(item[key]);
          const step = { item: itemName(item), index };
          if (was) out.push(...describe(area, [...steps, step], was, item));
          else out.push({ area, steps: [...steps, step], kind: "added", after: item });
        });
        before.forEach((item, index) => {
          if (!next.has(item[key])) out.push({ area, steps: [...steps, { item: itemName(item), index }], kind: "removed", before: item });
        });
        const kept = (list: Dict[], other: Map<unknown, Dict>) => list.filter((item) => other.has(item[key])).map((item) => item[key]);
        if (!deepEqual(kept(before, next), kept(after, old))) out.push({ area, steps, kind: "order", before: before.map(itemName), after: after.map(itemName) });
        return out;
      }
    }
  }
  const kind = before === undefined ? "added" : after === undefined ? "removed" : "changed";
  return [{ area, steps, kind, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }];
}

const MAX_TEXT = 1500;
const MAX_ENTRIES = 40;

/** A value cut down to what a page can show. */
function shorten(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (Array.isArray(value)) return depth > 5 ? [] : value.slice(0, MAX_ENTRIES).map((item) => shorten(item, depth + 1));
  if (isDict(value)) {
    if (depth > 5) return {};
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, MAX_ENTRIES)
        .map(([key, item]) => [key, shorten(item, depth + 1)]),
    );
  }
  return value;
}

/** The changes as people read them, in the order of `areasOf`, at most `max`. */
export function describeChanges(changes: SettingChange[], max = 300): { changes: ChangeView[]; total: number } {
  const order = areasOf(changes);
  const all = changes
    .map((change) => ({ ...areaOf(change.path), change }))
    .sort((a, b) => order.indexOf(a.area) - order.indexOf(b.area))
    .flatMap(({ area, rest, change }) =>
      describe(
        area,
        rest.map((key) => ({ key })),
        withoutBotWritten(change.before, change.path),
        withoutBotWritten(change.after, change.path),
      ),
    );
  const view = all.slice(0, max).map((change) => {
    const out: ChangeView = { area: change.area, steps: change.steps, kind: change.kind };
    if (change.before !== undefined) out.before = shorten(change.before);
    if (change.after !== undefined) out.after = shorten(change.after);
    if (change.added) out.added = change.added.slice(0, MAX_ENTRIES * 2).map((value) => shorten(value));
    if (change.removed) out.removed = change.removed.slice(0, MAX_ENTRIES * 2).map((value) => shorten(value));
    return out;
  });
  return { changes: view, total: all.length };
}
