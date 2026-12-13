import { translate } from "google-translate-api-x";
import { normalizeLanguageCode } from "../../../core/languages.js";
import type { Translator } from "../../../i18n/index.js";
import { onlyProtected, protectText, restoreText } from "./protect.js";

export const TRANSLATE_MAX_CHARS = 2000;

export type TranslateResult = {
  text: string;
  from: string;
  to: string;
};

export function truncateForTranslate(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= TRANSLATE_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, TRANSLATE_MAX_CHARS - 1)}…`;
}

// ---- Per-server pacing ------------------------------------------------------------------------
// Google's public endpoint rate-limits hard, so each server gets a small, ordered queue. Background
// work (spotting languages on new messages) is dropped when the queue is full rather than piling up
// behind a busy channel; things a member asked for (a flag press, /translate) always wait their turn.

const GUILD_GAP_MS = 400;
const BACKGROUND_QUEUE_LIMIT = 4;

type GuildPace = { next: number; waiting: number };
const guildPace = new Map<string, GuildPace>();

/**
 * Waits for the server's next translation slot. Returns false (without waiting) when `background`
 * work finds the queue already full.
 */
export async function takeGuildTranslateSlot(guildId: string, background = false): Promise<boolean> {
  const now = Date.now();
  let pace = guildPace.get(guildId);
  if (!pace) {
    pace = { next: 0, waiting: 0 };
    guildPace.set(guildId, pace);
  }
  if (background && pace.waiting >= BACKGROUND_QUEUE_LIMIT) return false;

  const startAt = Math.max(now, pace.next);
  pace.next = startAt + GUILD_GAP_MS;
  if (startAt > now) {
    pace.waiting += 1;
    try {
      await new Promise((resolve) => setTimeout(resolve, startAt - now));
    } finally {
      pace.waiting -= 1;
    }
  }
  if (pace.waiting === 0 && pace.next <= Date.now()) guildPace.delete(guildId);
  return true;
}

// ---- Result cache -----------------------------------------------------------------------------
// The same text is often translated more than once (a flag pressed twice, /translate on a message
// that was already flagged, a repeated "good morning"). Keep recent results for a while.

const CACHE_MAX = 600;
const CACHE_TTL_MS = 60 * 60_000;
const cache = new Map<string, { at: number; result: TranslateResult }>();

function cacheGet(key: string): TranslateResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh recency: Map keeps insertion order, so re-inserting moves it to the end.
  cache.delete(key);
  cache.set(key, hit);
  return hit.result;
}

function cacheSet(key: string, result: TranslateResult) {
  cache.set(key, { at: Date.now(), result });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** google-translate-api-x returns either a string iso or `{ language: { iso } }` depending on batch mode. */
function extractDetectedIso(from: unknown): string | null {
  if (typeof from === "string" && from.trim() && from !== "auto") {
    return from.trim();
  }
  if (from && typeof from === "object") {
    const language = (from as { language?: { iso?: string } }).language;
    if (typeof language?.iso === "string" && language.iso.trim()) {
      return language.iso.trim();
    }
  }
  return null;
}

async function rawTranslate(input: string, target: string, source: string) {
  const result = await translate(input, {
    from: source,
    to: target,
    forceTo: true,
    forceFrom: source !== "auto",
  });
  return { text: String(result.text ?? "").trim(), from: extractDetectedIso(result.from) };
}

/**
 * Translates `text` into `to`. Mentions, custom emoji, links, code and timestamps come back exactly
 * as they were sent. Results are cached for an hour.
 */
export async function translateText(
  text: string,
  to: string,
  from: string | "auto" = "auto",
  t?: Translator,
): Promise<TranslateResult> {
  const input = truncateForTranslate(text);
  const nothing = () =>
    new Error(t ? t("translation.nothingToTranslate", "Nothing to translate.") : "Nothing to translate.");
  if (!input) throw nothing();

  const target = normalizeLanguageCode(to);
  const source = from === "auto" ? "auto" : normalizeLanguageCode(from);
  const key = `${source}>${target}\u0000${input}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const guarded = protectText(input);
  if (onlyProtected(guarded)) throw nothing();

  let out = await rawTranslate(guarded.text, target, source);
  let restored = restoreText(out.text, guarded.parts);
  if (restored === null) {
    // The translator mangled a marker: translate the raw text instead of posting a broken message.
    out = await rawTranslate(input, target, source);
    restored = out.text;
  }

  const detected = out.from ?? (source === "auto" ? target : source);
  const result: TranslateResult = {
    text: restored.trim() || input,
    from: normalizeLanguageCode(detected),
    to: target,
  };
  cacheSet(key, result);
  return result;
}

export async function detectLanguage(text: string): Promise<string | null> {
  const input = truncateForTranslate(text);
  if (!input || input.length < 2) return null;

  const result = await translate(input, {
    from: "auto",
    to: "en",
    forceTo: true,
  });

  const iso = extractDetectedIso(result.from);
  if (!iso) return null;

  const detected = normalizeLanguageCode(iso);
  // If GT "detects" another language but the English output is unchanged,
  // treat it as inconclusive (common for elongated chat slang).
  const out = String(result.text ?? "").trim();
  if (out && out.toLowerCase() === input.toLowerCase() && detected !== "en") {
    return null;
  }

  return detected;
}
