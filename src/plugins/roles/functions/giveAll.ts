import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Guild,
  type GuildMember,
  type Message,
  type MessageActionRowComponentBuilder,
  type Role,
  type SendableChannels,
} from "discord.js";
import { resultEdit, resultReply } from "../../../core/responses.js";
import { getLogger } from "../../../core/logger.js";

/**
 * /roles give all: gives one role to every member of the server. Members are worked through in
 * small batches (Discord queues role changes per server, so firing them all at once only builds a
 * backlog), and one progress message is updated every 20 seconds with the counts and an estimated
 * finish time as a live Discord timestamp. One run per server at a time; it can be stopped with a
 * button. A restart ends a run part way, and running it again carries on, since members who
 * already have the role are skipped.
 */

export const GIVE_ALL_PREFIX = "rolesgiveall:";
const BATCH_SIZE = 10;
const REPORT_EVERY_MS = 20_000;
const CONFIRM_TTL_MS = 2 * 60_000;
const MAX_CONSECUTIVE_FAILURES = 25;
const ICON = "<:icons_createrole:1544417841225146418>";

const log = getLogger("roles");

type Pending = { guildId: string; roleId: string; actorId: string; includeBots: boolean; channelId: string; expires: number };
type Run = {
  guildId: string;
  roleId: string;
  actorId: string;
  total: number;
  given: number;
  skipped: number;
  failed: number;
  startedAt: number;
  stopped: boolean;
  stoppedBy: string | null;
};

const pending = new Map<string, Pending>();
const runs = new Map<string, Run>();

export function isGiveAllRunning(guildId: string): boolean {
  return runs.has(guildId);
}

/** Who'd be given the role: everyone without it, people only unless bots are included. */
function needsRole(member: GuildMember, roleId: string, includeBots: boolean): boolean {
  return !member.roles.cache.has(roleId) && (includeBots || !member.user.bot);
}

function confirmRow(token: string): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${GIVE_ALL_PREFIX}confirm:${token}`).setLabel("Give to everyone").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`${GIVE_ALL_PREFIX}cancel:${token}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
  );
}

function stopRow(guildId: string): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${GIVE_ALL_PREFIX}stop:${guildId}`).setLabel("Stop").setStyle(ButtonStyle.Danger),
  );
}

const n = (value: number) => value.toLocaleString("en-GB");
const unix = (ms: number) => Math.round(ms / 1000);

function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return `${h} hour${h === 1 ? "" : "s"}${rest ? ` ${rest} min` : ""}`;
}

function progressText(run: Run, role: string): string {
  const done = run.given + run.skipped + run.failed;
  const pct = run.total ? Math.floor((done / run.total) * 100) : 100;
  const elapsed = Date.now() - run.startedAt;
  const lines = [
    `Giving ${role} to ${n(run.total)} member${run.total === 1 ? "" : "s"}.`,
    "",
    `**${n(done)} of ${n(run.total)}** done (${pct}%)`,
    `Given: ${n(run.given)}${run.skipped ? ` · Already had it or left: ${n(run.skipped)}` : ""}${run.failed ? ` · Couldn't give: ${n(run.failed)}` : ""}`,
  ];
  if (done > 0 && done < run.total) {
    const perMs = done / elapsed;
    const finish = Date.now() + (run.total - done) / perMs;
    lines.push(`Estimated finish: <t:${unix(finish)}:R> (<t:${unix(finish)}:t>)`);
  } else if (done === 0) {
    lines.push("Working out how long this will take…");
  }
  lines.push(`-# Started by <@${run.actorId}> <t:${unix(run.startedAt)}:R>. Updates every 20 seconds.`);
  return lines.join("\n");
}

function finishText(run: Run, role: string, reason?: string): string {
  const done = run.given + run.skipped + run.failed;
  const lines = [
    run.stopped
      ? `Stopped after ${n(done)} of ${n(run.total)} members${run.stoppedBy ? ` by <@${run.stoppedBy}>` : ""}.`
      : reason
        ? `Stopped after ${n(done)} of ${n(run.total)} members. ${reason}`
        : `Finished giving ${role} to everyone.`,
    "",
    `Given: ${n(run.given)}${run.skipped ? ` · Already had it or left: ${n(run.skipped)}` : ""}${run.failed ? ` · Couldn't give: ${n(run.failed)}` : ""}`,
    `-# Took ${duration(Date.now() - run.startedAt)}. Started by <@${run.actorId}>.`,
  ];
  if (run.stopped || reason) lines.push("-# Run it again to carry on: members who already have the role are skipped.");
  return lines.join("\n");
}

/** Step one: count who'd get the role and ask the person to confirm. */
export async function askGiveAll(
  reply: (payload: ReturnType<typeof resultEdit>) => Promise<unknown>,
  input: { guild: Guild; role: Role; actorId: string; includeBots: boolean; channelId: string },
): Promise<void> {
  const { guild, role } = input;
  if (runs.has(guild.id)) {
    await reply(resultEdit("Already running", "A give-all is already running in this server. Wait for it to finish, or stop it first.", { tone: "error" }));
    return;
  }
  // Members aren't all cached in a big server, so fetch them for an accurate count.
  const members = await guild.members.fetch().catch(() => guild.members.cache);
  const count = members.filter((m) => needsRole(m, role.id, input.includeBots)).size;
  if (count === 0) {
    await reply(resultEdit("Nothing to do", `Everyone${input.includeBots ? "" : " (not counting bots)"} already has ${role}.`, { emoji: ICON }));
    return;
  }

  const token = randomUUID().slice(0, 12);
  pending.set(token, { guildId: guild.id, roleId: role.id, actorId: input.actorId, includeBots: input.includeBots, channelId: input.channelId, expires: Date.now() + CONFIRM_TTL_MS });
  for (const [key, entry] of pending) if (entry.expires < Date.now()) pending.delete(key);

  await reply(
    resultEdit(
      "Give a role to everyone?",
      [
        `This gives ${role} to **${n(count)}** member${count === 1 ? "" : "s"}${input.includeBots ? ", bots included" : " (bots are left out)"}.`,
        "Discord only lets bots change roles at a steady pace, so a big server can take a while. Progress is posted in this channel and updated every 20 seconds, and you can stop it at any time.",
      ].join("\n\n"),
      { emoji: ICON },
      [confirmRow(token)],
    ),
  );
}

/** Buttons: confirm, cancel and stop. True when the button was one of ours. */
export async function handleGiveAllButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(GIVE_ALL_PREFIX) || !interaction.inCachedGuild()) return false;
  const [action, id] = interaction.customId.slice(GIVE_ALL_PREFIX.length).split(":");

  if (action === "stop") {
    const run = runs.get(id ?? "");
    if (!run || run.guildId !== interaction.guildId) {
      await interaction.reply(resultReply("Not running", "That give-all has already finished.", true));
      return true;
    }
    const canStop = interaction.user.id === run.actorId || interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);
    if (!canStop) {
      await interaction.reply(resultReply("Not yours to stop", "Only the person who started it, or someone with Manage Server, can stop it.", true, { tone: "error" }));
      return true;
    }
    run.stopped = true;
    run.stoppedBy = interaction.user.id;
    await interaction.reply(resultReply("Stopping", "It'll stop after the members it's working on now.", true));
    return true;
  }

  const entry = pending.get(id ?? "");
  if (!entry || entry.expires < Date.now() || entry.guildId !== interaction.guildId) {
    await interaction.update(resultEdit("Expired", "That confirmation has expired. Run the command again.", { tone: "error" }, []));
    return true;
  }
  if (interaction.user.id !== entry.actorId) {
    await interaction.reply(resultReply("Not yours", "Only the person who ran the command can confirm it.", true, { tone: "error" }));
    return true;
  }
  pending.delete(id!);

  if (action === "cancel") {
    await interaction.update(resultEdit("Cancelled", "No roles were given.", { emoji: ICON }, []));
    return true;
  }
  if (action !== "confirm") return false;

  const role = interaction.guild.roles.cache.get(entry.roleId);
  if (!role) {
    await interaction.update(resultEdit("Role not found", "That role no longer exists.", { tone: "error" }, []));
    return true;
  }
  if (runs.has(entry.guildId)) {
    await interaction.update(resultEdit("Already running", "A give-all is already running in this server.", { tone: "error" }, []));
    return true;
  }
  await interaction.update(resultEdit("Started", `Giving ${role} to everyone. Progress is posted below.`, { emoji: ICON }, []));
  void runGiveAll(interaction, entry, role).catch((error) => {
    runs.delete(entry.guildId);
    log.error("Give-all failed:", error);
  });
  return true;
}

async function runGiveAll(interaction: ButtonInteraction<"cached">, entry: Pending, role: Role): Promise<void> {
  const guild = interaction.guild;
  const run: Run = { guildId: guild.id, roleId: role.id, actorId: entry.actorId, total: 0, given: 0, skipped: 0, failed: 0, startedAt: Date.now(), stopped: false, stoppedBy: null };
  runs.set(guild.id, run);

  try {
    const members = await guild.members.fetch().catch(() => guild.members.cache);
    const targets = [...members.filter((m) => needsRole(m, role.id, entry.includeBots)).values()];
    run.total = targets.length;
    const label = role.toString();

    // One progress message in the channel, edited in place. A channel message (not the command's
    // reply) because Discord stops a reply being edited after 15 minutes, and big runs take longer.
    const channel = guild.channels.cache.get(entry.channelId);
    let progress: Message | null = null;
    if (channel?.isSendable()) {
      progress = await (channel as SendableChannels)
        .send(resultEdit("Giving a role to everyone", progressText(run, label), { emoji: ICON }, [stopRow(guild.id)]) as never)
        .catch(() => null);
    }
    const show = async (title: string, text: string, done: boolean) => {
      const payload = resultEdit(title, text, { emoji: ICON, tone: done && (run.stopped || run.failed > run.given) ? "error" : undefined }, done ? [] : [stopRow(guild.id)]);
      if (progress) await progress.edit(payload as never).catch(() => null);
      else await interaction.editReply(payload).catch(() => null);
    };

    let lastReport = Date.now();
    let reportedFirst = false;
    let consecutiveFailures = 0;
    let stopReason: string | undefined;

    for (let i = 0; i < targets.length && !run.stopped; i += BATCH_SIZE) {
      if (!guild.roles.cache.has(role.id)) {
        stopReason = "The role was deleted.";
        break;
      }
      const batch = targets.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (member) => {
          if (member.roles.cache.has(role.id)) return "skipped" as const;
          await member.roles.add(role.id, `Roles give all by ${interaction.user.username}`);
          return "given" as const;
        }),
      );
      for (const result of results) {
        if (result.status === "fulfilled") {
          run[result.value] += 1;
          consecutiveFailures = 0;
        } else {
          const code = (result.reason as { code?: number })?.code;
          // 10007: the member left part way through.
          if (code === 10007) run.skipped += 1;
          else {
            run.failed += 1;
            consecutiveFailures += 1;
          }
        }
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        stopReason = "Discord kept refusing the changes. Check that Dreamliner still has Manage Roles and its role is above this one.";
        break;
      }
      // An estimate as soon as the first batch is done, then every 20 seconds.
      if (!reportedFirst || Date.now() - lastReport >= REPORT_EVERY_MS) {
        reportedFirst = true;
        lastReport = Date.now();
        await show("Giving a role to everyone", progressText(run, label), false);
      }
    }

    await show(run.stopped || stopReason ? "Give-all stopped" : "Role given to everyone", finishText(run, label, stopReason), true);
  } finally {
    runs.delete(guild.id);
  }
}
