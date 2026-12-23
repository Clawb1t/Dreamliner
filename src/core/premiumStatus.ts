import { isDreamlinerOneActive } from "../bridge/dreamlinerOne.js";
import { capMap } from "./mapPrune.js";

/**
 * Whether a server has Premium, remembered for a few minutes: the full check can mean a live Discord
 * request for servers without it, which is too much per message or command. The end (or start) of
 * Premium clears the server's entry straight away (core/premiumLapse.ts), so nothing waits for it.
 */
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; active: Promise<boolean> }>();

export function hasPremium(guildId: string): Promise<boolean> {
  const hit = cache.get(guildId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.active;
  // The promise itself is cached, so a burst of messages shares one lookup.
  const active = isDreamlinerOneActive(guildId).catch(() => {
    if (cache.get(guildId)?.active === active) cache.delete(guildId);
    return false;
  });
  cache.delete(guildId);
  cache.set(guildId, { at: Date.now(), active });
  capMap(cache, 5000);
  return active;
}

export function forgetPremium(guildId: string): void {
  cache.delete(guildId);
}
