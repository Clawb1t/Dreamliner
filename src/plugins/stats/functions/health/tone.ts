import { SLUR_WORDS } from "../../../automod/functions/packs/slurs.js";

/**
 * Reads one message and says whether it is hostile, kind or neither, for the Community Health
 * Index. A word and phrase heuristic, English only, with no AI and nothing stored: callers keep the
 * resulting counts and drop the text.
 *
 * Swearing on its own is not hostile. "fuck, I missed it" is how people talk; "fuck you" is not.
 * Mild words (idiot, trash, pathetic) only count when they're said to somebody.
 */

export type HostileKind = "insult" | "slur" | "threat";

export type MessageTone = {
  hostile: HostileKind | null;
  /** The hostile message is aimed at another person rather than said in general. */
  aimed: boolean;
  kind: boolean;
};

const NEUTRAL: MessageTone = { hostile: null, aimed: false, kind: false };

/** Long messages are read up to here. */
const MAX_CHARS = 800;

/** In the automod slur pack, but too often innocent (food, objects, descriptions) to count here. */
const AMBIGUOUS_SLURS = new Set(["cracker", "crackers", "jap", "japs", "gyp", "gypsy", "cripple", "cripples", "coon", "coons", "spastic", "spaz", "spazz"]);
const SLURS = new Set<string>(SLUR_WORDS.filter((word) => !AMBIGUOUS_SLURS.has(word)));

/** Insults strong enough to count whoever they're about. */
const STRONG_INSULTS = new Set([
  "asshole", "assholes", "arsehole", "arseholes", "bitch", "bitches", "cunt", "cunts", "dickhead", "dickheads",
  "motherfucker", "motherfuckers", "fucktard", "fuckwit", "fuckface", "douchebag", "douche", "prick", "pricks",
  "twat", "twats", "wanker", "wankers", "whore", "whores", "slut", "sluts", "skank", "scumbag", "scumbags", "subhuman",
]);

/** Insults that only count when said to somebody ("you're pathetic", a one-word "idiot" reply). */
const MILD_INSULTS = new Set([
  "idiot", "idiots", "idiotic", "moron", "morons", "moronic", "imbecile", "imbeciles", "loser", "losers", "dumb", "dumbass",
  "stupid", "pathetic", "worthless", "useless", "trash", "garbage", "disgusting", "ugly", "braindead", "brainless",
  "incel", "freak", "creep", "coward", "scum", "jackass", "bastard", "clown", "pig", "vermin", "degenerate",
  "embarrassing", "annoying", "fat", "fatass", "disgrace", "failure", "simp", "virgin", "shit", "shitty", "bitchass",
]);

/** Words allowed between "you are" and the insult. */
const FILLERS = new Set([
  "a", "an", "the", "such", "so", "just", "really", "actually", "literally", "all", "always", "being", "fucking", "fuckin",
  "fkn", "absolute", "complete", "total", "little", "massive", "huge", "big", "stupid", "dumb", "pathetic", "ugly", "fat",
  "bunch", "of", "piece", "kinda", "honestly", "truly",
]);

const YOU_ARE = new Set(["youre", "ur", "youare", "yall"]);
const YOU = new Set(["you", "u", "ya"]);
const SELF = new Set(["i", "im", "ive", "me", "my", "myself", "mine"]);
const NEGATIONS = new Set(["not", "never", "isnt", "arent", "aint", "no"]);

/** Said to a person by their nature. */
const AIMED_INSULT_PHRASES = [
  "fuck you", "fuck u", "fuck off", "screw you", "go to hell", "shut the fuck up", "shut the hell up", "stfu", "gtfo",
  "nobody likes you", "no one likes you", "noone likes you", "everyone hates you", "i hate you", "we hate you",
  "you suck", "u suck", "get a life", "piece of shit", "eat shit", "you disgust me", "youre nothing", "you are nothing",
  "kick your ass",
].map((phrase) => phrase.split(" "));

const THREAT_PHRASES = [
  "kys", "kill yourself", "kill urself", "kill yourselves", "kill ur self", "kill your self", "neck yourself", "neck urself",
  "hang yourself", "hang urself", "rope yourself", "end yourself", "unalive yourself", "off yourself", "slit your wrists",
  "drink bleach", "go die", "hope you die", "hope u die", "you should die", "you deserve to die", "i will find you",
  "ill find you and", "i know where you live", "ill rape you", "i will rape you", "gonna rape you", "ill dox you",
  "gonna dox you", "ill swat you", "gonna swat you", "leak your address",
].map((phrase) => phrase.split(" "));

/** Before a threat phrase, these make it a warning, a worry or a report instead. */
const THREAT_EXCUSES = new Set(["dont", "not", "never", "to", "cant", "wont", "didnt", "almost", "nearly", "doesnt", "wouldnt"]);
/** "you need to ..." is still telling someone to. */
const TELLING = new Set(["need", "ought", "should", "gotta", "have"]);

const KIND_WORDS = new Set([
  "thanks", "thank", "thankyou", "thx", "thnx", "tysm", "ty", "tyvm", "congrats", "congratulations", "gg", "ggs", "ggwp", "kudos",
]);

const KIND_PHRASES = [
  "well done", "good job", "great job", "nice job", "amazing job", "nice work", "good work", "great work", "proud of you",
  "appreciate it", "appreciate you", "appreciate that", "appreciate the", "good luck", "happy birthday", "much love",
  "youre amazing", "you are amazing", "youre awesome", "you are awesome", "youre the best", "you are the best",
  "youre a legend", "you are a legend", "so kind", "very kind", "very helpful", "really helpful", "super helpful",
  "get well soon", "feel better soon", "take care", "glad youre", "happy for you", "here for you", "you got this",
  "youve got this", "welcome to the server", "love this community", "love this server", "sorry to hear", "nicely done",
  "well played", "looks amazing", "looks great", "you deserve it", "well deserved",
].map((phrase) => phrase.split(" "));

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };

/** Leet is only undone inside a word that also has letters, so "100" and "!!!" stay out of it. */
function plainWord(raw: string): string {
  const trimmed = raw.replace(/^[^a-z0-9@$]+|[^a-z0-9@$]+$/g, "");
  if (!/[a-z]/.test(trimmed)) return trimmed.replace(/[^a-z0-9]/g, "");
  return trimmed.replace(/[013457@$!]/g, (ch) => LEET[ch] ?? ch).replace(/[^a-z0-9]/g, "");
}

/** Every repeated letter down to one, so "fuuck" also matches "fuck". Checked as well as the word itself. */
const collapse = (word: string) => word.replace(/(.)\1+/g, "$1");
/** Stretched letters down to a double, which keeps words spelled with one ("asshoooole"). */
const collapseToTwo = (word: string) => word.replace(/(.)\1{2,}/g, "$1$1");

function tokenise(content: string): string[] {
  const text = content
    .slice(0, MAX_CHARS)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`]*`/g, " ")
    // Quoted lines are somebody else's words.
    .replace(/^\s*>.*$/gm, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/<a?:[A-Za-z0-9_~]+:\d+>|<[@#][!&]?\d+>|<[^>\s]+>/g, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ​-‏⁠﻿]/g, "")
    .toLowerCase()
    .replace(/['’‘]/g, "");
  const words = text
    .split(/[\s,;:?"()[\]{}/\\|~=]+|[.!]+(?=\s|$)/)
    .map((word) => collapseToTwo(plainWord(word ?? "")))
    .filter(Boolean);

  // Letters spaced out to dodge filters: "k y s", "b i t c h".
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    let end = i;
    while (end < words.length && words[end]!.length === 1 && /[a-z]/.test(words[end]!)) end += 1;
    if (end - i >= 3) {
      out.push(words.slice(i, end).join(""));
      i = end;
    } else {
      out.push(words[i]!);
      i += 1;
    }
  }
  return out;
}

const has = (set: ReadonlySet<string>, word: string) => set.has(word) || set.has(collapse(word));

/** Index of the first place `phrase` appears in `words`, from `from`. -1 when it doesn't. */
function findPhrase(words: readonly string[], phrase: readonly string[], from = 0): number {
  for (let i = from; i + phrase.length <= words.length; i++) {
    if (phrase.every((part, j) => words[i + j] === part || collapse(words[i + j]!) === part)) return i;
  }
  return -1;
}

function isThreat(words: readonly string[]): boolean {
  for (const phrase of THREAT_PHRASES) {
    for (let at = findPhrase(words, phrase); at >= 0; at = findPhrase(words, phrase, at + 1)) {
      const before = words[at - 1];
      if (!before || !THREAT_EXCUSES.has(before)) return true;
      if (before === "to" && TELLING.has(words[at - 2] ?? "")) return true;
    }
  }
  return false;
}

/** "you're an absolute idiot", "you idiot", "ur trash". */
function insultsYou(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    let next = -1;
    if (YOU_ARE.has(word)) next = i + 1;
    else if (YOU.has(word)) next = words[i + 1] === "are" || words[i + 1] === "r" ? i + 2 : i + 1;
    if (next < 0) continue;
    // "you idiot" and "ur trash" read as an insult; "did you fat finger that" and "ur trash can" don't,
    // so without a "you are" or a filler in between, a mild insult has to end the message.
    let loose = word === "ur" || (next === i + 1 && YOU.has(word));
    for (let j = next; j < words.length && j <= next + 5; j++) {
      const candidate = words[j]!;
      if (NEGATIONS.has(candidate)) break;
      if (has(STRONG_INSULTS, candidate) || has(SLURS, candidate)) return true;
      const mild = has(MILD_INSULTS, candidate);
      if (mild && (!loose || j === words.length - 1)) return true;
      if (!FILLERS.has(candidate)) break;
      if (!mild) loose = false;
    }
  }
  return false;
}

/** The speaker is talking about themselves just before this word ("I'm such a bitch today"). */
const aboutSelf = (words: readonly string[], at: number) => words.slice(Math.max(0, at - 4), at).some((w) => SELF.has(w));

/** "son of a bitch", said at a situation. */
const isExclamation = (words: readonly string[], at: number) => words[at - 1] === "a" && words[at - 2] === "of" && words[at - 3] === "son";

/**
 * @param directed the message is a reply to, or mentions, another member
 */
export function readTone(content: string | null | undefined, directed: boolean): MessageTone {
  if (!content) return NEUTRAL;
  const words = tokenise(content);
  if (words.length === 0) return NEUTRAL;

  if (isThreat(words)) return { hostile: "threat", aimed: true, kind: false };

  const youInsult = insultsYou(words);
  const aimedPhrase = AIMED_INSULT_PHRASES.some((phrase) => {
    const at = findPhrase(words, phrase);
    return at >= 0 && !aboutSelf(words, at + (phrase[0] === "i" ? 0 : 1));
  });
  // A couple of words sent straight at someone: "idiot", "dumb bitch".
  const shortReply = directed && words.length <= 4;

  if (words.some((word) => has(SLURS, word))) {
    const saysYou = words.some((word) => YOU.has(word) || YOU_ARE.has(word));
    return { hostile: "slur", aimed: youInsult || aimedPhrase || shortReply || (directed && saysYou), kind: false };
  }
  if (youInsult || aimedPhrase) return { hostile: "insult", aimed: true, kind: false };

  const strongAt = words.findIndex((word, i) => has(STRONG_INSULTS, word) && !aboutSelf(words, i) && !isExclamation(words, i));
  if (strongAt >= 0) return { hostile: "insult", aimed: shortReply, kind: false };
  if (shortReply && words.some((word, i) => MILD_INSULTS.has(word) && PERSON_INSULTS.has(word) && !aboutSelf(words, i))) {
    return { hostile: "insult", aimed: true, kind: false };
  }

  const kindWord = words.some((word, i) => has(KIND_WORDS, word) && words[i - 1] !== "no");
  if (kindWord || KIND_PHRASES.some((phrase) => findPhrase(words, phrase) >= 0)) return { hostile: null, aimed: false, kind: true };
  return NEUTRAL;
}

/** Mild insults that name a person, so a bare one in a short reply is about who it's sent to. */
const PERSON_INSULTS = new Set(["idiot", "idiots", "moron", "morons", "imbecile", "loser", "losers", "dumbass", "incel", "fatass", "jackass", "scum", "freak", "creep"]);
