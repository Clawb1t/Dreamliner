import type { AutomodDehoistConfig } from "../../../config/schemas/automod.js";
import { NICK_MAX } from "./nameRules.js";

/**
 * Dehoisting: members put characters like ! or . at the start of their name to sit at the top of
 * the member list. These work out the name without them; nameCleanup.ts does the renaming.
 */

/** The name without hoisting characters, or null if it doesn't need changing. Empty string if nothing is left. */
export function dehoistName(name: string, characters: string, mode: AutomodDehoistConfig["mode"]): string | null {
  const chars = new Set([...characters]);
  if (chars.size === 0) return null;
  let cleaned: string;
  if (mode === "anywhere") {
    cleaned = [...name].filter((c) => !chars.has(c)).join("").replace(/\s{2,}/g, " ").trim();
  } else {
    // Strip the characters (and spaces between them) from the start: "! . Bob" becomes "Bob".
    const glyphs = [...name];
    let i = 0;
    while (i < glyphs.length && (chars.has(glyphs[i]!) || /\s/.test(glyphs[i]!))) i += 1;
    cleaned = glyphs.slice(i).join("").trim();
  }
  return cleaned === name.trim() ? null : cleaned;
}

/** What to rename a member to, or null when their name is fine. */
export function dehoistedNameFor(
  names: { displayName: string; username: string },
  settings: Pick<AutomodDehoistConfig, "characters" | "mode" | "fallback_name">,
): string | null {
  const cleaned = dehoistName(names.displayName, settings.characters, settings.mode);
  if (cleaned === null) return null;
  let next = cleaned;
  if (!next) next = dehoistName(names.username, settings.characters, settings.mode) ?? names.username;
  if (!next || dehoistName(next, settings.characters, settings.mode) !== null) next = settings.fallback_name.trim() || "Dehoisted";
  next = [...next].slice(0, NICK_MAX).join("");
  return next === names.displayName ? null : next;
}
