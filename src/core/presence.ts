import { ActivityType, type Client } from "discord.js";

/** "✈️ dreamliner.site › #02": the number is the shard serving the server you see it in. */
function presenceName(shardId: number): string {
  return `✈️ dreamliner.site › #${String(shardId + 1).padStart(2, "0")}`;
}

/** Sets one shard's status. Each shard gets its own, so every server sees the shard it's on. */
export function applyShardPresence(client: Client, shardId: number): void {
  client.user?.setPresence({ activities: [{ name: presenceName(shardId), type: ActivityType.Custom }], shardId });
}

/** Every shard this process runs. */
export function applyBotPresence(client: Client): void {
  const configured = client.options.shards;
  const ids = client.shard?.ids ?? (Array.isArray(configured) ? configured : typeof configured === "number" ? [configured] : [0]);
  for (const id of ids) applyShardPresence(client, id);
}
