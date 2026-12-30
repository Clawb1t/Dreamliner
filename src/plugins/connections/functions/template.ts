import { formatDuration } from "../../../core/datetime.js";
import type { Data } from "./payload.js";

/**
 * The placeholders in a connection's messages: {title}, {data.monitor.name}, {data.temp|round:1}.
 *
 * Filled in one pass, so text that arrives with something in curly brackets in it stays text: what
 * somebody sends can never use a placeholder of its own. A path that isn't in the data becomes
 * nothing, since data often leaves parts out; {x|default:Unknown} says what to show then.
 */

const TOKEN = /\{([^{}\n]{1,300})\}/g;
const PATH = /^[A-Za-z_$][\w$ -]*(?:\.[\w$ -]+|\[\d{1,4}\])*$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** Longer than any part of a Discord message. Cut before anything else looks at it, so a huge value can't slow the bot down. */
const MAX_VALUE = 4_000;
const MAX_FILLED = 8_000;

export type Values = { known: Record<string, unknown>; data: Data };

function dig(root: unknown, path: string): unknown {
  let value: unknown = root;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (value === null || typeof value !== "object" || FORBIDDEN.has(part)) return undefined;
    value = Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined;
  }
  return value;
}

/** `data.x` always means what arrived; anything else is one of ours first, then what arrived. */
export function lookUp(path: string, { known, data }: Values): unknown {
  const clean = path.trim().replace(/^\{(.*)\}$/, "$1");
  if (clean === "data") return data;
  if (clean.startsWith("data.")) {
    const found = dig(data, clean.slice(5));
    return found === undefined ? dig(data, clean) : found;
  }
  if (Object.hasOwn(known, clean) && known[clean] !== "") return known[clean];
  const found = dig(data, clean);
  return found === undefined && Object.hasOwn(known, clean) ? known[clean] : found;
}

/** Lists and objects written out as text are kept: a message can use the same one many times over. */
const written = new WeakMap<object, string>();

export function asText(value: unknown): string {
  if (typeof value === "string") return value.length > MAX_VALUE ? value.slice(0, MAX_VALUE) : value;
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return String(value).slice(0, MAX_VALUE);
  let text = written.get(value);
  if (text === undefined) written.set(value, (text = writeOut(value)));
  return text;
}

function writeOut(value: object): string {
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== "object")) return value.slice(0, 200).map((item) => asText(item)).join(", ").slice(0, MAX_VALUE);
  return JSON.stringify(value).slice(0, MAX_VALUE);
}

export const toNumber = (value: unknown): number | null => {
  const number = typeof value === "number" ? value : Number(asText(value).trim().replace(/,(?=\d{3}\b)/g, "") || NaN);
  return Number.isFinite(number) ? number : null;
};

/** Seconds, milliseconds, or anything a date can be written as. */
export function toTime(value: unknown): number | null {
  const number = toNumber(value);
  if (number !== null) {
    // Nanoseconds and microseconds turn up in metrics tools.
    const ms = number > 1e17 ? number / 1e6 : number > 1e14 ? number / 1e3 : number > 1e11 ? number : number * 1000;
    return ms > 0 && ms < 8.64e15 ? ms : null;
  }
  const parsed = Date.parse(asText(value));
  return Number.isFinite(parsed) ? parsed : null;
}

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];
function bytes(size: number): string {
  let index = 0;
  let left = Math.abs(size);
  while (left >= 1024 && index < UNITS.length - 1) {
    left /= 1024;
    index++;
  }
  return `${size < 0 ? "-" : ""}${left >= 100 || index === 0 ? Math.round(left) : left.toFixed(1)} ${UNITS[index]}`;
}

const discordTime = (style: string) => (value: unknown) => {
  const ms = toTime(value);
  return ms === null ? value : `<t:${Math.floor(ms / 1000)}:${style}>`;
};
const onNumber = (use: (number: number, arg: number) => unknown) => (value: unknown, arg: string) => {
  const number = toNumber(value);
  const by = Number(arg);
  return number === null || !Number.isFinite(by) ? value : use(number, by);
};
const tidy = (number: number) => Number(number.toFixed(10));

/** Each takes the value and what's after the colon. One that doesn't suit the value leaves it alone. */
const FILTERS: Record<string, (value: unknown, arg: string) => unknown> = {
  default: (value, arg) => (asText(value).trim() === "" ? arg : value),
  upper: (value) => asText(value).toUpperCase(),
  lower: (value) => asText(value).toLowerCase(),
  capital: (value) => asText(value).replace(/^\s*\p{L}/u, (letter) => letter.toUpperCase()),
  cut: (value, arg) => {
    const max = Math.min(3_000, Math.max(1, Number(arg) || 100));
    const text = asText(value);
    return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
  },
  line: (value) => asText(value).trim().split(/\r?\n/)[0],
  round: onNumber((number, places) => number.toFixed(Math.min(10, Math.max(0, Math.trunc(places))))),
  number: onNumber((number) => number.toLocaleString("en-GB", { maximumFractionDigits: 10 })),
  times: onNumber((number, by) => tidy(number * by)),
  plus: onNumber((number, by) => tidy(number + by)),
  bytes: onNumber((number) => bytes(number)),
  duration: onNumber((seconds) => formatDuration(Math.max(0, seconds) * 1000)),
  time: discordTime("f"),
  date: discordTime("D"),
  clock: discordTime("t"),
  ago: discordTime("R"),
  count: (value) => (Array.isArray(value) ? value.length : value && typeof value === "object" ? Object.keys(value).length : asText(value) ? 1 : 0),
  list: (value) => (Array.isArray(value) ? value.slice(0, 200).map((item) => `- ${asText(item)}`).join("\n") : value),
  code: (value) => {
    const text = asText(value).replace(/`/g, "ˋ");
    return !text ? "" : text.includes("\n") ? `\`\`\`\n${text}\n\`\`\`` : `\`${text}\``;
  },
  plain: (value) => asText(value).replace(/([\\*_~`|>#[\]()-])/g, "\\$1"),
  map: (value, arg) => {
    const pairs = arg.split(",").map((pair) => pair.split("=").map((part) => part.trim()));
    const text = asText(value).trim().toLowerCase();
    return (pairs.find(([from]) => from?.toLowerCase() === text) ?? pairs.find(([from]) => from === "*"))?.[1] ?? value;
  },
};
export const FILTER_NAMES = Object.keys(FILTERS);

export function fill(template: string, values: Values): string {
  if (!template.includes("{")) return template;
  let length = 0;
  return template.replace(TOKEN, (whole, inside: string) => {
    // Everything past here is cut off anyway.
    if (length > MAX_FILLED) return "";
    const [path = "", ...steps] = inside.split("|");
    // Curly brackets that aren't one of ours, such as code in a message.
    if (!PATH.test(path.trim())) return whole;
    let value = lookUp(path, values);
    for (const step of steps.slice(0, 8)) {
      const colon = step.indexOf(":");
      const name = (colon < 0 ? step : step.slice(0, colon)).trim().toLowerCase();
      if (Object.hasOwn(FILTERS, name)) value = FILTERS[name]!(value, colon < 0 ? "0" : step.slice(colon + 1));
    }
    const text = asText(value);
    length += text.length;
    return text;
  }).slice(0, MAX_FILLED);
}
