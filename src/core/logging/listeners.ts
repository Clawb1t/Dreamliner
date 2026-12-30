import type { Client } from "discord.js";
import type { GuildConfig } from "../../config/schemas/guild.js";
import { getLogger } from "../logger.js";
import type { LogEmitMeta } from "./send.js";

/**
 * Almost everything Dreamliner does passes through its log, whether or not a server has that log turned
 * on. This lets another plugin act on it (connection automations) without every plugin knowing about it.
 */
export type LogListener = (client: Client, guildConfig: GuildConfig, meta: LogEmitMeta, summary: string) => void;
const listeners = new Set<LogListener>();
export const onLogEvent = (listener: LogListener): void => void listeners.add(listener);

export function tellListeners(client: Client, guildConfig: GuildConfig, meta: LogEmitMeta, summary: () => string): void {
  for (const listener of listeners) {
    try {
      listener(client, guildConfig, meta, summary());
    } catch (error) {
      getLogger("logs").error("A log listener failed:", error);
    }
  }
}
