import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Guild,
  type MessageActionRowComponentBuilder,
  type User,
} from "discord.js";
import { and, desc, eq } from "drizzle-orm";
import { QUARANTINE_EMOJIS as E, type QuarantineConfig, type QuarantineDecision } from "../../../config/schemas/quarantine.js";
import { getGuildQuarantineDashboardUrl } from "../../../core/docsUrl.js";
import { baseEmbed, embedField, setEmbedAuthor, type ResultContainer } from "../../../core/embeds.js";
import { fetchGuildChannel, fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { getLogger } from "../../../core/logger.js";
import { flushLogMessageStore } from "../../../core/logging/messageStore.js";
import { containerEdit, containerReply, pingComponent } from "../../../core/responses.js";
import { neutralizeMentions } from "../../../core/templates.js";
import { getDb } from "../../../db/client.js";
import { logMessages } from "../../../db/schema.js";
import { countUserInfractions } from "../../infraction/functions/infractions.js";
import { quarantineButtonId } from "../constants.js";
import { SOURCE_LABELS, STATUS_LABELS } from "./config.js";
import { listUserQuarantines, updateQuarantine, type QuarantineRecord } from "./store.js";

/** The post in the review channel: who, why, what they've been up to, and the decision buttons. */

const log = getLogger("quarantine");

const ts = (date: Date, style: "R" | "f" = "R") => `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;
/** Someone else's words inside our message: no pings, no markdown that breaks out of the quote. */
const quote = (text: string, max: number) => {
  const flat = neutralizeMentions(text).replace(/\s+/g, " ").replace(/`/g, "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export type RecentMessage = { channelId: string; content: string; sentAt: Date };

const DISCORD_EPOCH = 1_420_070_400_000n;

export function recentMessages(guildId: string, userId: string, limit: number): RecentMessage[] {
  if (limit <= 0) return [];
  flushLogMessageStore();
  return getDb()
    .select({ channelId: logMessages.channelId, messageId: logMessages.messageId, content: logMessages.content })
    .from(logMessages)
    .where(and(eq(logMessages.guildId, guildId), eq(logMessages.authorId, userId)))
    .orderBy(desc(logMessages.updatedAt))
    .limit(limit)
    .all()
    .map((row) => ({ channelId: row.channelId, content: row.content, sentAt: new Date(Number((BigInt(row.messageId) >> 22n) + DISCORD_EPOCH)) }));
}

function statusLine(record: QuarantineRecord): string {
  if (record.status === "active") {
    const lines = [`${E.pending} Waiting for a decision since ${ts(record.createdAt)}`];
    if (record.leftAt) lines.push(`${E.warning} They left the server ${ts(record.leftAt)}. If they come back they go straight into quarantine.`);
    if (record.assigneeId) lines.push(`<@${record.assigneeId}> is looking into it`);
    return lines.join("\n");
  }
  const emoji = { released: E.release, timed_out: E.timeout, kicked: E.kick, softbanned: E.softban, banned: E.ban, left: E.pending }[record.status];
  const by = record.reviewerId ? ` by <@${record.reviewerId}>` : "";
  const reason = record.decisionReason ? `\n**Reason:** ${neutralizeMentions(record.decisionReason).slice(0, 600)}` : "";
  return `${emoji} ${STATUS_LABELS[record.status]}${by} ${record.decidedAt ? ts(record.decidedAt) : ""}${reason}`;
}

export async function buildReview(guild: Guild, config: QuarantineConfig, record: QuarantineRecord, user: User | null): Promise<ResultContainer> {
  const member = guild.members.cache.get(record.userId);
  const container = setEmbedAuthor(baseEmbed(), `${neutralizeMentions(record.username) || record.userId} is in quarantine`, guild.client, {
    emoji: E.quarantine,
    // Never the profile picture that was just caught.
    thumbnailURL: user ? (record.source === "avatar" ? user.defaultAvatarURL : user.displayAvatarURL({ size: 128 })) : null,
  });

  const about = [`<@${record.userId}> · \`${record.userId}\``];
  if (user) about.push(`Account made ${ts(user.createdAt)}${member?.joinedAt ? `, joined ${ts(member.joinedAt)}` : ""}`);
  about.push("", `**${neutralizeMentions(record.reason)}**`, record.actorId ? `Quarantined by <@${record.actorId}>` : `Caught by ${SOURCE_LABELS[record.source]}`);
  if (record.detail) about.push(`-# ${neutralizeMentions(record.detail).slice(0, 300)}`);
  container.setDescription(about.join("\n"));

  if (record.quote?.content.trim()) {
    container.addFields(embedField("What they sent", `In <#${record.quote.channelId}>\n> ${quote(record.quote.content, 500)}`));
  }

  const facts = [record.channelId ? `Their channel: <#${record.channelId}>` : "They have no private channel."];
  if (record.caseId) facts.push(`Case **#${record.caseId}**`);
  if (record.roleIds.length) {
    const shown = record.roleIds.slice(0, 8).map((id) => `<@&${id}>`).join(" ");
    facts.push(`Roles taken: ${shown}${record.roleIds.length > 8 ? ` and ${record.roleIds.length - 8} more` : ""}`);
  }
  if (record.status === "active" && record.expiresAt) {
    const outcome = { release: "Released", kick: "Kicked", ban: "Banned" }[config.deadline.action];
    facts.push(`${outcome} automatically ${ts(record.expiresAt)} if nobody decides`);
  }
  container.addFields(embedField("Details", facts.join("\n")));

  if (record.status === "active") {
    const messages = recentMessages(guild.id, record.userId, config.review.recent_messages).filter((m) => m.content.trim());
    if (messages.length) {
      container.addFields(embedField("Latest messages", messages.map((m) => `<#${m.channelId}> ${ts(m.sentAt)}: ${quote(m.content, 120)}`).join("\n")));
    }
  }

  if (config.review.show_history) {
    const cases = await countUserInfractions(guild.id, record.userId, { excludeOverturned: true, excludeCaseId: record.caseId }).catch(() => 0);
    const past = listUserQuarantines(guild.id, record.userId, 6).filter((item) => item.id !== record.id);
    const lines = [`${cases} other infraction${cases === 1 ? "" : "s"} on file`];
    lines.push(...past.slice(0, 3).map((item) => `Quarantine #${item.id} ${ts(item.createdAt)}: ${STATUS_LABELS[item.status].toLowerCase()}`));
    container.addFields(embedField("History", lines.join("\n")));
  }

  if (record.status === "active") {
    const { decisionHint } = await import("../../consistency/functions/lookup.js");
    const hint = await decisionHint(record.guildId, record.reason, record.userId).catch(() => null);
    if (hint) container.addFields(embedField("Similar cases", hint));
  }

  container.addFields(embedField("Status", statusLine(record)));
  return container.setFooter({ text: `Quarantine #${record.id}` });
}

const DECISION_BUTTONS: Record<QuarantineDecision, { label: string; style: ButtonStyle }> = {
  release: { label: "Release", style: ButtonStyle.Success },
  timeout: { label: "Time out and release", style: ButtonStyle.Secondary },
  kick: { label: "Kick", style: ButtonStyle.Danger },
  softban: { label: "Softban", style: ButtonStyle.Danger },
  ban: { label: "Ban", style: ButtonStyle.Danger },
};

export function buildReviewButtons(config: QuarantineConfig, record: QuarantineRecord): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  const row = () => new ActionRowBuilder<MessageActionRowComponentBuilder>();
  const dashboard = new ButtonBuilder().setLabel("Open on dashboard").setStyle(ButtonStyle.Link).setURL(getGuildQuarantineDashboardUrl(record.guildId, record.id));
  const note = new ButtonBuilder().setCustomId(quarantineButtonId("note", record.id)).setLabel("Add note").setEmoji(E.note).setStyle(ButtonStyle.Secondary);
  if (record.status !== "active") return [row().addComponents(note, dashboard)];
  const decisions = (Object.keys(DECISION_BUTTONS) as QuarantineDecision[]).filter((decision) => config.review.decisions.includes(decision));
  const secondary = (action: "assign" | "message" | "extend", label: string) =>
    new ButtonBuilder().setCustomId(quarantineButtonId(action, record.id)).setLabel(label).setStyle(ButtonStyle.Secondary);
  return [
    row().addComponents(
      decisions.map((decision) =>
        new ButtonBuilder()
          .setCustomId(quarantineButtonId(decision, record.id))
          .setLabel(DECISION_BUTTONS[decision].label)
          .setEmoji(E[decision])
          .setStyle(DECISION_BUTTONS[decision].style),
      ),
    ),
    row().addComponents(
      secondary("assign", record.assigneeId ? "Take over" : "I'll look into it"),
      secondary("message", "Message them").setEmoji(E.message),
      note,
      ...(record.expiresAt ? [secondary("extend", "Allow more time").setEmoji(E.pending)] : []),
      dashboard,
    ),
  ];
}

/** Posts a new quarantine for review, with role pings and an optional thread. False when it couldn't. */
export async function postReview(guild: Guild, config: QuarantineConfig, record: QuarantineRecord, user: User | null): Promise<boolean> {
  const channel = await fetchGuildTextChannel(guild.client, guild.id, config.review.channel_id?.trim());
  if (!channel) return false;
  const payload = containerReply(await buildReview(guild, config, record, user), false, buildReviewButtons(config, record));
  const roles = config.review.ping_roles.filter((id) => guild.roles.cache.has(id));
  const message = await channel
    .send({
      ...payload,
      components: roles.length ? [pingComponent(roles.map((id) => `<@&${id}>`).join(" ")), ...payload.components] : payload.components,
      allowedMentions: { roles },
    })
    .catch((error: unknown) => {
      log.warn(`Couldn't post quarantine #${record.id} for review in ${guild.id}: ${error instanceof Error ? error.message : error}`);
      return null;
    });
  if (!message) return false;
  const thread = config.review.thread
    ? // Fails harmlessly where threads aren't possible (e.g. the review channel is itself a thread).
      await message.startThread({ name: `Quarantine #${record.id} · ${record.username || record.userId}`.slice(0, 100) }).catch(() => null)
    : null;
  updateQuarantine(record.id, { reviewChannelId: channel.id, reviewMessageId: message.id, threadId: thread?.id ?? null });
  return true;
}

/** Redraws the review post, and adds a line to its thread when given. */
export async function refreshReview(guild: Guild, config: QuarantineConfig, record: QuarantineRecord, threadLine?: string): Promise<void> {
  if (record.reviewMessageId) {
    const channel = await fetchGuildTextChannel(guild.client, guild.id, record.reviewChannelId);
    const message = await channel?.messages.fetch(record.reviewMessageId).catch(() => null);
    if (message) {
      const user = await guild.client.users.fetch(record.userId).catch(() => null);
      const edit = containerEdit(await buildReview(guild, config, record, user), buildReviewButtons(config, record));
      // Keep the role ping line the message was posted with.
      const ping = message.components[0]?.type === 10 ? [message.components[0].toJSON()] : [];
      await message.edit({ ...edit, components: [...ping, ...edit.components], allowedMentions: { parse: [] } } as Parameters<typeof message.edit>[0]).catch(() => null);
    }
  }
  if (threadLine) await postInThread(guild, record, threadLine);
}

/** A line in the review thread, or nowhere when there isn't one. Never pings. */
export async function postInThread(guild: Guild, record: QuarantineRecord, line: string, pingRoles: string[] = []): Promise<boolean> {
  const thread = await fetchGuildChannel(guild.client, guild.id, record.threadId);
  if (!thread?.isThread()) return false;
  const container = baseEmbed().setDescription(line.slice(0, 2000));
  const payload = containerReply(container);
  const components = pingRoles.length ? [pingComponent(pingRoles.map((id) => `<@&${id}>`).join(" ")), ...payload.components] : payload.components;
  return Boolean(await thread.send({ ...payload, components, allowedMentions: { roles: pingRoles } }).catch(() => null));
}
