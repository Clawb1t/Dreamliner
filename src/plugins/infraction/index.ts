import { Events } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { zInfractionConfig } from "../../config/schemas/infraction.js";
import { actionCommands } from "./commands/actions.js";
import { manageCommands } from "./commands/manage.js";
import { evidenceCommands } from "./commands/evidence.js";
import { multiCommands } from "./commands/multi.js";
import { processExpiredInfractions } from "./functions/infractions.js";
import { sweepExpiredEvidence } from "../../core/evidence.js";
import { sweepEvidenceDetails } from "../../core/evidenceEvents.js";
import { sweepExpiredInvestigations } from "../../core/investigations/run.js";
import { getLogger } from "../../core/logger.js";
const log = getLogger("infraction");

export const infractionPlugin = definePlugin({
  name: "infractions",
  configSchema: zInfractionConfig,
  slashCommands: [...actionCommands, ...manageCommands, ...evidenceCommands, ...multiCommands],
  onLoad: async ({ client }) => {
    setInterval(() => {
      processExpiredInfractions(client).catch((err) => {
        log.error("Infraction expiration sweep failed:", err);
      });
    }, 60_000);
    setInterval(() => {
      sweepExpiredEvidence()
        .then(() => {
          sweepEvidenceDetails();
          sweepExpiredInvestigations();
        })
        .catch((err) => {
          log.error("Evidence retention sweep failed:", err);
        });
    }, 60 * 60_000);
  },
  events: [
    {
      name: Events.GuildMemberUpdate,
      execute: async (_client, oldMember: unknown, newMember: unknown) => {
        const oldM = oldMember as import("discord.js").GuildMember;
        const newM = newMember as import("discord.js").GuildMember;
        if (!newM.guild) return;

        const hadTimeout = Boolean(oldM.communicationDisabledUntilTimestamp);
        const hasTimeout = Boolean(newM.communicationDisabledUntilTimestamp);
        if (hadTimeout && !hasTimeout) {
          const { deactivateInfractions } = await import("./functions/infractions.js");
          await deactivateInfractions(newM.guild.id, newM.id, ["mute", "tempmute"]);
        }
      },
    },
    {
      // Any ban (Dreamliner's commands, automatic escalation, or Discord itself): save everything the
      // member sent in the last 7 days as one evidence file, before the ban's message wipe takes it.
      name: Events.GuildBanAdd,
      execute: async (_client, ban: unknown) => {
        const guildBan = ban as import("discord.js").GuildBan;
        const guildId = guildBan.guild.id;
        const userId = guildBan.user.id;
        const { isRestoredBan } = await import("../../core/serverBackups/quietBans.js");
        if (isRestoredBan(guildId, userId)) return;
        const { configManager } = await import("../../config/manager.js");
        const { getPluginSettings } = await import("../../core/permissionRoles.js");
        const settings = getPluginSettings(await configManager.getEffectiveConfig(guildId), "infractions") as { evidence_capture_enabled?: boolean };
        if (settings.evidence_capture_enabled === false) return;

        // A moment for a case created alongside the ban (escalation) to land, so the file links to it.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        const { findRecentBanCase } = await import("./functions/infractions.js");
        const banCase = await findRecentBanCase(guildId, userId);
        const { captureBanEvidence } = await import("../../core/evidence.js");
        const saved = captureBanEvidence({ guildId, userId, caseId: banCase?.id ?? null, capturedBy: banCase?.modId ?? null });
        if (saved) log.info(`Saved ${saved.count} message(s) as ban evidence for ${userId} in guild ${guildId}.`);
      },
    },
    {
      name: Events.GuildBanRemove,
      execute: async (_client, ban: unknown) => {
        const guildBan = ban as import("discord.js").GuildBan;
        const { deactivateInfractions } = await import("./functions/infractions.js");
        await deactivateInfractions(guildBan.guild.id, guildBan.user.id, ["ban", "tempban"]);
      },
    },
  ],
});
