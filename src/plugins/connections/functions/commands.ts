import { PermissionFlagsBits, type Guild, type Role } from "discord.js";
import type { AutomationStep } from "../../../config/schemas/connections.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { zSuggestionsConfig, type SuggestionDisplayStatus } from "../../../config/schemas/suggestions.js";
import { zTicketsConfig } from "../../../config/schemas/tickets.js";
import { configManager } from "../../../config/manager.js";
import { getPluginSettings, givesDreamlinerPowers } from "../../../core/permissionRoles.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";

/**
 * The steps that act on something in Dreamliner, so another system can answer back: "this prize was
 * claimed". Staff choose what is done; what arrives only says which one and whose. Everything is looked
 * up in this server alone, by number, and goes through the same code as the buttons in Discord.
 */

export type Said = { ok: boolean; said: string };
const no = (said: string): Said => ({ ok: false, said });
const yes = (said: string): Said => ({ ok: true, said });

/** Roles that can do any of these are for people to give. */
const STAFF_POWERS =
  PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ManageChannels | PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.ManageMessages | PermissionFlagsBits.ManageThreads | PermissionFlagsBits.ManageNicknames | PermissionFlagsBits.ManageGuildExpressions | PermissionFlagsBits.ManageEvents |
  PermissionFlagsBits.KickMembers | PermissionFlagsBits.BanMembers | PermissionFlagsBits.ModerateMembers | PermissionFlagsBits.MentionEveryone | PermissionFlagsBits.ViewAuditLog |
  PermissionFlagsBits.MuteMembers | PermissionFlagsBits.DeafenMembers | PermissionFlagsBits.MoveMembers;
export const isStaffRole = (role: Pick<Role, "permissions">): boolean => (role.permissions.bitfield & STAFF_POWERS) !== 0n;

/** Staff in any way: by its own permissions, in one channel, or through a Dreamliner Role. Looked at each time, as it can change after it was picked. */
async function givesPower(guild: Guild, role: Role): Promise<boolean> {
  if (isStaffRole(role) || (await givesDreamlinerPowers(guild.id, role.id))) return true;
  return guild.channels.cache.some((channel) => "permissionOverwrites" in channel && ((channel.permissionOverwrites.cache.get(role.id)?.allow.bitfield ?? 0n) & STAFF_POWERS) !== 0n);
}

const numberIn = (text: string): number | null => {
  const found = /^#?(\d{1,12})$/.exec(text.trim());
  return found ? Number(found[1]) : null;
};
const memberIn = (text: string): string | null => /^(?:<@!?)?(\d{15,22})>?$/.exec(text.trim())?.[1] ?? null;

type Filled = { target: string; member: string; text: string };

export async function command(guild: Guild, step: AutomationStep, filled: Filled): Promise<Said> {
  const config = await configManager.getEffectiveConfig(guild.id);
  if (step.type === "role") return roles(guild, step, filled.member);
  const [plugin, label] = step.type === "giveaway" ? ["giveaways", "Giveaways"] : step.type === "ticket" ? ["tickets", "Tickets"] : ["suggestions", "Suggestions"];
  if (!pluginEnabled(config, plugin)) return no(`${label} is turned off.`);
  const number = numberIn(filled.target);
  if (number === null) return no(`It didn't say which ${step.type}. Send its number.`);
  if (step.type === "giveaway") return giveaway(guild, step, number, filled.member);
  if (step.type === "ticket") return ticket(guild, config, step, number, filled.text);
  return suggestion(guild, config, step, number, filled.text);
}

async function giveaway(guild: Guild, step: AutomationStep, id: number, who: string): Promise<Said> {
  const store = await import("../../giveaways/functions/store.js");
  const { endGiveawayNow, refreshGiveawayMessage, rerollGiveaway } = await import("../../giveaways/functions/lifecycle.js");
  const found = await store.getGiveaway(guild.id, id);
  if (!found) return no(`There's no giveaway #${id}.`);
  const member = memberIn(who);
  if (who.trim() && !member) return no("The member has to be a user ID.");
  if (step.do === "end") {
    const ended = await endGiveawayNow(guild.client, found, null);
    return ended.ok ? yes(`Giveaway #${id} is over.`) : no(ended.error);
  }
  if (step.do === "reroll") {
    // Without a member this would change every winner, which is never what a missing value meant.
    if (!member) return no("It didn't say which winner to reroll.");
    const rerolled = await rerollGiveaway(guild.client, found, [member], null);
    return rerolled.ok ? yes(`Giveaway #${id} has a new winner.`) : no(rerolled.error);
  }
  if (step.do !== "claim") return no("Choose what to do with the giveaway.");
  const winners = await store.listCurrentWinners(id);
  const winner = member ?? (winners.length === 1 ? winners[0]!.userId : null);
  if (!winner) return no(winners.length ? "This giveaway has more than one winner. Send the user ID of the one who claimed." : `Giveaway #${id} has no winner.`);
  const { claimWinner } = await import("../../giveaways/functions/draw.js");
  const claimed = await claimWinner(found, winner);
  if (!claimed.ok) return no(claimed.reason === "already_claimed" ? "That prize was already claimed." : claimed.reason === "expired" ? "The time to claim that prize has run out." : "That member didn't win this giveaway.");
  await refreshGiveawayMessage(guild, found).catch(() => null);
  return yes(`The prize of giveaway #${id} is marked as claimed.`);
}

async function ticket(guild: Guild, guildConfig: GuildConfig, step: AutomationStep, number: number, text: string): Promise<Said> {
  const { getTicketByNumber } = await import("../../tickets/functions/tickets.js");
  const found = await getTicketByNumber(guild.id, number);
  if (!found) return no(`There's no ticket #${number}.`);
  if (found.status === "closed") return no(`Ticket #${number} is closed.`);
  const config = parsePluginConfig(zTicketsConfig, getPluginSettings(guildConfig, "tickets"));
  if (step.do === "close") {
    const { performClose } = await import("../../tickets/functions/actions.js");
    const { findCategory } = await import("../../tickets/functions/ai/responder.js");
    await performClose(guild.client, guild, guildConfig, config, findCategory(config, found), found, guild.client.user.id, text.slice(0, 500) || null);
    return yes(`Ticket #${number} is closed.`);
  }
  if (step.do !== "reply") return no("Choose what to do with the ticket.");
  if (!text) return no("The reply was empty.");
  const { fetchGuildChannel } = await import("../../../core/guildChannel.js");
  const channel = await fetchGuildChannel(guild.client, guild.id, found.threadId ?? found.channelId);
  if (!channel?.isTextBased() || !("send" in channel)) return no(`The channel of ticket #${number} is gone.`);
  await channel.send({ content: text.slice(0, 2_000), allowedMentions: { parse: [] } });
  return yes(`Replied in ticket #${number}.`);
}

async function suggestion(guild: Guild, guildConfig: GuildConfig, step: AutomationStep, number: number, text: string): Promise<Said> {
  const { getSuggestionByNumber } = await import("../../suggestions/functions/store.js");
  const service = await import("../../suggestions/functions/service.js");
  const found = await getSuggestionByNumber(guild.id, number);
  if (!found) return no(`There's no suggestion #${number}.`);
  const config = parsePluginConfig(zSuggestionsConfig, getPluginSettings(guildConfig, "suggestions"));
  const me = guild.client.user;
  const common = { client: guild.client, guild, guildConfig, config, suggestionId: found.id, staffId: me.id };
  if (step.do === "comment") {
    const done = await service.addSuggestionComment({ ...common, authorId: me.id, authorName: me.username, authorAvatarUrl: me.displayAvatarURL(), content: text.slice(0, 1_000), anonymous: false });
    return "error" in done ? no(done.error) : yes(`Commented on suggestion #${number}.`);
  }
  if (!step.do) return no("Choose what to do with the suggestion.");
  const done =
    step.do === "approve" ? await service.approveSuggestion(common)
    : step.do === "deny" ? await service.denySuggestion({ ...common, reason: text.slice(0, 500) || null })
    : await service.markSuggestion({ ...common, displayStatus: step.do as SuggestionDisplayStatus });
  return done.error ? no(done.error) : yes(`Suggestion #${number} is ${step.do === "approve" ? "approved" : step.do === "deny" ? "denied" : "updated"}.`);
}

async function roles(guild: Guild, step: AutomationStep, who: string): Promise<Said> {
  const id = memberIn(who);
  if (!id) return no("It didn't say who. Send their user ID.");
  const me = guild.members.me;
  const wanted = step.role_ids.map((role) => guild.roles.cache.get(role)).filter((role): role is Role => Boolean(role && role.id !== guild.id && !role.managed));
  if (!wanted.length) return no("The role is gone, or none was chosen.");
  for (const role of wanted) if (await givesPower(guild, role)) return no(`${role.name} comes with staff permissions, so it can only be given by a person.`);
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles) || wanted.some((role) => role.comparePositionTo(me.roles.highest) >= 0)) return no("Dreamliner can't give that role. It needs Manage Roles, and a role above it.");
  const member = await guild.members.fetch(id).catch(() => null);
  if (!member) return no("That member isn't in the server.");
  if (member.user.bot) return no("Bots are left alone.");
  const give = step.do !== "remove";
  const change = wanted.filter((role) => member.roles.cache.has(role.id) !== give).map((role) => role.id);
  if (change.length) await (give ? member.roles.add(change, "Connection automation") : member.roles.remove(change, "Connection automation"));
  return yes(change.length ? `${give ? "Gave" : "Took"} ${wanted.map((role) => role.name).join(", ")} ${give ? "to" : "from"} ${id}.` : `${id} ${give ? "already has" : "doesn't have"} it.`);
}
