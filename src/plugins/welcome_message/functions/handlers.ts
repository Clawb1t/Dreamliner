import type { GuildMember, PartialGuildMember, TextChannel, User } from "discord.js";
import type {
  WelcomeDmConfig,
  WelcomeEventConfig,
  WelcomeMessageConfig,
} from "../../../config/schemas/welcome.js";
import { buildDynamicExtras, keysReferencedIn } from "../../../core/templateExtras.js";
import { hasMemberPassedPassport } from "../../passport/functions/gate.js";
import { isReturningMember } from "../../../core/returningMember.js";
import { armFirstMessageReact, clearFirstMessageReact } from "./firstMessageReact.js";
import { loadWelcomeConfig } from "./loadConfig.js";
import { handleMemberMilestoneJoin } from "./memberMilestones.js";
import {
  buildWelcomePayload,
  getWelcomeEventConfig,
  type WelcomeTarget,
} from "./messageBuilder.js";
import {
  deleteWelcomeJoinMessage,
  listRecentWelcomeJoinMessages,
  pruneOldWelcomeJoinMessages,
  trackWelcomeJoinMessage,
} from "./store.js";
import { EARLY_LEAVE_MS, WELCOME_JOIN_TRACKING_MS } from "./waveButton.js";

export { loadWelcomeConfig };

/** Collects every bit of user-configured template text for an event, so we know which dynamic
 * extra keys (see src/core/templateExtras.ts) are actually worth looking up before rendering. */
function collectTemplateText(event: WelcomeEventConfig | WelcomeDmConfig): string[] {
  const texts: string[] = [event.content ?? ""];
  texts.push(
    event.embed.title,
    event.embed.description,
    event.embed.author_name,
    event.embed.footer_text,
  );
  for (const field of event.embed.fields ?? []) {
    texts.push(field.name, field.value);
  }
  texts.push(event.card.greeting_text, event.card.subtitle_text);
  return texts;
}

/** Swaps in the welcome back message body for a returning member's join-channel welcome. The
 *  channel, enable switch and wave button stay the join message's own. */
export function applyWelcomeBack<T extends WelcomeEventConfig | WelcomeDmConfig>(
  event: T,
  target: WelcomeTarget,
  config: WelcomeMessageConfig,
  returning: boolean | undefined,
): T {
  if (target !== "join" || !returning || !config.welcome_back?.enabled) return event;
  const { content, embed, card } = config.welcome_back.message;
  return { ...event, content, embed, card };
}

async function deliverWelcome(
  target: WelcomeTarget,
  options: {
    guildId: string;
    guild: GuildMember["guild"];
    member?: GuildMember | null;
    user?: User | null;
    config: WelcomeMessageConfig;
    /** A rejoining member: the join channel gets the welcome back message when it's on. */
    returning?: boolean;
  },
): Promise<{ ok: boolean; detail: string; messageId?: string; channelId?: string }> {
  const base = getWelcomeEventConfig(options.config, target);
  const event = applyWelcomeBack(base, target, options.config, options.returning);
  if (!event.enabled) {
    return { ok: false, detail: `${target} messages are disabled.` };
  }

  const waveButton =
    target === "join" && options.config.wave_button?.enabled
      ? options.config.wave_button
      : null;

  const keys = keysReferencedIn(...collectTemplateText(event));
  const extra = await buildDynamicExtras(options.member, keys);

  const built = await buildWelcomePayload(
    event,
    {
      guildId: options.guildId,
      member: options.member ?? null,
      user: options.user ?? options.member?.user ?? null,
      guild: options.guild,
      extra,
      cardSlot: event === base ? target : "welcome_back",
    },
    { waveButton },
  );

  if (built.empty) {
    return { ok: false, detail: `${target} message has no content, embed, card, or wave button.` };
  }

  if (target === "dm") {
    const user = options.user ?? options.member?.user;
    if (!user) return { ok: false, detail: "No user available for DM." };
    const dm = await user.createDM().catch(() => null);
    if (!dm) return { ok: false, detail: "Could not open a DM with that member." };
    const sent = await dm.send(built.payload).catch(() => null);
    if (!sent) return { ok: false, detail: "Couldn't DM you — your DMs may be closed." };
    return { ok: true, detail: "DM sent." };
  }

  const channelId = built.channelId;
  if (!channelId) {
    return { ok: false, detail: `No ${target} channel configured.` };
  }

  const channel = await options.guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || !("send" in channel)) {
    return { ok: false, detail: `Configured ${target} channel is missing or not text-based.` };
  }

  const sent = await (channel as TextChannel).send(built.payload).catch(() => null);
  return {
    ok: Boolean(sent),
    detail: sent ? `Sent to <#${channelId}>.` : `Failed to send to <#${channelId}>.`,
    messageId: sent?.id,
    channelId,
  };
}

export async function sendWelcomeEvent(
  target: WelcomeTarget,
  member: GuildMember,
  config: WelcomeMessageConfig,
  options: { returning?: boolean } = {},
): Promise<{ ok: boolean; detail: string }> {
  const result = await deliverWelcome(target, {
    guildId: member.guild.id,
    guild: member.guild,
    member,
    user: member.user,
    config,
    returning: options.returning,
  });

  if (
    target === "join" &&
    result.ok &&
    result.messageId &&
    result.channelId &&
    (config.delete_join_on_early_leave || config.wave_button?.enabled)
  ) {
    await trackWelcomeJoinMessage({
      messageId: result.messageId,
      guildId: member.guild.id,
      channelId: result.channelId,
      memberId: member.id,
      waveEnabled: Boolean(config.wave_button?.enabled),
    });
  }

  return { ok: result.ok, detail: result.detail };
}

export async function handleWelcomeMemberAdd(member: GuildMember): Promise<void> {
  if (!member.guild) return;

  const config = await loadWelcomeConfig(member.guild.id);
  if (!config) return;

  // Captured first, before other join handlers touch the member (see core/returningMember.ts).
  const returning = config.welcome_back?.enabled && !member.user.bot ? isReturningMember(member) : false;

  // Before the bot check: a bot join moves the member count too, so it can land on a milestone.
  await handleMemberMilestoneJoin(member, config.member_milestones);
  if (member.user.bot) return;

  // When gated, hold the join/DM welcome until the member actually passes Passport —
  // sendWelcomeAfterPassportVerification sends them once that happens. Members who don't
  // need to verify (bypass role, already verified, or Passport isn't enabled) are
  // indistinguishable from "not gated" here, so they still get welcomed right away.
  const waitForPassport =
    config.require_passport_verification && !(await hasMemberPassedPassport(member));

  if (!waitForPassport) {
    if (config.join.enabled && config.join.channel_id) {
      await sendWelcomeEvent("join", member, config, { returning });
    }

    if (config.dm.enabled) {
      await sendWelcomeEvent("dm", member, config);
    }
  }

  if (config.first_message_react?.enabled && config.first_message_react.emoji?.trim()) {
    armFirstMessageReact(member.guild.id, member.id);
  }
}

/**
 * Called once a member successfully passes Passport verification. Only sends anything when
 * this guild's welcomer is actually gated on Passport — otherwise the join/DM welcome was
 * already sent at join time by handleWelcomeMemberAdd, and sending again here would duplicate it.
 */
export async function sendWelcomeAfterPassportVerification(member: GuildMember): Promise<void> {
  if (!member.guild || member.user.bot) return;

  const config = await loadWelcomeConfig(member.guild.id);
  if (!config || !config.require_passport_verification) return;

  // Remembered from the join (see core/returningMember.ts), so verifying later doesn't change it.
  const returning = config.welcome_back?.enabled ? isReturningMember(member) : false;
  if (config.join.enabled && config.join.channel_id) {
    await sendWelcomeEvent("join", member, config, { returning });
  }

  if (config.dm.enabled) {
    await sendWelcomeEvent("dm", member, config);
  }
}

async function deleteEarlyJoinWelcomes(
  guild: GuildMember["guild"],
  memberId: string,
): Promise<void> {
  const since = new Date(Date.now() - EARLY_LEAVE_MS);
  const rows = await listRecentWelcomeJoinMessages(guild.id, memberId, since);
  for (const row of rows) {
    const channel = await guild.channels.fetch(row.channelId).catch(() => null);
    if (channel?.isTextBased() && "messages" in channel) {
      await channel.messages.delete(row.messageId).catch(() => null);
    }
    await deleteWelcomeJoinMessage(row.messageId);
  }
}

export async function handleWelcomeMemberRemove(
  member: GuildMember | PartialGuildMember,
): Promise<void> {
  if (!member.guild) return;
  const user = member.user ?? null;
  if (user?.bot) return;

  const config = await loadWelcomeConfig(member.guild.id);
  if (!config) return;

  clearFirstMessageReact(member.guild.id, member.id);

  if (config.delete_join_on_early_leave) {
    await deleteEarlyJoinWelcomes(member.guild, member.id);
  }

  // Drop old tracking rows so the table stays small — kept well past the early-leave window so
  // Wave buttons on older welcomes keep working.
  await pruneOldWelcomeJoinMessages(new Date(Date.now() - WELCOME_JOIN_TRACKING_MS)).catch(() => null);

  if (!config.leave.enabled || !config.leave.channel_id) return;

  await deliverWelcome("leave", {
    guildId: member.guild.id,
    guild: member.guild,
    member: member.partial ? null : (member as GuildMember),
    user,
    config,
  });
}
