import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Guild,
  type GuildMember,
  type MessageActionRowComponentBuilder,
  type User,
} from "discord.js";
import { configManager } from "../../../config/manager.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { IncidentResponseConfig } from "../../../config/schemas/incidentResponse.js";
import type { InfractionConfig } from "../../../config/schemas/infraction.js";
import { QUARANTINE_EMOJIS } from "../../../config/schemas/quarantine.js";
import { getGuildCaseBatchDashboardUrl } from "../../../core/docsUrl.js";
import { getInfractionPluginConfig } from "../../../core/guildHelpers.js";
import { getLogger } from "../../../core/logger.js";
import { getPluginSettings, hasPermission } from "../../../core/permissionRoles.js";
import { resultEdit, resultReply } from "../../../core/responses.js";
import { finishLine, formatCount, roughDuration, unixSeconds } from "../../../core/runProgress.js";
import { neutralizeMentions } from "../../../core/templates.js";
import { defaultTranslator } from "../../../i18n/index.js";
import { formatDurationShort } from "./duration.js";
import { maybeEscalate } from "./escalation.js";
import {
  applyTimeout,
  createInfraction,
  deleteInfraction,
  isTimedOut,
  postCaseLog,
  unbanUser,
  unmuteUser,
} from "./infractions.js";
import { canModerateTarget } from "./moderation.js";
import { holdMultiTargets, releaseMultiTargets } from "./multiTargets.js";
import { notifyInfractionTarget } from "./notify.js";

/**
 * /multi: one moderation action on a whole list of people. It shows who'd be affected and asks
 * first, then works through them in small batches with a progress message and a Stop button.
 * Everyone gets their own case, exactly as if the single command had been used on them (evidence,
 * logs, appeals and escalation included), and the cases share a batch id so they can be found
 * together on the dashboard. One run per server at a time.
 */

export const MULTI_PREFIX = "multi:";
/** As many IDs as fit in one Discord text option. */
export const MULTI_MAX = 300;
/** Past this many people nobody is DMed: Discord flags bots that open lots of DMs at once. */
export const MULTI_DM_MAX = 50;

const CONFIRM_TTL_MS = 2 * 60_000;
const REPORT_EVERY_MS = 5_000;
const BATCH_SIZE = 5;
const MAX_CONSECUTIVE_FAILURES = 10;
const NAMES_SHOWN = 10;

const log = getLogger("infraction");

export type MultiAction = "kick" | "ban" | "mute" | "quarantine" | "unban" | "unmute";

type ActionMeta = {
  verb: string;
  doing: string;
  done: string;
  icon: string;
  /** The Dreamliner permission for the action itself, on top of can_multi. */
  plugin: "infractions" | "quarantine";
  permission: string;
  discord: { flag: bigint; label: string };
  /** They have to be in the server for it to work. */
  members: boolean;
};

const BAN = { flag: PermissionFlagsBits.BanMembers, label: "Ban Members" };
const TIMEOUT = { flag: PermissionFlagsBits.ModerateMembers, label: "Timeout Members" };

export const MULTI_ACTIONS: Record<MultiAction, ActionMeta> = {
  kick: { verb: "Kick", doing: "Kicking", done: "Kicked", icon: "<:icons_kick:1544417312172671107>", plugin: "infractions", permission: "can_kick", discord: { flag: PermissionFlagsBits.KickMembers, label: "Kick Members" }, members: true },
  ban: { verb: "Ban", doing: "Banning", done: "Banned", icon: "<:icons_ban:1544417486177308742>", plugin: "infractions", permission: "can_ban", discord: BAN, members: false },
  mute: { verb: "Mute", doing: "Muting", done: "Muted", icon: "<:icons_timeout:1544417449070567455>", plugin: "infractions", permission: "can_mute", discord: TIMEOUT, members: true },
  quarantine: { verb: "Quarantine", doing: "Quarantining", done: "Quarantined", icon: QUARANTINE_EMOJIS.quarantine, plugin: "quarantine", permission: "can_quarantine", discord: TIMEOUT, members: true },
  unban: { verb: "Unban", doing: "Unbanning", done: "Unbanned", icon: "<:icons_unlock:1544417749617610852>", plugin: "infractions", permission: "can_unban", discord: BAN, members: false },
  unmute: { verb: "Unmute", doing: "Unmuting", done: "Unmuted", icon: "<:icons_mic:1544417343252201552>", plugin: "infractions", permission: "can_mute", discord: TIMEOUT, members: true },
};

export type MultiRequest = {
  action: MultiAction;
  reason: string;
  /** Mutes, and bans that end by themselves. */
  durationMs: number | null;
  /** Bans only: days of messages to delete. */
  deleteDays: number;
};

type Pending = MultiRequest & { guildId: string; actorId: string; ids: string[]; ephemeral: boolean; expires: number };
type Outcome = { kind: "done" | "skipped" | "failed"; why?: string };
type Run = {
  request: MultiRequest;
  guildId: string;
  actorId: string;
  batchId: string;
  total: number;
  done: number;
  skipped: Map<string, string[]>;
  failed: Map<string, string[]>;
  startedAt: number;
  stoppedBy: string | null;
};

const pending = new Map<string, Pending>();
const runs = new Map<string, Run>();

export const isMultiRunning = (guildId: string): boolean => runs.has(guildId);

/** Pulls IDs and mentions out of whatever was pasted, and says what couldn't be read. */
export function parseUserIds(text: string): { ids: string[]; unreadable: string[] } {
  const ids = new Set<string>();
  const unreadable: string[] = [];
  for (const token of text.split(/[\s,;|]+/)) {
    if (!token) continue;
    const id = /^<@!?(\d{17,20})>$/.exec(token)?.[1] ?? /^["'([]*(\d{17,20})["')\].]*$/.exec(token)?.[1];
    if (id) ids.add(id);
    else {
      const run = token.match(/<@!?\d{17,20}>/g);
      if (run && run.join("") === token) for (const mention of run) ids.add(mention.replace(/\D/g, ""));
      else unreadable.push(token);
    }
  }
  return { ids: [...ids], unreadable };
}

const people = (count: number) => `${formatCount(count)} ${count === 1 ? "person" : "people"}`;
const group = (map: Map<string, string[]>, why: string, id: string) => void map.set(why, [...(map.get(why) ?? []), id]);
const size = (map: Map<string, string[]>) => [...map.values()].reduce((sum, ids) => sum + ids.length, 0);

function listGroups(map: Map<string, string[]>): string[] {
  return [...map].map(([why, ids]) => {
    const shown = ids.slice(0, NAMES_SHOWN).map((id) => `<@${id}>`).join(" ");
    return `**${why}** (${formatCount(ids.length)}): ${shown}${ids.length > NAMES_SHOWN ? ` and ${formatCount(ids.length - NAMES_SHOWN)} more` : ""}`;
  });
}

/**
 * Everyone on the list who's in the server. Throws when Discord can't be asked: treating someone as
 * "not here" would skip the check that you're allowed to act on them.
 */
async function fetchTargets(guild: Guild, ids: string[]): Promise<Map<string, GuildMember>> {
  const found = new Map<string, GuildMember>();
  for (let i = 0; i < ids.length; i += 100) {
    const members = await guild.members.fetch({ user: ids.slice(i, i + 100) });
    for (const [id, member] of members) found.set(id, member);
  }
  return found;
}

/** Whether this staff member (and the bot) can use the action at all, or why not. Asked again on confirm. */
export async function multiProblem(guild: Guild, guildConfig: GuildConfig, actor: GuildMember, action: MultiAction): Promise<string | null> {
  const meta = MULTI_ACTIONS[action];
  if (!(await hasPermission(guild.id, "infractions", "can_multi", actor, guildConfig))) return "You don't have permission to use /multi in this server.";
  if (meta.plugin === "quarantine") {
    const { isQuarantineEnabled } = await import("../../quarantine/functions/config.js");
    if (!isQuarantineEnabled(guildConfig)) return "Quarantine is turned off for this server. You can turn it on from the dashboard.";
  }
  if (!(await hasPermission(guild.id, meta.plugin, meta.permission, actor, guildConfig))) return `You don't have permission to ${meta.verb.toLowerCase()} people in this server.`;
  if (!actor.permissions.has(meta.discord.flag)) return `You need the **${meta.discord.label}** permission.`;
  // Quarantine checks everything it needs itself, and says what's missing.
  if (action !== "quarantine" && !guild.members.me?.permissions.has(meta.discord.flag)) return `I need the **${meta.discord.label}** permission first.`;
  return null;
}

/** Why one person would be left out, or null when the action can go ahead. */
export function skipReason(guild: Guild, actor: GuildMember, action: MultiAction, id: string, member: GuildMember | null): string | null {
  const meta = MULTI_ACTIONS[action];
  if (action === "unban") return member ? "Not banned" : null;
  if (meta.members && !member) return "Not in this server";
  const problem = canModerateTarget(actor, member, { id } as User, guild, defaultTranslator);
  if (problem) return problem.replace(/\.$/, "");
  if (action === "mute" && member && !member.moderatable) return "Discord doesn't let admins be timed out";
  if (action === "mute" && member && isTimedOut(member)) return "Already muted";
  if (action === "unmute" && member && !isTimedOut(member)) return "Not muted";
  return null;
}

const button = (id: string, label: string, style: ButtonStyle) => new ButtonBuilder().setCustomId(`${MULTI_PREFIX}${id}`).setLabel(label).setStyle(style);
const row = (...buttons: ButtonBuilder[]) => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...buttons);

function detailLines(request: MultiRequest): string[] {
  const lines: string[] = [];
  if (request.durationMs) lines.push(`**For:** ${formatDurationShort(request.durationMs)}`);
  if (request.action === "ban" && request.deleteDays > 0) lines.push(`**Messages deleted:** the last ${request.deleteDays === 1 ? "day" : `${request.deleteDays} days`}`);
  lines.push(`**Reason:** ${neutralizeMentions(request.reason).slice(0, 500)}`);
  return lines;
}

/** Step one: work out who it would affect and ask the person to confirm. */
export async function askMulti(
  reply: (payload: ReturnType<typeof resultEdit>) => Promise<unknown>,
  input: { guild: Guild; guildConfig: GuildConfig; actor: GuildMember; ids: string[]; unreadable: string[]; ephemeral: boolean; request: MultiRequest },
): Promise<void> {
  const { guild, actor, request, unreadable } = input;
  const meta = MULTI_ACTIONS[request.action];
  const stop = (title: string, text: string) => reply(resultEdit(title, text, { tone: "error" }, []));

  const problem = await multiProblem(guild, input.guildConfig, actor, request.action);
  if (problem) return void (await stop("Can't do that", problem));
  if (runs.has(guild.id)) return void (await stop("Already running", "A /multi command is already running in this server. Wait for it to finish, or stop it first."));
  if (input.ids.length === 0) return void (await stop("No IDs found", "Paste user IDs or mentions, with a space or a comma between them."));
  if (input.ids.length > MULTI_MAX) return void (await stop("Too many people", `That's ${formatCount(input.ids.length)} people, and one command can take ${MULTI_MAX}. Split the list and run it twice.`));

  let members: Map<string, GuildMember>;
  try {
    members = await fetchTargets(guild, input.ids);
  } catch (error) {
    log.warn(`Multi couldn't look up members in ${guild.id}: ${error instanceof Error ? error.message : error}`);
    return void (await stop("Couldn't check them", "Discord didn't answer when I looked these people up, so nothing was done. Try again in a moment."));
  }

  const left = new Map<string, string[]>();
  const ids = input.ids.filter((id) => {
    const why = skipReason(guild, actor, request.action, id, members.get(id) ?? null);
    if (why) group(left, why, id);
    return !why;
  });
  const leftOut = [
    ...listGroups(left),
    ...(unreadable.length ? [`**Couldn't read** (${formatCount(unreadable.length)}): ${unreadable.slice(0, NAMES_SHOWN).map((token) => `\`${token.replace(/`/g, "").slice(0, 30)}\``).join(" ")}${unreadable.length > NAMES_SHOWN ? " and more" : ""}`] : []),
  ];
  if (ids.length === 0) return void (await stop(`Nobody to ${meta.verb.toLowerCase()}`, leftOut.join("\n")));

  if (request.action === "quarantine") {
    const [{ loadQuarantineConfig }, { staffAllowance }] = await Promise.all([import("../../quarantine/functions/config.js"), import("../../quarantine/functions/safety.js")]);
    const allowed = staffAllowance(guild, loadQuarantineConfig(input.guildConfig), actor.id);
    if (allowed !== null && ids.length > allowed) {
      return void (await stop(
        "Over this server's limit",
        `That's ${people(ids.length)}, and you can quarantine ${allowed ? `${formatCount(allowed)} more` : "nobody else"} this hour. The limit is there in case a staff account is hacked. A manager can change it in the Quarantine settings.`,
      ));
    }
  }

  const now = Date.now();
  for (const [key, entry] of pending) if (entry.expires < now) pending.delete(key);
  const token = randomBytes(6).toString("hex");
  pending.set(token, { ...request, guildId: guild.id, actorId: actor.id, ids, ephemeral: input.ephemeral, expires: now + CONFIRM_TTL_MS });

  const outside = ids.filter((id) => !members.has(id)).length;
  const lines = [
    `**${people(ids.length)}** will be ${meta.done.toLowerCase()}: ${ids.slice(0, NAMES_SHOWN).map((id) => `<@${id}>`).join(" ")}${ids.length > NAMES_SHOWN ? ` and ${formatCount(ids.length - NAMES_SHOWN)} more` : ""}`,
    request.action === "ban" && outside ? `${people(outside)} ${outside === 1 ? "isn't" : "aren't"} in this server, and will be banned by ID.` : null,
    "",
    ...detailLines(request),
    leftOut.length ? `\n**Left out**\n${leftOut.join("\n")}` : null,
    `\n-# Everyone gets their own case.${ids.length > MULTI_DM_MAX && request.action !== "unban" && request.action !== "unmute" && request.action !== "quarantine" ? ` With more than ${MULTI_DM_MAX} people nobody is DMed, because Discord limits bots that send lots at once.` : ""}`,
  ].filter((line): line is string => line !== null);
  await reply(
    resultEdit(`${meta.verb} ${people(ids.length)}?`, lines.join("\n").slice(0, 3800), { emoji: meta.icon }, [
      row(button(`confirm:${token}`, `${meta.verb} ${people(ids.length)}`, ButtonStyle.Danger), button(`cancel:${token}`, "Cancel", ButtonStyle.Secondary)),
    ]),
  );
}

/** Buttons: confirm, cancel and stop. True when the button was one of ours. */
export async function handleMultiButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(MULTI_PREFIX) || !interaction.inCachedGuild()) return false;
  const [action, id = ""] = interaction.customId.slice(MULTI_PREFIX.length).split(":");

  if (action === "stop") {
    const run = runs.get(interaction.guildId);
    if (!run || run.batchId !== id) {
      await interaction.reply(resultReply("Not running", "That one has already finished.", true));
      return true;
    }
    if (interaction.user.id !== run.actorId && !interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply(resultReply("Not yours to stop", "Only the person who started it, or someone with Manage Server, can stop it.", true, { tone: "error" }));
      return true;
    }
    run.stoppedBy = interaction.user.id;
    await interaction.reply(resultReply("Stopping", "It'll stop after the people it's working on now.", true));
    return true;
  }
  if (action !== "confirm" && action !== "cancel") return false;

  const entry = pending.get(id);
  if (!entry || entry.expires < Date.now() || entry.guildId !== interaction.guildId) {
    await interaction.update(resultEdit("Expired", "That confirmation has expired, and nothing was done. Run the command again.", { tone: "error" }, []));
    return true;
  }
  if (interaction.user.id !== entry.actorId) {
    await interaction.reply(resultReply("Not yours", "Only the person who ran the command can confirm it.", true, { tone: "error" }));
    return true;
  }
  pending.delete(id);
  const meta = MULTI_ACTIONS[entry.action];
  if (action === "cancel") {
    await interaction.update(resultEdit("Cancelled", `Nobody was ${meta.done.toLowerCase()}.`, { emoji: meta.icon }, []));
    return true;
  }

  // Their roles could have changed since they ran the command.
  const guildConfig = await configManager.getEffectiveConfig(interaction.guildId);
  const problem = runs.has(interaction.guildId) ? "A /multi command is already running in this server." : await multiProblem(interaction.guild, guildConfig, interaction.member, entry.action);
  // Asked again because the check above waits, and two people can confirm at the same moment.
  if (problem || runs.has(interaction.guildId)) {
    await interaction.update(resultEdit("Can't do that", problem ?? "A /multi command is already running in this server.", { tone: "error" }, []));
    return true;
  }
  const run: Run = {
    request: entry,
    guildId: interaction.guildId,
    actorId: entry.actorId,
    batchId: randomBytes(6).toString("hex"),
    total: entry.ids.length,
    done: 0,
    skipped: new Map(),
    failed: new Map(),
    startedAt: Date.now(),
    stoppedBy: null,
  };
  runs.set(run.guildId, run);
  void runMulti(interaction, guildConfig, entry, run)
    .catch((error) => log.error(`Multi ${entry.action} failed in ${run.guildId}:`, error))
    .finally(() => {
      runs.delete(run.guildId);
      releaseMultiTargets(run.guildId, entry.ids);
    });
  return true;
}

function countLine(run: Run): string {
  const skipped = size(run.skipped);
  const failed = size(run.failed);
  return `${MULTI_ACTIONS[run.request.action].done}: ${formatCount(run.done)}${skipped ? ` · Skipped: ${formatCount(skipped)}` : ""}${failed ? ` · Didn't work: ${formatCount(failed)}` : ""}`;
}

const handled = (run: Run) => run.done + size(run.skipped) + size(run.failed);

function progressText(run: Run): string {
  const done = handled(run);
  return [
    `**${formatCount(done)} of ${formatCount(run.total)}** done (${Math.floor((done / run.total) * 100)}%)`,
    countLine(run),
    finishLine(done, run.total, run.startedAt),
    `-# Started by <@${run.actorId}> <t:${unixSeconds(run.startedAt)}:R>.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function finishText(run: Run, stopReason: string | null): string {
  const meta = MULTI_ACTIONS[run.request.action];
  const left = run.total - handled(run);
  return [
    `${meta.done} **${formatCount(run.done)} of ${formatCount(run.total)}** ${run.total === 1 ? "person" : "people"}.`,
    run.stoppedBy ? `Stopped by <@${run.stoppedBy}>, with ${formatCount(left)} left to do.` : stopReason ? `Stopped with ${formatCount(left)} left to do. ${stopReason}` : null,
    ...detailLines(run.request),
    run.skipped.size ? `\n**Skipped**\n${listGroups(run.skipped).join("\n")}` : null,
    run.failed.size ? `\n**Didn't work**\n${listGroups(run.failed).join("\n")}` : null,
    `\n-# Took ${roughDuration(Date.now() - run.startedAt)}. Started by <@${run.actorId}>.`,
  ]
    .filter((line) => line !== null)
    .join("\n")
    .slice(0, 3800);
}

/** Notes a big kick or ban with Incident Response, under the staff member who ran it. */
async function reportToIncidents(interaction: ButtonInteraction<"cached">, guildConfig: GuildConfig, run: Run): Promise<void> {
  const { action } = run.request;
  if (action !== "kick" && action !== "ban") return;
  if (guildConfig.plugins.incident_response?.enabled !== true) return;
  const { nuke } = getPluginSettings(guildConfig, "incident_response") as IncidentResponseConfig;
  if (run.total < (action === "ban" ? nuke.ban_count : nuke.kick_count)) return;
  const [{ reportSignal }, { NUKE_SIGNAL_WEIGHTS }] = await Promise.all([import("../../incident_response/functions/signalBus.js"), import("../../incident_response/functions/weights.js")]);
  await reportSignal(interaction.client, {
    guildId: run.guildId,
    source: "nuke_detection",
    signalType: "multi_action",
    weight: NUKE_SIGNAL_WEIGHTS.multi_action,
    entityType: "user",
    entityId: run.actorId,
    entityLabel: `<@${run.actorId}>`,
    reason: `Ran /multi ${action} on ${people(run.total)}`,
  });
}

async function runMulti(interaction: ButtonInteraction<"cached">, guildConfig: GuildConfig, entry: Pending, run: Run): Promise<void> {
  const { guild } = interaction;
  const meta = MULTI_ACTIONS[entry.action];
  const stopButton = row(button(`stop:${run.batchId}`, "Stop", ButtonStyle.Danger));
  holdMultiTargets(guild.id, entry.ids);
  const title = `${meta.doing} ${people(run.total)}`;
  await interaction.update(resultEdit(title, progressText(run), { emoji: meta.icon }, [stopButton]));
  void reportToIncidents(interaction, guildConfig, run).catch((error) => log.warn(`Couldn't note a /multi with Incident Response: ${error instanceof Error ? error.message : error}`));

  let stopReason: string | null = null;
  try {
    const pluginConfig = (await getInfractionPluginConfig(guild.id, guildConfig, interaction.member)) as InfractionConfig;
    const members = await fetchTargets(guild, entry.ids);
    const batchSize = entry.action === "quarantine" ? 1 : BATCH_SIZE;
    let lastReport = Date.now();
    let failuresInARow = 0;

    for (let i = 0; i < entry.ids.length && !run.stoppedBy; i += batchSize) {
      // Taking someone's staff role away stops what they started.
      const actor = await guild.members.fetch(run.actorId).catch(() => null);
      if (!actor?.permissions.has(meta.discord.flag)) {
        stopReason = "The person who started it no longer has permission.";
        break;
      }
      const batch = entry.ids.slice(i, i + batchSize);
      const outcomes = await Promise.all(
        batch.map((id) =>
          actOnOne({ guild, guildConfig, pluginConfig, actor, entry, run, id, member: members.get(id) ?? null }).catch((error: unknown): Outcome => {
            if (!(error as { code?: number })?.code) log.error(`Multi ${entry.action} failed for ${id} in ${guild.id}:`, error);
            return { kind: "failed", why: failureText(error) };
          }),
        ),
      );
      outcomes.forEach((outcome, index) => {
        if (outcome.kind === "done") run.done += 1;
        else group(outcome.kind === "skipped" ? run.skipped : run.failed, outcome.why ?? "Something went wrong", batch[index]!);
        failuresInARow = outcome.kind === "failed" ? failuresInARow + 1 : 0;
      });
      if (failuresInARow >= MAX_CONSECUTIVE_FAILURES) {
        stopReason = "Too many didn't work in a row.";
        break;
      }
      if (Date.now() - lastReport >= REPORT_EVERY_MS && handled(run) < run.total) {
        lastReport = Date.now();
        await interaction.editReply(resultEdit(title, progressText(run), { emoji: meta.icon }, [stopButton])).catch(() => null);
      }
    }
  } catch (error) {
    log.error(`Multi ${entry.action} stopped early in ${guild.id}:`, error);
    stopReason = "Something went wrong on my side.";
  }

  const stopped = Boolean(run.stoppedBy || stopReason);
  const payload = resultEdit(
    stopped ? `${meta.verb} stopped` : `${meta.done} ${people(run.done)}`,
    finishText(run, stopReason),
    { emoji: meta.icon, tone: run.done === 0 ? "error" : undefined },
    run.done ? [row(new ButtonBuilder().setLabel(run.done === 1 ? "See the case" : "See the cases").setStyle(ButtonStyle.Link).setURL(getGuildCaseBatchDashboardUrl(guild.id, run.batchId)))] : [],
  );
  const edited = await interaction.editReply(payload).catch(() => null);
  // Discord stops a reply being edited after 15 minutes, so a very long run ends in a new message.
  if (!edited && !entry.ephemeral && interaction.channel?.isSendable()) await interaction.channel.send(payload as never).catch(() => null);
}

function failureText(error: unknown): string {
  const code = (error as { code?: number })?.code;
  if (code === 50013 || code === 50001) return "Discord wouldn't let me: check my role is above theirs";
  if (code === 10013) return "Discord doesn't know this ID";
  if (code === 30035) return "Discord's limit on banning people who aren't in the server was reached";
  return "Something went wrong";
}

type One = { guild: Guild; guildConfig: GuildConfig; pluginConfig: InfractionConfig; actor: GuildMember; entry: Pending; run: Run; id: string; member: GuildMember | null };

/** One person, the same way the single command would do it. */
async function actOnOne(input: One): Promise<Outcome> {
  const { guild, guildConfig, pluginConfig, actor, entry, run, id, member } = input;
  const { action, reason, durationMs } = entry;
  const why = skipReason(guild, actor, action, id, member);
  if (why) return { kind: "skipped", why };
  const client = guild.client;
  const user = member?.user ?? (await client.users.fetch(id));

  if (action === "quarantine") {
    const { quarantineByHand } = await import("../../quarantine/functions/manual.js");
    const result = await quarantineByHand(guild, actor, user, reason, run.batchId);
    if (!result.ok) return { kind: "failed", why: result.error.replace(/\.$/, "") };
    return result.already ? { kind: "skipped", why: "Already in quarantine" } : { kind: "done" };
  }

  if (action === "unban" || action === "unmute") {
    const record = await (action === "unban" ? unbanUser(guild, id, actor.id, reason, run.batchId) : unmuteUser(guild, id, actor.id, reason, run.batchId)).catch((error: unknown) => {
      if ((error as { code?: number })?.code === 10026) return null;
      throw error;
    });
    if (!record) return { kind: "skipped", why: "Not banned" };
    await postCaseLog(client, guildConfig, pluginConfig, record, user, actor.user).catch(() => null);
    return { kind: "done" };
  }

  if (action === "ban" && !member && (await guild.bans.fetch({ user: id, force: true, cache: false }).catch(() => null))) return { kind: "skipped", why: "Already banned" };

  const type = action === "mute" ? "tempmute" : action === "ban" && durationMs ? "tempban" : action;
  const create = () =>
    createInfraction({
      guildId: guild.id,
      userId: id,
      modId: actor.id,
      type,
      reason,
      active: action !== "kick",
      expiresAt: durationMs ? new Date(Date.now() + durationMs) : null,
      metadata: action === "mute" ? { method: "timeout" } : undefined,
      batchId: run.batchId,
    });
  const notify = async (record: Awaited<ReturnType<typeof create>>) => {
    if (run.total > MULTI_DM_MAX) return;
    await notifyInfractionTarget({ client, guild, guildConfig, pluginConfig, actor: actor.user, type, user, reason, record }).catch((error) => log.warn(`Couldn't DM ${id} about case #${record.id}: ${error instanceof Error ? error.message : error}`));
  };

  let record: Awaited<ReturnType<typeof create>>;
  if (action === "mute") {
    await applyTimeout(member!, durationMs!, reason);
    record = await create();
    await notify(record);
  } else {
    // DM first, while the bot still shares a server with them. If Discord then refuses, the case is taken back.
    record = await create();
    await notify(record);
    try {
      if (action === "kick") await member!.kick(reason);
      else await guild.members.ban(id, { deleteMessageSeconds: entry.deleteDays * 86_400, reason });
    } catch (error) {
      await deleteInfraction(guild.id, record.id);
      throw error;
    }
  }
  await postCaseLog(client, guildConfig, pluginConfig, record, user, actor.user, { durationLabel: durationMs ? formatDurationShort(durationMs) : null }).catch(() => null);
  await maybeEscalate({ client, guild, guildConfig, pluginConfig, user, triggeringType: record.type }).catch((error) => log.error("Escalation error:", error));
  return { kind: "done" };
}
