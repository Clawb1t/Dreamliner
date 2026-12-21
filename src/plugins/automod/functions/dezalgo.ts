import type { AutomodDezalgoConfig } from "../../../config/schemas/automod.js";
import { NICK_MAX } from "./nameRules.js";

/**
 * Dezalgo: turns names covered in stacked marks ("B̸̢̛o̷͝b̶̕") back into the normal letters underneath
 * ("Bob"). Marks that belong to a language stay: an accent on a letter (é, ế, ñ), and the vowel
 * signs and tone marks of scripts like Thai, Hindi, Arabic and Hebrew.
 */

/** Marks that can go on any letter, which is what zalgo text is made of (Unicode's general-purpose combining blocks). */
const isGenericMark = (cp: number): boolean =>
  (cp >= 0x0300 && cp <= 0x036f) ||
  (cp >= 0x0483 && cp <= 0x0489) ||
  (cp >= 0x1ab0 && cp <= 0x1aff) ||
  (cp >= 0x1dc0 && cp <= 0x1dff) ||
  (cp >= 0x20d0 && cp <= 0x20ff) ||
  (cp >= 0xfe20 && cp <= 0xfe2f);

/** Marks drawn through or around a letter: no language writes names with these. */
const isOverlayMark = (cp: number): boolean =>
  (cp >= 0x0334 && cp <= 0x0338) || cp === 0x034f || (cp >= 0x0488 && cp <= 0x0489) || (cp >= 0x20d0 && cp <= 0x20ff);

const KEYCAP = 0x20e3;
const MARK_RE = /\p{M}/u;
/** Real words use at most a few script marks on one letter; more is stacking ("ก็็็็็"). */
const MAX_SCRIPT_MARKS = 4;
/** A letter can carry two general marks in real spelling (Vietnamese, Yoruba, Lithuanian). */
const MAX_GENERIC_MARKS = 2;

type Cluster = { base: string; marks: string[] };

function clusters(text: string): Cluster[] {
  const out: Cluster[] = [];
  for (const ch of text) {
    if (MARK_RE.test(ch)) {
      const last = out.at(-1);
      if (last) last.marks.push(ch);
      else out.push({ base: "", marks: [ch] });
    } else {
      out.push({ base: ch, marks: [] });
    }
  }
  return out;
}

function isEmojiKeycap(cluster: Cluster): boolean {
  return /^[0-9#*]$/.test(cluster.base) && cluster.marks.at(-1)?.codePointAt(0) === KEYCAP && cluster.marks.length <= 2;
}

/** Whether this letter has more on it than any real spelling would. */
function isStacked(cluster: Cluster): boolean {
  if (isEmojiKeycap(cluster)) return false;
  let generic = 0;
  let script = 0;
  let repeated = false;
  let previous = "";
  for (const mark of cluster.marks) {
    const cp = mark.codePointAt(0)!;
    if (isOverlayMark(cp)) return true;
    if (isGenericMark(cp)) generic += 1;
    else script += 1;
    if (mark === previous) repeated = true;
    previous = mark;
  }
  if (!cluster.base && generic > 0) return true;
  return repeated || generic > MAX_GENERIC_MARKS || script > MAX_SCRIPT_MARKS;
}

/** A general mark that doesn't join its letter into a real accented one ("b̀", unlike "é"). */
function isLoose(cluster: Cluster): boolean {
  if (isEmojiKeycap(cluster) || !cluster.marks.some((mark) => isGenericMark(mark.codePointAt(0)!))) return false;
  return [...(cluster.base + cluster.marks.join("")).normalize("NFC")].length > 1;
}

function isZalgo(parts: Cluster[]): boolean {
  if (parts.some(isStacked)) return true;
  const loose = parts.filter(isLoose).length;
  return loose >= 3 && loose * 2 >= parts.length;
}

/** The script marks worth keeping: no repeats, and no more than a real letter would carry. */
function scriptMarks(marks: string[]): string {
  const kept: string[] = [];
  for (const mark of marks) {
    if (isGenericMark(mark.codePointAt(0)!) || kept.includes(mark)) continue;
    kept.push(mark);
    if (kept.length === MAX_SCRIPT_MARKS) break;
  }
  return kept.join("");
}

// ----- Fancy letters ---------------------------------------------------------------------------

const SMALL_CAPS: Record<string, string> = {
  ᴀ: "a", ʙ: "b", ᴄ: "c", ᴅ: "d", ᴇ: "e", ꜰ: "f", ɢ: "g", ʜ: "h", ɪ: "i", ᴊ: "j", ᴋ: "k", ʟ: "l", ᴍ: "m",
  ɴ: "n", ᴏ: "o", ᴘ: "p", ꞯ: "q", ʀ: "r", ꜱ: "s", ᴛ: "t", ᴜ: "u", ᴠ: "v", ᴡ: "w", ʏ: "y", ᴢ: "z",
};

/** The plain letter or number for a styled one (𝓑, Ⓑ, 🅱, Ｂ, ʙ), or null when it isn't styled. */
function plainLetter(ch: string, next: string | undefined): string | null {
  const small = SMALL_CAPS[ch];
  if (small) return small;
  const cp = ch.codePointAt(0)!;
  // White-on-black circles and squares. As an emoji (🅱️, followed by an emoji selector) they're left alone.
  if (cp >= 0x1f150 && cp <= 0x1f169) return String.fromCharCode(65 + cp - 0x1f150);
  if (cp >= 0x1f170 && cp <= 0x1f189) return next === "\ufe0f" ? null : String.fromCharCode(65 + cp - 0x1f170);
  const styled =
    (cp >= 0x1d400 && cp <= 0x1d7ff) || // mathematical alphabets: bold, script, fraktur, double-struck...
    (cp >= 0x2100 && cp <= 0x214f) || // the script and double-struck letters that live elsewhere
    (cp >= 0x24b6 && cp <= 0x24e9) || // circled
    (cp >= 0x249c && cp <= 0x24b5) || // in brackets
    (cp >= 0xff10 && cp <= 0xff5a) || // full width
    (cp >= 0x1f110 && cp <= 0x1f149); // in brackets, squared
  if (!styled) return null;
  const plain = ch.normalize("NFKC").replace(/^\((.)\)$/, "$1");
  return /^[A-Za-z0-9]$/.test(plain) ? plain : null;
}

/** Fancy letters turned into plain ones. Everything else (other languages, emoji, symbols) is untouched. */
export function plainFonts(text: string): string {
  const glyphs = [...text];
  return glyphs.map((ch, i) => plainLetter(ch, glyphs[i + 1]) ?? ch).join("");
}

// ----- Names -----------------------------------------------------------------------------------

/** The name in normal text, or null if it doesn't need changing. Empty string if nothing is left. */
export function dezalgoName(name: string, options: Pick<AutomodDezalgoConfig, "plain_fonts"> = { plain_fonts: false }): string | null {
  const parts = clusters(name);
  const zalgo = isZalgo(parts);
  let next = name;
  if (zalgo) {
    next = parts
      .map((c) => (isEmojiKeycap(c) ? c.base + c.marks.join("") : c.base + (c.base ? scriptMarks(c.marks) : "")))
      .join("");
  }
  if (options.plain_fonts) next = plainFonts(next);
  if (next === name) return null;
  next = next.replace(/\s{2,}/g, " ").trim();
  return next === name.trim() ? null : next;
}

/** What to rename a member to, or null when their name is fine. */
export function dezalgoedNameFor(
  names: { displayName: string; username: string },
  settings: Pick<AutomodDezalgoConfig, "plain_fonts" | "fallback_name">,
): string | null {
  const cleaned = dezalgoName(names.displayName, settings);
  if (cleaned === null) return null;
  let next = cleaned || (dezalgoName(names.username, settings) ?? names.username);
  if (!next.trim()) next = settings.fallback_name.trim() || "Member";
  next = [...next].slice(0, NICK_MAX).join("");
  return next === names.displayName ? null : next;
}
