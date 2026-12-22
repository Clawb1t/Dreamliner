import { PermissionFlagsBits, type Channel, type Client, type Message } from "discord.js";
import { configManager } from "../../../config/manager.js";
import {
  ensureScamProtectChannel,
  ensureScamProtectForClient,
  getScamProtectConfig,
  isScamProtectEnabled,
} from "./ensure.js";
import { softbanForScamProtect } from "./softban.js";
import { isQuarantineEnabled } from "../../quarantine/functions/config.js";
import { SCAM_PROTECT_SIGNAL_WEIGHT } from "../../incident_response/functions/weights.js";
import { getLogger } from "../../../core/logger.js";

const log = getLogger("scam_protect");
const inFlight = new Set<string>();

export async function handleScamProtectMessage(message: Message): Promise<void> {
  if (!message.guild || message.webhookId) return;
  if (message.author.id === message.client.user?.id) return;

  const guildConfig = await configManager.getEffectiveConfig(message.guild.id);
  if (!isScamProtectEnabled(guildConfig)) return;

  const config = getScamProtectConfig(guildConfig);
  if (!config.channel_id || message.channelId !== config.channel_id) return;
  if (config.warning_message_id && message.id === config.warning_message_id) return;

  if (message.member) {
    if (message.guild.ownerId === message.author.id) return;
    if (message.member.permissions.has(PermissionFlagsBits.Administrator)) return;
    if (message.member.permissions.has(PermissionFlagsBits.BanMembers)) return;
    if (config.ignored_roles.some((id) => message.member!.roles.cache.has(id))) return;
  }

  const key = `${message.guild.id}:${message.author.id}`;
  if (inFlight.has(key)) return;
  inFlight.add(key);

  try {
    const caught =
      config.action === "quarantine" && isQuarantineEnabled(guildConfig)
        ? await quarantineForScamProtect(message)
        : (await softbanForScamProtect({ client: message.client, guild: message.guild, guildConfig, user: message.author })).ok;
    if (caught) {
      const { refreshScamProtectWarning } = await import("./ensure.js");
      await refreshScamProtectWarning(message.guild).catch(() => null);

      try {
        const { reportSignal } = await import("../../incident_response/functions/signalBus.js");
        await reportSignal(message.client, {
          guildId: message.guild.id,
          source: "scam_protect",
          signalType: "scam_protect:honeypot",
          weight: SCAM_PROTECT_SIGNAL_WEIGHT,
          entityType: "user",
          entityId: message.author.id,
          entityLabel: `<@${message.author.id}>`,
          reason: "Posted in the Scam Protect honeypot channel",
          triggerChannelId: message.channelId,
        });
      } catch (err) {
        log.error("Incident Response signal report failed:", err);
      }
    }
  } finally {
    inFlight.delete(key);
  }
}

/** Quarantine instead of a softban. Their message is removed either way, so the trap stays clean. */
async function quarantineForScamProtect(message: Message<boolean>): Promise<boolean> {
  const { autoQuarantine } = await import("../../quarantine/functions/service.js");
  const outcome = await autoQuarantine({
    guild: message.guild!,
    user: message.author,
    member: message.member,
    source: "scam_protect",
    reason: "You posted in a channel that's only there to catch scam accounts",
    quote: message.content ? { channelId: message.channelId, messageId: message.id, content: message.content } : null,
  });
  await message.delete().catch(() => null);
  return outcome.caseType !== null;
}

export async function handleScamProtectReady(client: Client): Promise<void> {
  await ensureScamProtectForClient(client);
}

export async function handleScamProtectChannelDelete(channel: Channel): Promise<void> {
  if (!("guild" in channel) || !channel.guild) return;
  const guild = channel.guild;
  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  if (!isScamProtectEnabled(guildConfig)) return;

  const config = getScamProtectConfig(guildConfig);
  if (!config.channel_id || channel.id !== config.channel_id) return;

  await configManager.patchPluginConfig(
    guild.id,
    "scam_protect",
    { channel_id: null, warning_message_id: null },
    "system:scam_protect",
  );

  setTimeout(() => {
    void ensureScamProtectChannel(guild).catch(() => null);
  }, 1500);
}
