import { eq } from "drizzle-orm";
import type { Client, Guild } from "discord.js";
import { computeActiveOneGuildsSince, forgetActiveOneGuilds } from "../bridge/dreamlinerOne.js";
import { checkDiscordOneLive } from "../bridge/oneEntitlements.js";
import { CHARACTERS_FREE_LIMIT } from "../config/schemas/characters.js";
import { configManager } from "../config/manager.js";
import { getDb } from "../db/client.js";
import { botGuildProfiles, guildOneEntitlements, guildOneSubscriptions, guildPremiumState, stripeOneSeats } from "../db/schema.js";
import { FREE_FEEDS_LIMIT, listFeeds, updateFeed } from "../plugins/bluesky/functions/store.js";
import { refreshStreamSubscription } from "../plugins/bluesky/functions/stream.js";
import { listCharacters, updateCharacter } from "../plugins/characters/functions/store.js";
import { LIMITS } from "../plugins/dream_commands/engine/types.js";
import { FREE_WATCHERS_LIMIT, listSubscriptions } from "../plugins/social/feeds/store.js";
import { setFeedEnabled } from "../plugins/social/feeds/service.js";
import { getLogger } from "./logger.js";
import { forgetPremium } from "./premiumStatus.js";
import { registerIntervalTask } from "./scheduler.js";

const log = getLogger("premium");

/**
 * What happens when a server's Premium starts and ends.
 *
 * Most limits are checked as they're used, so they end by themselves. These don't, because they were
 * already applied somewhere: Custom Branding (live on Discord), feeds, Bluesky accounts and
 * characters past the free limit, custom commands registered with Discord, and the Auto Translate
 * switch. A sweep compares who has Premium now with who had it last time. When it ends they're
 * switched off and noted in `saved`; when it returns, exactly those are switched back on. Nothing
 * a server made is deleted.
 *
 * Each step can be repeated safely. One that fails (Discord down, a rate limit) stays in `pending`
 * and is tried again, waiting longer each time.
 */

export type PremiumSaved = {
  branding?: boolean;
  autoTranslate?: boolean;
  feeds?: number[];
  bluesky?: number[];
  characters?: number[];
};

export const PREMIUM_STEPS = ["branding", "translation", "feeds", "bluesky", "characters", "commands"] as const;
export type PremiumStep = (typeof PREMIUM_STEPS)[number];

const ACTOR = "system:premium";
const SWEEP_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

/** The enabled rows a free server can't keep: everything after its first `limit`, oldest kept. */
export function overLimit<T extends { id: number; enabled: boolean }>(rows: T[], limit: number): T[] {
  return rows
    .filter((row) => row.enabled)
    .sort((a, b) => a.id - b.id)
    .slice(limit);
}

export function retryDelayMs(attempts: number): number {
  return Math.min(MAX_RETRY_MS, 60_000 * 2 ** Math.max(0, attempts - 1));
}

type StateRow = typeof guildPremiumState.$inferSelect;
type Save = (patch: PremiumSaved) => void;
type Step = {
  /** Premium ended. Whatever goes off is passed to `save` before it does, so a crash can't lose it. */
  end(guild: Guild, saved: PremiumSaved, save: Save): Promise<void>;
  /** Premium is back. */
  start(guild: Guild, saved: PremiumSaved, save: Save): Promise<void>;
};

const merge = (a: number[] | undefined, b: number[]) => [...new Set([...(a ?? []), ...b])];

async function requireSaved(result: Promise<{ success: true } | { success: false; errors: string[] }>): Promise<void> {
  const outcome = await result;
  if (!outcome.success) throw new Error(outcome.errors.join(" ") || "The config couldn't be saved.");
}

const STEPS: Record<PremiumStep, Step> = {
  branding: {
    async end(guild, _saved, save) {
      const config = await configManager.getEffectiveConfig(guild.id);
      const on = config.plugins.bot_customisation?.enabled === true;
      const profile = getDb().select({ guildId: botGuildProfiles.guildId }).from(botGuildProfiles).where(eq(botGuildProfiles.guildId, guild.id)).get();
      if (on) save({ branding: true });
      if (profile) {
        const { removeLiveBranding } = await import("../bridge/webBotProfile.js");
        await removeLiveBranding(guild.client, guild, "Premium ended");
      }
      if (on) await requireSaved(configManager.setPluginEnabled(guild.id, "bot_customisation", false, ACTOR));
    },
    async start(guild, saved, save) {
      if (!saved.branding) return;
      const { applyStoredBrandToDiscord } = await import("../bridge/webBotProfile.js");
      await applyStoredBrandToDiscord(guild.client, guild, "Premium is back");
      await requireSaved(configManager.setPluginEnabled(guild.id, "bot_customisation", true, ACTOR));
      save({ branding: undefined });
    },
  },
  translation: {
    async end(guild, _saved, save) {
      const config = await configManager.getEffectiveConfig(guild.id);
      if (config.plugins.translation?.config?.auto_translate !== true) return;
      save({ autoTranslate: true });
      await requireSaved(configManager.patchPluginConfig(guild.id, "translation", { auto_translate: false }, ACTOR));
    },
    async start(guild, saved, save) {
      if (!saved.autoTranslate) return;
      await requireSaved(configManager.patchPluginConfig(guild.id, "translation", { auto_translate: true }, ACTOR));
      save({ autoTranslate: undefined });
    },
  },
  feeds: {
    async end(guild, saved, save) {
      const extra = overLimit(await listSubscriptions(guild.id), FREE_WATCHERS_LIMIT);
      if (!extra.length) return;
      save({ feeds: merge(saved.feeds, extra.map((row) => row.id)) });
      for (const row of extra) await setFeedEnabled(guild.id, row.id, false);
    },
    async start(guild, saved, save) {
      if (!saved.feeds?.length) return;
      const ids = new Set(saved.feeds);
      // setFeedEnabled moves each feed past what it missed, so nothing old is posted.
      for (const row of await listSubscriptions(guild.id)) if (ids.has(row.id) && !row.enabled) await setFeedEnabled(guild.id, row.id, true);
      save({ feeds: undefined });
    },
  },
  bluesky: {
    async end(guild, saved, save) {
      const extra = overLimit(await listFeeds(guild.id), FREE_FEEDS_LIMIT);
      if (!extra.length) return;
      save({ bluesky: merge(saved.bluesky, extra.map((row) => row.id)) });
      for (const row of extra) await updateFeed(guild.id, row.id, { enabled: false });
      refreshStreamSubscription();
    },
    async start(guild, saved, save) {
      if (!saved.bluesky?.length) return;
      const ids = new Set(saved.bluesky);
      for (const row of await listFeeds(guild.id)) if (ids.has(row.id) && !row.enabled) await updateFeed(guild.id, row.id, { enabled: true });
      refreshStreamSubscription();
      save({ bluesky: undefined });
    },
  },
  characters: {
    async end(guild, saved, save) {
      const extra = overLimit(listCharacters(guild.id), CHARACTERS_FREE_LIMIT);
      if (!extra.length) return;
      save({ characters: merge(saved.characters, extra.map((row) => row.id)) });
      for (const row of extra) updateCharacter(guild.id, row.id, { enabled: false });
    },
    async start(guild, saved, save) {
      if (!saved.characters?.length) return;
      const ids = new Set(saved.characters);
      for (const row of listCharacters(guild.id)) {
        if (ids.has(row.id) && !row.enabled && row.reviewStatus === "approved") updateCharacter(guild.id, row.id, { enabled: true });
      }
      save({ characters: undefined });
    },
  },
  // Which commands Discord has depends on the plan, but only changes when they're registered again.
  commands: { end: registerCommands, start: registerCommands },
};

async function registerCommands(guild: Guild): Promise<void> {
  const { listEnabledDreamCommands } = await import("../plugins/dream_commands/functions/store.js");
  if ((await listEnabledDreamCommands(guild.id)).length <= LIMITS.freeCommands) return;
  const { syncGuildDreamSlashCommands } = await import("../plugins/dream_commands/functions/guildSlash.js");
  await syncGuildDreamSlashCommands(guild.client, guild.id);
}

// ── State ──────────────────────────────────────────────────────────────────────────────────────

function parse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function getPremiumState(guildId: string): StateRow | undefined {
  return getDb().select().from(guildPremiumState).where(eq(guildPremiumState.guildId, guildId)).get();
}

function patchState(guildId: string, patch: Partial<typeof guildPremiumState.$inferInsert>): void {
  getDb().update(guildPremiumState).set({ ...patch, updatedAt: new Date() }).where(eq(guildPremiumState.guildId, guildId)).run();
}

/** Notes that a server's Premium started or ended, with every step still to do. */
function recordChange(guildId: string, active: boolean, pending: readonly PremiumStep[]): void {
  const now = new Date();
  const values = { active, pending: JSON.stringify(pending), attempts: 0, nextAttemptAt: null, changedAt: now, updatedAt: now };
  getDb()
    .insert(guildPremiumState)
    .values({ guildId, ...values })
    .onConflictDoUpdate({ target: guildPremiumState.guildId, set: values })
    .run();
}

/** Runs what's left to do for one server. Steps that fail stay for a later try. */
export async function runPendingSteps(guild: Guild, steps: Record<PremiumStep, Step> = STEPS): Promise<void> {
  const row = getPremiumState(guild.id);
  if (!row) return;
  const pending = parse<PremiumStep[]>(row.pending, []);
  if (!pending.length) return;
  let saved = parse<PremiumSaved>(row.saved, {});
  const save: Save = (patch) => {
    saved = { ...saved, ...patch };
    patchState(guild.id, { saved: JSON.stringify(saved) });
  };
  const failed: PremiumStep[] = [];
  for (const step of pending) {
    try {
      await steps[step][row.active ? "start" : "end"](guild, saved, save);
    } catch (error) {
      failed.push(step);
      log.warn(`Premium ${row.active ? "start" : "end"} step "${step}" failed for ${guild.id}; it will be tried again:`, error);
    }
  }
  const attempts = failed.length ? row.attempts + 1 : 0;
  patchState(guild.id, {
    pending: JSON.stringify(failed),
    attempts,
    nextAttemptAt: failed.length ? new Date(Date.now() + retryDelayMs(attempts)) : null,
  });
}

/** Servers that have, or once had, anything to do with Premium. Everyone else is never touched. */
function knownGuildIds(): Set<string> {
  const db = getDb();
  const ids = new Set<string>();
  for (const row of db.select({ id: guildOneSubscriptions.guildId }).from(guildOneSubscriptions).all()) ids.add(row.id);
  for (const row of db.select({ id: guildOneEntitlements.guildId }).from(guildOneEntitlements).all()) ids.add(row.id);
  for (const row of db.select({ id: botGuildProfiles.guildId }).from(botGuildProfiles).all()) ids.add(row.id);
  for (const row of db.select({ id: stripeOneSeats.guildId, last: stripeOneSeats.lastGuildId }).from(stripeOneSeats).all()) {
    if (row.id) ids.add(row.id);
    if (row.last) ids.add(row.last);
  }
  return ids;
}

export type SweepDeps = {
  activeGuildIds: () => Promise<Set<string>>;
  /** Discord's own answer: null when it couldn't be asked. */
  checkLive: (guildId: string) => Promise<boolean | null>;
  steps?: Record<PremiumStep, Step>;
};

const DEFAULT_DEPS: SweepDeps = {
  activeGuildIds: async () => new Set((await computeActiveOneGuildsSince()).keys()),
  checkLive: checkDiscordOneLive,
};

let running = false;

/** Acts on every server whose Premium started or ended since the last look. */
export async function sweepPremium(client: Client, deps: SweepDeps = DEFAULT_DEPS): Promise<void> {
  if (running) return;
  running = true;
  try {
    const active = await deps.activeGuildIds();
    const states = new Map(getDb().select().from(guildPremiumState).all().map((row) => [row.guildId, row]));
    for (const guildId of new Set([...active, ...states.keys(), ...knownGuildIds()])) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild?.available) continue;
      const state = states.get(guildId);
      const now = active.has(guildId);
      try {
        if (!state && now) {
          recordChange(guildId, true, []);
          continue;
        }
        if (!state || state.active !== now) {
          // Only take things away once Discord itself agrees there's no subscription.
          if (!now && (await deps.checkLive(guildId)) !== false) continue;
          recordChange(guildId, now, PREMIUM_STEPS);
          forgetPremium(guildId);
          forgetActiveOneGuilds();
          log.info(`Premium ${now ? "started" : "ended"} for ${guildId}.`);
        } else if (state.pending === "[]" || (state.nextAttemptAt && state.nextAttemptAt.getTime() > Date.now())) {
          continue;
        }
        await runPendingSteps(guild, deps.steps);
      } catch (error) {
        log.error(`Couldn't update Premium for ${guildId}:`, error);
      }
    }
  } finally {
    running = false;
  }
}

/** Starts the sweep. Called once Discord's subscriptions have been read (bot.ts). */
export function startPremiumSweep(client: Client): void {
  registerIntervalTask({ id: "premium-lapse", intervalMs: SWEEP_MS, run: (c) => sweepPremium(c) });
  void sweepPremium(client).catch((error) => log.error("First Premium sweep failed:", error));
}
