import type { GuildMember, Message } from "discord.js";
import { IMAGE_RULE_IDS, type AutomodConfig, type AutomodLadderAction, type AutomodRuleId } from "../../../config/schemas/automod.js";
import { configManager } from "../../../config/manager.js";
import { getPluginSettings } from "../../../core/permissionRoles.js";
import { buildRaidDetectedLog } from "../../../core/logging/format.js";
import { sendModerationLog } from "../../../core/logging/send.js";
import { applyAutomodHit } from "./actions.js";
import {
  buildMessageContext,
  getRecentRaidJoiners,
  runJoinDetectors,
  runMessageDetectors,
} from "./detectors/index.js";
import { mergeCensorDbRulesIntoConfig, parseAutomodConfig } from "./migrate.js";
import { countAutomodHits, recordAutomodHit } from "./strikes.js";
import { RAID_SIGNAL_WEIGHT, weightForAutomodRule } from "../../incident_response/functions/weights.js";
import { getLogger } from "../../../core/logger.js";
import { isIgnored, isRuleIgnored } from "./ignores.js";
import { sendImageAlert } from "./images/alerts.js";
import { detectAvatar } from "./detectors/images.js";
const log = getLogger("automod");

const isImageRule = (ruleId: AutomodRuleId) => (IMAGE_RULE_IDS as readonly string[]).includes(ruleId);

/** Image rules already acted on per message, so an edit or a late link preview doesn't count the same picture twice. */
const actedOnImages = new Set<string>();
function firstImageHit(messageId: string, ruleId: AutomodRuleId): boolean {
  const key = `${messageId}:${ruleId}`;
  if (actedOnImages.has(key)) return false;
  actedOnImages.add(key);
  if (actedOnImages.size > 2000) actedOnImages.delete(actedOnImages.values().next().value!);
  return true;
}

type EffectiveGuildConfig = Awaited<ReturnType<typeof configManager.getEffectiveConfig>>;

/**
 * The fully resolved automod config (zod parse + rule base + legacy censor rows), memoized per
 * GuildConfig object. configManager replaces that object whenever the config is saved, so a
 * WeakMap entry can never go stale. Automod's schema carries no `can_*` keys, so the per-member
 * resolution (resolveEffectivePluginConfig) only ever produced the same plain settings: the base
 * is shared by every member, and member/channel scoping (ignored roles/channels) is still applied
 * per message by isIgnored/isRuleIgnored. Callers must treat the returned object as read-only.
 */
const resolvedAutomodConfigs = new WeakMap<EffectiveGuildConfig, Promise<AutomodConfig>>();

function resolveAutomodConfig(guildId: string, guildConfig: EffectiveGuildConfig): Promise<AutomodConfig> {
  let pending = resolvedAutomodConfigs.get(guildConfig);
  if (!pending) {
    pending = (async () => {
      const parsed = parseAutomodConfig(getPluginSettings(guildConfig, "automod"));
      return mergeCensorDbRulesIntoConfig(guildId, parsed);
    })();
    // A failed parse must not be cached: drop it so the next message retries.
    pending.catch(() => resolvedAutomodConfigs.delete(guildConfig));
    resolvedAutomodConfigs.set(guildConfig, pending);
  }
  return pending;
}

async function loadAutomodConfig(
  guildId: string,
): Promise<{ guildConfig: EffectiveGuildConfig; config: AutomodConfig } | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  // Automod defaults to off; require an explicit enabled: true.
  if (guildConfig.plugins.automod?.enabled !== true) return null;
  const config = await resolveAutomodConfig(guildId, guildConfig);
  return { guildConfig, config };
}

export type MessageCheckOptions = {
  /** Only run the image rules (nothing else about the message changed). */
  imagesOnly?: boolean;
  /** Only look at link previews: the uploads were checked when the message was sent. */
  onlyLinkPreviews?: boolean;
};

export async function handleAutomodMessage(message: Message, options: MessageCheckOptions = {}): Promise<void> {
  if (!message.guild || message.author.bot) return;

  const loaded = await loadAutomodConfig(message.guild.id);
  if (!loaded) return;
  const { guildConfig, config } = loaded;

  if (isIgnored(message.member, config, message.channel)) return;

  const ctx = buildMessageContext(message, config);
  ctx.onlyLinkPreviews = options.onlyLinkPreviews;
  const hit = await runMessageDetectors(ctx, options.imagesOnly ? IMAGE_RULE_IDS : undefined);
  if (!hit) return;

  const rule = config.rules[hit.ruleId];
  if (!rule) return;
  if (isImageRule(hit.ruleId) && !firstImageHit(message.id, hit.ruleId)) return;

  await recordAutomodHit({
    guildId: message.guild.id,
    userId: message.author.id,
    ruleId: hit.ruleId,
    channelId: message.channel.id,
    messageId: message.id,
  });
  const hitCount = await countAutomodHits({
    guildId: message.guild.id,
    userId: message.author.id,
    ruleId: hit.ruleId,
    windowMs: rule.strike_window_ms,
  });

  const outcome = await applyAutomodHit({
    client: message.client,
    guildConfig,
    config,
    hit,
    hitCount,
    rule,
    message,
    member: message.member,
    user: message.author,
    guildId: message.guild.id,
  });
  if (outcome && isImageRule(hit.ruleId)) {
    await sendImageAlert({ guild: message.guild, user: message.author, message, config, rule, hit, outcome }).catch((error) => log.error("Image alert failed:", error));
  }

  await reportIncidentSignal(message.client, message.guild.id, {
    source: "automod",
    signalType: `automod:${hit.ruleId}`,
    weight: weightForAutomodRule(hit.ruleId),
    entityType: "user",
    entityId: message.author.id,
    entityLabel: `<@${message.author.id}>`,
    reason: hit.reason,
    detail: hit.detail,
    triggerChannelId: message.channel.id,
  });
}

/** Feeds a hit into Incident Response's correlation/scoring, via a guarded dynamic import so
 * Automod itself never breaks if that plugin is disabled/removed — same pattern as the
 * existing Raid Defense Mesh broadcast below. */
async function reportIncidentSignal(
  client: import("discord.js").Client,
  guildId: string,
  input: {
    source: "automod" | "raid";
    signalType: string;
    weight: number;
    entityType: "user" | "guild";
    entityId: string;
    entityLabel: string;
    reason: string;
    detail?: string;
    triggerChannelId?: string;
  },
): Promise<void> {
  try {
    const { reportSignal } = await import("../../incident_response/functions/signalBus.js");
    await reportSignal(client, { guildId, ...input });
  } catch (err) {
    log.error("Incident Response signal report failed:", err);
  }
}

export async function handleAutomodMessageUpdate(
  oldMessage: Message,
  newMessage: Message,
): Promise<void> {
  if (!newMessage.guild || newMessage.author?.bot) return;
  // Discord also fires updates for link-preview embeds, pins and flags. When the old text is
  // known and the new text is unchanged there is nothing new to read (a partial old message with
  // no cached content still falls through and is checked as before), but a link's picture may have
  // just arrived for the image rules.
  if (
    !oldMessage.partial &&
    typeof oldMessage.content === "string" &&
    typeof newMessage.content === "string" &&
    oldMessage.content === newMessage.content
  ) {
    if (!newMessage.partial && (newMessage.embeds?.length ?? 0) > (oldMessage.embeds?.length ?? 0)) {
      await handleAutomodMessage(newMessage, { imagesOnly: true, onlyLinkPreviews: true });
    }
    return;
  }
  // Re-run content rules on edits (partial Message may need fetch)
  const message = newMessage.partial ? await newMessage.fetch().catch(() => null) : newMessage;
  if (!message || message.author.bot) return;
  // An edit can't add uploads, so only a message Dreamliner hadn't seen has all its pictures checked.
  await handleAutomodMessage(message, { onlyLinkPreviews: !oldMessage.partial });
}

export async function handleAutomodMemberAdd(member: GuildMember): Promise<void> {
  if (!member.guild || member.user.bot) return;

  const loaded = await loadAutomodConfig(member.guild.id);
  if (!loaded) return;
  const { guildConfig, config } = loaded;

  if (isIgnored(member, config)) return;

  const hit = await runJoinDetectors({ kind: "join", member, config });
  if (!hit) return;

  const rule = config.rules.raid;
  if (!rule) return;
  if (isRuleIgnored(member, rule)) return;

  await recordAutomodHit({
    guildId: member.guild.id,
    userId: member.id,
    ruleId: "raid",
  });
  const hitCount = await countAutomodHits({
    guildId: member.guild.id,
    userId: member.id,
    ruleId: "raid",
    windowMs: rule.strike_window_ms,
  });

  const joinCount = Number(hit.detail?.match(/^(\d+)/)?.[1] ?? hitCount);
  const windowMs = Number(rule.settings.join_window_ms ?? 30_000);

  // Always emit classic raid log card for visibility
  await sendModerationLog(
    member.client,
    guildConfig,
    buildRaidDetectedLog({
      user: {
        id: member.id,
        name: member.user.username,
        avatarUrl: member.user.displayAvatarURL({ size: 128 }),
      },
      joinCount,
      windowMs,
    }),
    {
      guildId: member.guild.id,
      eventType: "raid",
      actorId: member.id,
      targetId: member.id,
      caseLogOverride: config.log_channel_id,
    },
  );

  try {
    const { broadcastRaidAlert } = await import("../../raid_mesh/functions/mesh.js");
    await broadcastRaidAlert(member.client, member.guild.id, {
      joinCount,
      windowMs,
      joiners: getRecentRaidJoiners(member.guild.id, windowMs),
    });
  } catch (err) {
    log.error("Raid Defense Mesh broadcast failed:", err);
  }

  await reportIncidentSignal(member.client, member.guild.id, {
    source: "raid",
    signalType: "raid",
    weight: RAID_SIGNAL_WEIGHT,
    entityType: "guild",
    entityId: member.guild.id,
    entityLabel: member.guild.name,
    reason: `Raid burst: ${joinCount}+ joins / ${Math.round(windowMs / 1000)}s`,
  });

  await applyAutomodHit({
    client: member.client,
    guildConfig,
    config,
    hit,
    hitCount,
    rule,
    member,
    user: member.user,
    guildId: member.guild.id,
  });
}

/** What happens to someone whose profile picture was caught. There's no message to delete, so this has its own setting. */
function avatarAction({ avatar_action, avatar_timeout_minutes }: AutomodConfig["image_scanning"]): AutomodLadderAction {
  if (avatar_action === "mute") return { type: "mute", duration_ms: avatar_timeout_minutes * 60_000 };
  return { type: avatar_action === "alert" ? "none" : avatar_action };
}

/** Image scanning's profile picture check, for people joining. */
export async function handleAutomodAvatar(member: GuildMember): Promise<void> {
  if (!member.guild || member.user.bot) return;
  const loaded = await loadAutomodConfig(member.guild.id);
  if (!loaded || isIgnored(member, loaded.config)) return;
  const { guildConfig, config } = loaded;
  const found = await detectAvatar(member, config);
  const rule = found && config.rules[found.ruleId];
  if (!found || !rule) return;
  const hit = { ...found, reason: `Profile picture: ${found.reason}` };

  const guildId = member.guild.id;
  await recordAutomodHit({ guildId, userId: member.id, ruleId: hit.ruleId });
  const outcome = await applyAutomodHit({
    client: member.client,
    guildConfig,
    config,
    hit,
    hitCount: 1,
    // The check decides what counts; the profile picture setting decides what happens, whatever their points.
    rule: { ...rule, delete_message: false, ladder: [{ after: 0, actions: [avatarAction(config.image_scanning)] }] },
    member,
    user: member.user,
    guildId,
  });
  if (outcome) {
    await sendImageAlert({ guild: member.guild, user: member.user, config, rule, hit, outcome }).catch((error) => log.error("Image alert failed:", error));
  }
  await reportIncidentSignal(member.client, guildId, {
    source: "automod",
    signalType: `automod:${hit.ruleId}`,
    weight: weightForAutomodRule(hit.ruleId),
    entityType: "user",
    entityId: member.id,
    entityLabel: `<@${member.id}>`,
    reason: hit.reason,
    detail: hit.detail,
  });
}

export async function testAutomodRules(sample: string, config: AutomodConfig): Promise<string[]> {
  const fakeMessage = {
    content: sample,
    author: { bot: false, id: "0" },
    member: null,
    guild: { id: "0" },
    channel: { id: "0" },
    mentions: { users: new Map(), everyone: /@everyone/i.test(sample) },
    stickers: { size: 0 },
    attachments: { size: 0, some: () => false },
    embeds: [],
  } as unknown as Message;

  const ctx = buildMessageContext(fakeMessage, config);
  // Bypass rate-limit style detectors that need real traffic; still run content detectors.
  const lines: string[] = [];
  const { DETECTORS, MESSAGE_RULE_ORDER } = await import("./detectors/index.js");
  for (const ruleId of MESSAGE_RULE_ORDER) {
    const rule = config.rules[ruleId];
    if (!rule?.enabled) continue;
    // Skip pure rate detectors in dry-run unless content-based
    if (
      ["spam", "duplicate", "copypasta", "sticker_gif_spam", "attachment_spam"].includes(ruleId) ||
      isImageRule(ruleId)
    ) {
      continue;
    }
    const hit = await DETECTORS[ruleId](ctx, rule);
    if (hit) lines.push(`• **${hit.ruleId}** — ${hit.reason}${hit.detail ? ` (${hit.detail})` : ""}`);
  }
  if (!lines.length) lines.push("No enabled content rules matched this sample.");
  return lines;
}
