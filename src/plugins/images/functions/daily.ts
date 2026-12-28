import { ChannelType, type Client, type Guild, type GuildTextBasedChannel, type Message, type WebhookMessageCreateOptions } from "discord.js";
import { and, eq, inArray } from "drizzle-orm";
import { configManager } from "../../../config/manager.js";
import { isDreamlinerOneActive } from "../../../bridge/dreamlinerOne.js";
import {
  FREE_IMAGE_DAILY_SENDS,
  resolveMaxDailySends,
  zImagesConfig,
  type ImageDailySend,
} from "../../../config/schemas/images.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { parseComponentEmoji } from "../../../core/emoji.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { parsePluginConfig } from "../../../core/pluginSchemas.js";
import { getLogger } from "../../../core/logger.js";
import { getDb } from "../../../db/client.js";
import { imageDailySends } from "../../../db/schema.js";
import { getOwnedWebhook, invalidateOwnedWebhook, isUnknownWebhookError } from "../../../core/webhooks.js";
import { dailyPostPayload, dailyTemplate, httpUrl, plainText, renderDailyPost } from "./dailyMessage.js";
import { fetchImages, IMAGE_SOURCE_LABELS } from "./sources.js";

const log = getLogger("images");

/** A send still fires if the bot was down (or the tick was late) at its exact minute, up to this long after. */
const CATCH_UP_MINUTES = 15;

let running = false;

function localNow(timeZone: string, now: Date): { date: string; minutes: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      minutes: Number(get("hour")) * 60 + Number(get("minute")),
    };
  } catch {
    return null;
  }
}

function targetMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/** The local date this send is due for right now, or null if it isn't inside its send window. */
function dueDate(send: ImageDailySend, now: Date): string | null {
  const local = localNow(send.timezone, now);
  if (!local) return null;
  const late = local.minutes - targetMinutes(send.time);
  return late >= 0 && late <= CATCH_UP_MINUTES ? local.date : null;
}

const WEBHOOK_NAME = "Dreamliner Daily Images";

/** Sends through a webhook with the custom name and picture, or returns null to post normally instead. */
async function sendAsCustom(
  channel: GuildTextBasedChannel,
  payload: ReturnType<typeof dailyPostPayload>,
  name: string,
  avatarURL: string | null,
): Promise<Message | null> {
  const owned = await getOwnedWebhook(channel, WEBHOOK_NAME, "Daily images with a custom name");
  if (!owned) return null;
  try {
    return await owned.webhook.send({
      ...(payload as WebhookMessageCreateOptions),
      ...(name ? { username: name } : {}),
      ...(avatarURL ? { avatarURL } : {}),
      ...(owned.threadId ? { threadId: owned.threadId } : {}),
      withComponents: true,
    });
  } catch (error) {
    if (isUnknownWebhookError(error)) invalidateOwnedWebhook(owned.channelId, WEBHOOK_NAME);
    log.warn(`Daily image webhook in ${channel.id} failed, posting normally:`, error);
    return null;
  }
}

/** Removes the post before this one, whether Dreamliner or its webhook sent it. */
async function deletePrevious(client: Client, guildId: string, channelId: string, messageId: string): Promise<void> {
  const channel = await fetchGuildTextChannel(client, guildId, channelId);
  if (!channel || channel.isDMBased()) return;
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (!message) return;
  if (message.webhookId) {
    const owned = await getOwnedWebhook(channel, WEBHOOK_NAME, "Daily images with a custom name", { create: false });
    if (owned?.webhook.id === message.webhookId) await owned.webhook.deleteMessage(messageId, owned.threadId).catch(() => null);
  } else if (message.author.id === client.user?.id) {
    await message.delete().catch(() => null);
  }
}

export type PostedDailyImage = { message: Message; channelName: string; usedCustomSender: boolean };

/**
 * Posts one daily image. A test shows exactly what the post looks like, without pinging anyone or
 * opening a thread. Throws a readable error when it can't post.
 */
export async function postDailySend(guild: Guild, send: ImageDailySend, count: number, options: { test?: boolean; now?: Date } = {}): Promise<PostedDailyImage> {
  const client = guild.client;
  // The channel id comes from guild config, so never post outside the guild that configured it.
  const channel = await fetchGuildTextChannel(client, guild.id, send.channel_id);
  if (!channel || channel.isDMBased()) throw new Error("The channel is missing, or Dreamliner can't post there.");

  const { message } = send;
  const images = await fetchImages(send.source, message.image_count);
  const ctx = { guild, channelId: channel.id, count, now: options.now ?? new Date() };
  const post = renderDailyPost(send, images, ctx);
  const payload = dailyPostPayload(post, {
    pingRoles: options.test ? [] : message.ping_roles.filter((id) => guild.roles.cache.has(id)),
    silent: message.silent || Boolean(options.test),
  });
  const fill = dailyTemplate(send, images, ctx);

  const custom = message.sender.enabled
    ? await sendAsCustom(channel, payload, plainText(fill(message.sender.name)).slice(0, 80), httpUrl(message.sender.avatar_url))
    : null;
  const sent = custom ?? (await channel.send(payload));

  for (const raw of message.reactions) {
    const emoji = parseComponentEmoji(raw);
    const reaction = typeof emoji === "string" ? emoji : emoji?.id;
    if (reaction) await sent.react(reaction).catch(() => null);
  }
  if (!options.test && message.thread.enabled && (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)) {
    const name = plainText(fill(message.thread.name)).slice(0, 100) || `Daily ${IMAGE_SOURCE_LABELS[send.source]}`;
    // Through the channel, so it also works on a message the webhook sent.
    await channel.threads
      .create({ name, startMessage: sent.id as never, autoArchiveDuration: message.thread.auto_archive_minutes })
      .catch((error: unknown) => log.debug(`Daily image thread in ${channel.id} failed:`, error));
  }
  return { message: sent, channelName: channel.name, usedCustomSender: Boolean(custom) };
}

export async function runDailyImageSends(client: Client): Promise<void> {
  if (running) return;
  running = true;
  try {
    const db = getDb();
    const now = new Date();
    const states = new Map<string, Map<number, typeof imageDailySends.$inferSelect>>();
    for (const row of db.select().from(imageDailySends).all()) {
      const forGuild = states.get(row.guildId) ?? new Map();
      states.set(row.guildId, forGuild.set(row.sendId, row));
    }

    for (const guild of client.guilds.cache.values()) {
      const guildConfig = await configManager.getEffectiveConfig(guild.id).catch(() => null);
      if (!guildConfig || !pluginEnabled(guildConfig, "images")) continue;

      const config = parsePluginConfig(zImagesConfig, getPluginSettings(guildConfig, "images"));
      // Sends past the free cap stay in config (so they come back if One is renewed) but only run with One.
      const limit =
        config.daily.length > FREE_IMAGE_DAILY_SENDS
          ? resolveMaxDailySends(await isDreamlinerOneActive(guild.id).catch(() => false))
          : FREE_IMAGE_DAILY_SENDS;
      const due = config.daily
        .slice(0, limit)
        .filter((send) => send.enabled && send.channel_id)
        .map((send) => ({ send, date: dueDate(send, now) }))
        .filter((entry): entry is { send: ImageDailySend; date: string } => entry.date !== null);
      const state = states.get(guild.id);
      // Ids are reused once a daily image is deleted, so a new one mustn't pick up the old one's
      // post number or last post.
      const removed = [...(state?.keys() ?? [])].filter((id) => !config.daily.some((send) => send.id === id));
      if (removed.length) {
        db.delete(imageDailySends).where(and(eq(imageDailySends.guildId, guild.id), inArray(imageDailySends.sendId, removed))).run();
      }

      for (const { send, date } of due) {
        const previous = state?.get(send.id);
        if (previous?.lastSentDate === date) continue;
        const count = (previous?.sentCount ?? 0) + 1;
        // Mark before sending: a failed post skips today rather than retrying every minute for the
        // rest of the catch-up window (postDailySend already retries the image fetch once).
        db.insert(imageDailySends)
          .values({ guildId: guild.id, sendId: send.id, lastSentDate: date, lastSentAt: now })
          .onConflictDoUpdate({
            target: [imageDailySends.guildId, imageDailySends.sendId],
            set: { lastSentDate: date, lastSentAt: now },
          })
          .run();

        try {
          const { message } = await postDailySend(guild, send, count, { now });
          db.update(imageDailySends)
            .set({ sentCount: count, lastChannelId: message.channelId, lastMessageId: message.id })
            .where(and(eq(imageDailySends.guildId, guild.id), eq(imageDailySends.sendId, send.id)))
            .run();
          if (send.message.replace_previous && previous?.lastChannelId && previous.lastMessageId) {
            await deletePrevious(client, guild.id, previous.lastChannelId, previous.lastMessageId);
          }
        } catch (err) {
          log.warn(`Daily image send ${guild.id}#${send.id} failed:`, err);
        }
      }
    }
  } finally {
    running = false;
  }
}

