import {
  PermissionFlagsBits,
  type GuildTextBasedChannel,
  type Webhook,
} from "discord.js";

const WEBHOOK_NAME = "Dreamliner Translate";
/** How long a looked-up webhook is trusted before asking Discord again. */
const WEBHOOK_CACHE_MS = 30 * 60_000;

type WebhookHost = {
  id: string;
  guild: NonNullable<GuildTextBasedChannel["guild"]>;
  fetchWebhooks: () => Promise<{ find: (fn: (hook: Webhook) => boolean) => Webhook | undefined }>;
  createWebhook: (options: { name: string; reason?: string }) => Promise<Webhook>;
};

export type TranslateWebhookTarget = {
  webhook: Webhook;
  /** Set when posting into a thread or forum post: webhooks live on the parent channel. */
  threadId?: string;
};

const webhookCache = new Map<string, { at: number; webhook: Webhook | null }>();

function webhookHost(channel: GuildTextBasedChannel): { host: WebhookHost; threadId?: string } | null {
  if (channel.isDMBased()) return null;
  const isThread = channel.isThread();
  const candidate = (isThread ? channel.parent : channel) as unknown as Partial<WebhookHost> | null;
  if (!candidate || typeof candidate.fetchWebhooks !== "function" || typeof candidate.createWebhook !== "function") {
    return null;
  }
  return { host: candidate as WebhookHost, threadId: isThread ? channel.id : undefined };
}

/**
 * The per-channel webhook Auto Translate posts through, so a translation shows the original
 * author's name and avatar. Threads and forum posts use their parent channel's webhook. Returns null
 * without Manage Webhooks; callers fall back to a normal bot reply.
 */
export async function getAutoTranslateWebhook(channel: GuildTextBasedChannel): Promise<TranslateWebhookTarget | null> {
  const resolved = webhookHost(channel);
  if (!resolved) return null;
  const { host, threadId } = resolved;

  const me = host.guild.members.me;
  if (!me?.permissionsIn(host.id).has(PermissionFlagsBits.ManageWebhooks)) return null;

  const cached = webhookCache.get(host.id);
  if (cached && Date.now() - cached.at < WEBHOOK_CACHE_MS) {
    return cached.webhook ? { webhook: cached.webhook, threadId } : null;
  }

  let webhook: Webhook | null = null;
  try {
    const existing = await host.fetchWebhooks();
    webhook =
      existing.find((hook) => hook.owner?.id === me.id && hook.name === WEBHOOK_NAME) ??
      (await host.createWebhook({
        name: WEBHOOK_NAME,
        reason: "Auto Translate posts translations with the original author's name and avatar",
      }));
  } catch {
    webhook = null;
  }
  webhookCache.set(host.id, { at: Date.now(), webhook });
  return webhook ? { webhook, threadId } : null;
}

/** Forget a channel's webhook (it was deleted, or a send failed), so the next use looks it up again. */
export function forgetAutoTranslateWebhook(channel: GuildTextBasedChannel): void {
  const resolved = webhookHost(channel);
  if (resolved) webhookCache.delete(resolved.host.id);
}
