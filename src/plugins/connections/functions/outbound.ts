import { Resolver } from "node:dns/promises";
import { createHmac, randomUUID } from "node:crypto";
import { request } from "undici";
import { ExactLimiter } from "../../../bridge/rateLimit.js";
import { SafeFetchError, pinnedAgent, resolveSafeTarget, type LookupFn } from "../../../core/safeFetch.js";
import { METHODS, type Method, type Target } from "./actionStore.js";
import { asText, lookUp } from "./template.js";

/**
 * Sends a button's request. Where it goes was typed by someone running a server, so none of it is
 * trusted: only https, never anything private or on the bot's own network, never followed anywhere
 * else, and nothing that comes back is read or shown, only its status.
 */

export const TARGET_LIMITS = { url: 1_000, headers: 5, headerName: 60, headerValue: 1_000, body: 2_000 } as const;
const TIMEOUT_MS = 10_000;
const USER_AGENT = "Dreamliner-Connections/1.0 (+https://dreamliner.site)";

/** Set by Dreamliner, or able to change where a request goes or how it's read. */
const OWN_HEADERS = /^(?:host|connection|content-length|transfer-encoding|te|trailer|upgrade|expect|keep-alive|via|forwarded|proxy-.*|x-forwarded-.*|x-real-ip|x-dreamliner-.*|user-agent)$/i;
/** Refusals here count against the whole bot, so Discord is never sent to. */
const NEVER = /(?:^|\.)(?:discord\.(?:com|gg|media|new|gift|dev|co)|discord(?:says|status|activities)\.com|dis\.gd|discordapp\.(?:com|net)|discordcdn\.com)$/i;

/** Every server's buttons together, counted by where they really end up, so they can't be pointed at one place. */
const PER_ADDRESS = new ExactLimiter(20, 60_000);

/** What's sent about something that happened, at most. */
export const MAX_DETAILS = 16_000;

export class TargetError extends Error {}

export type Press = { action: { id: string; label: string }; connection: { id: string; name: string }; guild: { id: string; name: string }; user: { id: string; username: string } | null; /** Added by an automation or a custom command. */ note?: string; automation?: { id: string; name: string }; /** The same each time it's tried again. */ id?: string; trigger?: string; details?: Record<string, unknown>; test?: boolean };

const PLACEHOLDER = /\{(user_id|username|server_id|server|connection|button|time|note|trigger|details(?:\.\w{1,40}|\[\d{1,3}\]){0,6})\}/g;
const looksJson = (body: string) => /^\s*[[{]/.test(body);

function bodyFor(target: Target, press: Press, at: Date): { body: string | undefined; type: string | null } {
  if (target.method === "GET" || target.method === "DELETE") return { body: undefined, type: null };
  if (!target.body.trim()) {
    return {
      body: JSON.stringify({ ...(press.id ? { id: press.id } : {}), event: press.automation ? "automation" : "button", ...(press.automation ? { automation: press.automation, trigger: press.trigger } : {}), ...(press.test ? { test: true } : {}), ...(press.details ? { details: press.details } : {}), button: press.action, connection: press.connection, server: press.guild, user: press.user, ...(press.note ? { note: press.note } : {}), time: at.toISOString() }),
      type: "application/json",
    };
  }
  const json = looksJson(target.body);
  const values: Record<string, string> = { user_id: press.user?.id ?? "", username: press.user?.username ?? "Dreamliner", server_id: press.guild.id, server: press.guild.name, connection: press.connection.name, button: press.action.label, note: press.note ?? "", trigger: press.trigger ?? "", time: at.toISOString() };
  // Names are chosen by members: inside JSON they can only ever be text.
  const body = target.body.replace(PLACEHOLDER, (_, name: string) => {
    const text = values[name] ?? asText(lookUp(name === "details" ? "data" : name.replace(/^details/, "data"), { known: {}, data: press.details ?? {} }));
    return json ? JSON.stringify(text).slice(1, -1) : text.replace(/[\r\n]+/g, " ");
  });
  return { body, type: json ? "application/json" : "text/plain; charset=utf-8" };
}

const ANYONE: Press = { action: { id: "example1", label: "Example" }, connection: { id: "example1", name: "Example" }, guild: { id: "1", name: "Example" }, user: { id: "1", username: "example" } };

type Net = { lookup?: LookupFn; isBlocked?: (address: string) => boolean };
/**
 * Looks names up without Node's shared threads, and never for long. Those are also needed to reach
 * Discord, so a name whose servers don't answer mustn't be able to tie them up.
 */
const lookup: LookupFn = async (hostname) => {
  const resolver = new Resolver({ timeout: 3_000, tries: 1 });
  const found = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  return found.flatMap((result, i) => (result.status === "fulfilled" ? result.value.map((address) => ({ address, family: i ? 6 : 4 })) : []));
};

let testNet: (Net & { ca?: string }) | null = null;
/** Lets the tests send to a server of their own on this computer. Never set anywhere else. */
export const setNetForTests = (net: typeof testNet): void => void (testNet = net);

async function resolve(url: string, quietly = false) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TargetError("That isn't a valid address.");
  }
  if (parsed.protocol !== "https:") throw new TargetError("The address has to start with https://, so nobody on the way can read or change what's sent.");
  if (NEVER.test(parsed.hostname.replace(/\.+$/, ""))) throw new TargetError("Buttons can't send to Discord.");
  try {
    return await resolveSafeTarget(parsed, { lookup, ...testNet });
  } catch (error) {
    if (!(error instanceof SafeFetchError)) throw error;
    throw new TargetError(error.code === "blocked_address" ? "That address is private or isn't allowed. It has to be one that anyone on the internet could reach." : quietly ? "Its address couldn't be found." : error.message);
  }
}

/** Checks everything someone typed before it's saved. Missing header values keep their name, for the caller to fill in. */
export async function checkTarget(input: { url: unknown; method: unknown; headers: unknown; body: unknown }): Promise<Omit<Target, "secret">> {
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (!url) throw new TargetError("Add the address it sends to.");
  if (url.length > TARGET_LIMITS.url) throw new TargetError("That address is too long.");
  const method = METHODS.find((item) => item === input.method);
  if (!method) throw new TargetError("Pick a method.");
  const list = Array.isArray(input.headers) ? input.headers : [];
  if (list.length > TARGET_LIMITS.headers) throw new TargetError(`Use up to ${TARGET_LIMITS.headers} headers.`);
  const headers: Target["headers"] = [];
  for (const item of list) {
    const { name, value } = (item && typeof item === "object" ? item : {}) as { name?: unknown; value?: unknown };
    if (typeof name !== "string" || typeof value !== "string") throw new TargetError("Those headers aren't valid.");
    const clean = name.trim();
    if (!clean && !value.trim()) continue;
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(clean) || clean.length > TARGET_LIMITS.headerName) throw new TargetError(`“${clean.slice(0, 40)}” isn't a valid header name.`);
    if (OWN_HEADERS.test(clean)) throw new TargetError(`The ${clean} header can't be changed.`);
    if (headers.some((other) => other.name.toLowerCase() === clean.toLowerCase())) throw new TargetError(`The ${clean} header is there twice.`);
    if (!value.trim()) throw new TargetError(`Add a value for the ${clean} header.`);
    if (value.length > TARGET_LIMITS.headerValue || !/^[\x20-\x7e]+$/.test(value)) throw new TargetError(`The value of the ${clean} header has characters that can't be sent.`);
    headers.push({ name: clean, value: value.trim() });
  }
  const body = typeof input.body === "string" ? input.body : "";
  if (body.length > TARGET_LIMITS.body) throw new TargetError(`Keep the body under ${TARGET_LIMITS.body.toLocaleString("en-GB")} characters.`);
  const target = { url, method, headers, body };
  if (looksJson(body)) {
    try {
      JSON.parse(bodyFor({ ...target, method: "POST", secret: "" }, ANYONE, new Date(0)).body!);
    } catch {
      throw new TargetError("The body looks like JSON, but it isn't valid.");
    }
  }
  await resolve(url);
  return target;
}

export const hostOf = (target: Pick<Target, "url">): string => {
  try {
    return new URL(target.url).host;
  } catch {
    return "";
  }
};

/** What a receiver works out for itself to check that a request is real. */
export const signature = (secret: string, timestamp: string, body: string): string => `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

export type Answer = { ok: boolean; status: number | null; said: string; /** Held back here, which isn't the button's own fault. */ busy?: boolean };

export async function sendRequest(target: Target, press: Press): Promise<Answer> {
  const at = new Date();
  let place: Awaited<ReturnType<typeof resolve>>;
  try {
    // Checked again every time: a name can point somewhere else than it did when it was saved.
    // Said where members can see it, so it doesn't name the host.
    place = await resolve(target.url, true);
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    return { ok: false, status: null, said: error.message };
  }
  if (!PER_ADDRESS.take(place.address).ok) return { ok: false, status: null, busy: true, said: "Too many buttons are sending to that address at the moment. Nothing was sent." };
  const { body, type } = bodyFor(target, press, at);
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const agent = pinnedAgent(place.address, place.family, TIMEOUT_MS, testNet?.ca);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await request(place.url, {
      method: target.method satisfies Method,
      headers: {
        accept: "*/*",
        ...(type ? { "content-type": type } : {}),
        ...Object.fromEntries(target.headers.map(({ name, value }) => [name.toLowerCase(), value])),
        "user-agent": USER_AGENT,
        "x-dreamliner-delivery": press.id ?? randomUUID(),
        "x-dreamliner-timestamp": timestamp,
        "x-dreamliner-signature": signature(target.secret, timestamp, body ?? ""),
      },
      body,
      dispatcher: agent,
      signal,
    });
    const status = response.statusCode;
    // Thrown away unread. The error is only the stream saying it was closed early.
    response.body.on("error", () => undefined).destroy();
    if (status >= 200 && status < 300) return { ok: true, status, said: `It answered ${status}.` };
    if (status >= 300 && status < 400) return { ok: false, status, said: `It answered ${status}, which points somewhere else. Use the final address instead.` };
    return { ok: false, status, said: `It answered ${status}${status === 401 || status === 403 ? ", so the key may be wrong" : status === 404 ? ", so the address may be wrong" : ""}.` };
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (signal.aborted || /TIMEOUT/i.test(code)) return { ok: false, status: null, said: "It didn't answer within 10 seconds." };
    if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i.test(code)) return { ok: false, status: null, said: "Its certificate isn't valid, so nothing was sent." };
    return { ok: false, status: null, said: "It couldn't be reached." };
  } finally {
    void agent.destroy().catch(() => undefined);
  }
}
