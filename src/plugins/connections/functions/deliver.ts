import { createHash } from "node:crypto";
import { AttachmentBuilder, ChannelType, DiscordAPIError, PermissionFlagsBits, type Client, type Guild, type GuildTextBasedChannel, type Message, type MessageCreateOptions, type MessageEditOptions, type WebhookMessageCreateOptions } from "discord.js";
import type { Connection, ConnectionMessage } from "../../../config/schemas/connections.js";
import { parseComponentEmoji } from "../../../core/emoji.js";
import { fetchGuildTextChannel } from "../../../core/guildChannel.js";
import { getOwnedWebhook, invalidateOwnedWebhook, isUnknownWebhookError } from "../../../core/webhooks.js";
import { dailyPostPayload, httpUrl, plainText, type DailyPost } from "../../images/functions/dailyMessage.js";
import type { Picture } from "./payload.js";
import { MAX_GROUPS, forgetLiveMessage, liveMessages, saveLiveMessage, type LiveMessage } from "./store.js";
import { fill, type Values } from "./template.js";

/** Posts and edits a connection's messages. */

const WEBHOOK_NAME = "Dreamliner Connections";
const WEBHOOK_REASON = "Connections with a custom name";

/** Why a message couldn't be posted, in words for the dashboard and for whoever sent it. */
export class DeliveryError extends Error {}

export type Outgoing = { guild: Guild; connection: Pick<Connection, "id" | "name">; message: ConnectionMessage; post: DailyPost; channelId: string; values: Values; picture: Picture | null };

/**
 * Discord blocks a bot that keeps being told "no", for everyone it serves. So once it says no about a
 * channel, nothing is sent there for a minute, however much arrives.
 */
const REST_MS = 60_000;
const refusals = new Map<string, { until: number; why: string }>();
const extrasRest = new Map<string, number>();
function restAfter(guildId: string, channelId: string, why: string): void {
  if (refusals.size > 5_000) refusals.clear();
  refusals.set(`${guildId}:${channelId}`, { until: Date.now() + REST_MS, why });
}
const saidNo = (error: unknown) => error instanceof DiscordAPIError && (error.status === 401 || error.status === 403);

/** Whether Dreamliner may do this there. When that can't be known, trying is fine: one "no" stops the rest. */
function may(channel: GuildTextBasedChannel, permissions: bigint[]): boolean {
  const me = channel.guild.members.me;
  return (me ? channel.permissionsFor(me)?.has(permissions) : null) ?? true;
}

export async function findChannel(client: Client, guildId: string, channelId: string, options: { anyway?: boolean } = {}): Promise<GuildTextBasedChannel> {
  if (!channelId) throw new DeliveryError("It has no channel to post in yet.");
  const refused = refusals.get(`${guildId}:${channelId}`);
  if (refused && refused.until > Date.now() && !options.anyway) throw new DeliveryError(refused.why);
  // Channel ids come from settings, so never one from another server.
  const channel = await fetchGuildTextChannel(client, guildId, channelId);
  if (!channel || channel.isDMBased()) {
    const why = "Its channel is gone, or Dreamliner can't see it.";
    restAfter(guildId, channelId, why);
    throw new DeliveryError(why);
  }
  const me = channel.guild.members.me;
  const can = me ? channel.permissionsFor(me) : null;
  if (can && !can.has([PermissionFlagsBits.ViewChannel, channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages])) throw new DeliveryError(`Dreamliner can't post in #${channel.name}.`);
  return channel;
}

const reasonOf = (error: unknown): string => {
  if (error instanceof DeliveryError) return error.message;
  if (error instanceof DiscordAPIError) {
    if (error.code === 50013 || error.code === 50001) return "Dreamliner doesn't have permission to post in its channel.";
    if (error.code === 50035) return "Discord didn't accept the message. A link or picture in it may not be valid.";
    if (error.code === 40005) return "The picture is too big for this server.";
  }
  return "Discord couldn't be reached. Try again in a moment.";
};
export const toDeliveryError = (error: unknown): DeliveryError => (error instanceof DeliveryError ? error : new DeliveryError(reasonOf(error)));

const files = (picture: Picture | null, post: DailyPost) =>
  picture && post.images.some((image) => image.url === `attachment://${picture.name}`) ? [new AttachmentBuilder(picture.data, { name: picture.name, description: post.images[0]?.alt })] : [];

type Sent = { message: Message; custom: boolean };

async function send(out: Outgoing, channel: GuildTextBasedChannel, pingRoles: string[], silent: boolean): Promise<Sent> {
  const attached = files(out.picture, out.post);
  if (attached.length && !may(channel, [PermissionFlagsBits.AttachFiles])) throw new DeliveryError(`Dreamliner can't attach pictures in #${channel.name}.`);
  const payload = { ...dailyPostPayload(out.post, { pingRoles, silent }), files: attached };
  const { sender } = out.message;
  if (sender.enabled) {
    const owned = await getOwnedWebhook(channel, WEBHOOK_NAME, WEBHOOK_REASON);
    if (owned) {
      try {
        const name = plainText(fill(sender.name, out.values)).slice(0, 80) || out.connection.name;
        const avatarURL = httpUrl(fill(sender.avatar_url, out.values));
        const message = await owned.webhook.send({
          ...(payload as WebhookMessageCreateOptions),
          username: name,
          ...(avatarURL ? { avatarURL } : {}),
          ...(owned.threadId ? { threadId: owned.threadId } : {}),
          withComponents: true,
        });
        return { message, custom: true };
      } catch (error) {
        if (isUnknownWebhookError(error)) invalidateOwnedWebhook(owned.channelId, WEBHOOK_NAME);
        // Discord refuses some names ("discord", "clyde"): the message still matters more.
      }
    }
  }
  return { message: await channel.send(payload as MessageCreateOptions), custom: false };
}

/** Reactions and a thread, on a message that's new. Neither failing matters to the message itself. */
async function finish(out: Outgoing, channel: GuildTextBasedChannel, message: Message): Promise<void> {
  const key = `${out.guild.id}:${out.connection.id}`;
  if ((extrasRest.get(key) ?? 0) > Date.now()) return;
  let failed = false;
  const tried = () => {
    failed = true;
    if (extrasRest.size > 5_000) extrasRest.clear();
    extrasRest.set(key, Date.now() + 10 * REST_MS);
  };
  if (out.message.reactions.length && may(channel, [PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory])) {
    for (const raw of out.message.reactions) {
      const emoji = parseComponentEmoji(raw);
      const reaction = typeof emoji === "string" ? emoji : emoji?.id;
      if (reaction && !failed) await message.react(reaction).catch(tried);
    }
  }
  if (!failed && out.message.thread.enabled && may(channel, [PermissionFlagsBits.CreatePublicThreads]) && (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)) {
    const name = plainText(fill(out.message.thread.name, out.values)).replace(/\s+/g, " ").slice(0, 100) || out.connection.name;
    await channel.threads.create({ name, startMessage: message.id as never, autoArchiveDuration: out.message.thread.auto_archive_minutes }).catch(tried);
  }
}

/** Only this server's own roles, and never @everyone, whose id is the server's. */
const pingsFor = (out: Outgoing) => out.message.ping_roles.filter((id) => id !== out.guild.id && out.guild.roles.cache.has(id));

export type Delivered = { channelId: string; channelName: string; messageId: string; what: "posted" | "updated" | "same"; custom: boolean };

export async function postMessage(client: Client, out: Outgoing, options: { test?: boolean } = {}): Promise<Delivered> {
  try {
    // Pressing test on the dashboard is how someone finds out whether they've fixed it.
    const channel = await findChannel(client, out.guild.id, out.channelId, { anyway: options.test });
    const pings = options.test ? [] : pingsFor(out);
    const { message, custom } = await send(out, channel, pings, out.message.silent || Boolean(options.test));
    refusals.delete(`${out.guild.id}:${out.channelId}`);
    if (!options.test) await finish(out, channel, message);
    return { channelId: channel.id, channelName: channel.name, messageId: message.id, what: "posted", custom };
  } catch (error) {
    if (saidNo(error)) restAfter(out.guild.id, out.channelId, reasonOf(error));
    throw toDeliveryError(error);
  }
}

export const hashPost = (post: DailyPost): string => createHash("sha1").update(JSON.stringify({ ...post, timestamp: null })).digest("hex");

/** A message can only be edited by who sent it, and only in the format it was made in. */
type By = "webhook" | "bot" | "fallback";
/** fallback: Dreamliner sent it, because the custom name couldn't be used. It keeps being edited as that. */
const byOf = (wanted: boolean, custom: boolean): By => (custom ? "webhook" : wanted ? "fallback" : "bot");
const shapeOf = (post: DailyPost, by: By) => `${by}:${post.style === "embed" ? "embed" : "components"}`;

async function deleteLive(client: Client, row: LiveMessage): Promise<void> {
  forgetLiveMessage(row);
  const channel = await fetchGuildTextChannel(client, row.guildId, row.channelId);
  if (!channel || channel.isDMBased()) return;
  if (!row.shape.startsWith("webhook")) return void (await channel.messages.delete(row.messageId).catch(() => null));
  const owned = await getOwnedWebhook(channel, WEBHOOK_NAME, WEBHOOK_REASON, { create: false });
  await owned?.webhook.deleteMessage(row.messageId, owned.threadId).catch(() => null);
}

/** Edits the message in place. False when it can't be, because it's gone. */
async function editLive(row: LiveMessage, channel: GuildTextBasedChannel, out: Outgoing): Promise<boolean> {
  const { flags: _flags, content, embeds, ...rest } = dailyPostPayload(out.post, { pingRoles: [], silent: false });
  const classic = out.post.style === "embed";
  // An empty attachments list drops the old picture, so the new one replaces it.
  const payload = { ...rest, ...(classic ? { content: content ?? null, embeds } : {}), attachments: [], files: files(out.picture, out.post) } as MessageEditOptions;
  try {
    if (row.shape.startsWith("webhook")) {
      const owned = await getOwnedWebhook(channel, WEBHOOK_NAME, WEBHOOK_REASON, { create: false });
      if (!owned) return false;
      await owned.webhook.editMessage(row.messageId, { ...payload, withComponents: true, ...(owned.threadId ? { threadId: owned.threadId } : {}) } as Parameters<typeof owned.webhook.editMessage>[1]);
    } else await channel.messages.edit(row.messageId, payload);
    return true;
  } catch (error) {
    if (error instanceof DiscordAPIError && [10008, 10015, 50005].includes(error.code as number)) return false;
    throw error;
  }
}

/** Posts the message with only the buttons on it, or changes the one that's already there. */
export async function postPanel(client: Client, out: Outgoing, old: { channelId: string | null; messageId: string | null }): Promise<Delivered> {
  try {
    const channel = await findChannel(client, out.guild.id, out.channelId, { anyway: true });
    const place = { channelId: channel.id, channelName: channel.name, custom: false };
    const row = { shape: "bot", messageId: old.messageId ?? "" } as LiveMessage;
    if (old.messageId && old.channelId === channel.id && (await editLive(row, channel, out).catch(() => false))) return { ...place, messageId: old.messageId, what: "updated" };
    const message = await channel.send(dailyPostPayload(out.post, { pingRoles: [], silent: true }) as MessageCreateOptions);
    if (old.messageId && old.channelId) {
      const before = await fetchGuildTextChannel(client, out.guild.id, old.channelId);
      if (before && !before.isDMBased()) await before.messages.delete(old.messageId).catch(() => null);
    }
    refusals.delete(`${out.guild.id}:${out.channelId}`);
    return { ...place, messageId: message.id, what: "posted" };
  } catch (error) {
    throw toDeliveryError(error);
  }
}

/** Shows it in the message that keeps updating, making that message when there isn't one. */
export async function updateMessage(client: Client, out: Outgoing, group: string, moveToBottom: boolean): Promise<Delivered> {
  try {
    const channel = await findChannel(client, out.guild.id, out.channelId);
    const rows = liveMessages(out.guild.id, out.connection.id);
    const row = rows.find((item) => item.groupKey === group);
    const hash = hashPost(out.post);
    const custom = out.message.sender.enabled;
    const place = { channelId: channel.id, channelName: channel.name };
    const now = new Date();

    const right = row ? (custom ? ["webhook", "fallback"] : ["bot"]).some((by) => row.shape === shapeOf(out.post, by as By)) : false;
    if (row && right && row.channelId === channel.id && !moveToBottom) {
      // A new picture always counts as a change, whatever the words say.
      if (row.hash === hash && !out.picture && !out.post.timestamp) return { ...place, messageId: row.messageId, what: "same", custom };
      if (await editLive(row, channel, out)) {
        saveLiveMessage({ ...row, hash, updatedAt: now });
        return { ...place, messageId: row.messageId, what: "updated", custom };
      }
    }
    const pings = pingsFor(out);
    // Moving it down isn't news, so only its first appearance pings anyone.
    const sent = await send(out, channel, row ? [] : pings, out.message.silent || Boolean(row));
    if (!row) await finish(out, channel, sent.message);
    if (row) await deleteLive(client, row);
    saveLiveMessage({ guildId: out.guild.id, connectionId: out.connection.id, groupKey: group, channelId: channel.id, messageId: sent.message.id, shape: shapeOf(out.post, byOf(custom, sent.custom)), hash, updatedAt: now });
    // Older groups stop being followed; their messages stay as they were.
    if (!row && rows.length >= MAX_GROUPS) for (const old of rows.sort((a, b) => Number(a.updatedAt) - Number(b.updatedAt)).slice(0, rows.length - MAX_GROUPS + 1)) forgetLiveMessage(old);
    return { ...place, messageId: sent.message.id, what: row ? "updated" : "posted", custom: sent.custom };
  } catch (error) {
    if (saidNo(error)) restAfter(out.guild.id, out.channelId, reasonOf(error));
    throw toDeliveryError(error);
  }
}
