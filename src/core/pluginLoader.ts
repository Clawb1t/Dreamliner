import type { Client } from "discord.js";
import { Collection } from "discord.js";
import type { ConfigManager } from "../config/manager.js";
import { collectCommands, collectContextMenuCommands } from "./plugin.js";
import { setSchedulerClient } from "./scheduler.js";
import { eventGuildId, isTrackingPaused } from "./trackingPause.js";
import { recordHandlerTime, recordPluginHandler } from "./guildLoad.js";
import type { BotContext, DreamlinerPlugin, InteractionStore } from "./types.js";
import { getLogger } from "./logger.js";

function runPluginEvent(
  pluginName: string,
  eventName: string,
  task: () => Promise<void>,
  guildId: string | null,
): void {
  const started = performance.now();
  let pending: Promise<void>;
  try {
    pending = task();
  } catch (error) {
    pending = Promise.reject(error);
  }
  // The part before the handler's first await ran just now and blocked everything else: pure CPU.
  const syncMs = performance.now() - started;
  void pending
    .catch((error) => {
      getLogger(pluginName).error(`${eventName} handler failed:`, error);
    })
    // Per-server and per-handler time for the superuser load lists (core/guildLoad.ts).
    .finally(() => {
      const wallMs = performance.now() - started;
      if (guildId) recordHandlerTime(guildId, wallMs);
      recordPluginHandler(`${pluginName}:${eventName}`, syncMs, wallMs);
    });
}

export async function loadPlugins(
  client: Client,
  configManager: ConfigManager,
  plugins: DreamlinerPlugin[],
): Promise<BotContext> {
  const commands = new Collection<string, ReturnType<typeof collectCommands>[number]>();
  for (const cmd of collectCommands(plugins)) {
    commands.set(cmd.data.name, cmd);
  }

  const contextMenuCommands = new Collection<string, ReturnType<typeof collectContextMenuCommands>[number]>();
  for (const cmd of collectContextMenuCommands(plugins)) {
    contextMenuCommands.set(cmd.data.name, cmd);
  }

  const interactionStore: InteractionStore = {
    buttonHandlers: new Collection(),
  };

  const ctx: BotContext = {
    client,
    configManager,
    plugins,
    commands,
    contextMenuCommands,
    interactionStore,
  };

  setSchedulerClient(client);

  for (const plugin of plugins) {
    if (plugin.onLoad) {
      try {
        await plugin.onLoad({ client, configManager });
      } catch (error) {
        getLogger(plugin.name).error("onLoad failed:", error);
      }
    }
  }

  for (const plugin of plugins) {
    for (const event of plugin.events ?? []) {
      const run = (...args: unknown[]) => {
        // Tracking handlers stop here for paused servers, before any work (see core/trackingPause.ts).
        const guildId = eventGuildId(args[0]);
        if (event.tracking && isTrackingPaused(guildId)) return;
        runPluginEvent(plugin.name, event.name, () => event.execute(client, ...args), guildId);
      };
      if (event.once) {
        client.once(event.name, run);
      } else {
        client.on(event.name, run);
      }
    }
  }

  return ctx;
}

export function getPluginByName(plugins: DreamlinerPlugin[], name: string): DreamlinerPlugin | undefined {
  return plugins.find((p) => p.name === name);
}
