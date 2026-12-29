import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchImageBuffer } from "../imageFetch.js";

/**
 * The files a server backup needs to make things again: emojis, stickers, sounds, the server's
 * icon and banner, role icons and event covers. Kept in data/guild-assets/<guildId>/backups/, one
 * copy each however many backups use it (Discord never changes the file behind an id or a hash).
 * Removed when no backup uses them any more, and with everything else when a server's data is deleted.
 */

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "guild-assets");
let root = DEFAULT_ROOT;
export function setBackupAssetsRootForTests(path: string | null): void {
  root = path ?? DEFAULT_ROOT;
}

const NAME_RE = /^[a-z]+-[a-zA-Z0-9_]{1,80}\.(?:png|gif|json|bin)$/;
/** Discord's own limits are 256 KB to 10 MB depending on the file. */
const FILE_MAX = 10 * 1024 * 1024;
const GUILD_MAX = 150 * 1024 * 1024;
const PARALLEL = 8;
/** A file this new may belong to a backup that is still being taken. */
const FRESH_MS = 60 * 60_000;

export type AssetRequest = { file: string; url: string };

function folder(guildId: string): string {
  if (!/^\d{15,22}$/.test(guildId)) throw new Error("Invalid server id");
  return join(root, guildId, "backups");
}

function pathOf(guildId: string, file: string): string | null {
  return NAME_RE.test(file) ? join(folder(guildId), file) : null;
}

/** Downloads what isn't saved yet, until `deadline`. Returns the files that are there afterwards. */
export async function saveAssets(guildId: string, wanted: AssetRequest[], deadline: number): Promise<Set<string>> {
  const have = new Set<string>();
  if (!wanted.length) return have;
  const dir = folder(guildId);
  mkdirSync(dir, { recursive: true });
  let used = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
  const queue: AssetRequest[] = [];
  const now = new Date();
  for (const item of wanted) {
    const path = pathOf(guildId, item.file);
    if (!path) continue;
    if (existsSync(path)) {
      utimesSync(path, now, now);
      have.add(item.file);
    } else queue.push(item);
  }
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const left = deadline - Date.now();
      if (left < 500 || used >= GUILD_MAX) return;
      const data = await fetchImageBuffer(item.url, { maxBytes: FILE_MAX, timeoutMs: Math.min(8_000, left) });
      if (!data?.length || used + data.length > GUILD_MAX) continue;
      const path = pathOf(guildId, item.file)!;
      const partial = `${path}.${process.pid}.tmp`;
      writeFileSync(partial, data);
      renameSync(partial, path);
      used += data.length;
      have.add(item.file);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
  return have;
}

export function readAsset(guildId: string, file: string | null | undefined): Buffer | null {
  const path = file ? pathOf(guildId, file) : null;
  try {
    return path ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

/** Deletes the files no backup uses. */
export function pruneAssets(guildId: string, inUse: ReadonlySet<string>, now = Date.now()): number {
  const dir = folder(guildId);
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (inUse.has(name) || now - statSync(path).mtimeMs < FRESH_MS) continue;
    rmSync(path, { force: true });
    removed += 1;
  }
  return removed;
}
