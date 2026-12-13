/**
 * Keeps the parts of a Discord message that must not be translated (mentions, custom emoji, links,
 * code, timestamps, slash command mentions) out of the translator's hands. Each one is swapped for
 * a numbered marker before translating and put back afterwards. Google leaves `⟦0⟧` markers alone in
 * every language we tried, including CJK, where it only drops the spaces around them.
 */

const PROTECTED_RE = new RegExp(
  [
    "```[\\s\\S]*?```", // code blocks
    "`[^`\\n]+`", // inline code
    "<a?:\\w+:\\d{5,20}>", // custom emoji
    "<@[!&]?\\d{5,20}>", // user and role mentions
    "<#\\d{5,20}>", // channel mentions
    "<id:\\w+>", // guild navigation mentions
    "</[\\w -]+:\\d{5,20}>", // slash command mentions
    "<t:-?\\d+(?::[tTdDfFR])?>", // timestamps
    "<https?://[^>\\s]+>", // suppressed links
    "https?://\\S+", // links
    "@everyone",
    "@here",
  ].join("|"),
  "g",
);

const MARKER_RE = /⟦\s*(\d+)\s*⟧/g;

export type ProtectedText = {
  /** The text sent to the translator, with markers in place of protected parts. */
  text: string;
  /** The protected parts, by marker number. */
  parts: string[];
};

export function protectText(input: string): ProtectedText {
  const parts: string[] = [];
  // A message that already contains our marker characters is left as it is: restoring would be ambiguous.
  if (input.includes("⟦") || input.includes("⟧")) return { text: input, parts };
  const text = input.replace(PROTECTED_RE, (match) => {
    parts.push(match);
    return `⟦${parts.length - 1}⟧`;
  });
  return { text, parts };
}

/** True when the protected text has nothing left to translate (only markers, spaces and punctuation). */
export function onlyProtected(protectedText: ProtectedText): boolean {
  return !/\p{L}/u.test(protectedText.text.replace(MARKER_RE, " "));
}

/**
 * Puts the protected parts back. Returns null when the translator lost or duplicated a marker, so the
 * caller can fall back to translating the raw text instead of posting a message with holes in it.
 */
export function restoreText(translated: string, parts: string[]): string | null {
  if (!parts.length) return translated;
  const seen = new Set<number>();
  let broken = false;
  const restored = translated.replace(MARKER_RE, (_match, raw: string) => {
    const index = Number(raw);
    const part = parts[index];
    if (part === undefined || seen.has(index)) {
      broken = true;
      return "";
    }
    seen.add(index);
    return part;
  });
  if (broken || seen.size !== parts.length) return null;
  return restored;
}
