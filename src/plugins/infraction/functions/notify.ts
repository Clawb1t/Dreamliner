import type { Client, Guild, User } from "discord.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { InfractionConfig } from "../../../config/schemas/infraction.js";
import { formatDurationShort } from "./duration.js";
import type { InfractionRecord } from "./embeds.js";
import { buildNotifyMessage, dmUser } from "./infractions.js";

/**
 * DMs the target about their infraction (with an Appeal button when the Appeals plugin allows it)
 * and logs a failed DM. Bans and kicks call this *before* acting, while the bot still shares a
 * server with the user; everything else calls it afterwards.
 */
export async function notifyInfractionTarget(input: {
  client: Client;
  guild: Guild;
  guildConfig: GuildConfig;
  pluginConfig: InfractionConfig;
  actor: User;
  type: string;
  user: User;
  reason: string;
  record: InfractionRecord;
}): Promise<void> {
  const { client, guild, guildConfig, pluginConfig, actor, type, user, reason, record } = input;
  // Timed punishments have their own DM settings (notify.tempmute / notify.tempban: the dashboard's
  // Mute and Tempban rows edit exactly those); fall back to the base type for anything else.
  const notifyKey = (type in pluginConfig.notify ? type : type.replace("temp", "")) as keyof InfractionConfig["notify"];
  // Only punishments with their own DM setting are sent: staff notes and unbans never DM anyone (a
  // note is private to staff). And only members of this server get DMs, so the bot can't be used to
  // send a "warning" with any text to someone who was never here. Bans and kicks call this before
  // acting, while the person is still a member.
  if (!(notifyKey in pluginConfig.notify)) return;
  if (!(await guild.members.fetch(user.id).catch(() => null))) return;
  const { translatorFor } = await import("../../../i18n/index.js");
  const { t: userT } = await translatorFor(user.id);
  const notifyMsg = buildNotifyMessage(
    pluginConfig,
    notifyKey,
    {
      action: type,
      guild: guild.name,
      reason,
      mod: actor.tag,
      expires: record.expiresAt ? formatDurationShort(record.expiresAt.getTime() - Date.now()) : "",
    },
    userT,
  );
  if (!notifyMsg) return;
  const { appealDmComponents } = await import("../../appeals/functions/links.js");
  const sent = await dmUser(user, pluginConfig, notifyKey, notifyMsg, appealDmComponents(guildConfig, guild.id, record));
  if (sent) return;
  const { buildDmFailedLog } = await import("../../../core/logging/format.js");
  const { sendModerationLog } = await import("../../../core/logging/send.js");
  await sendModerationLog(
    client,
    guildConfig,
    buildDmFailedLog({ id: user.id, name: user.username, avatarUrl: user.displayAvatarURL({ size: 128 }) }, `/${type}`),
    { guildId: guild.id, eventType: "dm_failed", actorId: actor.id, targetId: user.id, caseId: record.id },
  );
}
