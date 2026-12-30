import type { Client, TextChannel } from "discord.js";
import type { GuildConfig } from "../../config/schemas/guild.js";
import { resolveLogChannelId } from "./channels.js";
import { buildLogPayload } from "./container.js";
import { LOG_EVENT_META, type LogEventType } from "./events.js";
import { LOG_EMOJI, type LogEmojiCategory } from "./emojis.js";
import { tellListeners } from "./listeners.js";
import { insertGuildLogEvent, setGuildLogDiscordMessageId } from "./store.js";
import { isLogEventEnabled } from "./toggles.js";
import type { LogButton, LogCard } from "./types.js";
import { getLogger } from "../logger.js";
import { fetchGuildChannel } from "../../core/guildChannel.js";
import { getGuildCasesDashboardUrl, getIdentityCardUrl } from "../docsUrl.js";

const log = getLogger("logs");

/** Maps a log emoji category to its field name in `guildConfig.logging.emojis`. */
const EMOJI_CONFIG_KEY: Record<LogEmojiCategory, keyof GuildConfig["logging"]["emojis"]> = {
  action: "action_emoji",
  create: "create_emoji",
  delete: "delete_emoji",
  edit: "edit_emoji",
  emojiSticker: "emoji_sticker_emoji",
  join: "join_emoji",
  leave: "leave_emoji",
  voice: "voice_emoji",
  unban: "unban_emoji",
  serverUpdate: "server_update_emoji",
  modDefault: "moderation_default_emoji",
  modModerate: "moderation_moderate_emoji",
  modSevere: "moderation_severe_emoji",
};

/** Resolves a card's emoji category to the guild's configured glyph, falling back to Dreamliner's default. */
function resolveCardEmoji(category: LogEmojiCategory | undefined, guildConfig: GuildConfig): string {
  const cat = category ?? "action";
  const configured = guildConfig.logging?.emojis?.[EMOJI_CONFIG_KEY[cat]];
  return configured?.trim() ? configured : LOG_EMOJI[cat];
}

export type LogEmitMeta = {
  guildId: string;
  eventType: LogEventType;
  summary?: string;
  actorId?: string | null;
  targetId?: string | null;
  channelId?: string | null;
  messageId?: string | null;
  caseId?: number | null;
  payload?: Record<string, unknown>;
  /** The plugin's own log channel (e.g. Tickets/Automod/Suggestions `log_channel_id`); beats the
   *  moderation/server default but not a per-event override. */
  caseLogOverride?: string | null;
};

export type EmitLogOptions = {
  /** Send even if this event type is toggled off for the guild (used by the "test logs" feature). */
  skipToggleCheck?: boolean;
  /** Don't write a row to guild_log_events / the dashboard Logs history (test sends). */
  skipPersist?: boolean;
  /** Skip the automatic Jump to Message button. */
  skipAutoButtons?: boolean;
};

function jumpToMessageButton(guildId: string, channelId: string, messageId: string): LogButton {
  return {
    label: "Jump to Message",
    url: `https://discord.com/channels/${guildId}/${channelId}/${messageId}`,
    style: "link",
    emoji: "<:icons_link:1544417328597434500>",
  };
}

/** Case logs (every case_* event except a deleted case) link to the case and the member's card. */
export function caseLogButtons(meta: Pick<LogEmitMeta, "guildId" | "eventType" | "caseId" | "targetId">): LogButton[] {
  if (!meta.eventType.startsWith("case_") || meta.eventType === "case_delete" || !meta.caseId) return [];
  const buttons: LogButton[] = [
    {
      label: "Open on dashboard",
      url: getGuildCasesDashboardUrl(meta.guildId, meta.caseId),
      style: "link",
      emoji: "<:icons_link:1544417328597434500>",
    },
  ];
  if (meta.targetId && /^\d{17,20}$/.test(meta.targetId)) {
    buttons.push({
      label: "Identity card",
      url: getIdentityCardUrl(meta.guildId, meta.targetId),
      style: "link",
      emoji: "<:icons_id:1544417556868104274>",
    });
  }
  return buttons;
}

/** Adds case links and a Jump to Message button when useful, on top of any card-specific ones. */
function withAutoButtons(
  card: LogCard,
  meta: LogEmitMeta,
  options?: EmitLogOptions,
): LogCard {
  if (options?.skipAutoButtons) return card;
  const caseButtons = caseLogButtons(meta);
  const jump = meta.channelId && meta.messageId ? [jumpToMessageButton(meta.guildId, meta.channelId, meta.messageId)] : [];
  if (caseButtons.length === 0 && jump.length === 0) return card;

  const buttons: LogButton[] = [...(card.buttons ?? []), ...caseButtons, ...jump];

  return { ...card, buttons: buttons.slice(0, 5) };
}

async function sendToChannel(
  client: Client,
  guildId: string,
  channelId: string,
  card: LogCard,
): Promise<string | null> {
  // Only channels in this server: a log channel id pointing at another server is never used.
  const channel = await fetchGuildChannel(client, guildId, channelId);
  if (!channel) {
    log.warn(`Log channel ${channelId} isn't a channel in guild ${guildId} (deleted, no access, or another server) — skipped "${card.title}".`);
    return null;
  }
  if (!channel.isTextBased() || !("send" in channel)) {
    log.warn(`Log channel ${channelId} in guild ${guildId} is not a sendable text channel — skipped "${card.title}".`);
    return null;
  }
  const sent = await (channel as TextChannel).send(buildLogPayload(card)).catch((error) => {
    log.error(
      `Failed to send "${card.title}" to log channel ${channelId} in guild ${guildId} (likely missing View Channel / Send Messages permission):`,
      error instanceof Error ? error.message : error,
    );
    return null;
  });
  return sent?.id ?? null;
}

// Discord lets a channel take about 5 messages every 5 seconds. A flood of events (a busy server's
// voice and member churn) used to queue sends without limit, holding memory and the REST queue for
// minutes. Each log channel now has a small backlog; past it, entries go to the dashboard history
// only, and one note says how many were skipped once the channel catches up.
const MAX_CHANNEL_BACKLOG = 15;
const channelBacklog = new Map<string, { pending: number; skipped: number }>();

async function sendWithBacklog(client: Client, guildId: string, channelId: string, card: LogCard, guildConfig: GuildConfig): Promise<string | null> {
  const key = `${guildId}:${channelId}`;
  let state = channelBacklog.get(key);
  if (!state) {
    state = { pending: 0, skipped: 0 };
    channelBacklog.set(key, state);
  }
  if (state.pending >= MAX_CHANNEL_BACKLOG) {
    state.skipped++;
    return null;
  }
  state.pending++;
  try {
    return await sendToChannel(client, guildId, channelId, card);
  } finally {
    state.pending--;
    if (state.pending === 0) {
      const skipped = state.skipped;
      channelBacklog.delete(key);
      if (skipped > 0) {
        void sendToChannel(client, guildId, channelId, {
          title: `${resolveCardEmoji("action", guildConfig)} ${skipped.toLocaleString("en-GB")} more ${skipped === 1 ? "entry" : "entries"} not posted`,
          information: [
            "The server was busier than Discord lets a channel keep up with, so these weren't posted here.",
            "Every one of them is in the Logs history on the dashboard.",
          ],
        }).catch(() => null);
      }
    }
  }
}

function summarizeCard(card: LogCard, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim().slice(0, 500);
  const line = card.information.find((item) => item.trim().length > 0);
  return (line ?? card.title).replace(/\s+/g, " ").slice(0, 500);
}

export async function emitLog(
  client: Client,
  guildConfig: GuildConfig,
  card: LogCard,
  meta: LogEmitMeta,
  options?: EmitLogOptions,
): Promise<string | null> {
  if (!options?.skipPersist) tellListeners(client, guildConfig, meta, () => summarizeCard(card, meta.summary));
  if (!options?.skipToggleCheck && !isLogEventEnabled(guildConfig, meta.eventType)) return null;

  const category = LOG_EVENT_META[meta.eventType].category;
  const emoji = resolveCardEmoji(card.emojiCategory, guildConfig);
  const titledCard = { ...card, title: `${emoji} ${card.title}` };
  const finalCard = withAutoButtons(titledCard, meta, options);

  let logId: string | null = null;
  if (!options?.skipPersist) {
    // Never let a DB hiccup here block the actual Discord send below — the dashboard history
    // row is a nice-to-have, the moderator seeing the log in their channel is the point.
    try {
      logId = await insertGuildLogEvent({
        guildId: meta.guildId,
        category,
        eventType: meta.eventType,
        title: finalCard.title,
        summary: summarizeCard(finalCard, meta.summary),
        actorId: meta.actorId,
        targetId: meta.targetId,
        channelId: meta.channelId,
        messageId: meta.messageId,
        caseId: meta.caseId,
        payload: {
          title: finalCard.title,
          information: finalCard.information,
          extra: finalCard.extra ?? null,
          avatarUrl: finalCard.avatarUrl ?? null,
          buttons: finalCard.buttons?.map((b) => ({ label: b.label, url: b.url })) ?? [],
          files: finalCard.files?.map((f) => ({ name: f.name, size: f.content.length })) ?? [],
          ...(meta.payload ?? {}),
        },
      });
    } catch (error) {
      log.error(`Failed to persist log event "${meta.eventType}" for guild ${meta.guildId}:`, error);
    }
  }

  const channelId = resolveLogChannelId(guildConfig, meta.eventType, meta.caseLogOverride);

  let discordMessageId: string | null = null;
  // No channel set is normal (history only), so it isn't logged: busy servers made it flood the console.
  if (channelId) {
    discordMessageId = await sendWithBacklog(client, meta.guildId, channelId, finalCard, guildConfig);
    if (discordMessageId && logId) {
      await setGuildLogDiscordMessageId(meta.guildId, logId, discordMessageId).catch(() => null);
    }
  }

  // Persisted sends return the history row id; unpersisted ones (e.g. test sends) return the
  // Discord message id instead, so callers can still tell whether the send actually landed.
  return options?.skipPersist ? discordMessageId : logId;
}

export async function sendModerationLog(
  client: Client,
  guildConfig: GuildConfig,
  card: LogCard,
  meta: LogEmitMeta,
): Promise<void> {
  await emitLog(client, guildConfig, card, meta);
}

export async function sendServerLog(
  client: Client,
  guildConfig: GuildConfig,
  card: LogCard,
  meta: LogEmitMeta,
): Promise<void> {
  await emitLog(client, guildConfig, card, meta);
}
