import type { Client } from "discord.js";
import type { ActivityUser } from "./auth.js";
import type { ApiResult } from "./api.js";

/*
 * The Activity API is a table of routes. Each game exports its own list (api.ts for the shared
 * session and Wordliner, altitudeApi.ts for Altitude) and server.ts serves whatever is listed, so a
 * new game only adds a file of routes. Every route here needs a signed-in member.
 */

export type RouteInput = {
  client: Client;
  user: ActivityUser;
  query: URLSearchParams;
  /** The JSON body for POST routes ({} for GET). */
  body: Record<string, unknown>;
};

export type Route = {
  method: "GET" | "POST";
  path: string;
  /** An extra per-member limit on top of the API-wide one, e.g. guesses a minute. */
  limit?: { key: string; perMinute: number };
  run: (input: RouteInput) => Promise<ApiResult>;
};

export const get = (path: string, run: Route["run"], limit?: Route["limit"]): Route => ({ method: "GET", path, run, limit });
export const post = (path: string, run: Route["run"], limit?: Route["limit"]): Route => ({ method: "POST", path, run, limit });

/** Looks routes up by "METHOD /path", refusing two routes for the same place. */
export function routeTable(...lists: Route[][]): Map<string, Route> {
  const table = new Map<string, Route>();
  for (const route of lists.flat()) {
    const key = `${route.method} ${route.path}`;
    if (table.has(key)) throw new Error(`Two Activity routes for ${key}`);
    table.set(key, route);
  }
  return table;
}
