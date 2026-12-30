import type http from "node:http";
import type { Client } from "discord.js";
import { MAX_BODY_BYTES, PayloadError } from "./payload.js";
import { receive, type Reply } from "./receive.js";

/** Joins an HTTP request to receive(), for the website's bridge and for the bot's own public server. */

/** The only headers looked at. Nothing else a sender includes goes any further. */
export const FORWARDED_HEADERS = ["user-agent", "x-github-event", "x-gitlab-event", "x-gitea-event", "x-event-key", "x-event-type", "x-event"];

const READ_MS = 20_000;

export async function readLimited(req: http.IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  const tooBig = () => new PayloadError("That's too big. Keep it under 4 MB.", 413);
  if (Number(req.headers["content-length"] ?? 0) > max) throw tooBig();
  const chunks: Buffer[] = [];
  let size = 0;
  // Sending a byte now and then would hold on to memory for as long as it liked.
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    req.destroy();
  }, READ_MS);
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) throw tooBig();
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof PayloadError) throw error;
    throw new PayloadError(late ? "That took too long to arrive." : "The connection closed before it all arrived.", 408);
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/** How much room to keep for a body that hasn't been read yet. */
const sizeOf = (req: http.IncomingMessage) => {
  const declared = Number(req.headers["content-length"] ?? NaN);
  return Number.isInteger(declared) && declared >= 0 ? Math.min(declared, MAX_BODY_BYTES) : MAX_BODY_BYTES;
};

const one = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";
const pickHeaders = (source: Record<string, unknown>) =>
  Object.fromEntries(FORWARDED_HEADERS.map((name) => [name, source[name]] as const).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([name, value]) => [name, value.slice(0, 300)]));

function send(res: http.ServerResponse, reply: Reply): void {
  const body = JSON.stringify(reply.json);
  res.writeHead(reply.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(reply.retryAfter ? { "Retry-After": String(reply.retryAfter) } : {}),
  });
  res.end(body);
}

/** From the website, which has already been let in with the bridge's secret. The address travels in headers, so it's never in a log. */
export async function receiveFromSite(client: Client, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let details: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(one(req.headers["x-connection"]), "base64url").toString("utf8"));
    if (parsed && typeof parsed === "object") details = parsed as Record<string, unknown>;
  } catch {
    // Treated as an address that doesn't exist.
  }
  const text = (key: string) => (typeof details[key] === "string" ? details[key] : "");
  send(
    res,
    await receive(client, {
      token: text("token"),
      action: text("action"),
      method: text("method"),
      contentType: text("contentType"),
      headers: pickHeaders((details.headers ?? {}) as Record<string, unknown>),
      query: new URLSearchParams(text("query")),
      ip: text("ip"),
      size: sizeOf(req), readBody: () => readLimited(req),
    }),
  );
}

/** Straight to the bot, when CONNECTIONS_BASE_URL points at its public server. False when it isn't for us. */
export async function receiveDirect(client: Client, req: http.IncomingMessage, res: http.ServerResponse, url: URL, ip: string): Promise<boolean> {
  if (!process.env.CONNECTIONS_BASE_URL?.trim()) return false;
  const match = /^\/in\/([A-Za-z0-9_-]{1,64})(?:\/([a-z]{1,10}))?\/?$/.exec(url.pathname);
  if (!match) return false;
  send(
    res,
    await receive(client, {
      token: match[1]!,
      action: match[2] ?? "",
      method: req.method ?? "GET",
      contentType: one(req.headers["content-type"]),
      headers: pickHeaders(req.headers),
      query: url.searchParams,
      ip,
      size: sizeOf(req), readBody: () => readLimited(req),
    }),
  );
  return true;
}
