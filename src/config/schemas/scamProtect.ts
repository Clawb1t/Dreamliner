import { z } from "zod";
import { channelId } from "../schemaHelp.js";
import { zPluginSection } from "./pluginSection.js";

export const zScamProtectConfig = z.strictObject({
  channel_id: channelId(
    "Managed by Dreamliner after setup. Not editable in the dashboard.",
  ),
  warning_message_id: z
    .string()
    .optional()
    .describe("Managed by Dreamliner after setup. Not editable in the dashboard."),
  channel_name: z
    .string()
    .max(100)
    .default("")
    .describe(
      "Full name for the honeypot channel. Empty uses an auto-generated name built to look ordinary " +
        "and evade naive scam-bot channel-name filters. If you set your own, avoid anything that " +
        "signals 'trap' or 'moderation' (e.g. containing 'scam', 'verify', 'mod'); an obvious name " +
        "makes it easier for scam/raid bots to recognize and simply avoid this channel.",
    ),
  action: z
    .enum(["softban", "quarantine"])
    .default("softban")
    .describe("What happens to someone who posts in the channel. quarantine: hide the server from them until staff decide (needs the Quarantine plugin)."),
  ignored_roles: z
    .array(z.string())
    .default([])
    .describe("Roles ignored by Scam Protect (mods/admins usually) — in addition to members with Ban Members / Administrator, which are always ignored."),
});

export const zScamProtectPluginSection = zPluginSection(zScamProtectConfig.shape, false);

export type ScamProtectConfig = z.infer<typeof zScamProtectConfig>;
