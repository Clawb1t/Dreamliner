import { Events, type GuildBan, type GuildMember, type PartialGuildMember } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { onLogEvent } from "../../core/logging/listeners.js";
import { registerIntervalTask } from "../../core/scheduler.js";
import { zConnectionsConfig } from "../../config/schemas/connections.js";
import { configManager } from "../../config/manager.js";
import { syncSaved } from "./functions/actionStore.js";
import { fromLog, fromPress, happened, runScheduled, valuesOf } from "./functions/automations.js";
import { syncAutomations } from "./functions/automationStore.js";
import { emptyOutbox } from "./functions/outbox.js";
import { checkQuiet, startListening } from "./functions/checkins.js";
import { pruneLanes } from "./functions/receive.js";
import { onPress } from "./functions/press.js";
import { PLUGIN, automationsIn, connectionsIn, pruneConnections } from "./functions/store.js";

/** Something a member did, for the automations. A server without any stops at its settings. */
const member = async (on: "member_join" | "member_leave" | "member_ban" | "boost", { guild, user }: Pick<GuildMember | PartialGuildMember | GuildBan, "guild" | "user">): Promise<void> => {
  if (user.bot) return;
  const person = { id: user.id, username: user.username ?? "" };
  await happened(guild, { on, person, values: valuesOf(guild, {}, person) });
};

/** Private addresses other systems can send to. Everything is set up on the dashboard. */
export const connectionsPlugin = definePlugin({
  name: PLUGIN,
  configSchema: zConnectionsConfig,
  slashCommands: [],
  events: [
    { name: Events.GuildMemberAdd, execute: async (_client, joined) => member("member_join", joined as GuildMember) },
    { name: Events.GuildMemberRemove, execute: async (_client, left) => member("member_leave", left as GuildMember) },
    { name: Events.GuildBanAdd, execute: async (_client, ban) => member("member_ban", ban as GuildBan) },
    {
      name: Events.GuildMemberUpdate,
      execute: async (_client, before, after) => {
        const [old, now] = [before as GuildMember | PartialGuildMember, after as GuildMember];
        // Unknown before means it can't be told whether it's new.
        if (now.premiumSince && !old.partial && !old.premiumSince) await member("boost", now);
      },
    },
  ],
  onLoad: async ({ client }) => {
    client.once("clientReady", () => startListening());
    // However they were saved: the dashboard, a snapshot or a backup.
    configManager.onSave((guildId, config) => {
      syncSaved(guildId, connectionsIn(config));
      syncAutomations(guildId, automationsIn(config).map((item) => item.id));
    });
    onLogEvent(fromLog);
    onPress(fromPress);
    registerIntervalTask({ id: "connections:schedule", intervalMs: 30_000, run: async (ready) => {
      // Not waited for: a slow one mustn't hold back the next look.
      if (ready.isReady()) void runScheduled(ready);
    } });
    registerIntervalTask({ id: "connections:outbox", intervalMs: 5_000, run: (ready) => (ready.isReady() ? emptyOutbox(ready) : Promise.resolve()) });
    registerIntervalTask({ id: "connections:quiet", intervalMs: 15_000, run: (ready) => (ready.isReady() ? checkQuiet(ready) : Promise.resolve()) });
    registerIntervalTask({
      id: "connections:tidy",
      intervalMs: 3_600_000,
      run: async () => {
        pruneLanes();
        pruneConnections();
      },
    });
  },
});
