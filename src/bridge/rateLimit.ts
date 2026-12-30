/**
 * Rate limits for the dashboard bridge. The website runs on many short-lived serverless
 * instances, so its own limits are per instance; this process sees every request, so the
 * limits here are the authoritative ones.
 *
 * Sliding-window counters (the current window plus a weighted share of the last one), in memory.
 * Limits are set well above anything a person clicking around the dashboard does, so they only
 * ever catch scripts.
 */

/** Counts exactly, by remembering when each hit was. For small limits that must never be passed, even by one. */
export class ExactLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  take(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterMs: number } {
    const recent = (this.hits.get(key) ?? []).filter((at) => at > now - this.windowMs);
    if (recent.length >= this.limit) return { ok: false, retryAfterMs: Math.max(1000, recent[0]! + this.windowMs - now) };
    if (this.hits.size > 10_000) for (const [other, list] of this.hits) if (list.at(-1)! <= now - this.windowMs) this.hits.delete(other);
    recent.push(now);
    this.hits.set(key, recent);
    return { ok: true };
  }
}

type Window = { start: number; count: number; previous: number };

export class SlidingWindowLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one hit. `ok: false` means over the limit, with how long until a slot frees up. */
  take(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterMs: number } {
    const current = this.roll(key, now);
    const elapsed = (now - current.start) / this.windowMs;
    const estimate = current.previous * (1 - elapsed) + current.count;
    if (estimate >= this.limit) {
      return { ok: false, retryAfterMs: Math.max(1000, Math.ceil(this.windowMs * (1 - elapsed))) };
    }
    current.count += 1;
    return { ok: true };
  }

  /** Like take() without counting: whether a hit would be allowed right now. */
  check(key: string, now = Date.now()): boolean {
    const current = this.roll(key, now);
    const elapsed = (now - current.start) / this.windowMs;
    return current.previous * (1 - elapsed) + current.count < this.limit;
  }

  /** Forget a key (e.g. after a correct password, so typos before it don't count). */
  reset(key: string): void {
    this.windows.delete(key);
  }

  private roll(key: string, now: number): Window {
    let current = this.windows.get(key);
    if (!current) {
      if (this.windows.size > 50_000) this.prune(now);
      current = { start: now, count: 0, previous: 0 };
      this.windows.set(key, current);
      return current;
    }
    const passed = Math.floor((now - current.start) / this.windowMs);
    if (passed >= 1) {
      current.previous = passed === 1 ? current.count : 0;
      current.count = 0;
      current.start += passed * this.windowMs;
    }
    return current;
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs * 2) this.windows.delete(key);
    }
  }
}

const MINUTE = 60_000;

/** Per signed-in user (the `userId` the website forwards from its session). */
const USER_BUCKETS = {
  read: new SlidingWindowLimiter(1200, MINUTE),
  write: new SlidingWindowLimiter(240, MINUTE),
  upload: new SlidingWindowLimiter(30, MINUTE),
  ai: new SlidingWindowLimiter(40, MINUTE),
  send: new SlidingWindowLimiter(15, MINUTE),
  /** Searches that scan the bot's member caches (Ghost Mode allow list picker). */
  search: new SlidingWindowLimiter(90, MINUTE),
  /** Dreamliner Wrapped: a year of per-user aggregates whenever the cache is cold. */
  wrapped: new SlidingWindowLimiter(30, MINUTE),
  /** Stripe Checkout and Customer Portal sessions (Premium on the web). */
  billing: new SlidingWindowLimiter(20, 10 * MINUTE),
  /** Clips v2 writes: edits and re-renders, reactions, favourites, collections, opt-out. */
  clips: new SlidingWindowLimiter(120, MINUTE),
};

/** Per server, for writes that don't say who's asking (or carry it in the body): 4x the above. */
const GUILD_BUCKETS = {
  read: new SlidingWindowLimiter(4800, MINUTE),
  write: new SlidingWindowLimiter(960, MINUTE),
  upload: new SlidingWindowLimiter(120, MINUTE),
  ai: new SlidingWindowLimiter(160, MINUTE),
  send: new SlidingWindowLimiter(30, MINUTE),
  search: new SlidingWindowLimiter(360, MINUTE),
  wrapped: new SlidingWindowLimiter(120, MINUTE),
  billing: new SlidingWindowLimiter(80, 10 * MINUTE),
  clips: new SlidingWindowLimiter(480, MINUTE),
};

/** Clip writes that carry the user in the body (/bridge/clips/:id/...): capped per clip instead. */
const CLIP_WRITES = new SlidingWindowLimiter(300, MINUTE);

type Bucket = keyof typeof USER_BUCKETS;

/** Message Kits writes that post to Discord (or fetch from it) per call: sends (up to 10
 *  channels), syncs (up to 100 edits), test DMs, "run now", link imports and adopts. */
const MESSAGE_KITS_HEAVY = /\/message-kits\/(?:kits\/\d+\/(?:send|sync|test)|schedules\/\d+\/run|import|posts\/adopt)$/;

/** Server Autopilot and Backups jobs: generating templates (AI), builds, backups and restores (many Discord calls). */
const SERVER_AUTOPILOT_AI = /\/server-autopilot\/generate$/;
const SERVER_AUTOPILOT_HEAVY = /\/(?:server-autopilot\/build|backups(?:\/\d+\/restore)?)$/;

export function bucketFor(method: string, pathname: string): Bucket {
  // Clips v2: a view is counted on every page load (deduped per viewer), so it's limited like a read.
  if (method === "POST" && /^\/bridge\/clips\/[a-zA-Z0-9-]+\/view$/.test(pathname)) return "read";
  if (method !== "GET" && method !== "HEAD" && /^\/bridge\/(?:clips\/[a-zA-Z0-9-]+\/|users\/\d+\/clips\/)/.test(pathname)) return "clips";
  if (/^\/bridge\/users\/\d+\/ghost-mode\/people$/.test(pathname)) return "search";
  // Importing a playlist has the music server read the whole list from YouTube.
  if (/^\/bridge\/users\/\d+\/playlist-import$/.test(pathname)) return "send";
  if (/^\/bridge\/users\/\d+\/wrapped$/.test(pathname)) return "wrapped";
  if (method === "POST" && /^\/bridge\/users\/\d+\/billing\/one\/session$/.test(pathname)) return "billing";
  if (method !== "GET" && SERVER_AUTOPILOT_AI.test(pathname)) return "ai";
  if (method !== "GET" && SERVER_AUTOPILOT_HEAVY.test(pathname)) return "send";
  // Evidence pages: asking a question spends an AI call, everything else is a small write (the
  // screenshot uploads live under /moderation/cases and are matched as uploads below).
  if (method !== "GET" && /\/guilds\/\d+\/evidence\/investigations$/.test(pathname)) return "ai";
  if (method !== "GET" && /\/guilds\/\d+\/evidence\//.test(pathname)) return "write";
  if (/\/ai(?:\/|$)/.test(pathname) || /\/characters\/\d+\/test$/.test(pathname)) return "ai";
  if (method !== "GET" && MESSAGE_KITS_HEAVY.test(pathname)) return "send";
  // Bulk suggestion actions edit, post and DM for up to 50 suggestions per call.
  if (method !== "GET" && /\/suggestions\/bulk$/.test(pathname)) return "send";
  // Ticket replies post in Discord; bulk ticket actions close, claim or delete up to 25 per call.
  if (method !== "GET" && /\/tickets\/(?:\d+\/reply|bulk)$/.test(pathname)) return "send";
  // Quizzes: Autopilot question drafts spend an AI call; posting a panel or starting a live game posts in Discord.
  if (method !== "GET" && /\/quizzes\/generate$/.test(pathname)) return "ai";
  if (method !== "GET" && /\/quizzes\/\d+\/(?:post|live)$/.test(pathname)) return "send";
  // Forms: bulk accept/deny gives roles and DMs up to 50 members; the CSV export reads up to 20,000 responses.
  if (method !== "GET" && /\/applications\/bulk$/.test(pathname)) return "send";
  if (/\/applications\/forms\/[0-9a-fA-F-]{36}\/export$/.test(pathname)) return "search";
  // Custom commands: importing or duplicating creates a command and re-registers the server's commands in Discord.
  if (method !== "GET" && /\/commands\/(?:import|c\/[a-z0-9_-]{1,32}\/duplicate)$/.test(pathname)) return "send";
  // Ending or rerolling a giveaway posts the winners and DMs each of them.
  if (method !== "GET" && /\/giveaways\/\d+\/(?:end|reroll)$/.test(pathname)) return "send";
  // First-run setup: "Create one for me" makes a channel or role in Discord.
  if (method === "POST" && /\/onboarding\/create$/.test(pathname)) return "send";
  // Automod image checks: removing a listed image is a small write; adding or testing one decodes a picture.
  if (method === "DELETE" && /\/automod\/images\/[\w-]+$/.test(pathname)) return "write";
  if (method !== "GET" && /\/automod\/image-test$/.test(pathname)) return "upload";
  if (method !== "GET" && /\/(?:assets|images|evidence|uploads?|files|avatar|banner|brand-art)(?:\/|$)/.test(pathname)) return "upload";
  // Notifications: a test send posts in Discord; a source preview only reads (it has its own
  // per-user limiter in feeds.ts on top, since it fetches other sites).
  if (method !== "GET" && /\/feeds\/\d+\/test$/.test(pathname)) return "send";
  // Connections: the same. A new address is a plain write.
  if (method !== "GET" && /\/connections\/test$/.test(pathname)) return "send";
  // Daily images: a test posts in Discord; previews (one per pause in typing) are plain writes.
  if (method !== "GET" && /\/daily-images\/test$/.test(pathname)) return "send";
  if (method === "POST" && /\/feeds\/preview$/.test(pathname)) return "read";
  // Website notifications: the navbar bell asks for its count and list with a POST (it carries the
  // user's own server list), but it only reads.
  if (method === "POST" && /^\/bridge\/users\/\d+\/notifications\/feed$/.test(pathname)) return "read";
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

/**
 * Checks one bridge request against the user (or server) limits. Returns null when it may
 * proceed, or the number of seconds to wait.
 */
export function bridgeRateLimit(method: string, url: URL): number | null {
  const bucket = bucketFor(method, url.pathname);
  // Ghost Mode, dashboard pin and billing routes carry the signed-in user in the path (/bridge/users/:id/ghost-mode),
  // not the query.
  const userId =
    url.searchParams.get("userId")?.trim() || /^\/bridge\/users\/(\d{15,22})\/(?:ghost-mode|dashboard-pins|wrapped|notifications|billing|clips|playlists|playlist-import)(?:\/|$)/.exec(url.pathname)?.[1];
  if (userId && /^\d{15,22}$/.test(userId)) {
    const result = USER_BUCKETS[bucket].take(userId);
    return result.ok ? null : Math.ceil(result.retryAfterMs / 1000);
  }
  // Anonymous reads (public server pages, leaderboards) aren't capped per server: a popular page
  // would hit it with real visitors. Those are cached and limited per IP on the website instead.
  if (bucket === "read") return null;
  const clipId = bucket === "clips" ? /^\/bridge\/clips\/([a-zA-Z0-9-]+)\//.exec(url.pathname)?.[1] : undefined;
  if (clipId) {
    const result = CLIP_WRITES.take(clipId);
    return result.ok ? null : Math.ceil(result.retryAfterMs / 1000);
  }
  const guildId = /^\/bridge\/guilds\/(\d+)/.exec(url.pathname)?.[1];
  if (guildId) {
    const result = GUILD_BUCKETS[bucket].take(guildId);
    return result.ok ? null : Math.ceil(result.retryAfterMs / 1000);
  }
  return null;
}

/** Wrong clip passwords: per clip, so guessing is slow no matter how many IPs it comes from. */
export const clipPasswordFailures = new SlidingWindowLimiter(20, 10 * MINUTE);

/**
 * Premium gift links (oneGifts.ts): the claim window's lookup and redeem, per signed-in user
 * and per code (hashed), on top of the user buckets above. Codes are long and random, so this only
 * keeps a script from hammering one link or one account.
 */
const GIFT_LIMITS = {
  lookup: { user: new SlidingWindowLimiter(60, MINUTE), code: new SlidingWindowLimiter(120, MINUTE) },
  redeem: { user: new SlidingWindowLimiter(10, MINUTE), code: new SlidingWindowLimiter(30, MINUTE) },
};

/** Returns null when the gift request may proceed, or the number of seconds to wait. */
export function giftRateLimit(kind: keyof typeof GIFT_LIMITS, userId: string | null, codeKey: string): number | null {
  const limits = GIFT_LIMITS[kind];
  if (userId) {
    const result = limits.user.take(userId);
    if (!result.ok) return Math.ceil(result.retryAfterMs / 1000);
  }
  const result = limits.code.take(codeKey);
  return result.ok ? null : Math.ceil(result.retryAfterMs / 1000);
}
