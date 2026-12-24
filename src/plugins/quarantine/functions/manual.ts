import { PermissionFlagsBits, type Guild, type GuildMember, type User } from "discord.js";
import { defaultTranslator } from "../../../i18n/index.js";
import { canModerateTarget } from "../../infraction/functions/moderation.js";
import { startQuarantine, type StartResult } from "./service.js";

/** A staff member quarantining someone by hand, from Discord or the dashboard. Callers check can_quarantine. */
export async function quarantineByHand(guild: Guild, actor: GuildMember, user: User, reason: string, batchId: string | null = null): Promise<StartResult> {
  if (!actor.permissions.has(PermissionFlagsBits.ModerateMembers)) {
    return { ok: false, code: "failed", error: "You need Timeout Members yourself to quarantine someone." };
  }
  const member = await guild.members.fetch({ user: user.id, force: true }).catch(() => null);
  if (!member) return { ok: false, code: "failed", error: "They're not in this server." };
  const problem = canModerateTarget(actor, member, user, guild, defaultTranslator);
  if (problem) return { ok: false, code: "failed", error: problem };
  return startQuarantine({ guild, user, member, source: "manual", reason, actorId: actor.id, batchId });
}
