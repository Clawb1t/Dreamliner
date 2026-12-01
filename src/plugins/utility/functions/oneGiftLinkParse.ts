/**
 * Pure helpers for Dreamliner One gift link cards (oneGiftLinks.ts): finding gift codes in a
 * message and remembering which ones a channel has already seen. No Discord or database imports,
 * so they're cheap to unit-test.
 */

/** Production hosts a gift link can use. The local dev site's host is added by the caller. */
export const GIFT_LINK_HOSTS = ["dreamliner.site", "www.dreamliner.site"] as const;

/** At most this many gift links are handled per message. */
export const MAX_GIFT_LINKS_PER_MESSAGE = 3;

/** Same shape `normaliseGiftCode` in src/bridge/oneGifts.ts accepts. */
const CODE = "[A-Za-z0-9_-]{20,64}";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Host (with port, if any) of a site URL such as `http://localhost:3000`, or null. */
export function hostOf(siteUrl: string): string | null {
  try {
    return new URL(siteUrl).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

const patternCache = new Map<string, RegExp>();

function giftLinkPattern(hosts: readonly string[]): RegExp {
  const unique = [...new Set(hosts.map((host) => host.trim().toLowerCase()).filter(Boolean))].sort();
  const key = unique.join("|");
  let pattern = patternCache.get(key);
  if (!pattern) {
    // `://` right before the host stops look-alikes such as notdreamliner.site, the `/gift/` right
    // after it stops dreamliner.site.example.com, and the closing look-ahead refuses a code that
    // carries on past 64 characters. Trailing punctuation (. , ) > ! ?) isn't a code character,
    // so it simply ends the match.
    pattern = new RegExp(`https?://(?:${unique.map(escapeRegex).join("|")})/gift/(preview|${CODE})(?![A-Za-z0-9_-])`, "gi");
    if (patternCache.size > 20) patternCache.clear();
    patternCache.set(key, pattern);
  }
  return pattern;
}

/** A gift link found in a message: a real code, or the sample `/gift/preview` link. */
export type GiftLinkRef = { kind: "code"; code: string } | { kind: "preview" };

/**
 * Unique gift links in `text`, in order, at most `max` of them. `hosts` are the site hosts to
 * accept (see GIFT_LINK_HOSTS plus the dev site's host). `/gift/preview` comes back as
 * `{kind: "preview"}`, never as a code.
 */
export function extractGiftLinks(
  text: string | null | undefined,
  hosts: readonly string[],
  max = MAX_GIFT_LINKS_PER_MESSAGE,
): GiftLinkRef[] {
  if (!text || max <= 0 || !hosts.length) return [];
  // Cheap bail-out for the vast majority of messages.
  if (!/\/gift\//i.test(text)) return [];
  const pattern = giftLinkPattern(hosts);
  pattern.lastIndex = 0;
  const out: GiftLinkRef[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const raw = match[1]!;
    const isPreview = raw.toLowerCase() === "preview";
    const key = isPreview ? "#preview" : raw;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(isPreview ? { kind: "preview" } : { kind: "code", code: raw });
    if (out.length >= max) break;
  }
  return out;
}

/** Just the real codes from extractGiftLinks. */
export function extractGiftCodes(
  text: string | null | undefined,
  hosts: readonly string[],
  max = MAX_GIFT_LINKS_PER_MESSAGE,
): string[] {
  return extractGiftLinks(text, hosts, max).flatMap((ref) => (ref.kind === "code" ? [ref.code] : []));
}

/**
 * Remembers recently handled gift codes per channel for a short while, so a repost (or the same
 * link pasted twice in a row) doesn't make Dreamliner reply again.
 */
export class RecentGiftCodes {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 5_000,
  ) {}

  /**
   * True if `code` was handled in `channelId` within the window (and leaves it be). Otherwise
   * records it and returns false, so the caller handles it this once. `ttlMs` can shorten the
   * window for one key (the preview link uses a few seconds so it can be re-tested); it should not
   * be longer than the constructor's, which pruning uses.
   */
  checkAndRemember(channelId: string, code: string, now = Date.now(), ttlMs = this.ttlMs): boolean {
    const key = `${channelId}:${code}`;
    const at = this.seen.get(key);
    if (at !== undefined && now - at < ttlMs) return true;
    if (this.seen.size >= this.maxEntries) this.prune(now);
    // Re-insert so Map order stays oldest first for the size cap below.
    this.seen.delete(key);
    this.seen.set(key, now);
    return false;
  }

  /** Lets a code be handled again (e.g. the reply couldn't be sent). */
  forget(channelId: string, code: string): void {
    this.seen.delete(`${channelId}:${code}`);
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at >= this.ttlMs) this.seen.delete(key);
    }
    // Still full of fresh entries: drop the oldest until there's room.
    while (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }
}
