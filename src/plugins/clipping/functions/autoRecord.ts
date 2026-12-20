/**
 * Auto-record (opt-in per server, `auto_record`): starts recording when at least
 * `auto_record_min_members` non-bot members are in a watched voice channel
 * (`auto_record_channels`, empty means any). Stopping is the empty-channel watcher's job: the
 * bot leaves as soon as the channel has no members left.
 *
 * If someone stops a recording by hand, auto-record leaves that channel alone until it empties,
 * so it doesn't start again straight after being told to stop.
 */

import { PermissionFlagsBits, type VoiceBasedChannel, type VoiceState } from "discord.js";
import { configManager } from "../../../config/manager.js";
import { zClippingConfig } from "../../../config/schemas/clipping.js";
import { getLogger } from "../../../core/logger.js";
import { pluginEnabled } from "../../../core/pluginCommand.js";
import { getSession, startClipping } from "./session.js";

const log = getLogger("clipping");

/** guildId -> channel ids where auto-record was stopped by hand. */
const suppressed = new Map<string, Set<string>>();
const starting = new Set<string>();
/** After a failed join, wait before trying that guild again. */
const backoffUntil = new Map<string, number>();
const BACKOFF_MS = 5 * 60_000;

export function suppressAutoRecord(guildId: string, channelId: string): void {
  let set = suppressed.get(guildId);
  if (!set) {
    set = new Set();
    suppressed.set(guildId, set);
  }
  set.add(channelId);
}

type ClippingConfig = ReturnType<typeof zClippingConfig.parse>;

// One parse per guild config object (the config manager hands back the same cached object
// until the config changes); null when the stored section doesn't validate.
const parsedConfigs = new WeakMap<object, ClippingConfig | null>();

function cachedClippingConfig(guildConfig: Awaited<ReturnType<typeof configManager.getEffectiveConfig>>): ClippingConfig | null {
  if (parsedConfigs.has(guildConfig)) return parsedConfigs.get(guildConfig) ?? null;
  const parsed = zClippingConfig.safeParse(guildConfig.plugins.clipping?.config ?? {});
  const value = parsed.success ? parsed.data : null;
  parsedConfigs.set(guildConfig, value);
  return value;
}

function humanCount(channel: VoiceBasedChannel): number {
  return channel.members.filter((m) => !m.user.bot).size;
}

/** Whether auto-record should start in `channel` given the server's settings. Pure on its inputs. */
export function shouldAutoRecord(
  config: { auto_record: boolean; auto_record_min_members: number; auto_record_channels: string[] },
  channel: { id: string; humans: number; isAfk: boolean },
): boolean {
  if (!config.auto_record || channel.isAfk) return false;
  if (config.auto_record_channels.length > 0 && !config.auto_record_channels.includes(channel.id)) return false;
  return channel.humans >= config.auto_record_min_members;
}

export async function handleAutoRecordVoiceState(oldState: VoiceState, newState: VoiceState): Promise<void> {
  const guild = newState.guild;

  // A channel that emptied is fair game again. Only suppressed channels matter here, so the
  // member count (a walk over every voice state) runs only for one of those.
  const left = oldState.channel;
  const guildSuppressed = suppressed.get(guild.id);
  if (left && guildSuppressed?.has(left.id) && left.id !== newState.channelId && humanCount(left) === 0) {
    guildSuppressed.delete(left.id);
  }

  const channel = newState.channel;
  if (!channel || oldState.channelId === newState.channelId) return;
  if (newState.member?.user.bot) return;
  if (getSession(guild.id) || starting.has(guild.id)) return;
  if ((backoffUntil.get(guild.id) ?? 0) > Date.now()) return;
  if (suppressed.get(guild.id)?.has(channel.id)) return;

  const guildConfig = await configManager.getEffectiveConfig(guild.id);
  if (!pluginEnabled(guildConfig, "clipping")) return;
  const config = cachedClippingConfig(guildConfig);
  if (!config || !config.auto_record) return;
  if (!shouldAutoRecord(config, { id: channel.id, humans: humanCount(channel), isAfk: guild.afkChannelId === channel.id })) return;

  const me = guild.members.me;
  if (!me || !channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) return;

  starting.add(guild.id);
  try {
    const result = await startClipping(channel, me.id, config.clip_max_seconds, { auto: true });
    if (!result.ok) {
      if (result.reason === "join_failed") backoffUntil.set(guild.id, Date.now() + BACKOFF_MS);
      return;
    }
    log.info(`Auto-record started in guild ${guild.id}.`);
  } catch (err) {
    backoffUntil.set(guild.id, Date.now() + BACKOFF_MS);
    log.error(`Auto-record failed to start in guild ${guild.id}:`, err);
  } finally {
    starting.delete(guild.id);
  }
}
