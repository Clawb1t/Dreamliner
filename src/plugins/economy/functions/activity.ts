import type { GuildMember, Message } from "discord.js";
import type { EconomyConfig } from "../../../config/schemas/economy.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import { configManager } from "../../../config/manager.js";
import { getEconomyConfig, isEconomyEnabled } from "./config.js";
import {
  GLOBAL_MESSAGE_AMOUNT,
  GLOBAL_MESSAGE_COOLDOWN_SECONDS,
  SERVER_MESSAGE_AMOUNT,
  SERVER_MESSAGE_COOLDOWN_SECONDS,
} from "./format.js";
import {
  canClaimGlobalMessage,
  canClaimServerMessage,
  creditGlobal,
  creditServer,
  ensureGlobalAccount,
  ensureServerAccount,
  markGlobalMessageClaimed,
  markServerMessageClaimed,
  round2,
} from "./money.js";

// ── In-memory cooldown gate ───────────────────────────────────────────────────
// Every message used to SELECT (and for new users INSERT) both account rows just to learn that the
// cooldown hadn't passed yet. The last claim time per user (global) and per guild+user (server) is
// now remembered in memory once read, so a message inside the cooldown never touches the database.
// The database stays authoritative: whenever the remembered time says the cooldown has passed, the
// original canClaim*/credit*/mark* calls run exactly as before, so this can only skip claims the
// database would also have refused, never add one. Everything here is synchronous (better-sqlite3),
// so two messages can't interleave between the check and the mark.

const GLOBAL_COOLDOWN_MS = GLOBAL_MESSAGE_COOLDOWN_SECONDS * 1_000;
const SERVER_COOLDOWN_MS = SERVER_MESSAGE_COOLDOWN_SECONDS * 1_000;

/** Last claim time (ms since epoch, 0 = never) as last read from or written to the database. */
const globalLastClaim = new Map<string, number>();
const serverLastClaim = new Map<string, number>();

// Entries whose cooldown has passed carry no information the database doesn't, so drop them
// periodically to keep the maps bounded to recently active members.
const PRUNE_INTERVAL_MS = 5 * 60_000;
let lastPruneAt = Date.now();

function pruneClaimCaches(now: number): void {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  for (const [key, at] of globalLastClaim) if (now - at >= GLOBAL_COOLDOWN_MS) globalLastClaim.delete(key);
  for (const [key, at] of serverLastClaim) if (now - at >= SERVER_COOLDOWN_MS) serverLastClaim.delete(key);
}

function stillCoolingDown(cache: Map<string, number>, key: string, cooldownMs: number, now: number): boolean {
  const at = cache.get(key);
  return at !== undefined && now - at < cooldownMs;
}

function grantGlobal(userId: string, now: number): void {
  if (stillCoolingDown(globalLastClaim, userId, GLOBAL_COOLDOWN_MS, now)) return;
  if (canClaimGlobalMessage(userId, GLOBAL_MESSAGE_COOLDOWN_SECONDS)) {
    creditGlobal(userId, round2(GLOBAL_MESSAGE_AMOUNT));
    markGlobalMessageClaimed(userId);
    globalLastClaim.set(userId, Date.now());
  } else {
    globalLastClaim.set(userId, ensureGlobalAccount(userId).lastMessageAt?.getTime() ?? 0);
  }
}

function grantServer(guildId: string, userId: string, now: number): void {
  const key = `${guildId}:${userId}`;
  if (stillCoolingDown(serverLastClaim, key, SERVER_COOLDOWN_MS, now)) return;
  if (canClaimServerMessage(guildId, userId, SERVER_MESSAGE_COOLDOWN_SECONDS)) {
    creditServer(guildId, userId, round2(SERVER_MESSAGE_AMOUNT));
    markServerMessageClaimed(guildId, userId);
    serverLastClaim.set(key, Date.now());
  } else {
    serverLastClaim.set(key, ensureServerAccount(guildId, userId).lastMessageAt?.getTime() ?? 0);
  }
}

/** Parsed economy config per GuildConfig object (replaced on every save, so never stale). */
const parsedConfigs = new WeakMap<GuildConfig, EconomyConfig>();

/** loadEconomyConfig for the per-message path: same result, parsed once per config version. */
export async function loadMessageRewardConfig(guildId: string): Promise<EconomyConfig | null> {
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  if (!isEconomyEnabled(guildConfig)) return null;
  let config = parsedConfigs.get(guildConfig);
  if (!config) {
    config = getEconomyConfig(guildConfig);
    parsedConfigs.set(guildConfig, config);
  }
  return config;
}

/**
 * Grant message-based earnings for both the global and server economies.
 * Each ledger has its own independent cooldown, so a message can pay out
 * global coins, server currency, both, or neither. Both rates are fixed
 * bot-wide constants — a server can only turn its own reward on/off
 * (`message_rewards_enabled`), not tune the amount or cooldown.
 *
 * Any future message-count-based economy feature should read counts via
 * utility/functions/messageCounts.js's getGuildMessageCount/getGlobalMessageCount
 * rather than introducing new counting state here.
 */
export function grantMessageRewards(member: GuildMember, message: Message, config: EconomyConfig): void {
  if (!message.guild || message.author.bot) return;
  const guildId = message.guild.id;
  const userId = member.id;
  const now = Date.now();
  pruneClaimCaches(now);

  grantGlobal(userId, now);

  if (config.server.message_rewards_enabled) grantServer(guildId, userId, now);
}
