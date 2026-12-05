import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Altitude's prompts and their known answers, from config/minigames/altitude-prompts.txt (the file
 * explains its format). Each known answer has an authored tier; once a prompt has enough real
 * answers, the shares in altitude_answer_counts take over (see game.ts).
 */

export type Tier = "runway" | "holding" | "cruising" | "high" | "stratosphere" | "space";

/** Authored tier letters in the prompt file. */
const LETTER_TIERS: Record<string, Tier> = { a: "runway", "!": "holding", b: "cruising", c: "high", d: "stratosphere", e: "space" };

export type KnownAnswer = { key: string; display: string; tier: Tier };

export type AltitudePrompt = {
  id: string;
  text: string;
  /** Every accepted spelling (normalised) -> the answer it counts as. */
  lookup: Map<string, KnownAnswer>;
  /** Each answer once, in file order. */
  answers: KnownAnswer[];
};

const here = dirname(fileURLToPath(import.meta.url));
const PROMPTS_FILE = join(here, "../../../../config/minigames/altitude-prompts.txt");

/**
 * The form answers are compared in: lower case, no accents or punctuation, no leading "the"/"a",
 * single spaces. "Crème Brûlée!" and "creme brulee" are the same answer.
 */
export function normaliseAnswer(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(the|a|an) /, "")
    .replace(/\s+/g, " ");
}

/** Plural and spelling variants tried after an exact match fails. */
function variants(key: string): string[] {
  const out = new Set<string>();
  const nospace = key.replace(/ /g, "");
  out.add(nospace);
  if (key.endsWith("ies")) out.add(`${key.slice(0, -3)}y`);
  if (key.endsWith("es")) out.add(key.slice(0, -2));
  if (key.endsWith("s")) out.add(key.slice(0, -1));
  out.add(`${key}s`);
  out.add(`${key}es`);
  if (key.endsWith("y")) out.add(`${key.slice(0, -1)}ies`);
  out.add(key.replace(/our/g, "or"));
  out.add(key.replace(/or\b/g, "our"));
  out.add(key.replace(/ise/g, "ize"));
  out.add(key.replace(/ize/g, "ise"));
  out.delete(key);
  return [...out];
}

/**
 * Edit distance where swapping two neighbouring letters ("recieve") counts as one slip, stopping
 * early once it passes `max`.
 */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2] + 1);
      cur[j] = d;
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * How many slips autocorrect forgives for an answer this long. Loose on purpose: rounds are short
 * and people type fast, but a short word is only corrected for a swapped pair of letters.
 */
export function typoAllowance(length: number): number {
  if (length < 4) return 0;
  if (length < 9) return 1;
  return 2;
}

function capitalise(text: string): string {
  return text.replace(/(^|\s|-)([a-z])/g, (_, s: string, c: string) => s + c.toUpperCase());
}

export function parsePrompts(source: string): AltitudePrompt[] {
  const prompts: AltitudePrompt[] = [];
  let current: AltitudePrompt | null = null;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const head = /^#\s*([a-z0-9_-]+)\s*\|\s*(.+)$/.exec(line);
    if (head) {
      current = { id: head[1], text: head[2].trim(), lookup: new Map(), answers: [] };
      prompts.push(current);
      continue;
    }
    if (line.startsWith("#") || !current) continue;
    const body = /^([a-e!]):\s*(.*)$/.exec(line);
    if (!body) continue;
    const tier = LETTER_TIERS[body[1]];
    for (const item of body[2].split(",")) {
      const names = item.split("/").map((n) => n.trim()).filter(Boolean);
      if (!names.length) continue;
      const key = normaliseAnswer(names[0]);
      if (!key) continue;
      // An answer listed twice keeps its first (more common) tier.
      if (current.lookup.has(key)) continue;
      const answer: KnownAnswer = { key, display: capitalise(names[0]), tier };
      current.answers.push(answer);
      for (const name of names) {
        const k = normaliseAnswer(name);
        if (k && !current.lookup.has(k)) current.lookup.set(k, answer);
      }
    }
  }
  return prompts.filter((p) => p.answers.length > 0);
}

let cache: { prompts: AltitudePrompt[]; byId: Map<string, AltitudePrompt> } | null = null;

function load() {
  if (!cache) {
    const prompts = parsePrompts(readFileSync(PROMPTS_FILE, "utf8"));
    cache = { prompts, byId: new Map(prompts.map((p) => [p.id, p])) };
  }
  return cache;
}

export function allPrompts(): AltitudePrompt[] {
  return load().prompts;
}

export function promptById(id: string): AltitudePrompt | null {
  return load().byId.get(id) ?? null;
}

/**
 * The known answer this text counts as, if any: exact, then plurals and spellings, then a loose
 * autocorrect (see typoAllowance). A typo that's equally close to two different answers isn't
 * corrected, and words under seven letters must start with the right letter.
 */
export function matchKnown(prompt: AltitudePrompt, raw: string): KnownAnswer | null {
  const key = normaliseAnswer(raw);
  if (!key) return null;
  const exact = prompt.lookup.get(key);
  if (exact) return exact;
  for (const v of variants(key)) {
    const hit = prompt.lookup.get(v);
    if (hit) return hit;
  }
  return correctTypo(prompt, key);
}

function correctTypo(prompt: AltitudePrompt, key: string): KnownAnswer | null {
  const allowance = typoAllowance(key.length);
  if (!allowance) return null;
  let best: KnownAnswer | null = null;
  let bestDistance = allowance + 1;
  let tied = false;
  for (const [candidate, answer] of prompt.lookup) {
    if (Math.abs(candidate.length - key.length) > allowance || candidate.length < 4) continue;
    if (key.length < 7 && candidate[0] !== key[0]) continue;
    const d = editDistance(key, candidate, allowance);
    if (d > allowance) continue;
    // Four-letter words: only a swapped pair ("lmie" for "lime"), never a different letter.
    if (key.length === 4 && (d !== 1 || candidate.length !== 4 || !isSwap(key, candidate))) continue;
    if (d < bestDistance) {
      best = answer;
      bestDistance = d;
      tied = false;
    } else if (d === bestDistance && best && best.key !== answer.key) tied = true;
  }
  return tied ? null : best;
}

function isSwap(a: string, b: string): boolean {
  const diff = [...a].map((c, i) => (c === b[i] ? -1 : i)).filter((i) => i >= 0);
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}
