import { createHash } from "node:crypto";
import { getLogger } from "../core/logger.js";

const log = getLogger("activity");

/*
 * Discord sign-in for the Activity (the Embedded App SDK flow): the page asks Discord for an
 * authorisation code, the server swaps it for an access token with the app's client secret, and
 * every API call then carries that token, which is checked against Discord's /users/@me (cached
 * briefly, keyed by a hash of the token so the token itself is never kept in memory as a key).
 */

const DISCORD_API = "https://discord.com/api/v10";

export type ActivityUser = { id: string; username: string; globalName: string | null; avatar: string | null };

export function activityClientId(): string | null {
  return process.env.DISCORD_CLIENT_ID?.trim() || null;
}

function clientSecret(): string | null {
  return process.env.DISCORD_CLIENT_SECRET?.trim() || null;
}

export function activityAuthConfigured(): boolean {
  return Boolean(activityClientId() && clientSecret());
}

/** Whether this bot serves the Activity, so messages and commands only offer it where it exists. */
export function activityEnabled(): boolean {
  return Boolean(process.env.ACTIVITY_PORT) && activityAuthConfigured();
}

/** Swaps the SDK's authorisation code for an access token. */
export async function exchangeCode(code: string): Promise<{ accessToken: string } | { error: string }> {
  const clientId = activityClientId();
  const secret = clientSecret();
  if (!clientId || !secret) return { error: "The Activity isn't set up on this bot." };
  const res = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: "authorization_code", code }),
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => {
    log.warn("Activity sign-in: couldn't reach Discord's token endpoint:", error);
    return null;
  });
  if (!res) return { error: "Couldn't reach Discord to sign in. Try again in a moment." };
  if (!res.ok) {
    // Discord's OAuth error code only (e.g. invalid_grant, invalid_client), never the request.
    const body = (await res.json().catch(() => null)) as { error?: unknown; error_description?: unknown } | null;
    log.warn(`Activity sign-in rejected by Discord (${res.status}): ${String(body?.error ?? "unknown")} ${String(body?.error_description ?? "")}`.trim());
    return { error: `Discord didn't accept the sign-in (${String(body?.error ?? res.status)}).` };
  }
  const data = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  return typeof data?.access_token === "string" ? { accessToken: data.access_token } : { error: "Discord didn't return a sign-in." };
}

const TOKEN_TTL_MS = 10 * 60_000;
const tokenCache = new Map<string, { user: ActivityUser; until: number }>();

/** The Discord user behind a bearer token, or null if Discord doesn't recognise it. */
export async function userForToken(token: string): Promise<ActivityUser | null> {
  if (!token || token.length > 200) return null;
  const key = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  const hit = tokenCache.get(key);
  if (hit && hit.until > now) return hit.user;

  const res = await fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!data || typeof data.id !== "string") return null;
  const user: ActivityUser = {
    id: data.id,
    username: String(data.username ?? ""),
    globalName: typeof data.global_name === "string" ? data.global_name : null,
    avatar: typeof data.avatar === "string" ? data.avatar : null,
  };
  if (tokenCache.size > 5000) for (const [k, v] of tokenCache) if (v.until <= now) tokenCache.delete(k);
  tokenCache.set(key, { user, until: now + TOKEN_TTL_MS });
  return user;
}
