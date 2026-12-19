import { configManager } from "../../config/manager.js";
import { getLogger } from "../logger.js";
import { findMovedLegacyFile, guildsWithLegacyFiles, serverFileUrl, serverFilesDb, syncLegacyFiles } from "./store.js";

const log = getLogger("serverFiles");

/**
 * Points saved settings at the Server Files links of uploads moved out of the older stores
 * (moveLegacyFiles): a page or card background set to "asset" becomes an image link, and a
 * character's uploaded avatar becomes its avatar link. Readers still resolve the old ids
 * (readMovedLegacyFile), so this is tidying, not a requirement; it's what lets the dashboard show
 * those images in its Server Files fields. Idempotent.
 */

/** Plugins whose page settings use `background: "asset"` and the store their uploads came from. */
const PAGE_BACKGROUND_FOLDER: Record<string, string> = {
  passport: "passport",
  appeals: "appeals",
  team_control: "team_kiosk",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Rewrites every uploaded background under one plugin's settings. Returns how many changed. */
export function repointBackgrounds(guildId: string, plugin: string, node: unknown): number {
  if (Array.isArray(node)) return node.reduce<number>((n, item) => n + repointBackgrounds(guildId, plugin, item), 0);
  if (!isRecord(node)) return 0;
  let changed = 0;
  const assetId = typeof node.background_asset_id === "string" ? node.background_asset_id.trim() : "";
  if (assetId) {
    // Welcomer-style cards (used by Welcomer and every plugin that reuses its card) say
    // `background_type`; the public pages say `background`.
    const typeKey = "background_type" in node ? "background_type" : "background" in node ? "background" : null;
    const folder = typeKey === "background_type" ? "welcome" : PAGE_BACKGROUND_FOLDER[plugin];
    const file = typeKey && folder ? findMovedLegacyFile(guildId, folder, assetId) : null;
    if (typeKey && file && node[typeKey] === "asset") {
      node[typeKey] = "url";
      node.background_url = serverFileUrl(file);
      node.background_asset_id = "";
      changed += 1;
    } else if (file && node[typeKey ?? ""] !== "asset") {
      node.background_asset_id = ""; // A leftover id from an upload that isn't shown any more.
      changed += 1;
    }
  }
  for (const value of Object.values(node)) changed += repointBackgrounds(guildId, plugin, value);
  return changed;
}

export async function repointLegacyReferences(guildId: string): Promise<number> {
  let changed = 0;

  {
    const result = await configManager.rewriteUserOverrides(
      guildId,
      (overrides) => {
        const plugins = isRecord(overrides.plugins) ? overrides.plugins : {};
        let n = 0;
        for (const [plugin, section] of Object.entries(plugins)) n += repointBackgrounds(guildId, plugin, section);
        changed += n;
        return n > 0;
      },
      "system:server-files-move",
    );
    if (result && !result.success) {
      log.warn(`Couldn't repoint moved backgrounds for ${guildId}: ${result.errors.join(" ")}`);
      changed = 0;
    }
  }

  try {
    const rows = serverFilesDb()
      .prepare("SELECT id, avatar_asset_id FROM characters WHERE guild_id = ? AND avatar_asset_id IS NOT NULL AND avatar_asset_id != ''")
      .all(guildId) as { id: number; avatar_asset_id: string }[];
    for (const row of rows) {
      const file = findMovedLegacyFile(guildId, "characters", row.avatar_asset_id);
      if (!file) continue;
      serverFilesDb()
        .prepare("UPDATE characters SET avatar_asset_id = NULL, avatar_url = ? WHERE guild_id = ? AND id = ?")
        .run(serverFileUrl(file), guildId, row.id);
      changed += 1;
    }
  } catch {
    // No characters table in this build.
  }

  return changed;
}

/** Moves one server's older uploads into Server Files and repoints its settings at them. */
export async function migrateLegacyServerFiles(guildId: string): Promise<void> {
  try {
    syncLegacyFiles(guildId);
    const changed = await repointLegacyReferences(guildId);
    if (changed) log.info(`Repointed ${changed} setting${changed === 1 ? "" : "s"} at moved Server Files for ${guildId}`);
  } catch (error) {
    log.warn(`Server Files move failed for ${guildId}:`, error);
  }
}

/** Servers with moved files, so a repoint cut short (a restart mid-way) is finished next boot. */
function guildsWithMovedFiles(): string[] {
  try {
    return (
      serverFilesDb()
        .prepare("SELECT DISTINCT guild_id FROM server_files WHERE source = 'upload' AND legacy_ref LIKE '%:%' AND legacy_ref NOT LIKE 'asset:%'")
        .all() as { guild_id: string }[]
    ).map((r) => r.guild_id);
  } catch {
    return [];
  }
}

/** Boot: every server with files still in the older stores or moved ones, one at a time. */
export async function migrateAllLegacyServerFiles(): Promise<void> {
  const guilds = new Set([...guildsWithLegacyFiles(), ...guildsWithMovedFiles()]);
  for (const guildId of guilds) await migrateLegacyServerFiles(guildId);
}
