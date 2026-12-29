/**
 * Discord gives a role, channel or emoji a new id when it's made again. Each restore records
 * "old id → new id", and this turns those records into one lookup, so a second restore finds what
 * the first one made (instead of making it twice) and settings can follow a channel to its new id.
 */

/** [old id, new id], oldest first. */
export type Link = readonly [string, string];

/** Every id ever linked to one that still exists → that one. The newest wins when several exist. */
export function currentIds(links: Iterable<Link>, exists: (id: string) => boolean): Record<string, string> {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  const newest = new Map<string, number>();
  let order = 0;
  for (const [from, to] of links) {
    for (const id of [from, to]) if (!parent.has(id)) parent.set(id, id);
    parent.set(find(from), find(to));
    newest.set(to, ++order);
  }
  const live = new Map<string, string>();
  for (const id of parent.keys()) {
    if (!exists(id)) continue;
    const root = find(id);
    const best = live.get(root);
    if (!best || (newest.get(id) ?? 0) > (newest.get(best) ?? 0)) live.set(root, id);
  }
  const out: Record<string, string> = {};
  for (const id of parent.keys()) {
    const target = live.get(find(id));
    if (target && target !== id && !exists(id)) out[id] = target;
  }
  return out;
}

/** File names of saved images are looked up as they were, never repointed. */
const KEEP_KEYS = new Set(["file", "iconFile"]);

/** A copy of `value` with every linked id replaced, inside text too (`<#id>`, `<@&id>`). */
export function remapIds<T>(value: T, map: Record<string, string>): T {
  if (Object.keys(map).length === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return Object.hasOwn(map, v) ? map[v] : v.replace(/\d{15,21}/g, (id) => (Object.hasOwn(map, id) ? map[id]! : id));
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([key, item]) => [Object.hasOwn(map, key) ? map[key]! : key, KEEP_KEYS.has(key) ? item : walk(item)]));
    }
    return v;
  };
  return walk(value) as T;
}
