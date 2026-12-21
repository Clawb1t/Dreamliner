import { createHash, timingSafeEqual } from "node:crypto";
import { getGuildGhostState, ghostedGuildIds, guildVisibleTo, onGuildGhostModeChange, setGuildGhostMode } from "../core/privacy/guildGhostMode.js";
import { GLOBAL_BOARD_IDS, GUILD_BOARD_IDS, clampBoardLimit, markBoardsStale, serveGlobalBoard, serveGuildBoard, startLeaderboardWarmer, type GlobalBoardId, type GuildBoardId } from "./leaderboardCache.js";
import { fetchMemberCached } from "./people.js";
import { validateGuildTargets } from "../core/guildChannel.js";
import http from "node:http";
import https from "node:https";
import { loadBridgeTls } from "./tls.js";
import type { Client, Guild } from "discord.js";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import type { ConfigManager } from "../config/manager.js";
import { ROLE_GRANT_REFUSED } from "../config/manager.js";
import type { TicketsConfig } from "../config/schemas/tickets.js";
import { ActorPermissionError, requireActorPermissions, type PermName } from "../core/actorPermissions.js";
import {
  getDashboardBridgePort,
  getDashboardBridgeSecret,
  getDreamlinerEnv,
  isDashboardBridgeEnabled,
} from "./env.js";
import { isDashboardSuperuser } from "./superuser.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { bridgeRateLimit, clipPasswordFailures } from "./rateLimit.js";
import { getLogger } from "../core/logger.js";
import { invalidateCached as dropCached } from "./responseCache.js";
import { onGhostModeChange } from "../core/privacy/ghostMode.js";
import type { WebMusicTrack } from "./webMusic.js";

const log = getLogger("bridge");

const FEED_TYPE_LABELS: Record<string, string> = {
  youtube: "YouTube",
  twitch: "Twitch",
  rss: "RSS",
  steam: "Steam",
  github: "GitHub",
  statuspage: "status",
  newswire: "newswire",
};

export type BridgeGuildSnapshot = {
  id: string;
  name: string;
  icon: string | null;
  banner: string | null;
  ownerId: string;
  ownerName: string | null;
  ownerDisplayName: string | null;
  ownerAvatar: string | null;
  memberCount: number;
  oneActive: boolean;
  /** ISO timestamp of when the guild's current subscription started, null if inactive/unknown —
   *  powers the One badge's "subscribed for X" tooltip on the dashboard sidebar/server picker. */
  oneActiveSince: string | null;
  /** Server Ghost Mode: the website must not show this server to non-members. */
  ghostMode: boolean;
  /** With ghostMode, whether signed-in members may still see it. */
  ghostMembersCanView: boolean;
};

export type BridgeStatusPayload = {
  online: true;
  botId: string;
  startedAt: string;
  guildCount: number;
  guilds: BridgeGuildSnapshot[];
  env: string;
  checkedAt: string;
};

let startedAt: string | null = null;
let server: http.Server | https.Server | null = null;

/** Owner display details, filled in the background: looking them up per server on every status
 *  request meant one Discord REST call per server (thousands) before the site got any answer. */
const ownerInfo = new Map<string, { name: string; displayName: string; avatar: string }>();
let ownerFillRunning = false;

async function fillOwnerInfo(client: Client): Promise<void> {
  if (ownerFillRunning) return;
  ownerFillRunning = true;
  try {
    let fetched = 0;
    for (const guild of client.guilds.cache.values()) {
      if (ownerInfo.has(guild.ownerId)) continue;
      if (fetched >= 25) break; // a few per pass, spread over later requests
      fetched++;
      const owner = await guild.fetchOwner({ cache: true }).catch(() => null);
      if (owner) {
        ownerInfo.set(guild.ownerId, {
          name: owner.user.username,
          displayName: owner.displayName,
          avatar: owner.user.displayAvatarURL({ size: 64 }),
        });
      }
    }
  } finally {
    ownerFillRunning = false;
  }
}

async function guildSnapshot(client: Client): Promise<BridgeGuildSnapshot[]> {
  const { listActiveOneGuildsSince } = await import("./dreamlinerOne.js");
  const oneSince = await listActiveOneGuildsSince();
  const guilds = [...client.guilds.cache.values()];
  const ghosted = ghostedGuildIds();
  const snapshot = guilds.map((guild) => {
    const cachedOwner = guild.members.cache.get(guild.ownerId);
    if (cachedOwner && !ownerInfo.has(guild.ownerId)) {
      ownerInfo.set(guild.ownerId, {
        name: cachedOwner.user.username,
        displayName: cachedOwner.displayName,
        avatar: cachedOwner.user.displayAvatarURL({ size: 64 }),
      });
    }
    const owner = ownerInfo.get(guild.ownerId) ?? null;
    return {
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      banner: guild.banner,
      ownerId: guild.ownerId,
      ownerName: owner?.name ?? null,
      ownerDisplayName: owner?.displayName ?? null,
      ownerAvatar: owner?.avatar ?? null,
      memberCount: guild.memberCount,
      oneActive: oneSince.has(guild.id),
      oneActiveSince: oneSince.get(guild.id) ?? null,
      ghostMode: ghosted.has(guild.id),
      ghostMembersCanView: ghosted.has(guild.id) ? getGuildGhostState(guild.id).membersCanView : true,
    };
  });
  void fillOwnerInfo(client);
  return snapshot;
}

async function buildStatus(client: Client): Promise<BridgeStatusPayload> {
  if (!startedAt) startedAt = new Date().toISOString();
  return {
    online: true,
    botId: client.user?.id ?? "unknown",
    startedAt,
    guildCount: client.guilds.cache.size,
    guilds: await guildSnapshot(client),
    env: getDreamlinerEnv(),
    checkedAt: new Date().toISOString(),
  };
}

function authorized(req: http.IncomingMessage, secret: string): boolean {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  // Constant-time compare, so response timing can't reveal the secret a character at a time.
  const given = Buffer.from(match[1]!);
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * A public leaderboard response. Served from the leaderboard cache (memory or the stored copy), so
 * this is normally a few milliseconds; null means the board has never been built and its first build
 * is still running, answered with 503 + `warming` so the site shows a loading state and retries.
 * ETag lets the site (or a proxy) skip an unchanged body.
 */
function sendLeaderboard(req: http.IncomingMessage, res: http.ServerResponse, served: { payload: unknown; builtAt: number } | null): void {
  if (!served) {
    const body = JSON.stringify({ error: "This leaderboard is still loading.", warming: true });
    res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Retry-After": "2" });
    res.end(body);
    return;
  }
  const body = JSON.stringify(served.payload);
  const etag = `W/"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`;
  const headers = { ETag: etag, "X-Leaderboard-Built-At": new Date(served.builtAt).toISOString() };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Who is looking at a public profile part: the website passes the signed-in viewer's id (from its
 * Auth.js session, never from the browser) as `?viewer=`. Absent = anonymous. The cross-server
 * privacy gate (core/privacy) decides what that viewer may see.
 */
function profileViewerId(url: URL): string | null {
  const raw = url.searchParams.get("viewer");
  return raw && /^\d{15,22}$/.test(raw) ? raw : null;
}

/** Drops every cached public view of one user (all viewers), plus the shared boards they can be on. */
function invalidatePublicProfileCaches(userId: string): void {
  for (const prefix of ["pp", "pp-id", "pp-stats", "pp-act", "pp-hours", "pp-servers", "pp-cards"]) {
    dropCached(`${prefix}:${userId}:`);
  }
  // Leaderboards drop Ghost Mode users on every response (presentBoard), cached and stored copies
  // included, so nothing has to be dropped here: the boards are just rebuilt in the background to
  // pick up the change (accent colour, badges, totals) while the current copy keeps being served.
  markBoardsStale();
  dropCached("stats:global:");
}

/** Drops every cached public view that can name one server (Server Ghost Mode changes). */
function invalidateGuildPublicCaches(guildId: string): void {
  dropCached(`public-guild-home:${guildId}`);
  // Profile server lists are cached per (user, viewer); any of them can include this server.
  for (const prefix of ["pp:", "pp-servers:"]) dropCached(prefix);
  dropCached("stats:global:");
  dropCached("showcase-servers");
  dropCached("bridge-status");
  markBoardsStale(`leaderboard:guild:${guildId}:`);
}

function sendBinary(
  res: http.ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

// Generous headroom over any real request this bridge handles (small JSON config/control-plane
// payloads, no file uploads) — just enough to stop an unbounded/malformed body from being buffered
// into memory in full.
const MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor() {
    super("Request body too large.");
    this.name = "PayloadTooLargeError";
  }
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Recent Manage Server answers, so one dashboard page (a dozen API calls) asks Discord once. */
const manageCache = new Map<string, { allowed: boolean; until: number }>();
const MANAGE_CACHE_MS = 30_000;

async function memberCanManage(guild: Guild, userId: string): Promise<boolean> {
  // Platform superusers (OAuth discordId, after Bearer secret) may manage any bot guild.
  if (isDashboardSuperuser(userId)) return true;

  if (guild.ownerId === userId) return true;
  const key = `${guild.id}:${userId}`;
  const hit = manageCache.get(key);
  if (hit && hit.until > Date.now()) return hit.allowed;
  let allowed = false;
  try {
    const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId));
    allowed =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild);
  } catch {
    allowed = false;
  }
  manageCache.set(key, { allowed, until: Date.now() + MANAGE_CACHE_MS });
  if (manageCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of manageCache) if (v.until <= now) manageCache.delete(k);
    if (manageCache.size > 5000) manageCache.clear();
  }
  return allowed;
}

/**
 * The dashboard gate (memberCanManage) only opens a page. Anything that makes the bot change
 * Discord for the user also needs the user's own Discord permission for it (actorPermissions.ts).
 * Sends the 403 and returns false when they lack it.
 */
async function actorAllowed(
  res: http.ServerResponse,
  guild: Guild,
  userId: string,
  perms: readonly PermName[],
  action: string,
): Promise<boolean> {
  try {
    await requireActorPermissions(guild, userId, perms, action);
    return true;
  } catch (error) {
    if (error instanceof ActorPermissionError) {
      sendJson(res, error.status, error.toJson());
      return false;
    }
    throw error;
  }
}

/** Lighter than memberCanManage - just "is this Discord user actually in the server", for the
 *  music web player page, which any member should be able to use, not just Manage Server staff. */
async function memberIsInGuild(guild: Guild, userId: string): Promise<boolean> {
  if (isDashboardSuperuser(userId)) return true;
  // Remembered like memberCanManage: the music page polls this every few seconds.
  return (await fetchMemberCached(guild, userId)) !== null;
}

function channelKind(type: ChannelType): string {
  switch (type) {
    case ChannelType.GuildText:
    case ChannelType.GuildAnnouncement:
    case ChannelType.PublicThread:
    case ChannelType.PrivateThread:
    case ChannelType.AnnouncementThread:
      return "text";
    case ChannelType.GuildVoice:
    case ChannelType.GuildStageVoice:
      return "voice";
    case ChannelType.GuildCategory:
      return "category";
    case ChannelType.GuildForum:
    case ChannelType.GuildMedia:
      return "forum";
    default:
      return "other";
  }
}

/** Members and emojis need Discord REST calls (a full member list for big servers can take many
 *  seconds), so they're cached separately and served stale-while-revalidate. */
async function slowEntities(guild: Guild) {
  // One REST page (up to 1000 members) instead of the entire member list: the pickers only show
  // the first 750 anyway, and everyone else is found by search.
  if (guild.members.cache.size < 100) {
    await guild.members.list({ limit: 1000, cache: true }).catch(() => null);
  }
  await guild.emojis.fetch().catch(() => null);

  const members = [...guild.members.cache.values()]
    .filter((m) => !m.user.bot)
    .slice(0, 750)
    .map((m) => ({
      id: m.id,
      username: m.user.username,
      displayName: m.displayName,
      avatar: m.user.displayAvatarURL({ size: 64 }),
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  const emojis = [...guild.emojis.cache.values()].map((emoji) => ({
    id: emoji.id,
    name: emoji.name ?? "emoji",
    animated: Boolean(emoji.animated),
    url: emoji.imageURL({ size: 64 }) ?? null,
  }));
  return { members, emojis };
}

/** Last forced entity reload per guild: the dashboard's Refresh button can't hammer Discord. */
const entitiesForcedAt = new Map<string, number>();
const ENTITIES_FORCE_MIN_MS = 15_000;

async function buildEntities(guild: Guild, fresh = false) {
  const { cachedSwr, cached, invalidateCached } = await import("./responseCache.js");
  if (fresh) {
    const last = entitiesForcedAt.get(guild.id) ?? 0;
    if (Date.now() - last >= ENTITIES_FORCE_MIN_MS) {
      entitiesForcedAt.set(guild.id, Date.now());
      if (entitiesForcedAt.size > 2000) entitiesForcedAt.delete(entitiesForcedAt.keys().next().value!);
      // Members and emojis are the cached part; dropping the entry makes this request rebuild them.
      invalidateCached(`entities-slow:${guild.id}`);
    }
  }
  // Channels and roles come straight from the gateway cache: instant and always current.
  const channels = [...guild.channels.cache.values()]
    .filter((ch) => !ch.isThread())
    .map((ch) => ({
      id: ch.id,
      name: ch.name,
      type: channelKind(ch.type),
      parentId: "parentId" in ch ? (ch.parentId ?? null) : null,
      // Discord's sidebar order (categories and channels) and the raw channel type, so the
      // dashboard picker can group by category and show announcement/stage/forum icons.
      position: "rawPosition" in ch ? ch.rawPosition : 0,
      discordType: ch.type,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const roles = [...guild.roles.cache.values()]
    .filter((role) => role.id !== guild.id)
    .map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      position: role.position,
    }))
    .sort((a, b) => b.position - a.position);

  const [{ members, emojis }, appEmojis] = await Promise.all([
    cachedSwr(`entities-slow:${guild.id}`, 60_000, 30 * 60_000, () => slowEntities(guild)),
    // Dreamliner's own application emojis are the same for every server, so they're fetched once
    // and shared; the dashboard lists them after the server's own emojis.
    cached("app-emojis", 10 * 60_000, () => fetchAppEmojis(guild.client)),
  ]);

  // The server's real member count (bots included, as Discord shows it), straight from the gateway:
  // `members` above is capped at 750 for the pickers, so it can't be used as a count.
  return { channels, roles, members, memberCount: guild.memberCount, emojis, appEmojis };
}

async function fetchAppEmojis(client: Client) {
  const fetched = await client.application?.emojis.fetch().catch(() => null);
  if (!fetched) return [];
  return [...fetched.values()]
    .map((emoji) => ({
      id: emoji.id,
      name: emoji.name ?? "emoji",
      animated: Boolean(emoji.animated),
      url: emoji.imageURL({ size: 64 }) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/**
 * Start a small HTTP API on the bot that the website calls directly.
 */
export function startDashboardBridge(client: Client, configManager: ConfigManager): void {
  if (!isDashboardBridgeEnabled()) {
    log.warn(
      "Dashboard bridge disabled (set DASHBOARD_BRIDGE_SECRET, or DASHBOARD_ENABLED=false to silence).",
    );
    return;
  }

  const secret = getDashboardBridgeSecret()!;
  const port = getDashboardBridgePort();

  if (server) return;

  // Ghost Mode on/off or an allow list change: nothing cached may keep showing the old view.
  onGhostModeChange((userId) => invalidatePublicProfileCaches(userId));
  // Server Ghost Mode on/off: its page, boards and every profile/stats view naming it.
  onGuildGhostModeChange((guildId) => invalidateGuildPublicCaches(guildId));

  // Website notifications: how the feed sees servers and members (built once, on first use).
  let notifDeps: import("./siteNotifications.js").NotificationDeps | null = null;
  const notificationDeps = (module: typeof import("./siteNotifications.js")) =>
    (notifDeps ??= module.createNotificationDeps(client, configManager));

  // Fails loudly when HTTPS is on but unusable: never fall back to sending the secret in the clear.
  const tls = loadBridgeTls();

  const handleRequest: http.RequestListener = (req, res) => {
    const requestStart = process.hrtime.bigint();
    const method = req.method ?? "GET";
    const requestPath = req.url ?? "/";
    res.once("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - requestStart) / 1e6;
      const line = `${method} ${requestPath} -> ${res.statusCode} (${durationMs.toFixed(1)}ms)`;
      if (res.statusCode >= 500) log.error(line);
      else if (res.statusCode >= 400) log.warn(line);
      else if (durationMs > 1500) log.warn(`SLOW ${line}`);
      else log.http(line);
    });
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

        if (req.method === "GET" && url.pathname === "/health") {
          sendJson(res, 200, { ok: true });
          return;
        }

        // Public status page (no Bearer). Used by the website /status surface.
        if (req.method === "GET" && url.pathname === "/bridge/public/status") {
          const { buildPublicBotStatus, parseStatusRange } = await import("../core/statusMonitor.js");
          // 24h, 7d, 30d or 90d (anything else is 24h).
          const pingRange = parseStatusRange(url.searchParams.get("pingRange"));
          // Public and unauthenticated, so anyone (or a status poller) can hit it as often as they like.
          // The longer windows read more samples and change slowly, so they are cached for longer.
          const { cached } = await import("./responseCache.js");
          const ttl = pingRange === "24h" ? 15_000 : pingRange === "7d" ? 30_000 : 120_000;
          sendJson(res, 200, await cached(`public-status:${pingRange}`, ttl, () => buildPublicBotStatus(client, pingRange)));
          return;
        }

        if (!authorized(req, secret)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }

        const retryAfter = bridgeRateLimit(req.method ?? "GET", url);
        if (retryAfter !== null) {
          res.setHeader("Retry-After", String(retryAfter));
          sendJson(res, 429, { error: `Too many requests. Try again in ${retryAfter}s.`, retryAfter });
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/status") {
          // The full server list changes slowly; serve it from memory and refresh in the background.
          const { cachedSwr } = await import("./responseCache.js");
          const status = await cachedSwr("bridge-status", 15_000, 10 * 60_000, () => buildStatus(client));
          sendJson(res, 200, { ...status, checkedAt: new Date().toISOString() });
          return;
        }

        // Name, icon, banner and member count of the servers Dreamliner is in (home page showcase).
        if (req.method === "GET" && url.pathname === "/bridge/showcase/servers") {
          const { cachedSwr } = await import("./responseCache.js");
          const { buildShowcaseServers } = await import("./publicGuild.js");
          const servers = await cachedSwr("showcase-servers", 10 * 60_000, 60 * 60_000, async () => buildShowcaseServers(client));
          sendJson(res, 200, { ok: true, servers });
          return;
        }

        // One server's name/icon/banner: what the website's access check needs, without sending
        // (or building) the whole server list.
        const briefMatch = req.method === "GET" ? /^\/bridge\/guilds\/(\d+)\/brief$/.exec(url.pathname) : null;
        if (briefMatch) {
          const guild = client.guilds.cache.get(briefMatch[1]!);
          if (!guild) {
            sendJson(res, 404, { error: "Dreamliner is not in that server." });
            return;
          }
          sendJson(res, 200, { id: guild.id, name: guild.name, icon: guild.icon, banner: guild.banner });
          return;
        }


        // Avia (help centre assistant): daily message limits. The site hashes visitors' IPs before
        // sending them, so the bot never sees a raw address.
        if (url.pathname === "/bridge/avia/usage") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { subject?: unknown; peek?: unknown; tokens?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const { validAviaSubject, takeAviaMessage, recordAviaTokens, pruneAviaUsage } = await import("../core/avia/usage.js");
          if (!validAviaSubject(body.subject)) {
            sendJson(res, 400, { error: "Invalid subject" });
            return;
          }
          if (typeof body.tokens === "number") {
            recordAviaTokens(body.subject, body.tokens);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (Math.random() < 0.01) pruneAviaUsage();
          sendJson(res, 200, takeAviaMessage(body.subject, { peek: body.peek === true }));
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/platform/one") {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!isDashboardSuperuser(userId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { listPlatformDreamlinerOne } = await import("./dreamlinerOne.js");
          sendJson(res, 200, await listPlatformDreamlinerOne(client));
          return;
        }

        if (url.pathname === "/bridge/platform/one/discounts") {
          if (req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!isDashboardSuperuser(userId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listOneDiscountCodes } = await import("./oneDiscounts.js");
            sendJson(res, 200, { discounts: await listOneDiscountCodes() });
            return;
          }
          if (req.method === "POST") {
            let body: {
              userId?: string;
              code?: string;
              days?: unknown;
              maxRedemptions?: unknown;
              expiresAt?: unknown;
              label?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!isDashboardSuperuser(userId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const days =
              body.days === null || body.days === undefined
                ? null
                : typeof body.days === "number"
                  ? body.days
                  : Number(body.days);
            if (days != null && !Number.isFinite(days)) {
              sendJson(res, 400, { error: "days must be a number or null." });
              return;
            }
            const maxRedemptions =
              body.maxRedemptions === null || body.maxRedemptions === undefined
                ? null
                : typeof body.maxRedemptions === "number"
                  ? body.maxRedemptions
                  : Number(body.maxRedemptions);
            if (maxRedemptions != null && !Number.isFinite(maxRedemptions)) {
              sendJson(res, 400, { error: "maxRedemptions must be a number or null." });
              return;
            }
            let expiresAt: Date | null = null;
            if (typeof body.expiresAt === "string" && body.expiresAt.trim()) {
              expiresAt = new Date(body.expiresAt);
              if (!Number.isFinite(expiresAt.getTime())) {
                sendJson(res, 400, { error: "expiresAt must be a valid datetime." });
                return;
              }
            }
            try {
              const { createOneDiscountCode } = await import("./oneDiscounts.js");
              const discount = await createOneDiscountCode({
                code: typeof body.code === "string" ? body.code : "",
                actorId: userId,
                days,
                maxRedemptions,
                expiresAt,
                label: typeof body.label === "string" || body.label === null ? body.label : undefined,
              });
              sendJson(res, 200, { ok: true, discount });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to create discount.",
              });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const discountCodeMatch = /^\/bridge\/platform\/one\/discounts\/([^/]+)$/.exec(url.pathname);
        if (discountCodeMatch && req.method === "DELETE") {
          let body: { userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!isDashboardSuperuser(userId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { revokeOneDiscountCode } = await import("./oneDiscounts.js");
          const discount = await revokeOneDiscountCode(decodeURIComponent(discountCodeMatch[1]!));
          if (!discount) {
            sendJson(res, 404, { error: "Discount code not found." });
            return;
          }
          sendJson(res, 200, { ok: true, discount });
          return;
        }

        const discountRedeemMatch = /^\/bridge\/platform\/one\/discounts\/([^/]+)\/redeem$/.exec(
          url.pathname,
        );
        if (discountRedeemMatch && req.method === "POST") {
          let body: { userId?: string; guildId?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          const guildId = body.guildId?.trim();
          if (!userId || !guildId) {
            sendJson(res, 400, { error: "userId and guildId are required" });
            return;
          }
          const guild = client.guilds.cache.get(guildId);
          if (!guild) {
            sendJson(res, 404, { error: "Dreamliner is not in that server." });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "You need Manage Server on that guild." });
            return;
          }
          try {
            const { redeemOneDiscountCode } = await import("./oneDiscounts.js");
            const result = await redeemOneDiscountCode({
              code: decodeURIComponent(discountRedeemMatch[1]!),
              guildId,
              actorId: userId,
            });
            sendJson(res, 200, { ok: true, ...result });
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : "Failed to redeem discount.",
            });
          }
          return;
        }

        const testEntitlementMatch = /^\/bridge\/platform\/one\/(\d+)\/test-entitlement$/.exec(
          url.pathname,
        );
        if (testEntitlementMatch) {
          let body: { userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!isDashboardSuperuser(userId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const guildId = testEntitlementMatch[1]!;
          if (!client.guilds.cache.has(guildId)) {
            sendJson(res, 404, { error: "Dreamliner is not in that server." });
            return;
          }
          try {
            const {
              createGuildOneTestEntitlement,
              deleteGuildOneTestEntitlements,
            } = await import("./oneEntitlements.js");
            if (req.method === "POST") {
              const entitlement = await createGuildOneTestEntitlement(client, guildId);
              sendJson(res, 200, { ok: true, entitlement });
              return;
            }
            if (req.method === "DELETE") {
              const result = await deleteGuildOneTestEntitlements(client, guildId);
              sendJson(res, 200, { ok: true, ...result });
              return;
            }
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : "Discord entitlement request failed.",
            });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformOneGuild = /^\/bridge\/platform\/one\/(\d+)$/.exec(url.pathname);
        if (platformOneGuild) {
          const guildId = platformOneGuild[1]!;
          if (req.method === "PUT") {
            let body: { userId?: string; expiresAt?: unknown; note?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!isDashboardSuperuser(userId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { parseExpiresAt, upsertDreamlinerOne } = await import("./dreamlinerOne.js");
            if (!("expiresAt" in body)) {
              sendJson(res, 400, { error: "expiresAt is required (ISO string or null for forever)." });
              return;
            }
            const expiresAt = parseExpiresAt(body.expiresAt);
            if (expiresAt === undefined) {
              sendJson(res, 400, { error: "expiresAt must be an ISO datetime string or null." });
              return;
            }
            const note = typeof body.note === "string" || body.note === null ? body.note : undefined;
            // Response field stays "one" — unchanged wire protocol (see rebrand plan).
            const one = await upsertDreamlinerOne({
              guildId,
              actorId: userId,
              expiresAt,
              note,
            });
            sendJson(res, 200, { ok: true, one });
            return;
          }

          if (req.method === "DELETE") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!isDashboardSuperuser(userId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { revokeDreamlinerOne } = await import("./dreamlinerOne.js");
            const one = await revokeDreamlinerOne(guildId, userId);
            if (!one) {
              sendJson(res, 404, { error: "No Premium subscription for that server." });
              return;
            }
            sendJson(res, 200, { ok: true, one });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const guildOneMatch = /^\/bridge\/guilds\/(\d+)\/one$/.exec(url.pathname);
        if (guildOneMatch && req.method === "GET") {
          const guildId = guildOneMatch[1]!;
          const guild = client.guilds.cache.get(guildId);
          if (!guild) {
            sendJson(res, 404, { error: "Guild not found (bot is not in that server)." });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { getDreamlinerOnePublicStatus } = await import("./dreamlinerOne.js");
          sendJson(res, 200, await getDreamlinerOnePublicStatus(guildId));
          return;
        }

        const profileMatch = /^\/bridge\/users\/(\d+)\/profile$/.exec(url.pathname);
        const userStatsMatch = /^\/bridge\/users\/(\d+)\/stats$/.exec(url.pathname);
        // Dreamliner Wrapped (webWrapped.ts): the signed-in user's own yearly recap, id from the site's session.
        const wrappedMatch = /^\/bridge\/users\/(\d{15,22})\/wrapped$/.exec(url.pathname);
        const deleteDataMatch = /^\/bridge\/users\/(\d+)\/data$/.exec(url.pathname);
        const dataExportMatch = /^\/bridge\/users\/(\d+)\/data\/export$/.exec(url.pathname);
        const ttsVoiceMatch = /^\/bridge\/users\/(\d+)\/tts\/voice$/.exec(url.pathname);
        const ttsPreviewMatch = /^\/bridge\/users\/(\d+)\/tts\/preview$/.exec(url.pathname);
        const languageMatch = /^\/bridge\/users\/(\d+)\/language$/.exec(url.pathname);
        // Ghost Mode (webGhostMode.ts): user-scoped, the signed-in user's id is in the path.
        const ghostModeMatch = /^\/bridge\/users\/(\d{15,22})\/ghost-mode(?:\/(allow|people)(?:\/(\d{15,22}))?)?$/.exec(url.pathname);
        // Dashboard sidebar favourites (webDashboardPins.ts): the signed-in user's own, per server.
        const dashboardPinsMatch = /^\/bridge\/users\/(\d{15,22})\/dashboard-pins\/(\d{15,22})$/.exec(url.pathname);
        // Website notifications (siteNotifications.ts): the signed-in user's own feed, id from the site's session.
        const notificationsMatch = /^\/bridge\/users\/(\d{15,22})\/notifications\/(?:(feed|read|prefs)|(\d{1,10})\/dismiss)$/.exec(url.pathname);
        const storeMatch = /^\/bridge\/users\/(\d+)\/store(?:\/(claim|servers|purchase|reminders))?$/.exec(url.pathname);
        const storeVoteMatch = url.pathname === "/bridge/store/votes";
        const storeCatalogMatch = url.pathname === "/bridge/store/catalog";
        const storeAdminProductsMatch = /^\/bridge\/store\/admin\/products(?:\/([a-z0-9][a-z0-9-]{0,63}))?$/.exec(url.pathname);
        const storeAdminAssetsMatch = url.pathname === "/bridge/store/admin/assets";
        const storeAdminGrantMatch = url.pathname === "/bridge/store/admin/grant";
        const storeAssetMatch = /^\/bridge\/store\/assets\/([a-zA-Z0-9_-]{1,64})$/.exec(url.pathname);
        const blueskyAccountMatch = /^\/bridge\/users\/(\d+)\/bluesky$/.exec(url.pathname);
        const blueskyAuthorizeMatch = /^\/bridge\/users\/(\d+)\/bluesky\/authorize$/.exec(url.pathname);
        const blueskyCallbackMatch = /^\/bridge\/users\/(\d+)\/bluesky\/callback$/.exec(url.pathname);
        const clipsGalleryMatch = /^\/bridge\/users\/(\d+)\/clips\/gallery$/.exec(url.pathname);
        const musicActiveMatch = /^\/bridge\/users\/(\d+)\/music\/active$/.exec(url.pathname);
        // A distinct path segment (not nested under /playlists/) so it can never collide with a
        // user-chosen playlist name (e.g. someone literally naming a playlist "search").
        const playlistSearchMatch = /^\/bridge\/users\/(\d+)\/playlist-search$/.exec(url.pathname);
        const playlistTrackMatch =
          /^\/bridge\/users\/(\d+)\/playlists\/([^/]+)\/tracks\/(\d+)$/.exec(url.pathname);
        const playlistTracksMatch = /^\/bridge\/users\/(\d+)\/playlists\/([^/]+)\/tracks$/.exec(url.pathname);
        const playlistOneMatch = /^\/bridge\/users\/(\d+)\/playlists\/([^/]+)$/.exec(url.pathname);
        const playlistsMatch = /^\/bridge\/users\/(\d+)\/playlists$/.exec(url.pathname);
        const guildPublicClipsMatch = /^\/bridge\/guilds\/(\d+)\/clips\/public$/.exec(url.pathname);
        const clipVerifyPasswordMatch = /^\/bridge\/clips\/([a-zA-Z0-9-]+)\/verify-password$/.exec(url.pathname);
        const clipMediaMatch = /^\/bridge\/clips\/([a-zA-Z0-9-]+)\/media$/.exec(url.pathname);
        const clipMatch = /^\/bridge\/clips\/([a-zA-Z0-9-]+)$/.exec(url.pathname);

        if (req.method === "GET" && url.pathname === "/bridge/feeds/catalog") {
          const { getFeedCatalog } = await import("./feeds.js");
          sendJson(res, 200, getFeedCatalog());
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/tts/voices") {
          const { listTtsVoicesForWeb } = await import("./webTts.js");
          sendJson(res, 200, { ok: true, voices: await listTtsVoicesForWeb() });
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/languages") {
          const { listLanguagesForWeb } = await import("./webLanguage.js");
          sendJson(res, 200, { ok: true, languages: await listLanguagesForWeb() });
          return;
        }

        if (languageMatch && req.method === "GET") {
          const { getLanguageForWeb } = await import("./webLanguage.js");
          sendJson(res, 200, { ok: true, ...(await getLanguageForWeb(languageMatch[1]!)) });
          return;
        }

        if (languageMatch && req.method === "PUT") {
          let body: { locale?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (typeof body.locale !== "string" || !body.locale.trim()) {
            sendJson(res, 400, { error: "locale is required." });
            return;
          }
          const { setLanguageForWeb } = await import("./webLanguage.js");
          const result = await setLanguageForWeb(languageMatch[1]!, body.locale.trim());
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        // Date and time format (website Settings > Language & region), so the bot's replies match.
        const dateFormatMatch = /^\/bridge\/users\/(\d{15,22})\/date-format$/.exec(url.pathname);
        if (dateFormatMatch && (req.method === "GET" || req.method === "PUT")) {
          const { getUserDateFormat, setUserDateFormat } = await import("../core/dates/userDateFormat.js");
          if (req.method === "GET") {
            sendJson(res, 200, { ok: true, ...getUserDateFormat(dateFormatMatch[1]!) });
            return;
          }
          let body: { order?: unknown; clock?: unknown };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const order = body.order === "dmy" || body.order === "mdy" || body.order === "ymd" ? body.order : null;
          const clock = body.clock === "12h" || body.clock === "24h" ? body.clock : null;
          sendJson(res, 200, { ok: true, ...setUserDateFormat(dateFormatMatch[1]!, { order, clock }) });
          return;
        }

        if (notificationsMatch && notificationsMatch[2] === "prefs") {
          // The user's own muted kinds (User Settings > Notifications), id from the site's session.
          const notifications = await import("./siteNotifications.js");
          if (req.method === "GET") {
            sendJson(res, 200, { ok: true, ...notifications.getNotificationPrefs(notificationsMatch[1]!) });
            return;
          }
          if (req.method !== "PUT") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { mutedKinds?: unknown };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const result = notifications.setNotificationPrefs(notificationsMatch[1]!, body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true, ...result.value });
          return;
        }

        if (notificationsMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const notifUserId = notificationsMatch[1]!;
          let body: { view?: unknown; guilds?: unknown; ids?: unknown; all?: unknown };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const notifications = await import("./siteNotifications.js");
          const deps = notificationDeps(notifications);
          if (notificationsMatch[2] === "feed") {
            const view = body.view === "list" ? "list" : "count";
            const feed = await notifications.getUserFeed(notifUserId, view, deps, notifications.normalizeGuildHints(body.guilds));
            sendJson(res, 200, { ok: true, ...feed });
            return;
          }
          const result =
            notificationsMatch[2] === "read"
              ? await notifications.markRead(notifUserId, body, deps)
              : await notifications.dismiss(notifUserId, Number(notificationsMatch[3]), deps);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true, ...result.value });
          return;
        }

        if (dashboardPinsMatch) {
          const pinsUserId = dashboardPinsMatch[1]!;
          const pinsGuildId = dashboardPinsMatch[2]!;
          const { getDashboardPins, setDashboardPins } = await import("./webDashboardPins.js");
          if (req.method === "GET") {
            sendJson(res, 200, { ok: true, pins: getDashboardPins(pinsUserId, pinsGuildId) });
            return;
          }
          if (req.method === "PUT") {
            let body: { pins?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const result = setDashboardPins(pinsUserId, pinsGuildId, body.pins);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true, pins: result.pins });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (ghostModeMatch) {
          const ghostUserId = ghostModeMatch[1]!;
          const sub = ghostModeMatch[2];
          const target = ghostModeMatch[3];
          const ghost = await import("./webGhostMode.js");
          const readJson = async (): Promise<Record<string, unknown> | null> => {
            try {
              return JSON.parse(await readBody(req)) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return null;
            }
          };
          const finish = async (result: { ok: true } | { ok: false; status: number; error: string }) => {
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true, ghostMode: await ghost.getGhostModeForWeb(client, ghostUserId) });
          };
          if (!sub && !target && req.method === "GET") {
            sendJson(res, 200, { ok: true, ghostMode: await ghost.getGhostModeForWeb(client, ghostUserId) });
            return;
          }
          if (!sub && !target && req.method === "PUT") {
            const body = await readJson();
            if (!body) return;
            await finish(ghost.updateGhostModeForWeb(ghostUserId, body));
            return;
          }
          if (sub === "allow" && !target && req.method === "POST") {
            const body = await readJson();
            if (!body) return;
            await finish(ghost.addGhostAllowForWeb(ghostUserId, body.viewerId));
            return;
          }
          if (sub === "allow" && target && req.method === "DELETE") {
            await finish(ghost.removeGhostAllowForWeb(ghostUserId, target));
            return;
          }
          if (sub === "people" && !target && req.method === "GET") {
            sendJson(res, 200, { ok: true, people: ghost.searchGhostPeople(client, ghostUserId, url.searchParams.get("q") ?? "") });
            return;
          }
          sendJson(res, 404, { error: "Not found" });
          return;
        }

        // --- Platform superuser: language + dictionary management ------------------------------

        if (url.pathname === "/bridge/platform/languages") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listAllLanguagesForWeb } = await import("./webLanguage.js");
            sendJson(res, 200, { ok: true, languages: await listAllLanguagesForWeb() });
            return;
          }
          if (req.method === "POST") {
            let body: { userId?: string; code?: unknown; name?: unknown; flag?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            if (typeof body.code !== "string" || typeof body.name !== "string") {
              sendJson(res, 400, { error: "code and name are required." });
              return;
            }
            const { createLanguageForWeb } = await import("./webLanguage.js");
            const result = await createLanguageForWeb(body.code, body.name, typeof body.flag === "string" ? body.flag : "");
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true, language: result.language });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformLanguageMatch = /^\/bridge\/platform\/languages\/([a-z0-9-]+)$/.exec(url.pathname);
        if (platformLanguageMatch && (req.method === "PATCH" || req.method === "DELETE")) {
          let body: { userId?: string; name?: unknown; flag?: unknown; enabled?: unknown };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const code = platformLanguageMatch[1]!;

          if (req.method === "DELETE") {
            const { deleteLanguageForWeb } = await import("./webLanguage.js");
            const result = await deleteLanguageForWeb(code);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          const { updateLanguageForWeb } = await import("./webLanguage.js");
          const result = await updateLanguageForWeb(code, {
            ...(typeof body.name === "string" ? { name: body.name } : {}),
            ...(typeof body.flag === "string" ? { flag: body.flag } : {}),
            ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          });
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        const platformTranslationsMatch = /^\/bridge\/platform\/languages\/([a-z0-9-]+)\/translations$/.exec(url.pathname);
        if (platformTranslationsMatch) {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listTranslationsForWeb } = await import("./webLanguage.js");
            sendJson(res, 200, { ok: true, entries: await listTranslationsForWeb(platformTranslationsMatch[1]!) });
            return;
          }
          if (req.method === "PUT") {
            let body: { userId?: string; key?: unknown; value?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            if (typeof body.key !== "string" || typeof body.value !== "string") {
              sendJson(res, 400, { error: "key and value are required." });
              return;
            }
            const { setTranslationForWeb } = await import("./webLanguage.js");
            const result = await setTranslationForWeb(platformTranslationsMatch[1]!, body.key, body.value);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformTranslationMatch = /^\/bridge\/platform\/languages\/([a-z0-9-]+)\/translations\/(.+)$/.exec(url.pathname);
        if (platformTranslationMatch && req.method === "DELETE") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { deleteTranslationForWeb } = await import("./webLanguage.js");
          await deleteTranslationForWeb(platformTranslationMatch[1]!, decodeURIComponent(platformTranslationMatch[2]!));
          sendJson(res, 200, { ok: true });
          return;
        }

        const platformTranslateAllMatch = /^\/bridge\/platform\/languages\/([a-z0-9-]+)\/translate-all$/.exec(url.pathname);
        if (platformTranslateAllMatch && req.method === "GET") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { getBulkTranslateStatusForWeb } = await import("./webLanguage.js");
          sendJson(res, 200, { ok: true, status: getBulkTranslateStatusForWeb(platformTranslateAllMatch[1]!) });
          return;
        }
        if (platformTranslateAllMatch && req.method === "POST") {
          let body: { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { startBulkTranslateForWeb } = await import("./webLanguage.js");
          const result = startBulkTranslateForWeb(platformTranslateAllMatch[1]!);
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (ttsVoiceMatch && req.method === "GET") {
          const { getTtsVoiceForWeb } = await import("./webTts.js");
          sendJson(res, 200, { ok: true, ...(await getTtsVoiceForWeb(ttsVoiceMatch[1]!)) });
          return;
        }

        if (ttsVoiceMatch && req.method === "PUT") {
          let body: { voice?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (typeof body.voice !== "string" || !body.voice.trim()) {
            sendJson(res, 400, { error: "voice is required." });
            return;
          }
          const { setTtsVoiceForWeb } = await import("./webTts.js");
          const result = await setTtsVoiceForWeb(ttsVoiceMatch[1]!, body.voice.trim());
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/switch/bots") {
          const { getSwitchBots } = await import("./webSwitch.js");
          sendJson(res, 200, { ok: true, bots: await getSwitchBots(client, null) });
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/bluesky/oauth/documents") {
          const { getBridgeBlueskyOauthDocuments } = await import("./bluesky.js");
          const result = await getBridgeBlueskyOauthDocuments();
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true, metadata: result.metadata, jwks: result.jwks });
          return;
        }

        if (blueskyAccountMatch && req.method === "GET") {
          const { getBridgeBlueskyAccount } = await import("./bluesky.js");
          sendJson(res, 200, await getBridgeBlueskyAccount(blueskyAccountMatch[1]!));
          return;
        }

        if (blueskyAccountMatch && req.method === "DELETE") {
          const { disconnectBridgeBlueskyAccount } = await import("./bluesky.js");
          sendJson(res, 200, await disconnectBridgeBlueskyAccount(blueskyAccountMatch[1]!));
          return;
        }

        if ((blueskyAuthorizeMatch || blueskyCallbackMatch) && req.method === "POST") {
          let body: { handle?: unknown; params?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const bluesky = await import("./bluesky.js");
          let result;
          if (blueskyAuthorizeMatch) {
            if (typeof body.handle !== "string" || !body.handle.trim()) {
              sendJson(res, 400, { error: "handle is required." });
              return;
            }
            result = await bluesky.startBridgeBlueskyConnect(blueskyAuthorizeMatch[1]!, body.handle.trim());
          } else {
            const params = body.params;
            if (!params || typeof params !== "object" || Array.isArray(params)) {
              sendJson(res, 400, { error: "params is required." });
              return;
            }
            const flat = Object.fromEntries(
              Object.entries(params as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            );
            result = await bluesky.completeBridgeBlueskyConnect(blueskyCallbackMatch![1]!, flat);
          }
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (storeVoteMatch && req.method === "POST") {
          let body: { userId?: unknown; votedAt?: unknown; topggVoteId?: unknown; weight?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const votedAt = typeof body.votedAt === "string" ? new Date(body.votedAt) : new Date();
          if (typeof body.userId !== "string" || !/^\d{15,25}$/.test(body.userId) || !Number.isFinite(votedAt.getTime())) {
            sendJson(res, 400, { error: "userId and a valid votedAt are required." });
            return;
          }
          const { recordWebhookVote } = await import("./webStore.js");
          sendJson(res, 200, {
            ok: true,
            ...recordWebhookVote({
              userId: body.userId,
              votedAt,
              topggVoteId: typeof body.topggVoteId === "string" ? body.topggVoteId : null,
              weight: typeof body.weight === "number" ? body.weight : 1,
            }),
          });
          return;
        }

        // --- Dreamliner Store catalog -------------------------------------------------------------

        if (storeCatalogMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // The product list itself is cached in memory (30s, dropped on every admin write).
          const { getStoreCatalog } = await import("../core/store/products.js");
          sendJson(res, 200, getStoreCatalog());
          return;
        }

        // Product art: public, addressed by its unguessable id, and only ever a PNG the bot re-encoded.
        if (storeAssetMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { GLOBAL_ASSET_KEY, readPageAsset } = await import("../core/pageAssets.js");
          const buf = readPageAsset(GLOBAL_ASSET_KEY, "store", storeAssetMatch[1]!);
          if (!buf) {
            sendJson(res, 404, { error: "Image not found" });
            return;
          }
          sendBinary(res, 200, buf, "image/png");
          return;
        }

        if (storeAdminProductsMatch || storeAdminAssetsMatch || storeAdminGrantMatch) {
          let body: Record<string, unknown> = {};
          if (req.method !== "GET") {
            try {
              const parsedBody = JSON.parse((await readBody(req)) || "{}") as unknown;
              if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) throw new Error("not an object");
              body = parsedBody as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
              return;
            }
          }
          const actorId = (req.method === "GET" ? url.searchParams.get("userId") : typeof body.userId === "string" ? body.userId : "")?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { ok: false, error: "Platform access required." });
            return;
          }

          if (storeAdminAssetsMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, error: "Method not allowed" });
              return;
            }
            const assetKinds = ["card", "hero"];
            if (typeof body.imageBase64 !== "string" || typeof body.kind !== "string" || !assetKinds.includes(body.kind)) {
              sendJson(res, 400, { ok: false, error: `imageBase64 and kind (${assetKinds.join(", ")}) are required.` });
              return;
            }
            try {
              const { GLOBAL_ASSET_KEY, decodeBase64Upload, registerAssetKeeper, savePageAsset } = await import("../core/pageAssets.js");
              const { referencedStoreAssetIds } = await import("../core/store/products.js");
              registerAssetKeeper("store", referencedStoreAssetIds);
              // Images keep their shape (up to 2000px on the long side).
              const saved = await savePageAsset(GLOBAL_ASSET_KEY, "store", decodeBase64Upload(body.imageBase64));
              log.info(`[store] ${actorId} uploaded a ${body.kind} image (${saved.assetId}).`);
              sendJson(res, 200, { ok: true, assetId: saved.assetId });
            } catch (error) {
              sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Failed to upload image" });
            }
            return;
          }

          if (storeAdminGrantMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, error: "Method not allowed" });
              return;
            }
            const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : "";
            if (!/^\d{15,25}$/.test(targetUserId) || typeof body.amount !== "number") {
              sendJson(res, 400, { ok: false, error: "targetUserId and amount are required." });
              return;
            }
            const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
            const credits = await import("../core/store/credits.js");
            try {
              const result = credits.grantCredits({ actorId, targetUserId, amount: body.amount, note });
              log.info(`[store] ${actorId} granted ${body.amount} credits to ${targetUserId}.`);
              sendJson(res, 200, { ok: true, balance: result.balance });
            } catch (error) {
              if (!(error instanceof credits.StoreGrantError)) throw error;
              sendJson(res, error.status, { ok: false, error: error.message });
            }
            return;
          }

          const products = await import("../core/store/products.js");
          const productId = storeAdminProductsMatch![1];
          const { userId: _actor, ...input } = body;
          try {
            if (!productId && req.method === "GET") {
              sendJson(res, 200, {
                ok: true,
                products: products.listProducts({ includeInactive: true }).map((product) => products.toAdminProductPayload(product)),
              });
              return;
            }
            if (!productId && req.method === "POST") {
              const product = products.createProduct(input, actorId);
              log.info(`[store] ${actorId} created store product ${product.id}.`);
              sendJson(res, 200, { ok: true, product: products.toAdminProductPayload(product) });
              return;
            }
            if (productId && req.method === "PATCH") {
              const product = products.updateProduct(productId, input, actorId);
              if (!product) {
                sendJson(res, 404, { ok: false, error: "That product doesn't exist." });
                return;
              }
              log.info(`[store] ${actorId} updated store product ${product.id}.`);
              sendJson(res, 200, { ok: true, product: products.toAdminProductPayload(product) });
              return;
            }
          } catch (error) {
            if (error instanceof products.StoreProductInputError) {
              sendJson(res, 400, { ok: false, error: error.message, ...(error.field ? { field: error.field } : {}) });
              return;
            }
            throw error;
          }
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }

        // Premium gift links (oneGifts.ts, contract docs/one-gifts.md). Creating, listing and
        // revoking are superuser only; lookup and redeem serve the website's claim window, with the
        // signed-in user's id from its session.
        if (url.pathname === "/bridge/one/gifts/lookup" || url.pathname === "/bridge/one/gifts/redeem") {
          const gifts = await import("./oneGifts.js");
          const { giftRateLimit } = await import("./rateLimit.js");
          const isLookup = url.pathname.endsWith("/lookup");
          if (req.method !== (isLookup ? "GET" : "POST")) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          if (!isLookup) {
            try {
              body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const rawCode = isLookup ? url.searchParams.get("code") : body.code;
          const rawUser = isLookup ? url.searchParams.get("userId") : body.userId;
          const code = gifts.normaliseGiftCode(rawCode);
          const giftUserId = typeof rawUser === "string" && /^\d{15,22}$/.test(rawUser.trim()) ? rawUser.trim() : null;
          const codeKey = code ? gifts.hashGiftCode(code) : "invalid";
          const wait = giftRateLimit(isLookup ? "lookup" : "redeem", giftUserId, codeKey);
          if (wait !== null) {
            res.setHeader("Retry-After", String(wait));
            sendJson(res, 429, { error: `Too many requests. Try again in ${wait}s.`, retryAfter: wait });
            return;
          }
          if (isLookup) {
            sendJson(res, 200, gifts.lookupGift(code, giftUserId));
            return;
          }
          const giftGuildId = typeof body.guildId === "string" && /^\d{15,22}$/.test(body.guildId) ? body.guildId : null;
          if (!giftUserId || !giftGuildId) {
            sendJson(res, 400, { error: "Sign in and pick a server.", code: "invalid_input" });
            return;
          }
          if (!code) {
            sendJson(res, 404, { error: "That gift link doesn't exist.", code: "not_found" });
            return;
          }
          const result = await gifts.redeemGift(client, { code, userId: giftUserId, guildId: giftGuildId });
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          (await import("./responseCache.js")).markCachedStale("bridge-status");
          sendJson(res, 200, result);
          return;
        }

        const giftRevokeMatch = /^\/bridge\/one\/gifts\/([0-9a-f-]{36})\/revoke$/.exec(url.pathname);
        if (url.pathname === "/bridge/one/gifts" || giftRevokeMatch) {
          const gifts = await import("./oneGifts.js");
          if (req.method === "GET" && !giftRevokeMatch) {
            const requesterId = url.searchParams.get("actorId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            sendJson(res, 200, { gifts: gifts.listGiftLinks() });
            return;
          }
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = typeof body.actorId === "string" ? body.actorId.trim() : "";
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          if (giftRevokeMatch) {
            const gift = gifts.revokeGiftLink(giftRevokeMatch[1]!);
            if (!gift) {
              sendJson(res, 404, { error: "Gift link not found." });
              return;
            }
            sendJson(res, 200, { ok: true, gift });
            return;
          }
          const created = gifts.createGiftLink(actorId, body);
          if (!created.ok) {
            sendJson(res, created.status, { error: created.error });
            return;
          }
          sendJson(res, 200, { gift: created.gift, code: created.code });
          return;
        }

        // Premium on the web (Stripe; webOneBilling.ts). The website verifies each webhook and
        // forwards a fresh subscription snapshot; the bot never holds a Stripe key.
        if (url.pathname === "/bridge/billing/stripe/sync") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const { syncStripeSubscription } = await import("./webOneBilling.js");
          const result = await syncStripeSubscription(client, body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          // Server lists show One badges from the status snapshot: refresh it on the next read.
          (await import("./responseCache.js")).markCachedStale("bridge-status");
          sendJson(res, 200, result);
          return;
        }

        // The signed-in user's own web subscriptions and seats (id from the site's session).
        const oneBillingMatch = /^\/bridge\/users\/(\d{15,22})\/billing\/one(?:\/(customer|session)|\/seats\/(\d{1,12}))?$/.exec(url.pathname);
        if (oneBillingMatch) {
          const billingUserId = oneBillingMatch[1]!;
          const billing = await import("./webOneBilling.js");
          if (!oneBillingMatch[2] && !oneBillingMatch[3]) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            sendJson(res, 200, { ok: true, ...billing.getWebOneBilling(client, billingUserId) });
            return;
          }
          if (oneBillingMatch[3] && req.method === "DELETE") {
            const result = billing.unassignWebOneSeat(billingUserId, Number(oneBillingMatch[3]));
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (oneBillingMatch[2] === "customer") {
            const result = billing.linkWebStripeCustomer(billingUserId, body.customerId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (oneBillingMatch[2] === "session") {
            // Asked before every Checkout or Customer Portal session (rate limited per user in
            // rateLimit.ts's "billing" bucket): the user's Stripe customer, if they have one.
            const { getStripeCustomerId } = await import("../core/billing/stripeOne.js");
            sendJson(res, 200, { ok: true, customerId: getStripeCustomerId(billingUserId) });
            return;
          }
          const guildId = typeof body.guildId === "string" && /^\d{15,22}$/.test(body.guildId) ? body.guildId : null;
          if (!guildId) {
            sendJson(res, 400, { error: "Pick a server." });
            return;
          }
          const result = await billing.assignWebOneSeat(client, billingUserId, Number(oneBillingMatch[3]), guildId, body.confirm === true);
          if (!result.ok) {
            sendJson(res, result.status, {
              error: result.error,
              ...("code" in result && result.code ? { code: result.code } : {}),
              ...("retryAt" in result && result.retryAt ? { retryAt: result.retryAt } : {}),
              ...("sources" in result && result.sources ? { sources: result.sources } : {}),
            });
            return;
          }
          // Server lists show One badges from the status snapshot: refresh it on the next read.
          (await import("./responseCache.js")).markCachedStale("bridge-status");
          sendJson(res, 200, result);
          return;
        }

        if (storeMatch) {
          const userId = storeMatch[1]!;
          const action = storeMatch[2];
          const store = await import("./webStore.js");
          if (!action && req.method === "GET") {
            sendJson(res, 200, store.getWebStoreOverview(client, userId));
            return;
          }
          if (req.method !== "POST" || !action) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (action === "claim") {
            sendJson(res, 200, await store.claimWebStoreVotes(client, userId));
            return;
          }
          if (action === "reminders") {
            if (typeof body.enabled !== "boolean") {
              sendJson(res, 400, { error: "enabled is required." });
              return;
            }
            sendJson(res, 200, store.setWebVoteReminders(client, userId, body.enabled));
            return;
          }
          if (action === "servers") {
            const guildIds = Array.isArray(body.guildIds)
              ? body.guildIds.filter((id): id is string => typeof id === "string" && /^\d{15,25}$/.test(id))
              : [];
            sendJson(res, 200, { servers: await store.listWebStoreServers(client, guildIds, userId) });
            return;
          }
          const { parsePurchaseBody } = await import("../core/store/products.js");
          const parsed = parsePurchaseBody(body);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return;
          }
          const result = await store.purchaseWebStoreProduct(client, userId, parsed);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, ...(result.code ? { code: result.code } : {}) });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (ttsPreviewMatch && req.method === "POST") {
          let body: { voice?: unknown } = {};
          try {
            const raw = await readBody(req);
            if (raw.trim()) body = JSON.parse(raw) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const { synthesizeTtsPreviewForWeb } = await import("./webTts.js");
          const result = await synthesizeTtsPreviewForWeb(
            client,
            ttsPreviewMatch[1]!,
            typeof body.voice === "string" && body.voice.trim() ? body.voice.trim() : undefined,
          );
          if ("error" in result) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendBinary(res, 200, result.wav, "audio/wav");
          return;
        }

        if (profileMatch && req.method === "GET") {
          const userId = profileMatch[1]!;
          const { getUserProfile } = await import("./userProfiles.js");
          sendJson(res, 200, { ok: true, profile: await getUserProfile(userId) });
          return;
        }

        if (profileMatch && req.method === "PUT") {
          let body: {
            accentColor?: unknown;
            bio?: unknown;
            profileVisible?: unknown;
            showTradingCards?: unknown;
            hideServersSection?: unknown;
            showAvatarDecoration?: unknown;
            aviaDashboard?: unknown;
          };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const {
            getUserProfile,
            normalizeAccentColor,
            normalizeBio,
            upsertUserProfileFields,
          } = await import("./userProfiles.js");

          const patch: {
            accentColor?: string | null;
            bio?: string | null;
            profileVisible?: boolean;
            showTradingCards?: boolean;
            hideServersSection?: boolean;
            showAvatarDecoration?: boolean;
            aviaDashboard?: boolean;
          } = {};

          if ("accentColor" in body) {
            const accent = normalizeAccentColor(body.accentColor);
            if (accent === undefined) {
              sendJson(res, 400, { error: "accentColor must be a #RRGGBB hex color or null." });
              return;
            }
            patch.accentColor = accent;
          }
          if ("bio" in body) {
            const bio = normalizeBio(body.bio);
            if (bio === undefined && body.bio !== undefined) {
              sendJson(res, 400, { error: "bio must be a string or null." });
              return;
            }
            patch.bio = bio ?? null;
          }
          if ("profileVisible" in body) {
            if (typeof body.profileVisible !== "boolean") {
              sendJson(res, 400, { error: "profileVisible must be a boolean." });
              return;
            }
            patch.profileVisible = body.profileVisible;
          }
          if ("showTradingCards" in body) {
            if (typeof body.showTradingCards !== "boolean") {
              sendJson(res, 400, { error: "showTradingCards must be a boolean." });
              return;
            }
            patch.showTradingCards = body.showTradingCards;
          }
          if ("hideServersSection" in body) {
            if (typeof body.hideServersSection !== "boolean") {
              sendJson(res, 400, { error: "hideServersSection must be a boolean." });
              return;
            }
            patch.hideServersSection = body.hideServersSection;
          }
          if ("showAvatarDecoration" in body) {
            if (typeof body.showAvatarDecoration !== "boolean") {
              sendJson(res, 400, { error: "showAvatarDecoration must be a boolean." });
              return;
            }
            patch.showAvatarDecoration = body.showAvatarDecoration;
          }
          if ("aviaDashboard" in body) {
            if (typeof body.aviaDashboard !== "boolean") {
              sendJson(res, 400, { error: "aviaDashboard must be a boolean." });
              return;
            }
            patch.aviaDashboard = body.aviaDashboard;
          }

          if (Object.keys(patch).length === 0) {
            sendJson(res, 200, { ok: true, profile: await getUserProfile(profileMatch[1]!) });
            return;
          }
          const profile = await upsertUserProfileFields(profileMatch[1]!, patch);
          // The public profile is served from cache: drop it so the change shows on the next view.
          invalidatePublicProfileCaches(profileMatch[1]!);
          sendJson(res, 200, { ok: true, profile });
          return;
        }

        if (userStatsMatch && req.method === "GET") {
          const { buildUserPersonalStats } = await import("./userStats.js");
          const { cached } = await import("./responseCache.js");
          const stats = await cached(`user-stats:${userStatsMatch[1]!}`, 30_000, () =>
            buildUserPersonalStats(client, userStatsMatch[1]!),
          );
          sendJson(res, 200, { ok: true, stats });
          return;
        }

        if (wrappedMatch && req.method === "GET") {
          const { getWrappedForWeb } = await import("./webWrapped.js");
          const result = await getWrappedForWeb(client, wrappedMatch[1]!, url.searchParams.get("year"), url.searchParams.get("preview") === "1");
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        // Erasure grace period, the server data request portal and superuser deletion.
        if (/^\/bridge\/(users\/\d{15,22}\/(erasure|data-requests)|platform\/data-deletion)/.test(url.pathname)) {
          const { handleDataDeletionRoute } = await import("./dataDeletion.js");
          const result = await handleDataDeletionRoute(client, req.method ?? "GET", url.pathname, url.searchParams, async () => JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>);
          if (result) {
            sendJson(res, result.status, result.body);
            return;
          }
        }

        // Server Ghost Mode (core/privacy/guildGhostMode.ts): Manage Server or above.
        const guildGhostMatch = /^\/bridge\/guilds\/(\d{15,22})\/ghost-mode$/.exec(url.pathname);
        if (guildGhostMatch) {
          const ghostGuild = client.guilds.cache.get(guildGhostMatch[1]!);
          if (!ghostGuild) {
            sendJson(res, 404, { error: "Guild not found (bot is not in that server)." });
            return;
          }
          const method = req.method ?? "GET";
          const body = method === "PUT" ? (JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>) : {};
          const actorId = String(url.searchParams.get("userId") ?? body.userId ?? "").trim();
          if (!/^\d{15,22}$/.test(actorId) || !(await memberCanManage(ghostGuild, actorId))) {
            sendJson(res, 403, { error: "You need Manage Server to change this." });
            return;
          }
          if (method === "GET") {
            sendJson(res, 200, { ok: true, state: getGuildGhostState(ghostGuild.id) });
            return;
          }
          if (method === "PUT") {
            if (typeof body.enabled !== "boolean" || (body.membersCanView !== undefined && typeof body.membersCanView !== "boolean")) {
              sendJson(res, 400, { error: "enabled must be true or false." });
              return;
            }
            const state = setGuildGhostMode(
              ghostGuild.id,
              { enabled: body.enabled, membersCanView: body.membersCanView as boolean | undefined },
              actorId,
            );
            log.info(`Server Ghost Mode ${state.enabled ? "on" : "off"} in ${ghostGuild.id} by ${actorId}`);
            sendJson(res, 200, { ok: true, state });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (deleteDataMatch && req.method === "GET") {
          const { previewUserPersonalData } = await import("./userProfiles.js");
          sendJson(res, 200, {
            ok: true,
            inventory: await previewUserPersonalData(deleteDataMatch[1]!),
          });
          return;
        }

        if (dataExportMatch && req.method === "GET") {
          const { exportUserPersonalData } = await import("./userDataExport.js");
          sendJson(res, 200, {
            ok: true,
            export: await exportUserPersonalData(dataExportMatch[1]!),
          });
          return;
        }

        if (deleteDataMatch && req.method === "DELETE") {
          const { deleteUserPersonalData } = await import("./userProfiles.js");
          const result = await deleteUserPersonalData(deleteDataMatch[1]!);
          sendJson(res, 200, result);
          return;
        }

        // --- Voice clips -----------------------------------------------------------------
        // Not guild-scoped (a clip is owned by a user, not a guild) — same shape as the
        // /bridge/users/:userId/... routes above, but webClips.ts does its own real
        // ownership/privacy checks rather than trusting the path, since audio content is more
        // sensitive than what that thinner convention was built for.

        // The servers a member shares with Dreamliner, worked out by the bot itself (no Discord
        // OAuth token needed), for the website's app windows when Discord's own guild list
        // can't be read. Membership checks are remembered by fetchMemberCached.
        const userGuildsMatch = /^\/bridge\/users\/(\d{15,22})\/guilds$/.exec(url.pathname);
        if (userGuildsMatch && req.method === "GET") {
          const { listMemberGuilds } = await import("./memberGuilds.js");
          sendJson(res, 200, { guilds: await listMemberGuilds(client, userGuildsMatch[1]!) });
          return;
        }

        if (clipsGalleryMatch && req.method === "GET") {
          const { listClipsGallery } = await import("./webClips.js");
          const result = await listClipsGallery(clipsGalleryMatch[1]!);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (musicActiveMatch && req.method === "GET") {
          const { getActiveUserMusicSession } = await import("./webMusic.js");
          sendJson(res, 200, await getActiveUserMusicSession(client, musicActiveMatch[1]!));
          return;
        }

        // --- Saved playlists ---------------------------------------------------------------
        // User-scoped, not guild-scoped (same reasoning as clips above) — a playlist belongs to
        // whoever saved it, independent of any one server.

        if (playlistSearchMatch && req.method === "GET") {
          const { searchForPlaylist } = await import("./webPlaylists.js");
          const q = url.searchParams.get("q")?.trim() ?? "";
          const result = await searchForPlaylist(q);
          if ("error" in result) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (playlistsMatch && req.method === "GET") {
          const { listWebPlaylists } = await import("./webPlaylists.js");
          sendJson(res, 200, { playlists: await listWebPlaylists(playlistsMatch[1]!) });
          return;
        }

        if (playlistsMatch && req.method === "POST") {
          let body: { name?: string; tracks?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (!body.name || !Array.isArray(body.tracks)) {
            sendJson(res, 400, { error: "name and tracks are required" });
            return;
          }
          const { createWebPlaylist } = await import("./webPlaylists.js");
          const result = await createWebPlaylist(playlistsMatch[1]!, body.name, body.tracks as never[]);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (playlistOneMatch && req.method === "GET") {
          const { getWebPlaylist } = await import("./webPlaylists.js");
          const playlist = await getWebPlaylist(playlistOneMatch[1]!, decodeURIComponent(playlistOneMatch[2]!));
          if (!playlist) {
            sendJson(res, 404, { error: "Playlist not found." });
            return;
          }
          sendJson(res, 200, { playlist });
          return;
        }

        if (playlistOneMatch && req.method === "PATCH") {
          let body: { name?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (!body.name) {
            sendJson(res, 400, { error: "name is required" });
            return;
          }
          const { renameWebPlaylist } = await import("./webPlaylists.js");
          const result = await renameWebPlaylist(
            playlistOneMatch[1]!,
            decodeURIComponent(playlistOneMatch[2]!),
            body.name,
          );
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (playlistOneMatch && req.method === "DELETE") {
          const { deleteWebPlaylist } = await import("./webPlaylists.js");
          const result = await deleteWebPlaylist(playlistOneMatch[1]!, decodeURIComponent(playlistOneMatch[2]!));
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (playlistTracksMatch && req.method === "POST") {
          let body: { track?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (!body.track) {
            sendJson(res, 400, { error: "track is required" });
            return;
          }
          const { addWebPlaylistTrack } = await import("./webPlaylists.js");
          const result = await addWebPlaylistTrack(
            playlistTracksMatch[1]!,
            decodeURIComponent(playlistTracksMatch[2]!),
            body.track as never,
          );
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (playlistTrackMatch && req.method === "DELETE") {
          const { removeWebPlaylistTrack } = await import("./webPlaylists.js");
          const result = await removeWebPlaylistTrack(
            playlistTrackMatch[1]!,
            decodeURIComponent(playlistTrackMatch[2]!),
            Number(playlistTrackMatch[3]),
          );
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (guildPublicClipsMatch && req.method === "GET") {
          const guildId = guildPublicClipsMatch[1]!;
          const guild = client.guilds.cache.get(guildId);
          if (!guild) {
            sendJson(res, 404, { error: "Guild not found (bot is not in that server)." });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          // Explore is scoped to servers you share with the bot — being a plain member (not
          // Manage Server) is enough to see the public clips your own server has captured.
          const member = await guild.members.fetch(userId).catch(() => null);
          if (!member) {
            sendJson(res, 403, { error: "You must be a member of this server to see its clips." });
            return;
          }
          const { listGuildPublicClips } = await import("./webClips.js");
          const result = await listGuildPublicClips(guildId, userId);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        // Clips v2: edits, remove-me, waveform, downloads, reactions, views, favourites,
        // collections, transcript search and the recording opt-out (see docs/clips-v2.md).
        {
          const { handleClipsV2Route } = await import("./clipRoutes.js");
          if (await handleClipsV2Route(req, res, url, { sendJson, readBody })) return;
        }

        if (clipVerifyPasswordMatch && req.method === "POST") {
          let body: { password?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (typeof body.password !== "string" || !body.password || body.password.length > 256) {
            sendJson(res, 400, { error: "password is required." });
            return;
          }
          // Guessing a clip's password is capped per clip, whichever IPs the guesses come from.
          const clipKey = clipVerifyPasswordMatch[1]!;
          if (!clipPasswordFailures.check(clipKey)) {
            sendJson(res, 429, { error: "Too many wrong passwords for this clip. Try again in a few minutes." });
            return;
          }
          const { verifyClipPassword } = await import("./webClips.js");
          const result = await verifyClipPassword(clipKey, body.password);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          if (!result.valid) clipPasswordFailures.take(clipKey);
          sendJson(res, 200, result);
          return;
        }

        if (clipMediaMatch && req.method === "GET") {
          const viewerId = url.searchParams.get("viewerId");
          const passwordVerified = url.searchParams.get("passwordVerified") === "true";
          const rangeHeader = req.headers.range;
          const rangeMatch = typeof rangeHeader === "string" ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader) : null;

          const { getClipMedia } = await import("./webClips.js");
          const result = await getClipMedia(
            clipMediaMatch[1]!,
            viewerId,
            passwordVerified,
            rangeMatch ? { start: Number(rangeMatch[1]), end: rangeMatch[2] ? Number(rangeMatch[2]) : Infinity } : undefined,
          );
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          if (result.range) {
            res.writeHead(206, {
              "Content-Type": result.contentType,
              "Content-Length": result.buffer.length,
              "Content-Range": `bytes ${result.range.start}-${result.range.end}/${result.totalSize}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "private, max-age=3600",
            });
            res.end(result.buffer);
            return;
          }
          res.writeHead(200, {
            "Content-Type": result.contentType,
            "Content-Length": result.buffer.length,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
          });
          res.end(result.buffer);
          return;
        }

        if (clipMatch && req.method === "GET") {
          const viewerId = url.searchParams.get("viewerId");
          const passwordVerified = url.searchParams.get("passwordVerified") === "true";
          const { getClip } = await import("./webClips.js");
          const result = await getClip(clipMatch[1]!, viewerId, passwordVerified);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (clipMatch && req.method === "PATCH") {
          let body: {
            userId?: string;
            title?: unknown;
            trimStartMs?: unknown;
            trimEndMs?: unknown;
            privacy?: unknown;
            password?: unknown;
            keepForever?: unknown;
          };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { updateClip } = await import("./webClips.js");
          const result = await updateClip(clipMatch[1]!, userId, {
            title: typeof body.title === "string" ? body.title : undefined,
            trimStartMs: typeof body.trimStartMs === "number" ? body.trimStartMs : undefined,
            trimEndMs: typeof body.trimEndMs === "number" ? body.trimEndMs : undefined,
            privacy: typeof body.privacy === "string" ? (body.privacy as "public" | "password" | "private") : undefined,
            password: typeof body.password === "string" ? body.password : undefined,
            keepForever: typeof body.keepForever === "boolean" ? body.keepForever : undefined,
          });
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (clipMatch && req.method === "DELETE") {
          const userId = url.searchParams.get("userId");
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { deleteClip } = await import("./webClips.js");
          const result = await deleteClip(clipMatch[1]!, userId);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        // --- Public profile / badges ---------------------------------------------------

        // Profiles are never cached bridge-side — always fresh. The website fetches these
        // in parallel (identity first/fast, the rest streamed in as each resolves) rather
        // than blocking the whole page on one combined response.
        const publicProfileMatch = /^\/bridge\/users\/(\d+)\/public-profile$/.exec(url.pathname);
        if (publicProfileMatch && req.method === "GET") {
          const { buildPublicUserProfile } = await import("./userPublicProfile.js");
          const { cached } = await import("./responseCache.js");
          const profile = await cached(`pp:${publicProfileMatch[1]!}:anon`, 30_000, () => buildPublicUserProfile(client, publicProfileMatch[1]!));
          if (!profile) {
            sendJson(res, 404, { error: "User not found." });
            return;
          }
          sendJson(res, 200, { ok: true, profile });
          return;
        }

        const publicProfileIdentityMatch = /^\/bridge\/users\/(\d+)\/public-profile\/identity$/.exec(
          url.pathname,
        );
        if (publicProfileIdentityMatch && req.method === "GET") {
          const { buildPublicProfileIdentity, ProfileBusyError } = await import("./userPublicProfile.js");
          const { cachedSwr, invalidateCached } = await import("./responseCache.js");
          // Viewer-aware (Ghost Mode, core/privacy): one cache entry per viewer, dropped on any
          // Ghost Mode change (see onGhostModeChange below).
          const viewerId = profileViewerId(url);
          const key = `pp-id:${publicProfileIdentityMatch[1]!}:${viewerId ?? "anon"}`;
          // Fresh for a minute, then served instantly from memory while it refreshes in the
          // background: a profile view never waits on Discord after the first one.
          let identity;
          try {
            identity = await cachedSwr(key, 60_000, 6 * 60 * 60_000, () => buildPublicProfileIdentity(client, publicProfileIdentityMatch[1]!, viewerId));
          } catch (error) {
            if (error instanceof ProfileBusyError) {
              sendJson(res, 503, { error: error.message, retry: true });
              return;
            }
            throw error;
          }
          if (!identity) {
            invalidateCached(key); // "not found" isn't remembered

            sendJson(res, 404, { error: "User not found." });
            return;
          }
          sendJson(res, 200, { ok: true, identity });
          return;
        }

        const publicProfileStatsMatch = /^\/bridge\/users\/(\d+)\/public-profile\/stats$/.exec(
          url.pathname,
        );
        if (publicProfileStatsMatch && req.method === "GET") {
          const { buildPublicProfileStats } = await import("./userPublicProfile.js");
          const { cached } = await import("./responseCache.js");
          const viewerId = profileViewerId(url);
          const stats = await cached(`pp-stats:${publicProfileStatsMatch[1]!}:${viewerId ?? "anon"}`, 30_000, async () => buildPublicProfileStats(publicProfileStatsMatch[1]!, viewerId));
          sendJson(res, 200, { ok: true, stats });
          return;
        }

        const publicProfileActivityMatch = /^\/bridge\/users\/(\d+)\/public-profile\/activity$/.exec(
          url.pathname,
        );
        if (publicProfileActivityMatch && req.method === "GET") {
          const { buildPublicProfileActivity } = await import("./userPublicProfile.js");
          const { cached } = await import("./responseCache.js");
          const viewerId = profileViewerId(url);
          const daily = await cached(`pp-act:${publicProfileActivityMatch[1]!}:${viewerId ?? "anon"}`, 60_000, async () => buildPublicProfileActivity(publicProfileActivityMatch[1]!, viewerId));
          sendJson(res, 200, { ok: true, daily });
          return;
        }

        const publicProfileHoursMatch = /^\/bridge\/users\/(\d+)\/public-profile\/hours$/.exec(
          url.pathname,
        );
        if (publicProfileHoursMatch && req.method === "GET") {
          const { buildPublicProfileHours } = await import("./userPublicProfile.js");
          const { cached } = await import("./responseCache.js");
          const viewerId = profileViewerId(url);
          const activeHoursUtc = await cached(`pp-hours:${publicProfileHoursMatch[1]!}:${viewerId ?? "anon"}`, 60_000, async () => buildPublicProfileHours(publicProfileHoursMatch[1]!, viewerId));
          sendJson(res, 200, { ok: true, activeHoursUtc });
          return;
        }

        const publicProfileServersMatch = /^\/bridge\/users\/(\d+)\/public-profile\/servers$/.exec(
          url.pathname,
        );
        if (publicProfileServersMatch && req.method === "GET") {
          const { buildPublicProfileServers } = await import("./userPublicProfile.js");
          const { cached } = await import("./responseCache.js");
          const viewerId = profileViewerId(url);
          const guilds = await cached(`pp-servers:${publicProfileServersMatch[1]!}:${viewerId ?? "anon"}`, 60_000, () => buildPublicProfileServers(client, publicProfileServersMatch[1]!, viewerId));
          sendJson(res, 200, { ok: true, guilds });
          return;
        }

        // Plane cards and Pilot Rank are no longer shown on profiles (the Hangar keeps them).

        // The Hangar (plane cards), user-scoped: the website passes the signed-in user's id in the
        // path. Contract: docs/hangar-bridge.md. Rate limited per user (see rateLimit.ts).
        const userHangarMatch = /^\/bridge\/users\/(\d{15,22})\/hangar(?:\/(.*))?$/.exec(url.pathname);
        if (userHangarMatch) {
          const { handleUserHangar } = await import("./webHangar.js");
          const hangarUserId = userHangarMatch[1]!;
          let cachedBody: Record<string, unknown> | null = null;
          const result = await handleUserHangar({
            client,
            userId: hangarUserId,
            rest: (userHangarMatch[2] ?? "").replace(/\/+$/, ""),
            method: req.method ?? "GET",
            query: url.searchParams,
            isSuperuser: isDashboardSuperuser(hangarUserId),
            readJson: async () => {
              if (cachedBody) return cachedBody;
              const raw = await readBody(req);
              let parsed: unknown = {};
              try {
                parsed = raw ? JSON.parse(raw) : {};
              } catch {
                parsed = null;
              }
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                const { hangarError } = await import("../plugins/economy/hangar/errors.js");
                throw hangarError("invalid", "Invalid JSON body");
              }
              cachedBody = parsed as Record<string, unknown>;
              return cachedBody;
            },
          });
          if ("binary" in result) sendBinary(res, result.status, result.binary, result.contentType);
          else sendJson(res, result.status, result.body);
          return;
        }

        // Rendered card faces (PNG): one copy with its serial, or a card type at a livery/level.
        const hangarRenderMatch = /^\/bridge\/hangar\/render\/(copy|type)\/(\d{1,12})(?:\.png)?$/.exec(url.pathname);
        if (hangarRenderMatch && req.method === "GET") {
          const { handleHangarRender } = await import("./webHangar.js");
          const result = await handleHangarRender(hangarRenderMatch[1] as "copy" | "type", Number(hangarRenderMatch[2]), url.searchParams);
          if ("binary" in result) sendBinary(res, result.status, result.binary, result.contentType);
          else sendJson(res, result.status, result.body);
          return;
        }

        // Public card catalog (not per-user) — used for marketing pages, e.g. the homepage's
        // decorative card stack, which just wants a handful of real card images to show off.
        const planeCardCatalogMatch = url.pathname === "/bridge/plane-cards/catalog";
        if (planeCardCatalogMatch && req.method === "GET") {
          const { listPublicPlaneCardCatalog } = await import("./planeCards.js");
          const limitRaw = Number(url.searchParams.get("limit"));
          const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : undefined;
          const cards = listPublicPlaneCardCatalog({ limit });
          sendJson(res, 200, { ok: true, cards });
          return;
        }

        // Every badge anyone can earn, with its tiers, what they take and how rare each is: the
        // badge window's tier rows and its "Discover" list. Public, like the info route below.
        if (url.pathname === "/bridge/progression-badges/catalog" && req.method === "GET") {
          const { listPublicBadgeCatalog } = await import("../core/progressionBadges/index.js");
          sendJson(res, 200, { ok: true, badges: await listPublicBadgeCatalog(client) });
          return;
        }

        // Everything about one progression badge (every tier, what it takes, how many hold it), for
        // the badge modal on the site. Public: it describes the badge, not any one user.
        const progressionBadgeInfoMatch = /^\/bridge\/progression-badges\/info\/([a-z0-9_]{2,32})$/.exec(url.pathname);
        if (progressionBadgeInfoMatch && req.method === "GET") {
          const { getPublicBadgeInfo } = await import("../core/progressionBadges/index.js");
          const badge = await getPublicBadgeInfo(client, progressionBadgeInfoMatch[1]!);
          if (!badge) {
            sendJson(res, 404, { error: "Badge not found." });
            return;
          }
          sendJson(res, 200, { ok: true, badge });
          return;
        }

        // Progression badge art: dashboard uploads ("t/<tierId>") or built-in files from
        // assets/badges/progression/. Only known tiers and files the folder scan found are served,
        // so the key can't point anywhere else.
        const progressionBadgeImageMatch = /^\/bridge\/progression-badges\/image\/(.+)$/.exec(url.pathname);
        if (progressionBadgeImageMatch && req.method === "GET") {
          const { loadBadgeImage } = await import("../core/progressionBadges/index.js");
          const image = await loadBadgeImage(decodeURIComponent(progressionBadgeImageMatch[1]!)).catch(() => null);
          if (!image) {
            sendJson(res, 404, { error: "Image not found." });
            return;
          }
          sendBinary(res, 200, image.buffer, image.contentType);
          return;
        }

        // Plane/airline trading card art. Not per-guild, not per-user — the same public art
        // file (assets/planes/<imageKey>) backs every card of that type across the whole bot.
        const planeCardImageMatch = /^\/bridge\/plane-cards\/image\/([^/]+)$/.exec(url.pathname);
        if (planeCardImageMatch && req.method === "GET") {
          const { isValidImageKey, planeImagePath } = await import(
            "../plugins/economy/functions/images.js"
          );
          const imageKey = decodeURIComponent(planeCardImageMatch[1]!);
          if (!isValidImageKey(imageKey)) {
            sendJson(res, 400, { error: "Invalid image key." });
            return;
          }
          const path = planeImagePath(imageKey)!;
          let buf: Buffer;
          try {
            buf = await (await import("node:fs/promises")).readFile(path);
          } catch {
            sendJson(res, 404, { error: "Image not found." });
            return;
          }
          const ext = imageKey.slice(imageKey.lastIndexOf(".") + 1).toLowerCase();
          const contentType =
            ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg";
          sendBinary(res, 200, buf, contentType);
          return;
        }

        // --- Plane/airline card catalog admin (platform superusers only) -------------------

        if (url.pathname === "/bridge/platform/plane-cards/images") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { listPlaneCardImageFiles } = await import("./planeCards.js");
          sendJson(res, 200, { ok: true, files: listPlaneCardImageFiles() });
          return;
        }

        // Card art upload (base64 PNG/JPEG/WebP/GIF, 4MB max) into assets/planes/. "images" in the
        // path puts it in the upload rate-limit bucket.
        if (url.pathname === "/bridge/platform/plane-cards/images/upload") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: string; imageBase64?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              sendJson(res, 413, { error: "That upload is too large." });
              return;
            }
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { uploadPlaneCardArt } = await import("./planeCards.js");
          try {
            sendJson(res, 200, { ok: true, ...(await uploadPlaneCardArt(body.imageBase64)) });
          } catch (error) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : "Upload failed." });
          }
          return;
        }

        // Hangar admin: sets, pack tiers (+ odds preview) and the economy health panel.
        const platformHangarMatch = /^\/bridge\/platform\/plane-cards\/((?:sets|packs|health)(?:\/[a-z0-9_]{1,40}){0,2})$/.exec(url.pathname);
        if (platformHangarMatch) {
          let body: Record<string, unknown> = {};
          if (req.method !== "GET") {
            try {
              const raw = await readBody(req);
              const parsed = raw ? (JSON.parse(raw) as unknown) : {};
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
              body = parsed as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const actorId = (req.method === "GET" ? url.searchParams.get("userId") : typeof body.userId === "string" ? body.userId : "")?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { handlePlatformHangar } = await import("./webHangar.js");
          const { userId: _actor, ...rest } = body;
          const result = await handlePlatformHangar({ rest: platformHangarMatch[1]!, method: req.method ?? "GET", query: url.searchParams, body: rest });
          if ("binary" in result) sendBinary(res, result.status, result.binary, result.contentType);
          else sendJson(res, result.status, result.body);
          return;
        }

        if (url.pathname === "/bridge/platform/plane-cards") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listAdminPlaneCards } = await import("./planeCards.js");
            sendJson(res, 200, { ok: true, cards: listAdminPlaneCards() });
            return;
          }
          if (req.method === "POST") {
            let body: Record<string, unknown> & { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { createAdminPlaneCard } = await import("./planeCards.js");
            try {
              const card = createAdminPlaneCard({
                key: body.key,
                name: body.name,
                cardType: body.cardType,
                subtitle: body.subtitle,
                rarity: body.rarity,
                imageKey: body.imageKey,
                safety: body.safety,
                speed: body.speed,
                agility: body.agility,
                passengerCount: body.passengerCount,
                reputation: body.reputation,
                fleetSize: body.fleetSize,
                destinations: body.destinations,
                printRun: body.printRun,
                createdBy: actorId,
              });
              sendJson(res, 200, { ok: true, card });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to create card." });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformPlaneCardMatch = /^\/bridge\/platform\/plane-cards\/(\d+)$/.exec(url.pathname);
        if (platformPlaneCardMatch && (req.method === "PUT" || req.method === "DELETE")) {
          let body: Record<string, unknown> & { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const cardId = Number(platformPlaneCardMatch[1]);

          if (req.method === "DELETE") {
            const { disableAdminPlaneCard } = await import("./planeCards.js");
            try {
              const card = disableAdminPlaneCard(cardId);
              sendJson(res, 200, { ok: true, card });
            } catch (error) {
              sendJson(res, 404, { error: error instanceof Error ? error.message : "Card not found." });
            }
            return;
          }

          const { updateAdminPlaneCard } = await import("./planeCards.js");
          try {
            const card = updateAdminPlaneCard(cardId, {
              name: body.name,
              subtitle: body.subtitle,
              rarity: body.rarity,
              imageKey: body.imageKey,
              enabled: body.enabled,
              speed: body.speed,
              agility: body.agility,
              passengerCount: body.passengerCount,
              reputation: body.reputation,
              fleetSize: body.fleetSize,
              destinations: body.destinations,
              safety: body.safety,
              printRun: body.printRun,
              retired: body.retired,
            });
            sendJson(res, 200, { ok: true, card });
          } catch (error) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to update card." });
          }
          return;
        }

        const userLookupMatch = /^\/bridge\/users\/(\d+)\/lookup$/.exec(url.pathname);
        if (userLookupMatch && req.method === "GET") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { lookupDiscordUser } = await import("./userPublicProfile.js");
          const user = await lookupDiscordUser(client, userLookupMatch[1]!);
          if (!user) {
            sendJson(res, 404, { error: "Discord user not found." });
            return;
          }
          sendJson(res, 200, { ok: true, user });
          return;
        }

        // Legacy platform badges are retired: progression badges are the only ones shown or
        // assigned. The rows are kept (nothing is deleted), so reads answer empty and every write,
        // assignment or display change is refused.
        if (/^\/bridge\/users\/\d+\/badges(\/\d+|\/display)?$/.test(url.pathname)) {
          if (req.method === "GET" || (req.method === "PUT" && url.pathname.endsWith("/display"))) {
            sendJson(res, 200, { ok: true, badges: [] });
            return;
          }
          sendJson(res, 410, { error: "Legacy badges have been retired. Use progression badges instead." });
          return;
        }
        if (/^\/bridge\/platform\/badges(\/\d+)?$/.test(url.pathname) && req.method !== "GET") {
          sendJson(res, 410, { error: "Legacy badges have been retired. Use progression badges instead." });
          return;
        }

        const ownedBadgesMatch = /^\/bridge\/users\/(\d+)\/badges$/.exec(url.pathname);
        if (ownedBadgesMatch && req.method === "GET") {
          const { listUserBadges } = await import("./userBadges.js");
          sendJson(res, 200, { ok: true, badges: await listUserBadges(ownedBadgesMatch[1]!) });
          return;
        }
        if (ownedBadgesMatch && req.method === "POST") {
          let body: { badgeId?: unknown; userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const badgeId = Number(body.badgeId);
          if (!Number.isInteger(badgeId)) {
            sendJson(res, 400, { error: "badgeId must be an integer." });
            return;
          }
          const { assignBadge } = await import("./userBadges.js");
          const badges = await assignBadge(ownedBadgesMatch[1]!, badgeId, actorId);
          sendJson(res, 200, { ok: true, badges });
          return;
        }

        // Progression badges on the user's own settings page: everything they hold, and which to hide.
        const ownProgressionMatch = /^\/bridge\/users\/(\d+)\/progression-badges(\/hidden)?$/.exec(url.pathname);
        if (ownProgressionMatch && !ownProgressionMatch[2] && req.method === "GET") {
          const { getProgressionBadges } = await import("../core/progressionBadges/index.js");
          const badges = await getProgressionBadges(client, ownProgressionMatch[1]!, { includeHidden: true });
          sendJson(res, 200, { ok: true, badges });
          return;
        }
        if (ownProgressionMatch && ownProgressionMatch[2] && req.method === "PUT") {
          let body: { hiddenKeys?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (!Array.isArray(body.hiddenKeys) || body.hiddenKeys.some((key) => typeof key !== "string")) {
            sendJson(res, 400, { error: "hiddenKeys must be an array of badge keys." });
            return;
          }
          const { getProgressionBadges } = await import("../core/progressionBadges/index.js");
          const { setHiddenBadges } = await import("../core/progressionBadges/store.js");
          setHiddenBadges(ownProgressionMatch[1]!, body.hiddenKeys as string[]);
          const badges = await getProgressionBadges(client, ownProgressionMatch[1]!, { includeHidden: true });
          sendJson(res, 200, { ok: true, badges });
          return;
        }

        const userBadgeMatch = /^\/bridge\/users\/(\d+)\/badges\/(\d+)$/.exec(url.pathname);
        if (userBadgeMatch && req.method === "DELETE") {
          let body: { userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { unassignBadge } = await import("./userBadges.js");
          const badges = await unassignBadge(userBadgeMatch[1]!, Number(userBadgeMatch[2]));
          sendJson(res, 200, { ok: true, badges });
          return;
        }

        const badgeDisplayMatch = /^\/bridge\/users\/(\d+)\/badges\/display$/.exec(url.pathname);
        if (badgeDisplayMatch && req.method === "PUT") {
          let body: { badgeIds?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          if (!Array.isArray(body.badgeIds) || body.badgeIds.some((id) => typeof id !== "number")) {
            sendJson(res, 400, { error: "badgeIds must be an array of numbers." });
            return;
          }
          const { setDisplayedBadges } = await import("./userBadges.js");
          const badges = await setDisplayedBadges(badgeDisplayMatch[1]!, body.badgeIds as number[]);
          sendJson(res, 200, { ok: true, badges });
          return;
        }

        // --- Progression badges (platform superusers only) ---------------------------------------
        // GET carries the requester in ?userId=, writes carry it as `userId` in the JSON body.

        if (url.pathname.startsWith("/bridge/platform/progression-badges")) {
          const pb = await import("../core/progressionBadges/index.js");
          const pbStore = await import("../core/progressionBadges/store.js");
          let body: Record<string, unknown> = {};
          if (req.method !== "GET") {
            try {
              body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const actorId = String((req.method === "GET" ? url.searchParams.get("userId") : body.userId) ?? "").trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const fail = (error: unknown, fallback: string) => {
            if (error instanceof pbStore.BadgeInputError) sendJson(res, 400, { error: error.message });
            else {
              log.error(`[progression badges] ${fallback}:`, error);
              sendJson(res, 500, { error: fallback });
            }
          };
          const path = url.pathname.slice("/bridge/platform/progression-badges".length);

          if (path === "" && req.method === "GET") {
            sendJson(res, 200, { ok: true, ...(await pb.listAdminBadges(client)) });
            return;
          }
          if (path === "" && req.method === "POST") {
            try {
              const id = await pbStore.createStoredBadge(body.badge as Parameters<typeof pbStore.createStoredBadge>[0], actorId, pb.BUILT_IN_KEYS);
              sendJson(res, 200, { ok: true, id, ...(await pb.listAdminBadges(client)) });
            } catch (error) {
              fail(error, "Failed to create badge.");
            }
            return;
          }
          if (path === "/order" && req.method === "PUT") {
            const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
            pbStore.reorderStoredBadges(ids);
            sendJson(res, 200, { ok: true, ...(await pb.listAdminBadges(client)) });
            return;
          }
          const badgeMatch = /^\/(\d+)$/.exec(path);
          if (badgeMatch) {
            const id = Number(badgeMatch[1]);
            try {
              let found: boolean;
              if (req.method === "PUT") found = await pbStore.updateStoredBadge(id, body.badge as Parameters<typeof pbStore.createStoredBadge>[0]);
              else if (req.method === "PATCH") found = pbStore.setStoredBadgeEnabled(id, body.enabled !== false);
              else if (req.method === "DELETE") found = pbStore.deleteStoredBadge(id);
              else {
                sendJson(res, 405, { error: "Method not allowed" });
                return;
              }
              if (!found) {
                sendJson(res, 404, { error: "Badge not found." });
                return;
              }
              sendJson(res, 200, { ok: true, ...(await pb.listAdminBadges(client)) });
            } catch (error) {
              fail(error, "Failed to save badge.");
            }
            return;
          }
          const userMatch = /^\/users\/(\d{15,22})(?:\/([a-z0-9_]{2,32}))?$/.exec(path);
          if (userMatch) {
            const targetId = userMatch[1]!;
            const badgeKey = userMatch[2];
            if (!badgeKey && req.method === "GET") {
              sendJson(res, 200, { ok: true, ...(await pb.getAdminUserBadges(client, targetId)) });
              return;
            }
            if (badgeKey && req.method === "PUT") {
              const stored = (await pbStore.listStoredBadges()).find((badge) => badge.key === badgeKey);
              if (!stored && !pb.BUILT_IN_KEYS.includes(badgeKey)) {
                sendJson(res, 404, { error: "Badge not found." });
                return;
              }
              const tiers = stored?.tiers.length ?? 1;
              const tier = tiers > 1 ? Math.min(Math.max(Math.floor(Number(body.tier) || 1), 1), tiers) : null;
              pbStore.grantBadge(targetId, badgeKey, tier, actorId);
              sendJson(res, 200, { ok: true, ...(await pb.getAdminUserBadges(client, targetId)) });
              return;
            }
            if (badgeKey && req.method === "DELETE") {
              pbStore.revokeBadge(targetId, badgeKey);
              sendJson(res, 200, { ok: true, ...(await pb.getAdminUserBadges(client, targetId)) });
              return;
            }
          }
          sendJson(res, 404, { error: "Not found" });
          return;
        }

        const radioIconMatch = /^\/bridge\/radios\/([a-z0-9]{8,32})\/icon$/.exec(url.pathname);
        const radioArtworkMatch = /^\/bridge\/radios\/([a-z0-9]{8,32})\/tracks\/([a-z0-9]{8,32})\/artwork$/.exec(url.pathname);
        if ((radioIconMatch || radioArtworkMatch) && req.method === "GET") {
          const { readRadioIcon, readRadioArtwork } = await import("./webRadio.js");
          const buf = radioIconMatch
            ? await readRadioIcon(radioIconMatch[1]!)
            : await readRadioArtwork(radioArtworkMatch![1]!, radioArtworkMatch![2]!);
          if (!buf) {
            sendJson(res, 404, { error: "Image not found" });
            return;
          }
          sendBinary(res, 200, buf, "image/png");
          return;
        }

        if (url.pathname === "/bridge/platform/radios" || url.pathname.startsWith("/bridge/platform/radios/")) {
          const parts = url.pathname.slice("/bridge/platform/radios".length).split("/").filter(Boolean);
          let body: Record<string, unknown> = {};
          if (req.method !== "GET") {
            try {
              const raw = await readBody(req);
              body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
            } catch (error) {
              if (error instanceof PayloadTooLargeError) {
                sendJson(res, 413, { error: "That upload is too large." });
                return;
              }
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const actorId = ((req.method === "GET" ? url.searchParams.get("userId") : typeof body.userId === "string" ? body.userId : "") ?? "").trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const radio = await import("./webRadio.js");
          const reply = (result: { ok: true } | { ok: false; status: number; error: string }) => {
            if (result.ok) sendJson(res, 200, result);
            else sendJson(res, result.status, { error: result.error });
          };
          const [stationId, section, subId, action] = parts;
          if (stationId && !/^[a-z0-9]{8,32}$/.test(stationId)) {
            sendJson(res, 404, { error: "Station not found." });
            return;
          }
          if (!stationId) {
            if (req.method === "GET") {
              sendJson(res, 200, { ok: true, ...(await radio.listPlatformRadios()) });
              return;
            }
            if (req.method === "POST") {
              reply(await radio.createPlatformRadio(body, actorId));
              return;
            }
          } else if (!section) {
            if (req.method === "PUT") {
              reply(await radio.updatePlatformRadio(stationId, body));
              return;
            }
            if (req.method === "DELETE") {
              reply(await radio.deletePlatformRadio(stationId));
              return;
            }
          } else if (section === "icon" && !subId && req.method === "POST") {
            reply(await radio.setPlatformRadioIcon(stationId, body.imageBase64));
            return;
          } else if (section === "skip" && !subId && req.method === "POST") {
            reply(await radio.skipPlatformRadio(stationId));
            return;
          } else if (section === "tracks") {
            if (!subId && req.method === "POST") {
              reply(await radio.addPlatformTracks(stationId, body, actorId));
              return;
            }
            if (!subId && req.method === "PUT") {
              reply(await radio.editPlatformTracks(stationId, body));
              return;
            }
            if (subId && !action && req.method === "DELETE") {
              reply(await radio.deletePlatformTrack(stationId, subId));
              return;
            }
          }
          sendJson(res, 404, { error: "Not found" });
          return;
        }

        if (url.pathname === "/bridge/platform/badges") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            // Read-only: the superuser dashboard lists retired badges and how many people hold each.
            const { listBadges } = await import("./badges.js");
            sendJson(res, 200, { ok: true, badges: await listBadges(), retired: true });
            return;
          }
          if (req.method === "POST") {
            let body: {
              userId?: string;
              key?: unknown;
              name?: unknown;
              description?: unknown;
              icon?: unknown;
              iconImage?: unknown;
              colorHex?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { normalizeBadgeKey, normalizeBadgeColor, normalizeBadgeIconImage, createBadge } =
              await import("./badges.js");
            const key = normalizeBadgeKey(body.key);
            if (!key) {
              sendJson(res, 400, {
                error: "key must be lowercase letters/numbers/dashes/underscores, 2-64 chars.",
              });
              return;
            }
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
            if (!name) {
              sendJson(res, 400, { error: "name is required." });
              return;
            }
            const colorHex = normalizeBadgeColor(body.colorHex);
            if (colorHex === undefined) {
              sendJson(res, 400, { error: "colorHex must be a #RRGGBB hex color or null." });
              return;
            }
            let iconImage: string | null;
            try {
              iconImage = normalizeBadgeIconImage(body.iconImage) ?? null;
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Invalid icon image.",
              });
              return;
            }
            try {
              const badge = await createBadge({
                key,
                name,
                description:
                  typeof body.description === "string" ? body.description.trim().slice(0, 200) : null,
                icon: typeof body.icon === "string" ? body.icon.trim().slice(0, 16) : "",
                iconImage,
                colorHex,
              });
              sendJson(res, 200, { ok: true, badge });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to create badge.",
              });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformBadgeMatch = /^\/bridge\/platform\/badges\/(\d+)$/.exec(url.pathname);
        if (platformBadgeMatch && (req.method === "PUT" || req.method === "DELETE")) {
          let body: {
            userId?: string;
            name?: unknown;
            description?: unknown;
            icon?: unknown;
            iconImage?: unknown;
            colorHex?: unknown;
          };
          try {
            body = JSON.parse(await readBody(req) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const badgeId = Number(platformBadgeMatch[1]);

          if (req.method === "DELETE") {
            const { deleteBadge } = await import("./badges.js");
            const ok = await deleteBadge(badgeId);
            if (!ok) {
              sendJson(res, 404, { error: "Badge not found." });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          const { normalizeBadgeColor, normalizeBadgeIconImage, updateBadge } = await import(
            "./badges.js"
          );
          const colorHex = normalizeBadgeColor(body.colorHex);
          if ("colorHex" in body && colorHex === undefined) {
            sendJson(res, 400, { error: "colorHex must be a #RRGGBB hex color or null." });
            return;
          }
          let iconImage: string | null | undefined;
          try {
            iconImage = "iconImage" in body ? normalizeBadgeIconImage(body.iconImage) : undefined;
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : "Invalid icon image.",
            });
            return;
          }
          try {
            const badge = await updateBadge(badgeId, {
              name: typeof body.name === "string" ? body.name.trim().slice(0, 60) : undefined,
              description:
                typeof body.description === "string"
                  ? body.description.trim().slice(0, 200)
                  : body.description === null
                    ? null
                    : undefined,
              icon: typeof body.icon === "string" ? body.icon.trim().slice(0, 16) : undefined,
              iconImage,
              colorHex: "colorHex" in body ? colorHex : undefined,
            });
            if (!badge) {
              sendJson(res, 404, { error: "Badge not found." });
              return;
            }
            sendJson(res, 200, { ok: true, badge });
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : "Failed to update badge.",
            });
          }
          return;
        }

        // --- Site banner announcements: superuser-managed, shown on the website's home page -

        if (url.pathname === "/bridge/platform/banners") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listAdminBanners } = await import("./bannerAnnouncements.js");
            sendJson(res, 200, { ok: true, banners: await listAdminBanners() });
            return;
          }
          if (req.method === "POST") {
            let body: Record<string, unknown> & { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { createAdminBanner } = await import("./bannerAnnouncements.js");
            try {
              const banner = await createAdminBanner({
                kind: body.kind,
                title: body.title,
                body: body.body,
                ctaLabel: body.ctaLabel,
                ctaUrl: body.ctaUrl,
                dismissible: body.dismissible,
                priority: body.priority,
                enabled: body.enabled,
                startsAt: body.startsAt,
                endsAt: body.endsAt,
                createdBy: actorId,
              });
              sendJson(res, 200, { ok: true, banner });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to create banner." });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformBannerMatch = /^\/bridge\/platform\/banners\/(\d+)$/.exec(url.pathname);
        if (platformBannerMatch && (req.method === "PUT" || req.method === "DELETE")) {
          let body: Record<string, unknown> & { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const bannerId = Number(platformBannerMatch[1]);

          if (req.method === "DELETE") {
            const { deleteAdminBanner } = await import("./bannerAnnouncements.js");
            const ok = await deleteAdminBanner(bannerId);
            if (!ok) {
              sendJson(res, 404, { error: "Banner not found." });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          const { updateAdminBanner } = await import("./bannerAnnouncements.js");
          try {
            const banner = await updateAdminBanner(bannerId, {
              kind: body.kind,
              title: body.title,
              body: body.body,
              ctaLabel: body.ctaLabel,
              ctaUrl: body.ctaUrl,
              dismissible: body.dismissible,
              priority: body.priority,
              enabled: body.enabled,
              startsAt: body.startsAt,
              endsAt: body.endsAt,
            });
            sendJson(res, 200, { ok: true, banner });
          } catch (error) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to update banner." });
          }
          return;
        }

        // --- Website notifications: superuser composer (siteNotifications.ts) ---------------------

        const platformNotificationMatch = /^\/bridge\/platform\/notifications(?:\/(estimate|\d{1,10}))?$/.exec(url.pathname);
        if (platformNotificationMatch) {
          const sub = platformNotificationMatch[1];
          const notifications = await import("./siteNotifications.js");
          if (req.method === "GET" && !sub) {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const plugins = await notificationDeps(notifications).pluginNames();
            sendJson(res, 200, { ok: true, notifications: notifications.listAdminNotifications(), plugins: [...plugins].sort() });
            return;
          }
          const writes = sub === "estimate" ? ["POST"] : sub ? ["PUT", "DELETE"] : ["POST"];
          if (!writes.includes(req.method ?? "")) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> & { userId?: unknown };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { userId: _actor, ...fields } = body;
          if (sub === "estimate") {
            const result = await notifications.estimateAudience(fields.audience, notificationDeps(notifications));
            if (!result.ok) sendJson(res, result.status, { error: result.error });
            else sendJson(res, 200, { ok: true, estimate: result.value });
            return;
          }
          if (req.method === "DELETE") {
            if (!notifications.deleteNotification(Number(sub))) {
              sendJson(res, 404, { error: "Notification not found." });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }
          const result = sub ? notifications.updateNotification(Number(sub), fields) : notifications.createNotification(fields, actorId);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true, notification: result.value });
          return;
        }

        // Public: enabled + in-schedule banners for the website's home page. No superuser check —
        // this is marketing content meant to be visible to every visitor.
        if (url.pathname === "/bridge/banners/active" && req.method === "GET") {
          const { listActiveBanners } = await import("./bannerAnnouncements.js");
          sendJson(res, 200, { ok: true, banners: await listActiveBanners() });
          return;
        }

        // --- Frontpage takeovers: superuser-built replacements for the home page hero ----------

        if (url.pathname === "/bridge/platform/frontpage-takeovers") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listAdminTakeovers } = await import("./frontpageTakeovers.js");
            sendJson(res, 200, { ok: true, takeovers: await listAdminTakeovers() });
            return;
          }
          if (req.method === "POST") {
            let body: Record<string, unknown> & { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { createAdminTakeover, FrontpageTakeoverError } = await import("./frontpageTakeovers.js");
            try {
              const takeover = await createAdminTakeover({
                name: body.name,
                enabled: body.enabled,
                startsAt: body.startsAt,
                endsAt: body.endsAt,
                priority: body.priority,
                config: body.config,
                createdBy: actorId,
              });
              (await import("./responseCache.js")).invalidateCached("frontpage-takeover");
              log.info(`[takeovers] ${actorId} created takeover ${takeover.id} (${takeover.name}).`);
              sendJson(res, 200, { ok: true, takeover });
            } catch (error) {
              if (!(error instanceof FrontpageTakeoverError)) throw error;
              sendJson(res, 400, { error: error.message });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformTakeoverMatch = /^\/bridge\/platform\/frontpage-takeovers\/(\d{1,12})$/.exec(url.pathname);
        if (platformTakeoverMatch) {
          if (req.method !== "PUT" && req.method !== "DELETE") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> & { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const takeoverId = Number(platformTakeoverMatch[1]);
          const { deleteAdminTakeover, updateAdminTakeover, FrontpageTakeoverError } = await import("./frontpageTakeovers.js");

          if (req.method === "DELETE") {
            const ok = await deleteAdminTakeover(takeoverId);
            (await import("./responseCache.js")).invalidateCached("frontpage-takeover");
            if (!ok) {
              sendJson(res, 404, { error: "Takeover not found." });
              return;
            }
            log.info(`[takeovers] ${actorId} deleted takeover ${takeoverId}.`);
            sendJson(res, 200, { ok: true });
            return;
          }

          try {
            const takeover = await updateAdminTakeover(takeoverId, {
              name: body.name,
              enabled: body.enabled,
              startsAt: body.startsAt,
              endsAt: body.endsAt,
              priority: body.priority,
              config: body.config,
            });
            (await import("./responseCache.js")).invalidateCached("frontpage-takeover");
            if (!takeover) {
              sendJson(res, 404, { error: "Takeover not found." });
              return;
            }
            sendJson(res, 200, { ok: true, takeover });
          } catch (error) {
            if (!(error instanceof FrontpageTakeoverError)) throw error;
            sendJson(res, 400, { error: error.message });
          }
          return;
        }

        // Public: the live takeover (or null) for the website's home page. Marketing content for
        // every visitor, so no superuser check; cached briefly and dropped on every admin write.
        if (url.pathname === "/bridge/public/frontpage-takeover") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { getActiveTakeover } = await import("./frontpageTakeovers.js");
          sendJson(res, 200, { ok: true, takeover: await (await import("./responseCache.js")).cached("frontpage-takeover", 10_000, () => getActiveTakeover()) });
          return;
        }

        // --- Website blog: superuser-written posts, their images and the public list ------------
        if (url.pathname.startsWith("/bridge/public/blog") || url.pathname.startsWith("/bridge/platform/blog") || url.pathname.startsWith("/bridge/blog/")) {
          const [{ handleBlogRoute }, responseCache] = await Promise.all([import("./blogRoutes.js"), import("./responseCache.js")]);
          const handled = await handleBlogRoute(req, res, url, {
            readBody,
            sendJson,
            sendBinary,
            isSuperuser: isDashboardSuperuser,
            cached: responseCache.cached,
            invalidate: responseCache.invalidateCached,
          });
          if (handled) return;
        }

        // --- Website analytics: hits from the site's server, superuser reports and reference links ---
        if (url.pathname.startsWith("/bridge/analytics/") || url.pathname.startsWith("/bridge/platform/analytics/")) {
          const { handleSiteAnalyticsRoute } = await import("./siteAnalyticsRoutes.js");
          const handled = await handleSiteAnalyticsRoute(req, res, url, { readBody, sendJson, isSuperuser: isDashboardSuperuser });
          if (handled) return;
        }

        // --- Tracking pauses: per-server status for the website, superuser controls ------------
        if (url.pathname.startsWith("/bridge/platform/tracking-pauses") || url.pathname.endsWith("/tracking-pause")) {
          const { handleTrackingPauseRoute } = await import("./trackingPauseRoutes.js");
          const handled = await handleTrackingPauseRoute(req, res, url, { client, readBody, sendJson, isSuperuser: isDashboardSuperuser });
          if (handled) return;
        }

        // --- Public changelog (Autopilot-written release notes) and its operator tools ----------
        if (url.pathname.startsWith("/bridge/public/changelog") || url.pathname.startsWith("/bridge/platform/changelog")) {
          const [{ handleChangelogRoute }, { getChangelogService }, responseCache] = await Promise.all([
            import("./changelogRoutes.js"),
            import("../core/changelog/service.js"),
            import("./responseCache.js"),
          ]);
          const handled = await handleChangelogRoute(req, res, url, {
            getService: getChangelogService,
            readBody,
            sendJson,
            isSuperuser: isDashboardSuperuser,
            cached: responseCache.cached,
            invalidate: responseCache.invalidateCached,
          });
          if (handled) return;
        }

        // --- Sidebar tags: superuser-managed "New"/"Beta"/custom pills in the dashboard sidebar ---

        if (url.pathname === "/bridge/platform/sidebar-tags") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listAdminSidebarTags } = await import("./sidebarTags.js");
            sendJson(res, 200, { ok: true, tags: await listAdminSidebarTags() });
            return;
          }
          if (req.method === "POST") {
            let body: Record<string, unknown> & { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { createAdminSidebarTag, SidebarTagError } = await import("./sidebarTags.js");
            try {
              const { userId: _userId, ...input } = body;
              const tag = await createAdminSidebarTag(input, actorId);
              (await import("./responseCache.js")).invalidateCached("sidebar-tags");
              log.info(`[sidebar-tags] ${actorId} created tag ${tag.id} (${tag.label} on ${tag.target}).`);
              sendJson(res, 200, { ok: true, tag });
            } catch (error) {
              if (!(error instanceof SidebarTagError)) throw error;
              sendJson(res, 400, { error: error.message });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const platformSidebarTagMatch = /^\/bridge\/platform\/sidebar-tags\/(\d{1,12})$/.exec(url.pathname);
        if (platformSidebarTagMatch) {
          if (req.method !== "PUT" && req.method !== "DELETE") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> & { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const tagId = Number(platformSidebarTagMatch[1]);
          const { deleteAdminSidebarTag, updateAdminSidebarTag, SidebarTagError } = await import("./sidebarTags.js");

          if (req.method === "DELETE") {
            const ok = await deleteAdminSidebarTag(tagId);
            (await import("./responseCache.js")).invalidateCached("sidebar-tags");
            if (!ok) {
              sendJson(res, 404, { error: "Tag not found." });
              return;
            }
            log.info(`[sidebar-tags] ${actorId} deleted tag ${tagId}.`);
            sendJson(res, 200, { ok: true });
            return;
          }

          try {
            const { userId: _userId, ...input } = body;
            const tag = await updateAdminSidebarTag(tagId, input);
            (await import("./responseCache.js")).invalidateCached("sidebar-tags");
            if (!tag) {
              sendJson(res, 404, { error: "Tag not found." });
              return;
            }
            sendJson(res, 200, { ok: true, tag });
          } catch (error) {
            if (!(error instanceof SidebarTagError)) throw error;
            sendJson(res, 400, { error: error.message });
          }
          return;
        }

        // Public: the live sidebar tags for every dashboard visitor. Cached ~30s and dropped on every
        // admin write; the site also hides any whose endsAt passes while cached.
        if (url.pathname === "/bridge/public/sidebar-tags") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { listActiveSidebarTags } = await import("./sidebarTags.js");
          sendJson(res, 200, { ok: true, tags: await (await import("./responseCache.js")).cached("sidebar-tags", 30_000, () => listActiveSidebarTags()) });
          return;
        }

        // --- Global Watchdog: platform-wide, superuser-curated bad-actor list --------------

        if (url.pathname === "/bridge/platform/global-watchdog") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listGlobalWatchdogEntries } = await import("./globalWatchdog.js");
            sendJson(res, 200, { ok: true, entries: await listGlobalWatchdogEntries() });
            return;
          }
          if (req.method === "POST") {
            let body: { userId?: string; targetUserId?: unknown; reason?: unknown; evidenceUrl?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : "";
            const reason = typeof body.reason === "string" ? body.reason : "";
            const evidenceUrl =
              typeof body.evidenceUrl === "string" && body.evidenceUrl.trim() ? body.evidenceUrl.trim() : null;
            try {
              const { addGlobalWatchdogEntry } = await import("./globalWatchdog.js");
              const entry = await addGlobalWatchdogEntry({
                userId: targetUserId,
                reason,
                evidenceUrl,
                addedBy: actorId,
              });
              sendJson(res, 200, { ok: true, entry });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to add entry.",
              });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        const globalWatchdogEntryMatch = /^\/bridge\/platform\/global-watchdog\/(\d{17,20})$/.exec(
          url.pathname,
        );
        if (globalWatchdogEntryMatch && req.method === "DELETE") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { removeGlobalWatchdogEntry } = await import("./globalWatchdog.js");
          await removeGlobalWatchdogEntry(globalWatchdogEntryMatch[1]!);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === "/bridge/platform/global-watchdog/scan") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId || !isDashboardSuperuser(requesterId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { buildGlobalWatchdogScan } = await import("./watchdogScoring.js");
          const result = await buildGlobalWatchdogScan(client);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        // --- Automod image_scan blocklist admin (platform superusers only) -----------------

        if (url.pathname === "/bridge/platform/scam-image-hashes") {
          if (req.method === "GET") {
            const requesterId = url.searchParams.get("userId")?.trim();
            if (!requesterId || !isDashboardSuperuser(requesterId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { listWebScamImageHashes } = await import("./webScamImages.js");
            sendJson(res, 200, { ok: true, hashes: await listWebScamImageHashes() });
            return;
          }
          if (req.method === "POST") {
            let body: {
              userId?: string;
              label?: unknown;
              imageBase64?: unknown;
              imageUrl?: unknown;
              phash?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const actorId = body.userId?.trim();
            if (!actorId || !isDashboardSuperuser(actorId)) {
              sendJson(res, 403, { error: "Platform access required." });
              return;
            }
            const { addWebScamImageHash, ScamImageHashError } = await import("./webScamImages.js");
            try {
              const hash = await addWebScamImageHash({
                userId: actorId,
                label: typeof body.label === "string" ? body.label : "",
                imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
                imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined,
                phash: typeof body.phash === "string" ? body.phash : undefined,
              });
              sendJson(res, 200, { ok: true, hash });
            } catch (error) {
              sendJson(res, error instanceof ScamImageHashError ? 400 : 502, {
                error: error instanceof Error ? error.message : "Failed to add hash.",
              });
            }
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (url.pathname === "/bridge/platform/scam-image-hashes/test" && req.method === "POST") {
          let body: { userId?: string; imageBase64?: unknown; imageUrl?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { testWebScamImageHash, ScamImageHashError } = await import("./webScamImages.js");
          try {
            const result = await testWebScamImageHash({
              imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
              imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined,
            });
            sendJson(res, 200, { ok: true, ...result });
          } catch (error) {
            sendJson(res, error instanceof ScamImageHashError ? 400 : 502, {
              error: error instanceof Error ? error.message : "Failed to test image.",
            });
          }
          return;
        }

        const platformScamImageHashMatch = /^\/bridge\/platform\/scam-image-hashes\/([\w-]+)$/.exec(
          url.pathname,
        );
        if (platformScamImageHashMatch && req.method === "DELETE") {
          let body: { userId?: string };
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const actorId = body.userId?.trim();
          if (!actorId || !isDashboardSuperuser(actorId)) {
            sendJson(res, 403, { error: "Platform access required." });
            return;
          }
          const { removeWebScamImageHash } = await import("./webScamImages.js");
          const ok = await removeWebScamImageHash(platformScamImageHashMatch[1]!);
          if (!ok) {
            sendJson(res, 404, { error: "Hash not found." });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        // Live editor schema from this bot process (keeps prod dashboard in sync).
        if (req.method === "GET" && url.pathname === "/bridge/config-editor") {
          const { buildGuildConfigEditorArtifacts } = await import(
            "../config/exportGuildConfigSchema.js"
          );
          // ~800 KB of generated schema that only changes when the bot is redeployed: built once.
          const { cached } = await import("./responseCache.js");
          const artifacts = await cached("config-editor-artifacts", 60 * 60_000, async () => buildGuildConfigEditorArtifacts());
          sendJson(res, 200, artifacts);
          return;
        }

        // Public global analytics (no guild / Manage Server required).
        if (req.method === "GET" && url.pathname === "/bridge/stats/global") {
          const { parseWebStatsQuery, buildWebGlobalStats } = await import("./webStats.js");
          const { cached } = await import("./responseCache.js");
          const query = parseWebStatsQuery(url);
          const payload = await cached(`stats:global:${JSON.stringify(query)}`, 120_000, () =>
            buildWebGlobalStats(client, query),
          );
          sendJson(res, 200, payload);
          return;
        }

        if (req.method === "GET" && url.pathname === "/bridge/stats/global/public-leaderboard") {
          const limit = clampBoardLimit(url.searchParams.get("limit"));
          sendLeaderboard(req, res, await serveGlobalBoard(client, "messages", limit));
          return;
        }

        // Public global boards besides Messages: per-user totals across every server.
        const globalBoardMatch = /^\/bridge\/stats\/global\/public-leaderboard\/([a-z]+)$/.exec(url.pathname);
        if (globalBoardMatch && req.method === "GET") {
          const board = globalBoardMatch[1]!;
          if (!(GLOBAL_BOARD_IDS as readonly string[]).includes(board)) {
            sendJson(res, 404, { error: "Unknown leaderboard" });
            return;
          }
          const limit = clampBoardLimit(url.searchParams.get("limit"));
          sendLeaderboard(req, res, await serveGlobalBoard(client, board as GlobalBoardId, limit));
          return;
        }

        // Public case share pages, looked up by share token, not scoped to a guild path
        // segment (the caller doesn't know the guild id, only the link they were given).
        const publicCaseFileMatch = /^\/bridge\/public\/cases\/([\w-]+)\/files\/([\w-]+)$/.exec(
          url.pathname,
        );
        const publicCaseMatch = publicCaseFileMatch
          ? null
          : /^\/bridge\/public\/cases\/([\w-]+)$/.exec(url.pathname);

        if (publicCaseMatch && req.method === "GET") {
          const { getPublicCase } = await import("./webModeration.js");
          const detail = await getPublicCase(client, publicCaseMatch[1]!);
          if (!detail) {
            sendJson(res, 404, { error: "Case not found" });
            return;
          }
          sendJson(res, 200, { ok: true, case: detail });
          return;
        }

        if (publicCaseFileMatch && req.method === "GET") {
          const { getPublicCaseFile } = await import("./webModeration.js");
          const file = await getPublicCaseFile(publicCaseFileMatch[1]!, publicCaseFileMatch[2]!);
          if (!file) {
            sendJson(res, 404, { error: "File not found" });
            return;
          }
          sendBinary(res, 200, file.buffer, file.mimeType);
          return;
        }

        const publicLeaderboardMatch =
          /^\/bridge\/guilds\/(\d+)\/stats\/public-leaderboard$/.exec(url.pathname);
        const publicVoiceLeaderboardMatch =
          /^\/bridge\/guilds\/(\d+)\/stats\/public-voice-leaderboard$/.exec(url.pathname);
        // The server leaderboard's extra boards (streaks, fleet), public like the two above.
        const publicBoardMatch =
          /^\/bridge\/guilds\/(\d+)\/stats\/public-leaderboard\/([a-z]+)$/.exec(url.pathname);
        const publicGuildMatch = /^\/bridge\/guilds\/(\d+)\/public$/.exec(url.pathname);
        const customChartOneMatch =
          /^\/bridge\/guilds\/(\d+)\/stats\/custom-charts\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
        const customChartsMatch = /^\/bridge\/guilds\/(\d+)\/stats\/custom-charts$/.exec(
          url.pathname,
        );
        const entityStatsMatch = /^\/bridge\/guilds\/(\d+)\/stats\/(users|channels)\/(\d+)$/.exec(
          url.pathname,
        );
        const statsIntelMatch =
          /^\/bridge\/guilds\/(\d+)\/stats\/(insights|activity|members|channels|moderation|timeline|correlations|range|health)$/.exec(
            url.pathname,
          );
        // Custom commands: /commands, /commands/catalog|templates|validate|import, /commands/c/:name[/runs|test|export|duplicate].
        const commandsMatch = /^\/bridge\/guilds\/(\d+)\/commands(?:\/((?:[a-z0-9_-]{1,40}\/?){1,3}))?$/i.exec(url.pathname);
        const feedsCollectionMatch = /^\/bridge\/guilds\/(\d+)\/feeds$/.exec(url.pathname);
        const feedsExtraMatch = /^\/bridge\/guilds\/(\d+)\/feeds\/(preview|search|bulk)$/.exec(url.pathname);
        const feedOneMatch = /^\/bridge\/guilds\/(\d+)\/feeds\/(\d+)$/.exec(url.pathname);
        const feedActionMatch = /^\/bridge\/guilds\/(\d+)\/feeds\/(\d+)\/(test|items)$/.exec(url.pathname);
        const blueskyResolveMatch = /^\/bridge\/guilds\/(\d+)\/bluesky\/resolve$/.exec(url.pathname);
        const blueskyFeedTestMatch = /^\/bridge\/guilds\/(\d+)\/bluesky\/feeds\/(\d+)\/test$/.exec(url.pathname);
        const blueskyFeedOneMatch = /^\/bridge\/guilds\/(\d+)\/bluesky\/feeds\/(\d+)$/.exec(url.pathname);
        const blueskyFeedsMatch = /^\/bridge\/guilds\/(\d+)\/bluesky\/feeds$/.exec(url.pathname);
        const blueskyExtraMatch = /^\/bridge\/guilds\/(\d+)\/bluesky\/(showcase|search|import\/preview|import)$/.exec(url.pathname);
        const dbRowMatch =
          /^\/bridge\/guilds\/(\d+)\/db\/tables\/([a-z0-9_]+)\/rows\/(.+)$/.exec(url.pathname);
        const dbTableMatch = /^\/bridge\/guilds\/(\d+)\/db\/tables\/([a-z0-9_]+)$/.exec(
          url.pathname,
        );
        const dbTablesMatch = /^\/bridge\/guilds\/(\d+)\/db\/tables$/.exec(url.pathname);
        const modCaseMatch = /^\/bridge\/guilds\/(\d+)\/moderation\/cases\/(\d+)$/.exec(
          url.pathname,
        );
        const modCasesMatch = /^\/bridge\/guilds\/(\d+)\/moderation\/cases$/.exec(url.pathname);
        const casePublishMatch =
          /^\/bridge\/guilds\/(\d+)\/moderation\/cases\/(\d+)\/(publish|unpublish)$/.exec(
            url.pathname,
          );
        const caseEvidenceFileMatch =
          /^\/bridge\/guilds\/(\d+)\/moderation\/cases\/(\d+)\/evidence\/([\w-]+)$/.exec(
            url.pathname,
          );
        const caseEvidenceMatch = caseEvidenceFileMatch
          ? null
          : /^\/bridge\/guilds\/(\d+)\/moderation\/cases\/(\d+)\/evidence$/.exec(url.pathname);
        const evidenceUserMatch =
          /^\/bridge\/guilds\/(\d+)\/moderation\/evidence\/(\d+)$/.exec(url.pathname);
        const evidenceMatch = evidenceUserMatch
          ? null
          : /^\/bridge\/guilds\/(\d+)\/moderation\/evidence$/.exec(url.pathname);
        const raidMeshInviteMatch = /^\/bridge\/guilds\/(\d+)\/raid-mesh\/invite$/.exec(url.pathname);
        const raidMeshRedeemMatch = /^\/bridge\/guilds\/(\d+)\/raid-mesh\/redeem$/.exec(url.pathname);
        const raidMeshLinkMatch = /^\/bridge\/guilds\/(\d+)\/raid-mesh\/links\/(\d+)$/.exec(url.pathname);
        const raidMeshLinksMatch = raidMeshLinkMatch
          ? null
          : /^\/bridge\/guilds\/(\d+)\/raid-mesh\/links$/.exec(url.pathname);
        const logStatsMatch = /^\/bridge\/guilds\/(\d+)\/logs\/stats$/.exec(url.pathname);
        const logOverviewMatch = /^\/bridge\/guilds\/(\d+)\/logs\/overview$/.exec(url.pathname);
        const logTestMatch = /^\/bridge\/guilds\/(\d+)\/logs\/test$/.exec(url.pathname);
        const logOneMatch = /^\/bridge\/guilds\/(\d+)\/logs\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
        const logsMatch = /^\/bridge\/guilds\/(\d+)\/logs$/.exec(url.pathname);
        const watchdogMatch = /^\/bridge\/guilds\/(\d+)\/watchdog$/.exec(url.pathname);
        const reviewOneMatch = /^\/bridge\/guilds\/(\d+)\/reviews\/(\d+)$/.exec(url.pathname);
        const reviewsMatch = /^\/bridge\/guilds\/(\d+)\/reviews$/.exec(url.pathname);
        // Staff actions on one review (reply, hide/unhide, feature/unfeature) and whole-server stats.
        const reviewActionMatch =
          /^\/bridge\/guilds\/(\d+)\/reviews\/(\d+)\/(reply|hide|unhide|feature|unfeature)$/.exec(url.pathname);
        const reviewStatsMatch = /^\/bridge\/guilds\/(\d+)\/reviews\/stats$/.exec(url.pathname);
        // Applications: staff notes (/:id/notes[/:noteId]), stats and bulk accept/deny.
        const applicationNoteMatch = /^\/bridge\/guilds\/(\d+)\/applications\/(\d+)\/notes(?:\/(\d+))?$/.exec(url.pathname);
        const applicationExtraMatch = /^\/bridge\/guilds\/(\d+)\/applications\/(stats|bulk)$/.exec(url.pathname);
        // Forms: one form's results (question summaries, RSVP lists) and its CSV export.
        const formResultsMatch = /^\/bridge\/guilds\/(\d+)\/applications\/forms\/([0-9a-fA-F-]{36})\/(results|export)$/.exec(url.pathname);
        // Appeals: /page, /stats, /diagnostics, /assets (upload) and /background/:assetId (public
        // image); the appellant's /mine/:id[/reply|/withdraw];
        // staff /:id[/decision|/info|/note]; and the bare path (GET list, POST submit).
        const appealsMatch =
          /^\/bridge\/guilds\/(\d+)\/appeals(?:\/(page|stats|diagnostics|assets)|\/background\/([a-zA-Z0-9_-]{1,64})|\/mine\/(\d+)(?:\/(reply|withdraw))?|\/(\d+)(?:\/(decision|info|note))?)?$/.exec(
            url.pathname,
          );
        const applicationsMatch =
          /^\/bridge\/guilds\/(\d+)\/applications(?:\/(\d+)(\/(?:decision|status|rsvp))?|\/openings\/([0-9a-fA-F-]{36})\/publish)?$/.exec(
            url.pathname,
          );
        const suggestionActionMatch =
          /^\/bridge\/guilds\/(\d+)\/suggestions\/(\d+)\/(approve|deny|mark)$/.exec(
            url.pathname,
          );
        const suggestionOneMatch = /^\/bridge\/guilds\/(\d+)\/suggestions\/(\d+)$/.exec(
          url.pathname,
        );
        const suggestionStatsMatch = /^\/bridge\/guilds\/(\d+)\/suggestions\/stats$/.exec(
          url.pathname,
        );
        const suggestionsMatch = /^\/bridge\/guilds\/(\d+)\/suggestions$/.exec(url.pathname);
        // Bulk actions, and the blocked-members list (/blocks, /blocks/:userId).
        const suggestionExtraMatch =
          /^\/bridge\/guilds\/(\d+)\/suggestions\/(bulk|blocks)(?:\/(\d{15,22}))?$/.exec(url.pathname);
        const suggestionCommentOneMatch =
          /^\/bridge\/guilds\/(\d+)\/suggestions\/(\d+)\/comments\/(\d+)$/.exec(url.pathname);
        const suggestionCommentsMatch =
          /^\/bridge\/guilds\/(\d+)\/suggestions\/(\d+)\/comments$/.exec(url.pathname);
        const ticketActionMatch =
          /^\/bridge\/guilds\/(\d+)\/tickets\/(\d+)\/(close|claim|unclaim|assign|unassign|status|reopen|add|remove|rename|priority|reply)$/.exec(
            url.pathname,
          );
        const ticketPanelPublishMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/panels\/([0-9a-fA-F-]{36})\/publish$/.exec(
          url.pathname,
        );
        const ticketBlacklistMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/blacklist(?:\/([^/]+))?$/.exec(
          url.pathname,
        );
        const ticketStatsMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/stats$/.exec(url.pathname);
        // Bulk close / claim / assign / delete from View Tickets.
        const ticketBulkMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/bulk$/.exec(url.pathname);
        const ticketOneMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/(\d+)$/.exec(url.pathname);
        const ticketsMatch = /^\/bridge\/guilds\/(\d+)\/tickets$/.exec(url.pathname);
        // Web transcript page: participants + staff, checked inside (not Manage Server only).
        const ticketTranscriptMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/transcripts\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
        // AI Responder: overview, /knowledge[/:id], /autotrain (run now), /test (dashboard test chat).
        const ticketAiMatch = /^\/bridge\/guilds\/(\d+)\/tickets\/ai(?:\/(knowledge|autotrain|test)(?:\/(\d+))?)?$/.exec(url.pathname);
        // Characters: list/create, /:id (PATCH, DELETE), /:id/(greet|test|role), /assets (avatar upload).
        const charactersMatch = /^\/bridge\/guilds\/(\d+)\/characters(?:\/(assets|\d+)(?:\/(greet|test|role))?)?$/.exec(url.pathname);
        // A character's uploaded avatar (binary, no userId: Discord loads it through the website's proxy).
        const characterAvatarMatch = /^\/bridge\/guilds\/(\d+)\/characters\/avatar\/([a-zA-Z0-9_-]{1,64})$/.exec(url.pathname);
        // Server Files: the library, uploads, one file (/:id, /:id/replace, /:id/touch), /bulk, and
        // /raw/:id.:ext (binary, no userId: the website serves it to Discord and browsers).
        const filesMatch = /^\/bridge\/guilds\/(\d+)\/files(?:\/((?:raw\/[a-f0-9]{32}\.(?:png|jpg|gif|webp))|bulk|[a-f0-9]{32}(?:\/(?:replace|touch))?))?$/.exec(url.pathname);
        const giveawayActionMatch =
          /^\/bridge\/guilds\/(\d+)\/giveaways\/(\d+)\/(end|reroll|pause|resume|cancel|extend)$/.exec(url.pathname);
        // Entrants of one giveaway (GET, paged + search) and removing one (DELETE /entrants/:userId).
        const giveawayEntrantsMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/(\d+)\/entrants(?:\/(\d{15,22}))?$/.exec(url.pathname);
        // Members blocked from every giveaway in the server.
        const giveawayBlacklistMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/blacklist(?:\/(\d{15,22}))?$/.exec(url.pathname);
        const giveawayTemplateOneMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/templates\/(\d+)$/.exec(url.pathname);
        const giveawayTemplatesMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/templates$/.exec(url.pathname);
        const giveawayPreviewMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/preview$/.exec(url.pathname);
        // Quizzes: every route under /quizzes is handled by webQuizzes.ts (contract in webQuizzesTypes.ts).
        const quizzesMatch = /^\/bridge\/guilds\/(\d+)\/quizzes(?:\/((?:[a-z0-9_-]{1,40}\/?){1,3}))?$/i.exec(url.pathname);
        const giveawayOneMatch = /^\/bridge\/guilds\/(\d+)\/giveaways\/(\d+)$/.exec(url.pathname);
        const giveawaysMatch = /^\/bridge\/guilds\/(\d+)\/giveaways$/.exec(url.pathname);
        const scamProtectMatch = /^\/bridge\/guilds\/(\d+)\/scam-protect(?:\/(setup|disable))?$/.exec(
          url.pathname,
        );
        const ttsBlacklistMatch = /^\/bridge\/guilds\/(\d+)\/tts\/blacklist(?:\/([^/]+))?$/.exec(
          url.pathname,
        );
        const welcomeAssetMatch = /^\/bridge\/guilds\/(\d+)\/welcome\/assets(?:\/([a-zA-Z0-9_-]+))?$/.exec(
          url.pathname,
        );
        const welcomePreviewMatch = /^\/bridge\/guilds\/(\d+)\/welcome\/preview$/.exec(url.pathname);
        const welcomeTestMatch = /^\/bridge\/guilds\/(\d+)\/welcome\/test$/.exec(url.pathname);
        const birthdaysMatch = /^\/bridge\/guilds\/(\d+)\/birthdays\/(preview|test|overview)$/.exec(url.pathname);
        const activityRewardsMatch = /^\/bridge\/guilds\/(\d+)\/activity-rewards\/(preview|test|overview|import)$/.exec(
          url.pathname,
        );
        // Invite Tracker: status, leaderboard, member/:id, bonus, reset, links[/:id], analytics, raid, preview.
        const inviteTrackerMatch =
          /^\/bridge\/guilds\/(\d+)\/invite-tracker\/(status|leaderboard|member|bonus|reset|links|analytics|raid|preview)(?:\/(\d{1,20}))?$/.exec(
            url.pathname,
          );
        // Team Control: overview, members, member/:id[/notes[/:noteId]|/onboarding], shifts[/:id],
        // leave[/:id], actions[/:id/void], activity[/export], feedback, roster/refresh, sync.
        const teamControlMatch = /^\/bridge\/guilds\/(\d+)\/team-control\/([a-z]+(?:\/[a-z0-9]{1,20}){0,3})$/.exec(url.pathname);
        // Team Control web kiosk: page (public look), me (viewer's shift state), clock (actions),
        // assets[/:id] (dashboard background uploads). Signed-in staff, not Manage Server.
        const teamKioskMatch = /^\/bridge\/guilds\/(\d+)\/team-kiosk\/(page|me|clock|assets)(?:\/([a-zA-Z0-9_-]{1,64}))?$/.exec(url.pathname);
        // Message Kits: kits[/:id[/duplicate|versions[/:v[/restore]]|send|sync|test]], validate, posts[/adopt|/:id],
        // import, schedules[/:id[/run]], assets[/:id[/file]], context.
        const messageKitsMatch = /^\/bridge\/guilds\/(\d+)\/message-kits\/([a-z]+(?:\/[a-z0-9]{1,32}){0,4})$/.exec(url.pathname);
        // Server Autopilot: scan, generate, generations[/:id], plan, build, builds[/:id[/cancel]],
        // backups[/:id[/restore]].
        const evidencePagesMatch = /^\/bridge\/guilds\/(\d+)\/evidence\/((?:events|investigations)(?:\/[a-zA-Z0-9-]{1,64}(?:\/[a-z]{1,20})?)?)$/.exec(url.pathname);
        const serverAutopilotMatch = /^\/bridge\/guilds\/(\d+)\/server-autopilot\/([a-z]+(?:\/[a-z0-9]{1,20}){0,2})$/.exec(url.pathname);
        // First-run setup (webOnboarding.ts): state (GET/PUT) and "Create one for me" (POST create).
        const onboardingMatch = /^\/bridge\/guilds\/(\d+)\/onboarding(?:\/(create))?$/.exec(url.pathname);
        const rolePanelsPreviewMatch = /^\/bridge\/guilds\/(\d+)\/role-panels\/preview$/.exec(url.pathname);
        const rolePanelsTestMatch = /^\/bridge\/guilds\/(\d+)\/role-panels\/test$/.exec(url.pathname);
        const rolePanelsValidateMatch = /^\/bridge\/guilds\/(\d+)\/role-panels\/validate$/.exec(url.pathname);
        const passportMatch =
          /^\/bridge\/guilds\/(\d+)\/passport(?:\/(verify|test-ping|panel|diagnostics|practice))?$/.exec(
            url.pathname,
          );
        const passportAltsMatch = /^\/bridge\/guilds\/(\d+)\/passport\/alts(?:\/(dismiss|clear))?$/.exec(
          url.pathname,
        );
        const passportAssetMatch = /^\/bridge\/guilds\/(\d+)\/passport\/assets(?:\/([a-zA-Z0-9_-]+))?$/.exec(
          url.pathname,
        );
        const nameHistoryMatch = /^\/bridge\/guilds\/(\d+)\/name-history$/.exec(url.pathname);
        // Website identity card: any current member of the server may view anyone's card there.
        const memberIdentityCardMatch = /^\/bridge\/guilds\/(\d+)\/identity\/(\d{17,20})$/.exec(url.pathname);
        // Dashboard Identity Lookup (staff, Manage Server): saved identities list, one member, clear/save.
        const memberIdentityStaffMatch = /^\/bridge\/guilds\/(\d+)\/member-identity(?:\/(\d{17,20})(?:\/(save))?)?$/.exec(
          url.pathname,
        );
        // Member 360 hub (staff only, Manage Server): one member's cases, tickets, appeals and more.
        const memberHubMatch = /^\/bridge\/guilds\/(\d+)\/members\/(\d{17,20})\/hub$/.exec(url.pathname);
        // Dashboard text fields' @ autocomplete (staff, Manage Server): members by name.
        const memberSearchMatch = /^\/bridge\/guilds\/(\d+)\/members\/search$/.exec(url.pathname);
        const economyMatch = /^\/bridge\/guilds\/(\d+)\/economy(?:\/(.*))?$/.exec(url.pathname);
        const permissionRolesMatch =
          /^\/bridge\/guilds\/(\d+)\/permission-roles(?:\/(\d+)(?:\/(targets|grants))?)?$/.exec(url.pathname);
        const permissionCatalogMatch = /^\/bridge\/guilds\/(\d+)\/permission-catalog$/.exec(url.pathname);
        const snapshotsMatch = /^\/bridge\/guilds\/(\d+)\/snapshots(?:\/(\d+)(?:\/(rollback|download))?)?$/.exec(
          url.pathname,
        );
        const snapshotsImportMatch = /^\/bridge\/guilds\/(\d+)\/snapshots\/import$/.exec(url.pathname);
        const snapshotScheduleMatch = /^\/bridge\/guilds\/(\d+)\/snapshots\/schedule$/.exec(url.pathname);
        const botProfileRequestImageMatch = /^\/bridge\/guilds\/(\d+)\/bot-profile\/requests\/(\d+)\/image$/.exec(
          url.pathname,
        );
        const botProfileRequestCancelMatch = /^\/bridge\/guilds\/(\d+)\/bot-profile\/requests\/(\d+)\/cancel$/.exec(
          url.pathname,
        );
        const botProfileMediaMatch = /^\/bridge\/guilds\/(\d+)\/bot-profile\/media\/(avatar|banner)$/.exec(
          url.pathname,
        );
        const botProfileActionMatch =
          /^\/bridge\/guilds\/(\d+)\/bot-profile(?:\/(avatar|banner|nickname|bio|display-name-style|enabled))?$/.exec(url.pathname);
        const automodPresetMatch = /^\/bridge\/guilds\/(\d+)\/automod\/presets\/(light|standard|strict)$/.exec(
          url.pathname,
        );
        const automodTestMatch = /^\/bridge\/guilds\/(\d+)\/automod\/test$/.exec(url.pathname);
        const automodAiTextMatch = /^\/bridge\/guilds\/(\d+)\/automod\/ai-text$/.exec(url.pathname);
        const boosterBoostsMatch = /^\/bridge\/guilds\/(\d+)\/booster-roles\/boosts(\/backfill)?$/.exec(url.pathname);
        const aviaDiagnosticsMatch = req.method === "GET" ? /^\/bridge\/guilds\/(\d+)\/avia\/diagnostics$/.exec(url.pathname) : null;
        const automodNativeSyncMatch = /^\/bridge\/guilds\/(\d+)\/automod\/native-sync$/.exec(url.pathname);
        const automodMatch = /^\/bridge\/guilds\/(\d+)\/automod$/.exec(url.pathname);
        // /dehoist is what the site called it before Name Protection.
        const automodNamesMatch = /^\/bridge\/guilds\/(\d+)\/automod\/(?:names|dehoist)$/.exec(url.pathname);
        const automodImagesMatch = /^\/bridge\/guilds\/(\d+)\/automod\/(?:images(?:\/([\w-]+))?|(image-test))$/.exec(url.pathname);
        const impersonationTestMatch = /^\/bridge\/guilds\/(\d+)\/impersonation\/test$/.exec(url.pathname);
        const impersonationHistoryMatch = /^\/bridge\/guilds\/(\d+)\/impersonation\/history\/(\d+)$/.exec(
          url.pathname,
        );
        const impersonationAlertsMatch =
          /^\/bridge\/guilds\/(\d+)\/impersonation\/alerts(?:\/([\w-]+)\/(resolve|dismiss))?$/.exec(url.pathname);
        const impersonationWatchlistMatch =
          /^\/bridge\/guilds\/(\d+)\/impersonation\/watchlist(?:\/([\w-]+))?$/.exec(url.pathname);
        const impersonationMatch = /^\/bridge\/guilds\/(\d+)\/impersonation$/.exec(url.pathname);
        const incidentResponseConfigMatch = /^\/bridge\/guilds\/(\d+)\/incident-response$/.exec(url.pathname);
        const incidentsMatch =
          /^\/bridge\/guilds\/(\d+)\/incidents(?:\/(\d+)(?:\/(resolve|dismiss|acknowledge|reopen|notes))?)?$/.exec(
            url.pathname,
          );
        const incidentNoteOneMatch = /^\/bridge\/guilds\/(\d+)\/incidents\/(\d+)\/notes\/(\d+)$/.exec(url.pathname);
        const incidentExtraMatch = /^\/bridge\/guilds\/(\d+)\/incidents\/(stats|bulk)$/.exec(url.pathname);
        const incidentUnlockMatch =
          /^\/bridge\/guilds\/(\d+)\/incidents\/lockdowns\/(\d+)\/unlock$/.exec(url.pathname);
        const musicSearchMatch = /^\/bridge\/guilds\/(\d+)\/music\/search$/.exec(url.pathname);
        const musicQueueMatch = /^\/bridge\/guilds\/(\d+)\/music\/queue$/.exec(url.pathname);
        const musicQueueActionMatch = /^\/bridge\/guilds\/(\d+)\/music\/queue\/(remove|move|clear|playlist)$/.exec(url.pathname);
        const musicActionMatch =
          /^\/bridge\/guilds\/(\d+)\/music\/(skip|pause|stop|shuffle|loop|volume|filter|join|autoplay)$/.exec(url.pathname);
        const musicMatch = /^\/bridge\/guilds\/(\d+)\/music$/.exec(url.pathname);
        const musicHistoryMatch = /^\/bridge\/guilds\/(\d+)\/music\/history$/.exec(url.pathname);
        const musicRadioMatch = /^\/bridge\/guilds\/(\d+)\/music\/(radios|radio\/tune|radio\/leave)$/.exec(url.pathname);
        const guildMatch = /^\/bridge\/guilds\/(\d+)\/(config|entities|stats)$/.exec(
          url.pathname,
        );
        const aiActionMatch = /^\/bridge\/guilds\/(\d+)\/ai\/(generate|status|wizard|character|command)$/.exec(url.pathname);
        const switchActionMatch = /^\/bridge\/guilds\/(\d+)\/switch\/(status|read|mee6-levels)$/.exec(url.pathname);
        if (
          !publicLeaderboardMatch &&
          !publicVoiceLeaderboardMatch &&
          !publicBoardMatch &&
          !publicGuildMatch &&
          !customChartOneMatch &&
          !customChartsMatch &&
          !entityStatsMatch &&
          !statsIntelMatch &&
          !commandsMatch &&
          !feedsCollectionMatch &&
          !feedsExtraMatch &&
          !feedOneMatch &&
          !feedActionMatch &&
          !blueskyResolveMatch &&
          !blueskyFeedTestMatch &&
          !blueskyFeedOneMatch &&
          !blueskyFeedsMatch &&
          !blueskyExtraMatch &&
          !dbRowMatch &&
          !dbTableMatch &&
          !dbTablesMatch &&
          !modCaseMatch &&
          !modCasesMatch &&
          !casePublishMatch &&
          !caseEvidenceFileMatch &&
          !caseEvidenceMatch &&
          !evidenceUserMatch &&
          !evidenceMatch &&
          !raidMeshInviteMatch &&
          !raidMeshRedeemMatch &&
          !raidMeshLinkMatch &&
          !raidMeshLinksMatch &&
          !logStatsMatch &&
          !logOverviewMatch &&
          !logTestMatch &&
          !logOneMatch &&
          !logsMatch &&
          !watchdogMatch &&
          !reviewOneMatch &&
          !reviewsMatch &&
          !reviewActionMatch &&
          !reviewStatsMatch &&
          !applicationNoteMatch &&
          !applicationExtraMatch &&
          !formResultsMatch &&
          !applicationsMatch &&
          !appealsMatch &&
          !suggestionActionMatch &&
          !suggestionCommentOneMatch &&
          !suggestionCommentsMatch &&
          !suggestionOneMatch &&
          !suggestionStatsMatch &&
          !suggestionsMatch &&
          !suggestionExtraMatch &&
          !ticketActionMatch &&
          !ticketPanelPublishMatch &&
          !ticketBlacklistMatch &&
          !ticketStatsMatch &&
          !ticketBulkMatch &&
          !ticketOneMatch &&
          !ticketsMatch &&
          !ticketTranscriptMatch &&
          !ticketAiMatch &&
          !charactersMatch &&
          !characterAvatarMatch &&
          !filesMatch &&
          !giveawayActionMatch &&
          !giveawayEntrantsMatch &&
          !giveawayBlacklistMatch &&
          !giveawayTemplateOneMatch &&
          !giveawayTemplatesMatch &&
          !giveawayPreviewMatch &&
          !giveawayOneMatch &&
          !giveawaysMatch &&
          !quizzesMatch &&
          !scamProtectMatch &&
          !ttsBlacklistMatch &&
          !welcomeAssetMatch &&
          !welcomePreviewMatch &&
          !welcomeTestMatch &&
          !activityRewardsMatch &&
          !inviteTrackerMatch &&
          !teamControlMatch &&
          !teamKioskMatch &&
          !messageKitsMatch &&
          !serverAutopilotMatch &&
          !evidencePagesMatch &&
          !onboardingMatch &&
          !birthdaysMatch &&
          !rolePanelsPreviewMatch &&
          !rolePanelsTestMatch &&
          !rolePanelsValidateMatch &&
          !passportMatch &&
          !passportAltsMatch &&
          !nameHistoryMatch &&
          !memberIdentityCardMatch &&
          !memberIdentityStaffMatch &&
          !memberHubMatch &&
          !memberSearchMatch &&
          !economyMatch &&
          !permissionRolesMatch &&
          !permissionCatalogMatch &&
          !snapshotsMatch &&
          !snapshotsImportMatch &&
          !snapshotScheduleMatch &&
          !botProfileRequestImageMatch &&
          !botProfileRequestCancelMatch &&
          !botProfileMediaMatch &&
          !botProfileActionMatch &&
          !automodPresetMatch &&
          !automodTestMatch &&
          !automodAiTextMatch &&
          !boosterBoostsMatch &&
          !aviaDiagnosticsMatch &&
          !automodNativeSyncMatch &&
          !automodMatch &&
          !automodNamesMatch &&
          !automodImagesMatch &&
          !impersonationTestMatch &&
          !impersonationHistoryMatch &&
          !impersonationAlertsMatch &&
          !impersonationWatchlistMatch &&
          !impersonationMatch &&
          !incidentResponseConfigMatch &&
          !incidentsMatch &&
          !incidentNoteOneMatch &&
          !incidentExtraMatch &&
          !incidentUnlockMatch &&
          !musicSearchMatch &&
          !musicQueueMatch &&
          !musicQueueActionMatch &&
          !musicActionMatch &&
          !musicMatch &&
          !musicHistoryMatch &&
          !musicRadioMatch &&
          !guildMatch &&
          !aiActionMatch &&
          !switchActionMatch
        ) {
          sendJson(res, 404, { error: "Not found" });
          return;
        }

        const guildId = (
          publicLeaderboardMatch?.[1] ??
          publicVoiceLeaderboardMatch?.[1] ??
          publicBoardMatch?.[1] ??
          publicGuildMatch?.[1] ??
          customChartOneMatch?.[1] ??
          customChartsMatch?.[1] ??
          entityStatsMatch?.[1] ??
          statsIntelMatch?.[1] ??
          commandsMatch?.[1] ??
          feedsCollectionMatch?.[1] ??
          feedsExtraMatch?.[1] ??
          feedOneMatch?.[1] ??
          feedActionMatch?.[1] ??
          blueskyResolveMatch?.[1] ??
          blueskyFeedTestMatch?.[1] ??
          blueskyFeedOneMatch?.[1] ??
          blueskyFeedsMatch?.[1] ??
          blueskyExtraMatch?.[1] ??
          dbRowMatch?.[1] ??
          dbTableMatch?.[1] ??
          dbTablesMatch?.[1] ??
          modCaseMatch?.[1] ??
          modCasesMatch?.[1] ??
          casePublishMatch?.[1] ??
          caseEvidenceFileMatch?.[1] ??
          caseEvidenceMatch?.[1] ??
          evidenceUserMatch?.[1] ??
          evidenceMatch?.[1] ??
          raidMeshInviteMatch?.[1] ??
          raidMeshRedeemMatch?.[1] ??
          raidMeshLinkMatch?.[1] ??
          raidMeshLinksMatch?.[1] ??
          logStatsMatch?.[1] ??
          logOverviewMatch?.[1] ??
          logTestMatch?.[1] ??
          logOneMatch?.[1] ??
          logsMatch?.[1] ??
          watchdogMatch?.[1] ??
          reviewOneMatch?.[1] ??
          reviewsMatch?.[1] ??
          reviewActionMatch?.[1] ??
          reviewStatsMatch?.[1] ??
          applicationNoteMatch?.[1] ??
          applicationExtraMatch?.[1] ??
          formResultsMatch?.[1] ??
          applicationsMatch?.[1] ??
          appealsMatch?.[1] ??
          suggestionActionMatch?.[1] ??
          suggestionCommentOneMatch?.[1] ??
          suggestionCommentsMatch?.[1] ??
          suggestionOneMatch?.[1] ??
          suggestionStatsMatch?.[1] ??
          suggestionsMatch?.[1] ??
          suggestionExtraMatch?.[1] ??
          ticketActionMatch?.[1] ??
          ticketPanelPublishMatch?.[1] ??
          ticketBlacklistMatch?.[1] ??
          ticketStatsMatch?.[1] ??
          ticketBulkMatch?.[1] ??
          ticketOneMatch?.[1] ??
          ticketsMatch?.[1] ??
          ticketTranscriptMatch?.[1] ??
          ticketAiMatch?.[1] ??
          charactersMatch?.[1] ??
          characterAvatarMatch?.[1] ??
          filesMatch?.[1] ??
          giveawayActionMatch?.[1] ??
          giveawayEntrantsMatch?.[1] ??
          giveawayBlacklistMatch?.[1] ??
          giveawayTemplateOneMatch?.[1] ??
          giveawayTemplatesMatch?.[1] ??
          giveawayPreviewMatch?.[1] ??
          giveawayOneMatch?.[1] ??
          giveawaysMatch?.[1] ??
          quizzesMatch?.[1] ??
          scamProtectMatch?.[1] ??
          ttsBlacklistMatch?.[1] ??
          welcomeAssetMatch?.[1] ??
          welcomePreviewMatch?.[1] ??
          welcomeTestMatch?.[1] ??
          activityRewardsMatch?.[1] ??
          inviteTrackerMatch?.[1] ??
          teamControlMatch?.[1] ??
          teamKioskMatch?.[1] ??
          messageKitsMatch?.[1] ??
          serverAutopilotMatch?.[1] ??
          evidencePagesMatch?.[1] ??
          onboardingMatch?.[1] ??
          birthdaysMatch?.[1] ??
          rolePanelsPreviewMatch?.[1] ??
          rolePanelsTestMatch?.[1] ??
          rolePanelsValidateMatch?.[1] ??
          passportMatch?.[1] ??
          passportAltsMatch?.[1] ??
          passportAssetMatch?.[1] ??
          nameHistoryMatch?.[1] ??
          memberIdentityCardMatch?.[1] ??
          memberIdentityStaffMatch?.[1] ??
          memberHubMatch?.[1] ??
          memberSearchMatch?.[1] ??
          economyMatch?.[1] ??
          permissionRolesMatch?.[1] ??
          permissionCatalogMatch?.[1] ??
          snapshotsMatch?.[1] ??
          snapshotsImportMatch?.[1] ??
          snapshotScheduleMatch?.[1] ??
          botProfileRequestImageMatch?.[1] ??
          botProfileRequestCancelMatch?.[1] ??
          botProfileMediaMatch?.[1] ??
          botProfileActionMatch?.[1] ??
          automodPresetMatch?.[1] ??
          automodTestMatch?.[1] ??
          automodAiTextMatch?.[1] ??
          boosterBoostsMatch?.[1] ??
          aviaDiagnosticsMatch?.[1] ??
          automodNativeSyncMatch?.[1] ??
          automodMatch?.[1] ??
          automodNamesMatch?.[1] ??
          automodImagesMatch?.[1] ??
          impersonationTestMatch?.[1] ??
          impersonationHistoryMatch?.[1] ??
          impersonationAlertsMatch?.[1] ??
          impersonationWatchlistMatch?.[1] ??
          impersonationMatch?.[1] ??
          incidentResponseConfigMatch?.[1] ??
          incidentsMatch?.[1] ??
          incidentNoteOneMatch?.[1] ??
          incidentExtraMatch?.[1] ??
          incidentUnlockMatch?.[1] ??
          musicSearchMatch?.[1] ??
          musicQueueMatch?.[1] ??
          musicQueueActionMatch?.[1] ??
          musicActionMatch?.[1] ??
          musicMatch?.[1] ??
          musicHistoryMatch?.[1] ??
          musicRadioMatch?.[1] ??
          guildMatch?.[1] ??
          aiActionMatch?.[1] ??
          switchActionMatch?.[1]
        )!;
        const guild = client.guilds.cache.get(guildId);
        if (!guild) {
          sendJson(res, 404, { error: "Guild not found (bot is not in that server)." });
          return;
        }

        if (quizzesMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { handleQuizzesRequest } = await import("./webQuizzes.js");
          const result = await handleQuizzesRequest({
            client,
            guild,
            userId,
            method: req.method ?? "GET",
            subPath: quizzesMatch[2] ?? "",
            query: url.searchParams,
            managesServer: await memberCanManage(guild, userId),
            readJson: async () => {
              try {
                const raw = await readBody(req);
                const parsed = raw.trim() ? (JSON.parse(raw) as unknown) : {};
                return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
              } catch {
                return null;
              }
            },
          });
          sendJson(res, result.status, result.status === 200 && result.body && typeof result.body === "object" ? { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...(result.body as object) } : result.body);
          return;
        }

        if (aviaDiagnosticsMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const plugins = (url.searchParams.get("plugins") ?? "").split(",").filter(Boolean);
          const { runAviaDiagnostics } = await import("../core/avia/diagnostics.js");
          sendJson(res, 200, await runAviaDiagnostics(guild, plugins));
          return;
        }

        if (boosterBoostsMatch) {
          const { getWebBoostCounting, startWebBoostBackfill } = await import("./webBoosterRoles.js");
          const backfill = Boolean(boosterBoostsMatch[2]);
          let userId: string | undefined;
          if (req.method === "GET" && !backfill) {
            userId = url.searchParams.get("userId")?.trim();
          } else if (req.method === "POST" && backfill) {
            try {
              userId = (JSON.parse(await readBody(req)) as { userId?: string }).userId?.trim();
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          } else {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          sendJson(res, 200, backfill ? startWebBoostBackfill(guild) : await getWebBoostCounting(guild));
          return;
        }

        if (automodNamesMatch) {
          // GET: the latest scan's progress. POST: start renaming everyone already in the server.
          let userId = url.searchParams.get("userId")?.trim();
          if (req.method === "POST") {
            try {
              userId = (JSON.parse((await readBody(req)) || "{}") as { userId?: string }).userId?.trim();
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          } else if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { getNameScanStatus, startNameScan } = await import("../plugins/automod/functions/nameCleanup.js");
          if (req.method === "GET") {
            sendJson(res, 200, { status: getNameScanStatus(guildId) });
            return;
          }
          const started = await startNameScan(guild);
          if (!started.ok) {
            sendJson(res, 409, { error: started.error });
            return;
          }
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_automod",
            title: "Name Protection run started",
            summary: "Dreamliner started fixing the names of current members.",
            details: [],
          });
          sendJson(res, 200, { status: started.status });
          return;
        }

        if (automodImagesMatch) {
          // /images: this server's blocked and allowed pictures. /image-test: what each check makes of a picture.
          const [, , imageId, isTest] = automodImagesMatch;
          let body: { userId?: unknown; imageBase64?: unknown; label?: unknown; kind?: unknown } = {};
          if (req.method === "POST") {
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const userId = (typeof body.userId === "string" ? body.userId : url.searchParams.get("userId"))?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const images = await import("./webAutomodImages.js");
          const track = (title: string, summary: string) =>
            trackDashboardAction(client, guildId, userId, { eventType: "dashboard_automod", title, summary, details: [] });
          try {
            if (isTest && req.method === "POST") {
              sendJson(res, 200, await images.testWebAutomodImage(guildId, body.imageBase64));
              return;
            }
            if (!isTest && !imageId && (req.method === "GET" || req.method === "POST")) {
              if (req.method === "POST") {
                const added = await images.addWebAutomodImage(guildId, userId, body);
                const list = added.kind === "block" ? "blocked" : "allowed";
                track(added.kind === "block" ? "Image blocked" : "Image allowed", `${added.label || "An image"} was added to this server's ${list} images.`);
              }
              sendJson(res, 200, images.listWebAutomodImages(guildId));
              return;
            }
            if (imageId && req.method === "DELETE") {
              if (images.removeWebAutomodImage(guildId, imageId)) {
                track("Image removed from a list", "An image was removed from this server's blocked and allowed images.");
              }
              sendJson(res, 200, images.listWebAutomodImages(guildId));
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
          } catch (error) {
            if (!(error instanceof images.GuildImageError)) throw error;
            sendJson(res, 400, { error: error.message });
          }
          return;
        }

        if (automodMatch || automodTestMatch || automodAiTextMatch || automodPresetMatch || automodNativeSyncMatch) {
          const {
            applyWebAutomodPreset,
            getWebAutomodState,
            saveWebAutomod,
            scoreWebAiText,
            syncWebAutomodNative,
            testWebAutomod,
          } = await import("./webAutomod.js");

          if (automodMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await getWebAutomodState(client, guildId));
            return;
          }

          if (automodMatch && req.method === "PUT") {
            let body: { userId?: string; enabled?: boolean; config?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as {
                userId?: string;
                enabled?: boolean;
                config?: unknown;
              };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const saved = await saveWebAutomod(client, guildId, userId, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_automod",
                title: "Automod updated",
                summary: "Automod settings were saved from the dashboard.",
                details: [
                  typeof body.enabled === "boolean" ? `Enabled: ${body.enabled ? "yes" : "no"}` : "",
                ],
              });
              sendJson(res, 200, saved);
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to save automod",
              });
            }
            return;
          }

          if (automodTestMatch && req.method === "POST") {
            let body: { userId?: string; sample?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; sample?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || typeof body.sample !== "string") {
              sendJson(res, 400, { error: "userId and sample are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await testWebAutomod(client, guildId, body.sample));
            return;
          }

          if (automodAiTextMatch && req.method === "POST") {
            let body: { userId?: string; sample?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; sample?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || typeof body.sample !== "string") {
              sendJson(res, 400, { error: "userId and sample are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, scoreWebAiText(body.sample));
            return;
          }

          if (automodNativeSyncMatch && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const synced = await syncWebAutomodNative(client, guildId);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_automod",
                title: "Native AutoMod synced",
                summary: "Native Discord AutoMod rules were resynced from the dashboard.",
              });
              sendJson(res, 200, synced);
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to sync native AutoMod",
              });
            }
            return;
          }

          if (automodPresetMatch && req.method === "POST") {
            let body: { userId?: string; enable?: boolean; preview?: boolean };
            try {
              body = JSON.parse(await readBody(req)) as {
                userId?: string;
                enable?: boolean;
                preview?: boolean;
              };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            const preset = automodPresetMatch[2] as "light" | "standard" | "strict";
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const applied = await applyWebAutomodPreset(client, guildId, userId, preset, {
                enablePlugin: body.enable !== false,
                preview: body.preview === true,
              });
              if (body.preview !== true) {
                trackDashboardAction(client, guildId, userId, {
                  eventType: "dashboard_automod",
                  title: "Automod preset applied",
                  summary: `Applied automod preset \`${preset}\` from the dashboard.`,
                  payload: { preset },
                });
              }
              sendJson(res, 200, applied);
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to apply preset",
              });
            }
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (
          impersonationMatch ||
          impersonationWatchlistMatch ||
          impersonationAlertsMatch ||
          impersonationHistoryMatch ||
          impersonationTestMatch
        ) {
          const {
            addWebWatchlistEntry,
            getWebIdentityHistory,
            getWebImpersonationState,
            ImpersonationWatchlistError,
            listWebAlerts,
            listWebWatchlist,
            removeWebWatchlistEntry,
            resolveWebAlert,
            saveWebImpersonation,
            testWebImpersonation,
          } = await import("./webImpersonation.js");

          if (impersonationMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await getWebImpersonationState(guildId));
            return;
          }

          if (impersonationMatch && req.method === "PUT") {
            let body: { userId?: string; enabled?: boolean; config?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const saved = await saveWebImpersonation(guildId, userId, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_impersonation",
                title: "Impersonation Detection updated",
                summary: "Impersonation Detection settings were saved from the dashboard.",
                details: [typeof body.enabled === "boolean" ? `Enabled: ${body.enabled ? "yes" : "no"}` : ""],
              });
              sendJson(res, 200, saved);
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to save Impersonation Detection",
              });
            }
            return;
          }

          if (impersonationWatchlistMatch && !impersonationWatchlistMatch[2] && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, { ok: true, entries: await listWebWatchlist(guildId) });
            return;
          }

          if (impersonationWatchlistMatch && !impersonationWatchlistMatch[2] && req.method === "POST") {
            let body: {
              userId?: string;
              label?: unknown;
              targetUserId?: unknown;
              name?: unknown;
              imageBase64?: unknown;
              imageUrl?: unknown;
              phash?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const entry = await addWebWatchlistEntry({
                guildId,
                userId,
                label: typeof body.label === "string" ? body.label : "",
                targetUserId: typeof body.targetUserId === "string" ? body.targetUserId : undefined,
                name: typeof body.name === "string" ? body.name : undefined,
                imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
                imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined,
                phash: typeof body.phash === "string" ? body.phash : undefined,
              });
              sendJson(res, 200, { ok: true, entry });
            } catch (error) {
              sendJson(res, error instanceof ImpersonationWatchlistError ? 400 : 502, {
                error: error instanceof Error ? error.message : "Failed to add watchlist entry",
              });
            }
            return;
          }

          if (impersonationWatchlistMatch && impersonationWatchlistMatch[2] && req.method === "DELETE") {
            let body: { userId?: string };
            try {
              body = JSON.parse((await readBody(req)) || "{}") as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const ok = await removeWebWatchlistEntry(guildId, impersonationWatchlistMatch[2]!);
            if (!ok) {
              sendJson(res, 404, { error: "Watchlist entry not found." });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (impersonationAlertsMatch && !impersonationAlertsMatch[2] && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const status = url.searchParams.get("status");
            sendJson(res, 200, {
              ok: true,
              alerts: await listWebAlerts(client, guildId, {
                status: status === "open" || status === "resolved" || status === "dismissed" ? status : undefined,
              }),
            });
            return;
          }

          if (impersonationAlertsMatch && impersonationAlertsMatch[2] && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse((await readBody(req)) || "{}") as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const status = impersonationAlertsMatch[3] === "resolve" ? "resolved" : "dismissed";
            const alert = await resolveWebAlert(client, guildId, impersonationAlertsMatch[2]!, status, userId);
            if (!alert) {
              sendJson(res, 404, { error: "Alert not found." });
              return;
            }
            sendJson(res, 200, { ok: true, alert });
            return;
          }

          if (impersonationHistoryMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, { ok: true, entries: await getWebIdentityHistory(guildId, impersonationHistoryMatch[2]!) });
            return;
          }

          if (impersonationTestMatch && req.method === "POST") {
            let body: {
              userId?: string;
              targetUserId?: unknown;
              name?: unknown;
              imageBase64?: unknown;
              imageUrl?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const result = await testWebImpersonation(client, guildId, {
                targetUserId: typeof body.targetUserId === "string" ? body.targetUserId : undefined,
                name: typeof body.name === "string" ? body.name : undefined,
                imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
                imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined,
              });
              sendJson(res, 200, { ok: true, ...result });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to test." });
            }
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (botProfileRequestImageMatch || botProfileRequestCancelMatch || botProfileMediaMatch || botProfileActionMatch) {
          const {
            cancelBridgeBrandRequest,
            clearBridgeBrandImage,
            getBridgeBotBrandRequestImage,
            getBridgeBotProfile,
            getBridgeLiveBrandImage,
            setBridgeBotBio,
            setBridgeBotCustomisationEnabled,
            setBridgeBotDisplayNameStyle,
            setBridgeBotNickname,
            submitBridgeBrandImage,
          } = await import("./webBotProfile.js");

          const requireManage = async (userId: string | null | undefined): Promise<string | null> => {
            const id = userId?.trim();
            if (!id) {
              sendJson(res, 400, { error: "userId is required" });
              return null;
            }
            if (!(await memberCanManage(guild, id))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return null;
            }
            return id;
          };

          if (botProfileActionMatch && !botProfileActionMatch[2] && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            const result = await getBridgeBotProfile(client, configManager, guild);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, result.profile);
            return;
          }

          if (botProfileMediaMatch && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            const kind = botProfileMediaMatch[2] as "avatar" | "banner";
            const result = await getBridgeLiveBrandImage(client, guild, kind);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendBinary(res, 200, result.body, result.contentType);
            return;
          }

          if (botProfileRequestImageMatch && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            const requestId = Number(botProfileRequestImageMatch[2]);
            const result = await getBridgeBotBrandRequestImage(guildId, requestId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendBinary(res, 200, result.png, "image/png");
            return;
          }

          if (botProfileRequestCancelMatch && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = await requireManage(body.userId);
            if (!userId) return;
            const requestId = Number(botProfileRequestCancelMatch[2]);
            const result = await cancelBridgeBrandRequest(client, guildId, requestId, userId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_bot_brand",
              title: "Bot brand request cancelled",
              summary: `Cancelled pending ${result.request.kind} request #${result.request.id} from the dashboard.`,
              payload: { requestId: result.request.id, kind: result.request.kind },
            });
            sendJson(res, 200, { ok: true, request: result.request });
            return;
          }

          const action = botProfileActionMatch?.[2];

          if (action === "avatar" || action === "banner") {
            if (req.method === "POST") {
              let body: { userId?: string; imageBase64?: string };
              try {
                body = JSON.parse(await readBody(req)) as typeof body;
              } catch {
                sendJson(res, 400, { error: "Invalid JSON body" });
                return;
              }
              const userId = await requireManage(body.userId);
              if (!userId) return;
              if (typeof body.imageBase64 !== "string") {
                sendJson(res, 400, { error: "imageBase64 is required" });
                return;
              }
              const result = await submitBridgeBrandImage(
                client,
                configManager,
                guild,
                userId,
                action,
                body.imageBase64,
              );
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_bot_brand",
                title: `Bot ${action} submitted`,
                summary: `Queued a ${action} change for staff approval from the dashboard.`,
                details: [
                  `Request: \`#${result.request.id}\``,
                  `Review posted: ${result.reviewPosted ? "yes" : "no"}`,
                ],
                payload: { requestId: result.request.id, kind: action },
              });
              sendJson(res, 200, {
                ok: true,
                request: result.request,
                reviewPosted: result.reviewPosted,
                applied: result.applied,
              });
              return;
            }

            if (req.method === "DELETE") {
              let body: { userId?: string };
              try {
                body = JSON.parse(await readBody(req)) as typeof body;
              } catch {
                sendJson(res, 400, { error: "Invalid JSON body" });
                return;
              }
              const userId = await requireManage(body.userId);
              if (!userId) return;
              const result = await clearBridgeBrandImage(configManager, guild, userId, action);
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_bot_brand",
                title: `Bot ${action} cleared`,
                summary: `Cleared Dreamliner's server ${action} from the dashboard.`,
                payload: { kind: action },
              });
              sendJson(res, 200, { ok: true });
              return;
            }
          }

          if (action === "nickname" && req.method === "PUT") {
            let body: { userId?: string; nick?: string | null };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = await requireManage(body.userId);
            if (!userId) return;
            if (!("nick" in body)) {
              sendJson(res, 400, { error: "nick is required (string or null to clear)" });
              return;
            }
            const result = await setBridgeBotNickname(
              configManager,
              guild,
              userId,
              body.nick == null ? null : String(body.nick),
            );
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_bot_brand",
              title: "Bot nickname updated",
              summary: result.nick
                ? `Set Dreamliner's nickname to **${result.nick}** from the dashboard.`
                : "Cleared Dreamliner's nickname from the dashboard.",
              payload: { nick: result.nick },
            });
            sendJson(res, 200, { ok: true, nick: result.nick });
            return;
          }

          if (action === "bio" && req.method === "PUT") {
            let body: { userId?: string; bio?: string | null };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = await requireManage(body.userId);
            if (!userId) return;
            if (!("bio" in body)) {
              sendJson(res, 400, { error: "bio is required (string or null to clear)" });
              return;
            }
            const result = await setBridgeBotBio(
              configManager,
              guild,
              userId,
              body.bio == null ? null : String(body.bio),
            );
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_bot_brand",
              title: "Bot bio updated",
              summary: result.bio
                ? "Updated Dreamliner's server bio from the dashboard."
                : "Cleared Dreamliner's server bio from the dashboard.",
              payload: { bioLength: result.bio?.length ?? 0 },
            });
            sendJson(res, 200, { ok: true, bio: result.bio });
            return;
          }

          if (action === "display-name-style" && req.method === "PUT") {
            let body: {
              userId?: string;
              style?: { fontId?: unknown; effectId?: unknown; colors?: unknown } | null;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = await requireManage(body.userId);
            if (!userId) return;
            if (!("style" in body)) {
              sendJson(res, 400, { error: "style is required (object or null to clear)" });
              return;
            }
            const style =
              body.style == null
                ? null
                : {
                    fontId: Number(body.style.fontId),
                    effectId: Number(body.style.effectId),
                    colors: Array.isArray(body.style.colors)
                      ? body.style.colors.map((color) => Number(color))
                      : [],
                  };
            const result = await setBridgeBotDisplayNameStyle(
              client,
              configManager,
              guild,
              userId,
              style,
            );
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_bot_brand",
              title: "Bot display name style updated",
              summary: style
                ? "Updated Dreamliner's display name font, effect, and colors from the dashboard."
                : "Cleared Dreamliner's display name style from the dashboard.",
              payload: { displayNameStyle: result.displayNameStyle },
            });
            sendJson(res, 200, {
              ok: true,
              displayNameStyle: result.displayNameStyle,
            });
            return;
          }

          if (action === "enabled" && req.method === "PUT") {
            let body: { userId?: string; enabled?: boolean };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = await requireManage(body.userId);
            if (!userId) return;
            if (typeof body.enabled !== "boolean") {
              sendJson(res, 400, { error: "enabled is required (boolean)" });
              return;
            }
            const result = await setBridgeBotCustomisationEnabled(
              client,
              configManager,
              guild,
              userId,
              body.enabled,
            );
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_bot_brand",
              title: `Custom Branding ${body.enabled ? "enabled" : "disabled"}`,
              summary: body.enabled
                ? "Turned on Custom Branding and applied the saved profile from the dashboard."
                : "Turned off Custom Branding and reverted to Dreamliner's default profile from the dashboard.",
              payload: { enabled: body.enabled },
            });
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (birthdaysMatch) {
          const action = birthdaysMatch[2];
          const { getBirthdayOverview, previewBirthdayMessage, sendBirthdayTest } = await import("./webBirthdays.js");
          let userId: string | undefined;
          let body: { userId?: string; config?: unknown; target?: unknown } = {};
          if (action === "overview" && req.method === "GET") {
            userId = url.searchParams.get("userId")?.trim();
          } else if (action !== "overview" && req.method === "POST") {
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            userId = body.userId?.trim();
          } else {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          if (action === "overview") {
            sendJson(res, 200, await getBirthdayOverview(guild));
            return;
          }
          if (action === "preview") {
            try {
              sendJson(res, 200, { ok: true, ...(await previewBirthdayMessage(client, guild, userId, body)) });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to build preview" });
            }
            return;
          }
          const member = await guild.members.fetch(userId).catch(() => null);
          if (!member) {
            sendJson(res, 404, { error: "Could not find your member in this server." });
            return;
          }
          const result = await sendBirthdayTest(guild, member, body);
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (inviteTrackerMatch) {
          const action = inviteTrackerMatch[2]!;
          const targetId = inviteTrackerMatch[3];
          const bridge = await import("./webInviteTracker.js");
          const isGet = req.method === "GET";
          const isPost = req.method === "POST";
          const isDelete = req.method === "DELETE";
          const allowed =
            (isGet && ["status", "leaderboard", "member", "links", "analytics"].includes(action)) ||
            (isPost && ["bonus", "reset", "links", "raid", "preview"].includes(action)) ||
            (isDelete && action === "links");
          // Only member/:id and links/:id (DELETE) take an ID segment.
          const idOk = action === "member" ? Boolean(targetId) : action === "links" && isDelete ? Boolean(targetId) : !targetId;
          if (!allowed || !idOk) {
            sendJson(res, allowed ? 404 : 405, { error: allowed ? "Not found" : "Method not allowed" });
            return;
          }

          let body: Record<string, unknown> = {};
          let userId: string | undefined;
          if (isGet) {
            userId = url.searchParams.get("userId")?.trim();
          } else {
            try {
              body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            userId = typeof body.userId === "string" ? body.userId.trim() : undefined;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          try {
            if (action === "status") {
              sendJson(res, 200, await bridge.getInviteTrackerStatus(guild));
            } else if (action === "leaderboard") {
              const page = Number(url.searchParams.get("page") ?? 1);
              const pageSize = Number(url.searchParams.get("pageSize") ?? 25);
              sendJson(res, 200, await bridge.getInviteTrackerLeaderboard(guild, page, pageSize));
            } else if (action === "member") {
              sendJson(res, 200, await bridge.getInviteTrackerMember(guild, targetId!));
            } else if (action === "analytics") {
              sendJson(res, 200, await bridge.getInviteTrackerAnalytics(guild, url.searchParams.get("range")));
            } else if (action === "links" && isGet) {
              sendJson(res, 200, await bridge.listInviteTrackerLinks(guild));
            } else if (action === "links" && isDelete) {
              const result = await bridge.deleteInviteTrackerLink(guild, Number(targetId));
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Tracked link deleted",
                summary: `Invite Tracker link #${targetId} was deleted.`,
                details: [],
                payload: { linkId: Number(targetId) },
              });
              sendJson(res, 200, result);
            } else if (action === "links") {
              const result = await bridge.createInviteTrackerLink(guild, userId, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Tracked link created",
                summary: `Invite Tracker link "${result.link.name}" was created.`,
                details: [`Code: ${result.link.code}`],
                payload: { linkId: result.link.id },
              });
              sendJson(res, 200, result);
            } else if (action === "bonus") {
              const result = bridge.postInviteTrackerBonus(guild, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Invites adjusted",
                summary: `Bonus invites changed for ${String(body.memberId)}.`,
                details: [`Amount: ${String(body.amount)}`],
                payload: { memberId: body.memberId, amount: body.amount },
              });
              sendJson(res, 200, result);
            } else if (action === "reset") {
              const result = bridge.postInviteTrackerReset(guild, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Invites reset",
                summary: body.scope === "all" ? "Every member's invites were reset." : `Invites were reset for ${String(body.memberId)}.`,
                details: [],
                payload: { scope: body.scope, memberId: body.memberId ?? null },
              });
              sendJson(res, 200, result);
            } else if (action === "raid") {
              const result = await bridge.postInviteTrackerRaid(guild, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: body.action === "pause" ? "Invites paused" : "Invites resumed",
                summary: result.invitesPausedUntil ? `Invites paused until ${result.invitesPausedUntil}.` : "Invites were resumed.",
                details: [],
                payload: result,
              });
              sendJson(res, 200, result);
            } else {
              const preview = await bridge.previewInviteTrackerMessage(client, guild, userId, body);
              sendJson(res, 200, { ok: true, ...preview });
            }
          } catch (error) {
            const status = error instanceof bridge.InviteBridgeError ? error.status : 500;
            sendJson(res, status, { error: error instanceof Error ? error.message : "Invite Tracker request failed" });
          }
          return;
        }

        if (teamControlMatch) {
          const method = req.method ?? "GET";
          if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          let userId: string | undefined;
          if (method === "GET") {
            userId = url.searchParams.get("userId")?.trim();
          } else {
            try {
              const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
              body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            userId = typeof body.userId === "string" ? body.userId.trim() : undefined;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const bridge = await import("./webTeamControl.js");
          try {
            const result = await bridge.handleTeamControlBridge(client, guild, method, teamControlMatch[2]!.split("/"), url.searchParams, body, userId);
            if ("csv" in result) {
              res.writeHead(result.status, {
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": `attachment; filename="${result.filename}"`,
                "Content-Length": Buffer.byteLength(result.csv),
              });
              res.end(result.csv);
            } else {
              sendJson(res, result.status, result.json);
            }
          } catch (error) {
            const status = error instanceof bridge.TeamBridgeError ? error.status : 500;
            if (status === 500) log.error("Team Control bridge request failed:", error);
            sendJson(res, status, { error: error instanceof Error && status !== 500 ? error.message : "Team Control request failed" });
          }
          return;
        }

        if (teamKioskMatch) {
          const method = req.method ?? "GET";
          const area = teamKioskMatch[2]!;
          const assetId = teamKioskMatch[3] ?? null;
          if (assetId && area !== "assets") {
            sendJson(res, 404, { error: "Not found" });
            return;
          }
          const kiosk = await import("./webTeamKiosk.js");
          const { parseTzOffset } = await import("../plugins/team_control/functions/kiosk.js");
          // The site forwards its own signed-in session user as `?userId=` (never a browser-supplied
          // id), on writes too, so the per-user limits in rateLimit.ts apply to every kiosk call.
          const viewerId = url.searchParams.get("userId")?.trim() ?? "";
          const needsViewer = area !== "page";
          if (needsViewer && !/^\d{17,20}$/.test(viewerId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const tzOffset = parseTzOffset(url.searchParams.get("tzOffset"));
          try {
            if (area === "page" && method === "GET") {
              sendJson(res, 200, await kiosk.buildKioskPage(guild));
              return;
            }
            if (area === "me" && method === "GET") {
              sendJson(res, 200, await kiosk.getKioskState(guild, viewerId, tzOffset));
              return;
            }
            if (area === "clock" && method === "POST") {
              let body: Record<string, unknown> = {};
              try {
                const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
                body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
              } catch {
                sendJson(res, 400, { error: "Invalid JSON body" });
                return;
              }
              sendJson(res, 200, await kiosk.runKioskAction(guild, viewerId, body, tzOffset));
              return;
            }
            if (area === "assets") {
              // Background images are managed from the dashboard: Manage Server only.
              if (!(await memberCanManage(guild, viewerId))) {
                sendJson(res, 403, { error: "Missing Manage Server permission." });
                return;
              }
              if (!assetId && method === "POST") {
                let body: { imageBase64?: unknown };
                try {
                  body = JSON.parse(await readBody(req)) as typeof body;
                } catch {
                  sendJson(res, 400, { error: "Invalid JSON body" });
                  return;
                }
                if (typeof body.imageBase64 !== "string" || !body.imageBase64) {
                  sendJson(res, 400, { error: "imageBase64 is required" });
                  return;
                }
                try {
                  const saved = await kiosk.uploadKioskBackground(guildId, body.imageBase64);
                  trackDashboardAction(client, guildId, viewerId, {
                    eventType: "dashboard_config",
                    title: "Kiosk background uploaded",
                    summary: "A Team Control kiosk background was uploaded from the dashboard.",
                    details: [`Asset: \`${saved.assetId}\``],
                    payload: { assetId: saved.assetId },
                  });
                  sendJson(res, 200, { ok: true, ...saved });
                } catch (error) {
                  sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to upload image" });
                }
                return;
              }
              if (assetId && method === "GET") {
                const buf = kiosk.readKioskBackground(guildId, assetId);
                if (!buf) {
                  sendJson(res, 404, { error: "Asset not found" });
                  return;
                }
                sendBinary(res, 200, buf, "image/png");
                return;
              }
            }
            sendJson(res, 405, { error: "Method not allowed" });
          } catch (error) {
            const status = error instanceof kiosk.KioskBridgeError ? error.status : 500;
            if (status === 500) log.error("Team Control kiosk request failed:", error);
            if (status === 429) res.setHeader("Retry-After", "10");
            sendJson(res, status, {
              error: error instanceof Error && status !== 500 ? error.message : "Kiosk request failed",
              code: error instanceof kiosk.KioskBridgeError ? error.code : "error",
            });
          }
          return;
        }

        if (messageKitsMatch) {
          const method = req.method ?? "GET";
          if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          let userId: string | undefined;
          if (method === "GET") {
            userId = url.searchParams.get("userId")?.trim();
          } else {
            try {
              const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
              body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            userId = typeof body.userId === "string" ? body.userId.trim() : undefined;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { handleMessageKitsBridge } = await import("./webMessageKits.js");
          try {
            const result = await handleMessageKitsBridge(client, guild, method, messageKitsMatch[2]!.split("/"), url.searchParams, body, userId);
            if ("binary" in result) sendBinary(res, result.status, result.binary, result.contentType);
            else sendJson(res, result.status, result.json);
          } catch (error) {
            log.error("Message Kits bridge request failed:", error);
            sendJson(res, 500, { error: "Message Kits request failed" });
          }
          return;
        }

        if (onboardingMatch) {
          const method = req.method ?? "GET";
          const isCreate = onboardingMatch[2] === "create";
          if (isCreate ? method !== "POST" : !["GET", "PUT"].includes(method)) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          if (method !== "GET") {
            try {
              const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
              body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const userId = (typeof body.userId === "string" ? body.userId : url.searchParams.get("userId"))?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { createOnboardingEntity, getOnboardingState, onboardingActor, updateOnboardingState } = await import(
            "./webOnboarding.js"
          );
          try {
            if (isCreate) {
              const result = await createOnboardingEntity(guild, userId, body);
              if (result.ok) sendJson(res, 200, { ok: true, created: result.created });
              else sendJson(res, result.status, { error: result.error, ...(result.code ? { code: result.code } : {}) });
            } else if (method === "GET") {
              sendJson(res, 200, { ok: true, state: getOnboardingState(guild.id), actor: await onboardingActor(guild, userId) });
            } else {
              const result = updateOnboardingState(guild.id, userId, body);
              if (result.ok) sendJson(res, 200, { ok: true, state: result.state });
              else sendJson(res, result.status, { error: result.error });
            }
          } catch (error) {
            if (error instanceof ActorPermissionError) {
              sendJson(res, error.status, error.toJson());
              return;
            }
            log.error("Onboarding bridge request failed:", error);
            sendJson(res, 500, { error: isCreate ? "Couldn't create that. Check Dreamliner's role is high enough." : "Setup request failed" });
          }
          return;
        }

        if (serverAutopilotMatch || evidencePagesMatch) {
          const method = req.method ?? "GET";
          if (!["GET", "POST", "DELETE"].includes(method)) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: Record<string, unknown> = {};
          let userId: string | undefined;
          if (method === "GET") {
            userId = url.searchParams.get("userId")?.trim();
          } else {
            try {
              const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
              body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            userId = typeof body.userId === "string" ? body.userId.trim() : undefined;
          }
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          if (evidencePagesMatch) {
            const { handleEvidenceBridge } = await import("./webEvidenceEvents.js");
            const result = await handleEvidenceBridge(client, guild, method, evidencePagesMatch[2]!.split("/"), url.searchParams, body, userId);
            sendJson(res, result.status, result.json);
            return;
          }
          const { handleServerAutopilotBridge } = await import("./webServerAutopilot.js");
          try {
            const result = await handleServerAutopilotBridge(client, guild, method, serverAutopilotMatch![2]!.split("/"), body, userId);
            sendJson(res, result.status, result.json);
          } catch (error) {
            log.error("Server Autopilot bridge request failed:", error);
            sendJson(res, 500, { error: "Server Autopilot request failed" });
          }
          return;
        }

        if (activityRewardsMatch) {
          const action = activityRewardsMatch[2];
          const {
            getActivityOverview,
            importActivityFromStats,
            previewActivityAnnouncement,
            sendActivityTest,
          } = await import("./webActivityRewards.js");

          if (action === "overview" && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await getActivityOverview(guild));
            return;
          }

          if (req.method !== "POST" || action === "overview") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          let body: { userId?: string; config?: unknown; milestoneId?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          if (action === "preview") {
            try {
              const preview = await previewActivityAnnouncement(client, guild, userId, body);
              sendJson(res, 200, { ok: true, ...preview });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to build preview" });
            }
            return;
          }

          if (action === "test") {
            const member = await guild.members.fetch(userId).catch(() => null);
            if (!member) {
              sendJson(res, 404, { error: "Could not find your member in this server." });
              return;
            }
            const result = await sendActivityTest(guild, member, body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          // action === "import"
          const result = await importActivityFromStats(guild);
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_config",
            title: "Activity imported",
            summary: "Activity Rewards progress was backfilled from Server Stats history.",
            details: [
              `Members imported: ${result.imported}`,
              `Members newly rewarded: ${result.rewarded}`,
            ],
            payload: result,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (welcomeAssetMatch || welcomePreviewMatch || welcomeTestMatch) {
          const {
            buildWelcomePreview,
            getWelcomeBackground,
            removeWelcomeBackground,
            sendWelcomeTest,
            uploadWelcomeBackground,
          } = await import("./webWelcome.js");

          if (welcomeTestMatch && req.method === "POST") {
            let body: { userId?: string; target?: string; config?: unknown; milestoneIndex?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const targetRaw = (body.target ?? "join").trim();
            if (targetRaw !== "join" && targetRaw !== "leave" && targetRaw !== "dm" && targetRaw !== "milestone" && targetRaw !== "welcome_back") {
              sendJson(res, 400, { error: "target must be join, leave, dm, milestone, or welcome_back" });
              return;
            }
            const member = await guild.members.fetch(userId).catch(() => null);
            if (!member) {
              sendJson(res, 404, { error: "Could not find your member in this server." });
              return;
            }
            const milestoneIndex =
              typeof body.milestoneIndex === "number" && Number.isInteger(body.milestoneIndex) && body.milestoneIndex >= 0
                ? body.milestoneIndex
                : undefined;
            const result = await sendWelcomeTest(guild, member, targetRaw, body.config, milestoneIndex);
            sendJson(res, result.ok ? 200 : 400, { ok: result.ok, detail: result.detail });
            return;
          }

          if (welcomePreviewMatch && req.method === "POST") {
            let body: {
              userId?: string;
              card?: unknown;
              embed?: unknown;
              content?: string;
              sampleUserId?: string;
              memberMilestone?: { count?: unknown; name?: unknown };
              extra?: Record<string, string>;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const preview = await buildWelcomePreview(client, guild, body);
              sendJson(res, 200, { ok: true, ...preview });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to build preview",
              });
            }
            return;
          }

          if (welcomeAssetMatch && req.method === "POST" && !welcomeAssetMatch[2]) {
            let body: { userId?: string; imageBase64?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || typeof body.imageBase64 !== "string") {
              sendJson(res, 400, { error: "userId and imageBase64 are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const saved = await uploadWelcomeBackground(guildId, body.imageBase64);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_welcome",
                title: "Welcomer background uploaded",
                summary: "A welcomer card background was uploaded from the dashboard.",
                details: saved.assetId ? [`Asset: \`${saved.assetId}\``] : [],
                payload: { assetId: saved.assetId ?? null },
              });
              sendJson(res, 200, { ok: true, ...saved });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to upload image",
              });
            }
            return;
          }

          if (welcomeAssetMatch?.[2] && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const buf = getWelcomeBackground(guildId, welcomeAssetMatch[2]);
            if (!buf) {
              sendJson(res, 404, { error: "Asset not found" });
              return;
            }
            sendBinary(res, 200, buf, "image/png");
            return;
          }

          if (welcomeAssetMatch?.[2] && req.method === "DELETE") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const assetId = welcomeAssetMatch[2]!;
            const removed = removeWelcomeBackground(guildId, assetId);
            if (removed) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_welcome",
                title: "Welcomer background deleted",
                summary: "A welcomer card background was deleted from the dashboard.",
                details: [`Asset: \`${assetId}\``],
                payload: { assetId },
              });
            }
            sendJson(res, removed ? 200 : 404, {
              ok: removed,
              error: removed ? undefined : "Asset not found",
            });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (switchActionMatch) {
          const action = switchActionMatch[2];
          let body: { userId?: string } & Record<string, unknown> = {};
          if (req.method === "POST") {
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const userId = (req.method === "GET" ? url.searchParams.get("userId") : body.userId)?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          if (action === "status" && req.method === "GET") {
            const [{ getSwitchBots }, { getAiGateStatus }] = await Promise.all([
              import("./webSwitch.js"),
              import("../core/ai/usage.js"),
            ]);
            const [bots, ai] = await Promise.all([getSwitchBots(client, guild), getAiGateStatus(guildId)]);
            sendJson(res, 200, { ok: true, bots, ai });
            return;
          }

          if (action === "read" && req.method === "POST") {
            const { readSwitchPage } = await import("./webAi.js");
            const result = await readSwitchPage(guild, guildId, {
              source: body.source,
              category: body.category,
              images: body.images,
              sessionToken: typeof body.sessionToken === "string" ? body.sessionToken : undefined,
            });
            sendJson(res, result.ok ? 200 : result.status, result);
            return;
          }

          if (action === "mee6-levels") {
            const { getMee6ImportJob, previewMee6Levels, startMee6Import } = await import("./webSwitch.js");
            if (req.method === "GET") {
              const job = getMee6ImportJob(guildId);
              if (url.searchParams.get("jobOnly") === "1") {
                sendJson(res, 200, { ok: true, job });
                return;
              }
              const result = await previewMee6Levels(guild);
              sendJson(res, result.ok ? 200 : result.status, result.ok ? { ok: true, preview: result.preview, job } : result);
              return;
            }
            if (req.method === "POST") {
              const result = startMee6Import(guild);
              if (result.ok) {
                trackDashboardAction(client, guildId, userId, {
                  eventType: "dashboard_command",
                  title: "MEE6 levels imported",
                  summary: "Member levels were carried over from MEE6 into Activity Rewards from the dashboard's Switch page.",
                  targetId: guildId,
                  payload: {},
                });
              }
              sendJson(res, result.ok ? 200 : result.status, result);
              return;
            }
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (aiActionMatch) {
          const { draftAiCharacter, generateAiCopy, getAiStatus, runAiWizard, runDreamCommandAutopilot } = await import("./webAi.js");
          const action = aiActionMatch[2];

          if (action === "status" && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const status = await getAiStatus(guildId);
            sendJson(res, 200, { ok: true, ...status });
            return;
          }

          if (action === "generate" && req.method === "POST") {
            let body: { userId?: string; task?: string; context?: Record<string, unknown> };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result = await generateAiCopy(guildId, { task: body.task, context: body.context });
            sendJson(res, result.ok ? 200 : result.status, result);
            return;
          }

          // Characters' Autopilot: { userId, description, name?, tone? } -> { ok, draft, freeUsesRemaining }.
          if (action === "character" && req.method === "POST") {
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(await readBody(req)) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result = await draftAiCharacter(guildId, body);
            sendJson(res, result.ok ? 200 : result.status, result);
            return;
          }

          // Custom Commands' Autopilot: { userId, answer, transcript?, sessionToken?, current? } ->
          // a question, or a ready draft { name, program }. Never saved here: the builder saves it.
          if (action === "command" && req.method === "POST") {
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(await readBody(req)) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission.", code: "missing_manage" });
              return;
            }
            const result = await runDreamCommandAutopilot(guild, guildId, userId, {
              sessionToken: body.sessionToken,
              transcript: body.transcript,
              answer: body.answer,
              current: body.current,
            });
            sendJson(res, result.ok ? 200 : result.status, result);
            return;
          }

          if (action === "wizard" && req.method === "POST") {
            let body: {
              userId?: string;
              wizard?: string;
              sessionToken?: string;
              transcript?: unknown;
              answer?: string;
              importFrom?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result = await runAiWizard(guild, guildId, {
              wizard: body.wizard,
              sessionToken: body.sessionToken,
              transcript: body.transcript,
              answer: body.answer,
              importFrom: body.importFrom,
            });
            sendJson(res, result.ok ? 200 : result.status, result);
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (rolePanelsPreviewMatch || rolePanelsTestMatch || rolePanelsValidateMatch) {
          const { buildRolePanelPreview, sendRolePanelTest, validateRolePanelExistingMessage } = await import(
            "./webRolePanels.js"
          );

          if (rolePanelsPreviewMatch && req.method === "POST") {
            let body: { userId?: string; panel?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const preview = await buildRolePanelPreview(client, guild, { panel: body.panel });
            sendJson(res, 200, preview);
            return;
          }

          if (rolePanelsTestMatch && req.method === "POST") {
            let body: { userId?: string; channelId?: string; panel?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const channelId = body.channelId?.trim();
            if (!channelId) {
              sendJson(res, 400, { error: "channelId is required" });
              return;
            }
            const result = await sendRolePanelTest(client, guild, channelId, body.panel);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          if (rolePanelsValidateMatch && req.method === "POST") {
            let body: {
              userId?: string;
              messageLink?: string;
              triggerType?: string;
              selectionMode?: string;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const messageLink = body.messageLink?.trim();
            if (!messageLink) {
              sendJson(res, 400, { error: "messageLink is required" });
              return;
            }
            const triggerType = body.triggerType === "button" ? "button" : "reaction";
            const selectionMode = body.selectionMode === "single" ? "single" : "multiple";
            const result = await validateRolePanelExistingMessage(client, guild, messageLink, triggerType, selectionMode);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (economyMatch) {
          const rest = (economyMatch[2] ?? "").replace(/\/+$/, "");
          const segments = rest ? rest.split("/") : [];
          const econ = await import("./webEconomy.js");

          const requireManage = async (userId: string | undefined | null): Promise<string | null> => {
            const id = userId?.trim();
            if (!id) {
              sendJson(res, 400, { error: "userId is required" });
              return null;
            }
            if (!(await memberCanManage(guild, id))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return null;
            }
            return id;
          };

          const readJsonBody = async <T extends Record<string, unknown>>(): Promise<T | null> => {
            try {
              return JSON.parse(await readBody(req)) as T;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return null;
            }
          };

          // GET /economy — overview (global currency info + this server's settings)
          if (segments.length === 0 && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            const result = await econ.getEconomyOverview(configManager, guildId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            const { ok: _ok, ...payload } = result;
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...payload,
            });
            return;
          }

          // GET /economy/plane-cards/leaderboard?board= — this server's members ranked by the Hangar
          // (Fleet Value by default). Staff only, like the rest of the economy page; only members of
          // this guild are ever included.
          if (segments[0] === "plane-cards" && segments[1] === "leaderboard" && segments.length === 2 && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            const { guildHangarLeaderboard } = await import("./webHangar.js");
            const result = await guildHangarLeaderboard(client, guild, url.searchParams);
            if ("binary" in result) sendBinary(res, result.status, result.binary, result.contentType);
            else sendJson(res, result.status, result.body);
            return;
          }

          // POST /economy/settings — update this server's currency name/symbol/rates
          if (segments[0] === "settings" && segments.length === 1 && req.method === "POST") {
            const body = await readJsonBody<Record<string, unknown> & { userId?: string }>();
            if (!body) return;
            const actorId = await requireManage(body.userId);
            if (!actorId) return;
            const { userId: _u, ...patch } = body;
            const result = await econ.updateEconomySettings(configManager, guildId, actorId, patch);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, actorId, {
              eventType: "dashboard_economy",
              title: "Economy settings updated",
              summary: "Updated the server economy settings from the dashboard.",
              payload: { server: result.server },
            });
            sendJson(res, 200, { ok: true, server: result.server });
            return;
          }

          // Accounts
          if (segments[0] === "accounts" && segments[1]) {
            const targetUserId = segments[1]!;
            if (segments.length === 2 && req.method === "GET") {
              const userId = await requireManage(url.searchParams.get("userId"));
              if (!userId) return;
              const result = await econ.getEconomyAccount(configManager, guildId, targetUserId);
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              const { ok: _ok, ...payload } = result;
              sendJson(res, 200, payload);
              return;
            }
            // Global balance only — server admins can no longer adjust a member's server-currency
            // balance; it now only moves through normal play and /exchange. See webEconomy.ts.
            if (segments.length === 3 && segments[2] === "adjust" && req.method === "POST") {
              const body = await readJsonBody<{
                userId?: string;
                mode?: "add" | "take" | "set";
                amount?: number;
              }>();
              if (!body) return;
              const actorId = await requireManage(body.userId);
              if (!actorId) return;
              // Global coins are shared by every server, so managing one server is no authority over
              // them: only Dreamliner staff may adjust a global balance.
              if (!isDashboardSuperuser(actorId)) {
                sendJson(res, 403, { error: "Global balances can only be adjusted by Dreamliner staff." });
                return;
              }
              const result = await econ.adjustEconomyAccount(configManager, guildId, targetUserId, {
                mode: body.mode ?? "add",
                amount: Number(body.amount ?? 0),
              });
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              trackDashboardAction(client, guildId, actorId, {
                eventType: "dashboard_economy",
                title: "Economy balance adjust",
                summary: `Adjusted the global balance for <@${targetUserId}>.`,
                targetId: targetUserId,
                payload: { balance: result.balance, mode: body.mode ?? "add" },
              });
              sendJson(res, 200, { ok: true, balance: result.balance });
              return;
            }
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (permissionCatalogMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { getPermissionCatalogForWeb } = await import("./webPermissionRoles.js");
          sendJson(res, 200, await getPermissionCatalogForWeb());
          return;
        }

        if (snapshotsImportMatch) {
          const { importWebSnapshot } = await import("./webSnapshots.js");
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: string; label?: string; configJson?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId || !(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          if (typeof body.configJson !== "string" || !body.configJson.trim()) {
            sendJson(res, 400, { error: "configJson is required" });
            return;
          }
          const label = typeof body.label === "string" ? body.label.trim().slice(0, 100) || null : null;
          const result = await importWebSnapshot(guildId, userId, label, body.configJson);
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_config",
            title: "Snapshot imported",
            summary: "A configuration snapshot was imported from an uploaded file.",
            details: [`Snapshot: #${result.snapshot.id}`],
            payload: { snapshotId: result.snapshot.id },
          });
          sendJson(res, 200, { ok: true, snapshot: result.snapshot });
          return;
        }

        if (snapshotsMatch) {
          const snapshotId = snapshotsMatch[2] ? Number(snapshotsMatch[2]) : null;
          const isRollback = snapshotsMatch[3] === "rollback";
          const isDownload = snapshotsMatch[3] === "download";
          const { createWebSnapshot, deleteWebSnapshot, getWebSnapshotConfig, listWebSnapshots, rollbackWebSnapshot } =
            await import("./webSnapshots.js");

          if (snapshotId && isDownload && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const configJson = await getWebSnapshotConfig(guildId, snapshotId);
            if (!configJson) {
              sendJson(res, 404, { error: "Snapshot not found" });
              return;
            }
            sendJson(res, 200, { ok: true, configJson });
            return;
          }

          if (!snapshotId && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, { ok: true, snapshots: await listWebSnapshots(guildId) });
            return;
          }

          if (!snapshotId && req.method === "POST") {
            let body: { userId?: string; label?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const label = typeof body.label === "string" ? body.label.trim().slice(0, 100) || null : null;
            const snapshot = await createWebSnapshot(guildId, userId, label);
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "Snapshot saved",
              summary: "A configuration snapshot was saved from the dashboard.",
              details: [`Snapshot: #${snapshot.id}`],
              payload: { snapshotId: snapshot.id },
            });
            sendJson(res, 200, { ok: true, snapshot });
            return;
          }

          if (snapshotId && isRollback && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result = await rollbackWebSnapshot(guildId, snapshotId, userId);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "Configuration rolled back",
              summary: `Rolled back the configuration to snapshot #${result.snapshot.id} from the dashboard.`,
              details: [`Safety snapshot: #${result.safetySnapshot.id}`],
              payload: { snapshotId: result.snapshot.id, safetySnapshotId: result.safetySnapshot.id },
            });
            sendJson(res, 200, result);
            return;
          }

          if (snapshotId && !isRollback && !isDownload && req.method === "DELETE") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const deleted = await deleteWebSnapshot(guildId, snapshotId);
            sendJson(res, deleted ? 200 : 404, { ok: deleted, error: deleted ? undefined : "Snapshot not found" });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (snapshotScheduleMatch) {
          const { deleteWebSnapshotSchedule, getWebSnapshotSchedule, setWebSnapshotSchedule } = await import(
            "./webSnapshots.js"
          );

          if (req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, { ok: true, schedule: await getWebSnapshotSchedule(guildId) });
            return;
          }

          if (req.method === "PUT") {
            let body: { userId?: string; intervalMinutes?: number; enabled?: boolean };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            if (typeof body.intervalMinutes !== "number" || typeof body.enabled !== "boolean") {
              sendJson(res, 400, { error: "intervalMinutes and enabled are required" });
              return;
            }
            const result = await setWebSnapshotSchedule(guildId, userId, body.intervalMinutes, body.enabled);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "Automatic snapshots updated",
              summary: result.schedule.enabled
                ? `Automatic snapshots set to every ${result.schedule.intervalMinutes} minutes.`
                : "Automatic snapshots turned off.",
              details: [],
              payload: { intervalMinutes: result.schedule.intervalMinutes, enabled: result.schedule.enabled },
            });
            sendJson(res, 200, { ok: true, schedule: result.schedule });
            return;
          }

          if (req.method === "DELETE") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            await deleteWebSnapshotSchedule(guildId);
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (permissionRolesMatch) {
          const roleIdRaw = permissionRolesMatch[2];
          const subresource = permissionRolesMatch[3]; // "targets" | "grants" | undefined
          const roles = await import("./webPermissionRoles.js");

          const requireManage = async (userId: string | undefined | null): Promise<string | null> => {
            const id = userId?.trim();
            if (!id) {
              sendJson(res, 400, { error: "userId is required" });
              return null;
            }
            if (!(await memberCanManage(guild, id))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return null;
            }
            return id;
          };

          const readJsonBody = async <T extends Record<string, unknown>>(): Promise<T | null> => {
            try {
              return JSON.parse(await readBody(req)) as T;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return null;
            }
          };

          const sendResult = (result: { ok: true; [k: string]: unknown } | { ok: false; status: number; error: string }) => {
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, result);
          };

          // GET /permission-roles — list
          if (!roleIdRaw && req.method === "GET") {
            const userId = await requireManage(url.searchParams.get("userId"));
            if (!userId) return;
            sendResult(await roles.listPermissionRoles(guildId));
            return;
          }

          // POST /permission-roles — create
          if (!roleIdRaw && req.method === "POST") {
            const body = await readJsonBody<{ userId?: string; name?: string }>();
            if (!body) return;
            const actorId = await requireManage(body.userId);
            if (!actorId) return;
            const result = await roles.createPermissionRole(guildId, actorId, String(body.name ?? ""));
            if (result.ok) {
              trackDashboardAction(client, guildId, actorId, {
                eventType: "dashboard_permission_role",
                title: "Dreamliner Role created",
                summary: `Created the "${result.role.name}" role.`,
              });
            }
            sendResult(result);
            return;
          }

          if (roleIdRaw && !subresource) {
            const roleId = Number(roleIdRaw);

            // GET /permission-roles/:id — detail
            if (req.method === "GET") {
              const userId = await requireManage(url.searchParams.get("userId"));
              if (!userId) return;
              sendResult(await roles.getPermissionRole(guildId, roleId));
              return;
            }

            // PATCH /permission-roles/:id — rename
            if (req.method === "PATCH") {
              const body = await readJsonBody<{ userId?: string; name?: string }>();
              if (!body) return;
              const actorId = await requireManage(body.userId);
              if (!actorId) return;
              const result = await roles.renamePermissionRole(guildId, roleId, actorId, String(body.name ?? ""));
              if (result.ok) {
                trackDashboardAction(client, guildId, actorId, {
                  eventType: "dashboard_permission_role",
                  title: "Dreamliner Role renamed",
                  summary: `Renamed a role to "${result.role.name}".`,
                });
              }
              sendResult(result);
              return;
            }

            // DELETE /permission-roles/:id
            if (req.method === "DELETE") {
              const userId = await requireManage(url.searchParams.get("userId"));
              if (!userId) return;
              const result = await roles.deletePermissionRole(guildId, roleId, userId);
              if (result.ok) {
                trackDashboardAction(client, guildId, userId, {
                  eventType: "dashboard_permission_role",
                  title: "Dreamliner Role deleted",
                  summary: `Deleted role #${roleId}.`,
                });
              }
              sendResult(result);
              return;
            }
          }

          // PUT /permission-roles/:id/targets — full replace
          if (roleIdRaw && subresource === "targets" && req.method === "PUT") {
            const roleId = Number(roleIdRaw);
            const body = await readJsonBody<{ userId?: string; targets?: unknown }>();
            if (!body) return;
            const actorId = await requireManage(body.userId);
            if (!actorId) return;
            const result = await roles.setPermissionRoleTargets(guildId, roleId, actorId, body.targets);
            if (result.ok) {
              trackDashboardAction(client, guildId, actorId, {
                eventType: "dashboard_permission_role",
                title: "Dreamliner Role targets updated",
                summary: `Updated assigned targets for "${result.role.name}".`,
              });
            }
            sendResult(result);
            return;
          }

          // PATCH /permission-roles/:id/grants — toggle one grant
          if (roleIdRaw && subresource === "grants" && req.method === "PATCH") {
            const roleId = Number(roleIdRaw);
            const body = await readJsonBody<{ userId?: string; grantKey?: unknown; granted?: unknown }>();
            if (!body) return;
            const actorId = await requireManage(body.userId);
            if (!actorId) return;
            const result = await roles.setPermissionRoleGrant(guildId, roleId, actorId, body.grantKey, body.granted);
            if (result.ok) {
              trackDashboardAction(client, guildId, actorId, {
                eventType: "dashboard_permission_role",
                title: "Dreamliner Role permission updated",
                summary: `Updated a permission grant on "${result.role.name}".`,
              });
            }
            sendResult(result);
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (memberSearchMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const requesterId = url.searchParams.get("userId")?.trim() ?? "";
          if (!/^\d{17,20}$/.test(requesterId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          // Same gate as the entity lists the pickers already get.
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const query = (url.searchParams.get("q") ?? "").trim().replace(/^@/, "").slice(0, 32);
          if (!query) {
            sendJson(res, 200, { members: [] });
            return;
          }
          const limit = Math.min(25, Math.max(1, Number(url.searchParams.get("limit")) || 10));
          const { cached } = await import("./responseCache.js");
          const members = await cached(`member-search:${guild.id}:${query.toLowerCase()}:${limit}`, 30_000, async () => {
            // Discord matches the start of usernames and nicknames; the gateway cache fills the
            // rest (display names containing the text) when the search comes back short.
            const found = await guild.members.search({ query, limit, cache: false }).catch(() => null);
            const list = found ? [...found.values()] : [];
            if (list.length < limit) {
              const q = query.toLowerCase();
              for (const m of guild.members.cache.values()) {
                if (list.length >= limit) break;
                if (list.some((x) => x.id === m.id)) continue;
                if (m.displayName.toLowerCase().includes(q) || m.user.username.toLowerCase().includes(q)) list.push(m);
              }
            }
            return list
              .filter((m) => !m.user.bot)
              .slice(0, limit)
              .map((m) => ({
                id: m.id,
                username: m.user.username,
                displayName: m.displayName,
                avatar: m.user.displayAvatarURL({ size: 64 }),
              }));
          });
          sendJson(res, 200, { members });
          return;
        }

        if (memberHubMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const requesterId = url.searchParams.get("userId")?.trim() ?? "";
          if (!/^\d{17,20}$/.test(requesterId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          // Same gate as Cases and Watchdog: moderation data is for Manage Server only.
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { buildMemberHub } = await import("./webMemberHub.js");
          const hub = await buildMemberHub(client, guild, memberHubMatch[2]!, requesterId);
          if (!hub) {
            sendJson(res, 404, { error: "User not found.", code: "user_not_found" });
            return;
          }
          sendJson(res, 200, hub);
          return;
        }

        if (memberIdentityCardMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // The site passes its own signed-in session user here, never a browser-supplied id.
          // `userId` (not `viewerId`) so the per-user rate limit in rateLimit.ts applies.
          const viewerId = url.searchParams.get("userId")?.trim() ?? "";
          if (!/^\d{17,20}$/.test(viewerId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { buildIdentityCard, currentGuildMember } = await import("./webMemberIdentity.js");
          // Only people in the server right now can see cards from it (no superuser bypass).
          if (!(await currentGuildMember(guild, viewerId))) {
            sendJson(res, 403, { error: "You need to be in this server to view identity cards from it.", code: "not_member" });
            return;
          }
          const card = await buildIdentityCard(client, guild, memberIdentityCardMatch[2]!, viewerId);
          if (!card) {
            sendJson(res, 404, { error: "User not found.", code: "user_not_found" });
            return;
          }
          sendJson(res, 200, card);
          return;
        }

        if (memberIdentityStaffMatch) {
          const targetId = memberIdentityStaffMatch[2] ?? null;
          const sub = memberIdentityStaffMatch[3] ?? null;
          const method = req.method ?? "GET";
          const allowed = !targetId ? method === "GET" : sub === "save" ? method === "POST" : method === "GET" || method === "DELETE";
          if (!allowed) {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // Always from the query string (the website's session user), so the per-user limits apply.
          const userId = url.searchParams.get("userId")?.trim() ?? "";
          if (!/^\d{17,20}$/.test(userId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const {
            buildStaffIdentityDetail,
            buildStaffIdentityList,
            clearStaffIdentity,
            parseStaffIdentityListQuery,
            saveStaffIdentityNow,
          } = await import("./webMemberIdentity.js");

          if (!targetId) {
            sendJson(res, 200, await buildStaffIdentityList(client, guild, parseStaffIdentityListQuery(url)));
            return;
          }
          if (sub === "save") {
            const result = await saveStaffIdentityNow(client, guild, targetId, userId);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (method === "DELETE") {
            const deleted = await clearStaffIdentity(client, guild, targetId, userId);
            sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: "Nothing is saved for this member.", code: "not_found" });
            return;
          }
          const detail = await buildStaffIdentityDetail(client, guild, targetId, userId);
          if (!detail) {
            sendJson(res, 404, { error: "User not found.", code: "user_not_found" });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }

        if (nameHistoryMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { getWebUserNameHistory, searchWebNameHistory, parseWebNameHistoryLimit } =
            await import("./webNameHistory.js");
          const limit = parseWebNameHistoryLimit(url);
          const target = url.searchParams.get("target")?.trim();
          const q = url.searchParams.get("q");

          if (target) {
            const result = await getWebUserNameHistory(guild, target, limit);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...result,
            });
            return;
          }

          const result = await searchWebNameHistory(guild, q ?? "", limit);
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            ...result,
          });
          return;
        }

        if (passportMatch) {
          const {
            buildPassportPagePayload,
            completeWebPassportVerification,
            postWebPassportPanel,
            resetWebPassportPractice,
            runPassportDiagnostics,
            sendWebPassportTestPing,
          } = await import("./webPassport.js");
          const sub = passportMatch[2] ?? null;

          // Public page payload for /passport/[guildId]. No Manage Server required;
          // the website server still sends the Bearer secret.
          if (!sub && req.method === "GET") {
            const viewerUserId = url.searchParams.get("userId");
            sendJson(res, 200, await buildPassportPagePayload(guild, viewerUserId));
            return;
          }

          // Member-facing verification. Trusts the website's Auth.js session +
          // captcha; here we only require that userId is a real guild member.
          if (sub === "verify" && req.method === "POST") {
            let body: { userId?: string; ip?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; ip?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            const result = await completeWebPassportVerification(client, guild, userId, body.ip?.trim());
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          // Dashboard Test step: read-only permission + wiring report.
          if (sub === "diagnostics" && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await runPassportDiagnostics(guild));
            return;
          }

          // Dashboard-only actions require Manage Server.
          if ((sub === "panel" || sub === "test-ping" || sub === "practice") && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result =
              sub === "panel"
                ? await postWebPassportPanel(guild, userId)
                : sub === "practice"
                  ? await resetWebPassportPractice(guild, userId)
                  : await sendWebPassportTestPing(guild, userId);
            if (result.ok) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title:
                  sub === "panel"
                    ? "Passport panel posted"
                    : sub === "practice"
                      ? "Passport practice reset"
                      : "Passport test ping sent",
                summary:
                  sub === "panel"
                    ? "A Passport verify panel was posted from the dashboard."
                    : sub === "practice"
                      ? "A staff Passport practice run was reset from the dashboard."
                      : "A Passport test ping was sent from the dashboard.",
              });
            }
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (passportAssetMatch) {
          const { getPassportBackground, removePassportBackground, uploadPassportBackground } =
            await import("./webPassport.js");

          if (passportAssetMatch && req.method === "POST" && !passportAssetMatch[2]) {
            let body: { userId?: string; imageBase64?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || typeof body.imageBase64 !== "string") {
              sendJson(res, 400, { error: "userId and imageBase64 are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const saved = await uploadPassportBackground(guildId, body.imageBase64);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Passport background uploaded",
                summary: "A Passport page background was uploaded from the dashboard.",
                details: saved.assetId ? [`Asset: \`${saved.assetId}\``] : [],
                payload: { assetId: saved.assetId ?? null },
              });
              sendJson(res, 200, { ok: true, ...saved });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to upload image",
              });
            }
            return;
          }

          if (passportAssetMatch?.[2] && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const buf = getPassportBackground(guildId, passportAssetMatch[2]);
            if (!buf) {
              sendJson(res, 404, { error: "Asset not found" });
              return;
            }
            sendBinary(res, 200, buf, "image/png");
            return;
          }

          if (passportAssetMatch?.[2] && req.method === "DELETE") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const assetId = passportAssetMatch[2]!;
            const removed = removePassportBackground(guildId, assetId);
            if (removed) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Passport background deleted",
                summary: "A Passport page background was deleted from the dashboard.",
                details: [`Asset: \`${assetId}\``],
                payload: { assetId },
              });
            }
            sendJson(res, removed ? 200 : 404, {
              ok: removed,
              error: removed ? undefined : "Asset not found",
            });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (passportAltsMatch) {
          const { clearWebPassportAltData, dismissWebPassportAltPair, listWebPassportAlts } =
            await import("./webPassportAlts.js");
          const sub = passportAltsMatch[2] ?? null;

          if (!sub && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await listWebPassportAlts(guild));
            return;
          }

          if (sub === "dismiss" && req.method === "POST") {
            let body: { userId?: string; userIdA?: string; userIdB?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            const userIdA = body.userIdA?.trim();
            const userIdB = body.userIdB?.trim();
            if (!userId || !userIdA || !userIdB) {
              sendJson(res, 400, { error: "userId, userIdA, and userIdB are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await dismissWebPassportAltPair(guild.id, userIdA, userIdB, userId));
            return;
          }

          if (sub === "clear" && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await clearWebPassportAltData(guild.id));
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (incidentResponseConfigMatch) {
          const { getWebIncidentResponseState, saveWebIncidentResponse } = await import("./webIncidents.js");

          if (req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await getWebIncidentResponseState(guildId));
            return;
          }

          if (req.method === "PUT") {
            let body: { userId?: string; enabled?: boolean; config?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const saved = await saveWebIncidentResponse(guildId, userId, body);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_incident_response",
                title: "Incident Response updated",
                summary: "Incident Response settings were updated from the dashboard.",
              });
              sendJson(res, 200, saved);
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to save." });
            }
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (incidentsMatch) {
          const { addWebIncidentNote, getWebIncident, listWebIncidents, parseWebIncidentsQuery, setWebIncidentStatus } =
            await import("./webIncidents.js");
          const incidentId = incidentsMatch[2] ? Number(incidentsMatch[2]) : null;
          const action = incidentsMatch[3] ?? null;

          if (!incidentId && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const query = parseWebIncidentsQuery(url);
            sendJson(res, 200, await listWebIncidents(guild, query));
            return;
          }

          if (incidentId && !action && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const result = await getWebIncident(guild, incidentId);
            if (!result) {
              sendJson(res, 404, { error: "Incident not found." });
              return;
            }
            sendJson(res, 200, result);
            return;
          }

          if (incidentId && action && req.method === "POST") {
            let body: { userId?: string; note?: unknown; content?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            // The website sends userId in the query (so the per-user rate limit applies); older
            // callers sent it in the body.
            const userId = (url.searchParams.get("userId") ?? body.userId)?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }

            if (action === "notes") {
              const result = await addWebIncidentNote(guild, incidentId, userId, body.content);
              if ("error" in result) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_incident_response",
                title: "Incident note added",
                summary: `Added a note to incident \`#${incidentId}\` from the dashboard.`,
                targetId: String(incidentId),
                payload: { incidentId, action: "note_add" },
              });
              sendJson(res, 200, { ok: true, ...result });
              return;
            }

            const incident = await setWebIncidentStatus(guild, incidentId, action as import("./webIncidents.js").WebIncidentAction, userId, body.note);
            if (!incident) {
              sendJson(res, 404, { error: "Incident not found." });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_incident_response",
              title: "Incident updated",
              summary: `Incident \`#${incidentId}\` is now ${incident.status} (from the dashboard).`,
              targetId: String(incidentId),
              payload: { incidentId, action, status: incident.status },
            });
            sendJson(res, 200, { ok: true, incident });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (incidentNoteOneMatch) {
          if (req.method !== "DELETE") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId || !(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { deleteWebIncidentNote } = await import("./webIncidents.js");
          const incidentId = Number(incidentNoteOneMatch[2]);
          const noteId = Number(incidentNoteOneMatch[3]);
          if (!(await deleteWebIncidentNote(guild, incidentId, noteId))) {
            sendJson(res, 404, { error: "Note not found." });
            return;
          }
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_incident_response",
            title: "Incident note deleted",
            summary: `Deleted a note on incident \`#${incidentId}\` from the dashboard.`,
            targetId: String(incidentId),
            payload: { incidentId, noteId, action: "note_delete" },
          });
          sendJson(res, 200, { ok: true, deleted: noteId });
          return;
        }

        if (incidentExtraMatch) {
          const { bulkWebIncidents, getWebIncidentStats } = await import("./webIncidents.js");
          const kind = incidentExtraMatch[2];
          if (kind === "stats" && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            sendJson(res, 200, await getWebIncidentStats(guild));
            return;
          }
          if (kind === "bulk" && req.method === "POST") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            let body: { ids?: unknown; action?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const action = body.action;
            if (action !== "resolve" && action !== "dismiss" && action !== "acknowledge" && action !== "reopen") {
              sendJson(res, 400, { error: "Unknown action" });
              return;
            }
            const result = await bulkWebIncidents(guild, body.ids, action, userId);
            if (result.ok.length > 0) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_incident_response",
                title: "Incidents updated",
                summary: `${result.ok.length} incident${result.ok.length === 1 ? "" : "s"} updated from the dashboard (${action}).`,
                payload: { ids: result.ok, action },
              });
            }
            sendJson(res, 200, result);
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (incidentUnlockMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { unlockWebChannel } = await import("./webIncidents.js");
          let body: { userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as { userId?: string };
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = (url.searchParams.get("userId") ?? body.userId)?.trim();
          if (!userId || !(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const channelId = incidentUnlockMatch[2]!;
          const result = await unlockWebChannel(guild, channelId, userId);
          if (result.ok) {
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_incident_response",
              title: "Channel unlocked",
              summary: `<#${channelId}> was unlocked from the dashboard.`,
              targetId: channelId,
              payload: { channelId, action: "unlock" },
            });
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (musicRadioMatch) {
          const { getGuildRadios, webTuneRadio, webLeaveRadio } = await import("./webRadio.js");
          const action = musicRadioMatch[2];
          if (action === "radios" && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            sendJson(res, 200, await getGuildRadios(guild));
            return;
          }
          if (req.method === "POST" && (action === "radio/tune" || action === "radio/leave")) {
            let body: { userId?: string; stationId?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (action === "radio/tune") {
              const stationId = typeof body.stationId === "string" ? body.stationId.trim() : "";
              if (!/^[a-z0-9]{8,32}$/.test(stationId)) {
                sendJson(res, 400, { error: "stationId is required" });
                return;
              }
              const result = await webTuneRadio(guild, userId, stationId);
              if (!result.ok) sendJson(res, result.status, { error: result.error });
              else sendJson(res, 200, result);
              return;
            }
            const result = await webLeaveRadio(guild, userId);
            if (!result.ok) sendJson(res, result.status, { error: result.error });
            else sendJson(res, 200, result);
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (musicMatch || musicHistoryMatch || musicSearchMatch || musicQueueMatch || musicQueueActionMatch || musicActionMatch) {
          const {
            getWebMusicState,
            getWebMusicHistory,
            searchWebMusic,
            queueWebTrack,
            webSkip,
            webSetPaused,
            stopWebPlayer,
            setWebVolume,
            setWebFilter,
            setWebLoopMode,
            setWebAutoplay,
            shuffleWebQueue,
            clearWebQueue,
            removeWebQueueTrack,
            moveWebQueueTrack,
            joinWebVoiceSession,
            queueWebPlaylist,
          } = await import("./webMusic.js");

          // Any actual member of the server can use the web player, not just Manage Server staff -
          // this is meant to be a shared "control the music together" page for the room, not an
          // admin tool.
          if (musicMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            sendJson(res, 200, await getWebMusicState(guild, userId));
            return;
          }

          // Server listening history (newest first, at most 50). Same viewer check as the state
          // route above; rate limited per user like it (bridgeRateLimit's "read" bucket).
          if (musicHistoryMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            sendJson(res, 200, await getWebMusicHistory(guild));
            return;
          }

          if (musicSearchMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            const query = url.searchParams.get("q")?.trim() ?? "";
            const result = await searchWebMusic(guild, userId, query);
            if ("error" in result) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, result);
            return;
          }

          if (musicQueueMatch && req.method === "POST") {
            let body: { userId?: string; track?: WebMusicTrack };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            if (!body.track?.encoded) {
              sendJson(res, 400, { error: "track is required" });
              return;
            }
            const result = await queueWebTrack(guild, userId, body.track);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            // queueWebTrack already logs this itself (music_play, via logMusic) with richer
            // track detail than a generic dashboard-action entry would carry.
            sendJson(res, 200, { ok: true });
            return;
          }

          if (musicActionMatch && req.method === "POST") {
            let body: {
              userId?: string;
              paused?: boolean;
              percent?: number;
              preset?: string;
              mode?: string;
              enabled?: boolean;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            const action = musicActionMatch[2];

            if (action === "skip") {
              const result = await webSkip(guild, userId);
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              sendJson(res, 200, result);
              return;
            }

            const result = await (async () => {
              switch (action) {
                case "pause":
                  return webSetPaused(guild, userId, Boolean(body.paused));
                case "stop":
                  return stopWebPlayer(guild, userId);
                case "shuffle":
                  return shuffleWebQueue(guild, userId);
                case "volume":
                  return setWebVolume(guild, userId, Number(body.percent));
                case "filter":
                  return setWebFilter(guild, userId, String(body.preset ?? ""));
                case "loop":
                  return setWebLoopMode(guild, userId, String(body.mode ?? ""));
                case "join":
                  return joinWebVoiceSession(guild, userId);
                case "autoplay":
                  return setWebAutoplay(guild, userId, Boolean(body.enabled));
                default:
                  return { ok: false as const, status: 405, error: "Method not allowed" };
              }
            })();
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (musicQueueActionMatch && req.method === "POST") {
            let body: { userId?: string; position?: number; from?: number; to?: number; playlistName?: string };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId || !(await memberIsInGuild(guild, userId))) {
              sendJson(res, 403, { error: "You need to be a member of this server." });
              return;
            }
            const action = musicQueueActionMatch[2];

            if (action === "playlist") {
              const playlistName = body.playlistName?.trim();
              if (!playlistName) {
                sendJson(res, 400, { error: "playlistName is required" });
                return;
              }
              const { getWebPlaylist } = await import("./webPlaylists.js");
              const playlist = await getWebPlaylist(userId, playlistName);
              if (!playlist) {
                sendJson(res, 404, { error: "Playlist not found." });
                return;
              }
              const result = await queueWebPlaylist(guild, userId, playlist.tracks);
              if (!result.ok) {
                sendJson(res, result.status, { error: result.error });
                return;
              }
              sendJson(res, 200, result);
              return;
            }

            const result = await (async () => {
              switch (action) {
                case "remove":
                  return removeWebQueueTrack(guild, userId, Number(body.position));
                case "move":
                  return moveWebQueueTrack(guild, userId, Number(body.from), Number(body.to));
                case "clear":
                  return clearWebQueue(guild, userId);
                default:
                  return { ok: false as const, status: 405, error: "Method not allowed" };
              }
            })();
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (scamProtectMatch) {
          const {
            buildWebScamProtectStatus,
            disableWebScamProtect,
            setupWebScamProtect,
          } = await import("./webScamProtect.js");
          const sub = scamProtectMatch[2] ?? null;

          if (!sub && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const status = await buildWebScamProtectStatus(guild, configManager);
            sendJson(res, 200, { ok: true, status });
            return;
          }

          if (sub === "setup" && req.method === "POST") {
            let body: { userId?: string; channelName?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; channelName?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            if (!(await actorAllowed(res, guild, userId, ["ManageChannels"], "create the Scam Protect channel"))) return;
            const result = await setupWebScamProtect(guild, configManager, userId, body.channelName);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_scam_protect",
              title: "Scam protect enabled",
              summary: "Scam protect was set up from the dashboard.",
              details: body.channelName?.trim()
                ? [`Channel name: \`${body.channelName.trim()}\``]
                : [],
            });
            const config = await configManager.getEffectiveConfig(guildId);
            sendJson(res, 200, { ok: true, status: result.status, config });
            return;
          }

          if (sub === "disable" && req.method === "POST") {
            let body: { userId?: string };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            if (!(await actorAllowed(res, guild, userId, ["ManageChannels"], "remove the Scam Protect channel"))) return;
            const result = await disableWebScamProtect(guild, configManager, userId);
            if (!result.ok) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_scam_protect",
              title: "Scam protect disabled",
              summary: "Scam protect was disabled from the dashboard.",
            });
            const config = await configManager.getEffectiveConfig(guildId);
            sendJson(res, 200, { ok: true, status: result.status, config });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (ttsBlacklistMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { listGuildTtsBlacklist, addGuildTtsBlacklist, removeGuildTtsBlacklist } = await import("./webTts.js");

          if (req.method === "GET") {
            sendJson(res, 200, { ok: true, blacklist: await listGuildTtsBlacklist(guild) });
            return;
          }

          if (req.method === "POST") {
            let body: { targetId?: string; reason?: string } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            if (!body.targetId) {
              sendJson(res, 400, { error: "targetId is required" });
              return;
            }
            const blacklist = await addGuildTtsBlacklist(guild, body.targetId, body.reason);
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_tts",
              title: "TTS blacklist updated",
              summary: `\`${body.targetId}\` was blocked from using TTS from the dashboard.`,
              targetId: body.targetId,
              payload: { action: "blacklist_add", targetId: body.targetId },
            });
            sendJson(res, 200, { ok: true, blacklist });
            return;
          }

          if (req.method === "DELETE") {
            const targetId = ttsBlacklistMatch[2];
            if (!targetId) {
              sendJson(res, 400, { error: "targetId is required" });
              return;
            }
            const blacklist = await removeGuildTtsBlacklist(guild, targetId);
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_tts",
              title: "TTS blacklist updated",
              summary: `\`${targetId}\` was unblocked from using TTS from the dashboard.`,
              targetId,
              payload: { action: "blacklist_remove", targetId },
            });
            sendJson(res, 200, { ok: true, blacklist });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (publicLeaderboardMatch || publicVoiceLeaderboardMatch || publicBoardMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // Server Ghost Mode: only signed-in members (when allowed) see the board.
          if (!(await guildVisibleTo(client, guild.id, profileViewerId(url)))) {
            sendJson(res, 404, { error: "This server is private.", ghostMode: true });
            return;
          }
          const board = publicLeaderboardMatch ? "messages" : publicVoiceLeaderboardMatch ? "voice" : publicBoardMatch![2]!;
          if (!(GUILD_BOARD_IDS as readonly string[]).includes(board)) {
            sendJson(res, 404, { error: "Unknown leaderboard" });
            return;
          }
          const limit = clampBoardLimit(url.searchParams.get("limit"));
          sendLeaderboard(req, res, await serveGuildBoard(guild, board as GuildBoardId, limit));
          return;
        }

        if (publicGuildMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // Server Ghost Mode: only signed-in members (when allowed) see the page.
          if (!(await guildVisibleTo(client, guild.id, profileViewerId(url)))) {
            sendJson(res, 404, { error: "This server is private.", ghostMode: true });
            return;
          }
          const { buildPublicGuildHome } = await import("./publicGuild.js");
          const { cached } = await import("./responseCache.js");
          const payload = await cached(`public-guild-home:${guild.id}`, 30_000, () =>
            buildPublicGuildHome(guild),
          );
          sendJson(res, 200, payload);
          return;
        }

        if (evidenceMatch || evidenceUserMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { parseWebEvidenceQuery, listWebEvidence } = await import("./webEvidence.js");

          if (evidenceUserMatch) {
            const targetUserId = evidenceUserMatch[2]!;
            const result = await listWebEvidence(guild, { ...parseWebEvidenceQuery(url), userId: targetUserId });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }

          const result = await listWebEvidence(guild, parseWebEvidenceQuery(url));
          sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
          return;
        }

        if (raidMeshInviteMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { createInvite } = await import("../plugins/raid_mesh/functions/mesh.js");
          const invite = await createInvite(guild.id, userId);
          sendJson(res, 200, { ok: true, ...invite });
          return;
        }

        if (raidMeshRedeemMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: unknown; code?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const code = typeof body.code === "string" ? body.code.trim() : "";
          if (!code) {
            sendJson(res, 400, { error: "code is required" });
            return;
          }
          const { redeemInvite } = await import("../plugins/raid_mesh/functions/mesh.js");
          const result = await redeemInvite(code, guild.id);
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (raidMeshLinksMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { getLinkedGuilds } = await import("../plugins/raid_mesh/functions/mesh.js");
          const links = await getLinkedGuilds(client, guild.id);
          sendJson(res, 200, { ok: true, links });
          return;
        }

        if (raidMeshLinkMatch) {
          if (req.method !== "DELETE") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { unlink } = await import("../plugins/raid_mesh/functions/mesh.js");
          await unlink(guild.id, raidMeshLinkMatch[2]!);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (casePublishMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = typeof body.userId === "string" ? body.userId.trim() : "";
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const caseId = Number(casePublishMatch[2]);
          const action = casePublishMatch[3] as "publish" | "unpublish";
          const { publishWebModCase, unpublishWebModCase, getWebModCase } = await import(
            "./webModeration.js"
          );
          const ok =
            action === "publish"
              ? await publishWebModCase(guild.id, caseId)
              : await unpublishWebModCase(guild.id, caseId);
          if (!ok) {
            sendJson(res, 404, { error: "Case not found" });
            return;
          }
          const detail = await getWebModCase(guild, caseId);
          sendJson(res, 200, { ok: true, case: detail });
          return;
        }

        if (caseEvidenceMatch || caseEvidenceFileMatch) {
          const userId =
            req.method === "DELETE"
              ? url.searchParams.get("userId")?.trim()
              : undefined;
          const caseId = Number((caseEvidenceMatch ?? caseEvidenceFileMatch)![2]);

          if (caseEvidenceMatch && req.method === "POST") {
            let body: { userId?: unknown; imageBase64?: unknown; caption?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const uploaderId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!uploaderId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, uploaderId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            if (typeof body.imageBase64 !== "string" || !body.imageBase64.trim()) {
              sendJson(res, 400, { error: "imageBase64 is required" });
              return;
            }
            const { uploadCaseEvidenceFile } = await import("./webModeration.js");
            try {
              const file = await uploadCaseEvidenceFile(guild.id, caseId, uploaderId, {
                imageBase64: body.imageBase64,
                caption: typeof body.caption === "string" ? body.caption.slice(0, 200) : null,
              });
              sendJson(res, 200, { ok: true, file });
            } catch (error) {
              sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Failed to upload evidence",
              });
            }
            return;
          }

          if (caseEvidenceFileMatch && req.method === "GET") {
            const readerId = url.searchParams.get("userId")?.trim();
            if (!readerId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, readerId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const { getWebCaseEvidenceFile } = await import("./webModeration.js");
            const file = await getWebCaseEvidenceFile(guild.id, caseId, caseEvidenceFileMatch[3]!);
            if (!file) {
              sendJson(res, 404, { error: "File not found" });
              return;
            }
            sendBinary(res, 200, file.buffer, file.mimeType);
            return;
          }

          if (caseEvidenceFileMatch && req.method === "DELETE") {
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const { deleteCaseEvidenceFile } = await import("./webModeration.js");
            await deleteCaseEvidenceFile(guild.id, caseId, caseEvidenceFileMatch[3]!);
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (customChartsMatch || customChartOneMatch) {
          const {
            listCustomCharts,
            createCustomChart,
            updateCustomChart,
            deleteCustomChart,
            validateCustomChartInput,
            customChartCatalog,
          } = await import("./webCustomCharts.js");

          if (customChartsMatch && req.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const charts = await listCustomCharts(guild.id);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              charts,
              catalog: customChartCatalog(),
            });
            return;
          }

          if (customChartsMatch && req.method === "POST") {
            let body: { userId?: string; chart?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; chart?: unknown };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const validated = validateCustomChartInput(body.chart);
            if (!validated.ok) {
              sendJson(res, 400, { error: validated.error });
              return;
            }
            const result = await createCustomChart(guild.id, userId, validated.value);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_chart",
              title: "Custom chart created",
              summary: `Created custom chart **${result.chart.title}**.`,
              details: [`Chart id: \`${result.chart.id}\``],
              targetId: result.chart.id,
              payload: { chartId: result.chart.id, title: result.chart.title },
            });
            sendJson(res, 201, { chart: result.chart });
            return;
          }

          if (customChartOneMatch && req.method === "PUT") {
            let body: { userId?: string; chart?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { userId?: string; chart?: unknown };
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const validated = validateCustomChartInput(body.chart);
            if (!validated.ok) {
              sendJson(res, 400, { error: validated.error });
              return;
            }
            const result = await updateCustomChart(guild.id, customChartOneMatch[2]!, validated.value);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_chart",
              title: "Custom chart updated",
              summary: `Updated custom chart **${result.chart.title}**.`,
              details: [`Chart id: \`${result.chart.id}\``],
              targetId: result.chart.id,
              payload: { chartId: result.chart.id, title: result.chart.title },
            });
            sendJson(res, 200, { chart: result.chart });
            return;
          }

          if (customChartOneMatch && req.method === "DELETE") {
            const userId = url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const chartId = customChartOneMatch[2]!;
            const result = await deleteCustomChart(guild.id, chartId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_chart",
              title: "Custom chart deleted",
              summary: "A custom chart was deleted from the dashboard.",
              details: [`Chart id: \`${chartId}\``],
              targetId: chartId,
              payload: { chartId },
            });
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (modCasesMatch || modCaseMatch) {
          const userId =
            req.method === "GET" ? url.searchParams.get("userId")?.trim() : undefined;
          if (req.method === "GET" && !userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (req.method === "GET" && !(await memberCanManage(guild, userId!))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { parseWebModCasesQuery, listWebModCases, getWebModCase, updateWebModCase } =
            await import("./webModeration.js");

          if (modCasesMatch && req.method === "GET") {
            const query = parseWebModCasesQuery(url);
            const result = await listWebModCases(guild, query);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...result,
            });
            return;
          }

          if (modCaseMatch && req.method === "GET") {
            const caseId = Number(modCaseMatch[2]);
            if (!Number.isFinite(caseId) || caseId <= 0) {
              sendJson(res, 400, { error: "Invalid case id" });
              return;
            }
            const detail = await getWebModCase(guild, caseId);
            if (!detail) {
              sendJson(res, 404, { error: "Case not found" });
              return;
            }
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              case: detail,
            });
            return;
          }

          if (modCaseMatch && req.method === "PATCH") {
            let body: {
              userId?: unknown;
              reason?: unknown;
              active?: unknown;
              expiresAt?: unknown;
              publicNote?: unknown;
            };
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const editorId = typeof body.userId === "string" ? body.userId.trim() : "";
            if (!editorId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, editorId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            const caseId = Number(modCaseMatch[2]);
            if (!Number.isFinite(caseId) || caseId <= 0) {
              sendJson(res, 400, { error: "Invalid case id" });
              return;
            }
            const detail = await updateWebModCase(guild, caseId, {
              reason: typeof body.reason === "string" ? body.reason : undefined,
              active: typeof body.active === "boolean" ? body.active : undefined,
              expiresAt:
                body.expiresAt === null
                  ? null
                  : typeof body.expiresAt === "string"
                    ? new Date(body.expiresAt)
                    : undefined,
              publicNote: typeof body.publicNote === "string" ? body.publicNote.slice(0, 1000) : undefined,
            });
            if (!detail) {
              sendJson(res, 404, { error: "Case not found" });
              return;
            }
            trackDashboardAction(client, guild.id, editorId, {
              eventType: "dashboard_config",
              title: `Case #${caseId} updated`,
              summary: "A moderation case was edited from the dashboard.",
              payload: { caseId },
            });
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              case: detail,
            });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (logTestMatch) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { userId?: string; eventTypes?: string[] };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { sendAllLogTests } = await import("../core/logging/testLogs.js");
          const { isLogEventType } = await import("../core/logging/events.js");
          const { configManager } = await import("../config/manager.js");

          const requested = Array.isArray(body.eventTypes)
            ? body.eventTypes.filter((t): t is import("../core/logging/events.js").LogEventType => isLogEventType(t))
            : undefined;

          const guildConfig = await configManager.getEffectiveConfig(guild.id);
          const results = await sendAllLogTests(client, guild, guildConfig, userId, requested);
          sendJson(res, 200, {
            ok: true,
            sent: results.filter((r) => r.ok).length,
            failed: results.filter((r) => !r.ok).length,
            results,
          });
          return;
        }

        if (logsMatch || logOneMatch || logStatsMatch || logOverviewMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { parseWebLogsQuery, listWebLogs, getWebLog, getWebLogStats, parseWebLogOverviewQuery, getWebLogOverview } =
            await import("./webLogs.js");

          if (logOverviewMatch) {
            // The Logs overview and category pages: validated, clamped date range, optional event
            // type set, this guild's rows only, cached briefly per range key.
            const overviewQuery = parseWebLogOverviewQuery(url);
            if ("error" in overviewQuery) {
              sendJson(res, 400, { error: overviewQuery.error });
              return;
            }
            const { cached: cachedOverview } = await import("./responseCache.js");
            const key = `logs-overview:${guild.id}:${overviewQuery.from}:${overviewQuery.to}:${overviewQuery.compare}:${(overviewQuery.eventTypes ?? []).join(",")}`;
            const overview = await cachedOverview(key, 30_000, () => getWebLogOverview(guild, overviewQuery));
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...overview });
            return;
          }

          if (logStatsMatch) {
            const days = Number(url.searchParams.get("days") ?? 14) || 14;
            const stats = await getWebLogStats(guild, days);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...stats,
            });
            return;
          }

          if (logsMatch) {
            const query = parseWebLogsQuery(url);
            const result = await listWebLogs(guild, query);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...result,
            });
            return;
          }

          const logId = logOneMatch![2]!;
          const detail = await getWebLog(guild, logId);
          if (!detail) {
            sendJson(res, 404, { error: "Log not found" });
            return;
          }
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            log: detail,
          });
          return;
        }

        if (watchdogMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { buildWebWatchdogList } = await import("./webWatchdog.js");
          const payload = await buildWebWatchdogList(guild);
          sendJson(res, 200, { ok: true, ...payload });
          return;
        }

        if (appealsMatch) {
          const web = await import("./webAppeals.js");
          const [, , sub, backgroundId, mineIdRaw, mineAction, staffIdRaw, staffAction] = appealsMatch;
          const readJson = async (): Promise<Record<string, unknown> | null> => {
            try {
              return JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              return null;
            }
          };

          // --- The appellant (public page). Members or not: banned users can't be members. The
          // website sends the signed-in Discord user's id; nothing here needs Manage Server.
          if (sub === "page" && req.method === "GET") {
            sendJson(res, 200, await web.buildAppealsPagePayload(guild, url.searchParams.get("userId")));
            return;
          }
          // The uploaded page background: public (appellants may be banned), addressed by its
          // unguessable id, and only ever a PNG the bot re-encoded itself.
          if (backgroundId) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const { readPageAsset } = await import("../core/pageAssets.js");
            const buf = readPageAsset(guild.id, "appeals", backgroundId);
            if (!buf) {
              sendJson(res, 404, { error: "Image not found" });
              return;
            }
            sendBinary(res, 200, buf, "image/png");
            return;
          }
          if (sub === "assets") {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const body = await readJson();
            const userId = typeof body?.userId === "string" ? body.userId.trim() : "";
            if (!body || !userId || typeof body.imageBase64 !== "string") {
              sendJson(res, 400, { error: "userId and imageBase64 are required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }
            try {
              const { decodeBase64Upload, savePageAsset } = await import("../core/pageAssets.js");
              const saved = await savePageAsset(guild.id, "appeals", decodeBase64Upload(body.imageBase64));
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Appeals background uploaded",
                summary: "An Appeals page background was uploaded from the dashboard.",
                details: [`Asset: \`${saved.assetId}\``],
                payload: { assetId: saved.assetId },
              });
              sendJson(res, 200, { ok: true, ...saved });
            } catch (error) {
              sendJson(res, 400, { error: error instanceof Error ? error.message : "Failed to upload image" });
            }
            return;
          }
          if (!sub && !mineIdRaw && !staffIdRaw && req.method === "POST") {
            const body = await readJson();
            const userId = typeof body?.userId === "string" ? body.userId.trim() : "";
            if (!body || !/^\d{17,20}$/.test(userId)) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!web.publicWriteAllowed(userId)) {
              sendJson(res, 429, { error: "Slow down a little and try again in a minute." });
              return;
            }
            const result = await web.submitWebAppeal(guild, userId, body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (mineIdRaw) {
            const appealId = Number(mineIdRaw);
            if (!mineAction && req.method === "GET") {
              const userId = url.searchParams.get("userId")?.trim() ?? "";
              const appeal = userId ? await web.getMyAppeal(guild, appealId, userId) : null;
              if (!appeal) {
                sendJson(res, 404, { error: "Appeal not found" });
                return;
              }
              sendJson(res, 200, { ok: true, ...appeal });
              return;
            }
            if (mineAction && req.method === "POST") {
              const body = await readJson();
              const userId = typeof body?.userId === "string" ? body.userId.trim() : "";
              if (!body || !userId) {
                sendJson(res, 400, { error: "userId is required" });
                return;
              }
              if (!web.publicWriteAllowed(userId)) {
                sendJson(res, 429, { error: "Slow down a little and try again in a minute." });
                return;
              }
              const result =
                mineAction === "reply"
                  ? await web.replyToWebAppeal(guild, appealId, userId, typeof body.reply === "string" ? body.reply : "")
                  : await web.withdrawWebAppeal(guild, appealId, userId);
              sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true } : result);
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          // --- Staff (View Appeals). Server managers, or anyone with the Appeals permission.
          const body = req.method === "POST" ? await readJson() : {};
          if (body === null) {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const staffId = (url.searchParams.get("userId") ?? (typeof body.userId === "string" ? body.userId : ""))?.trim();
          if (!staffId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const canManage = await memberCanManage(guild, staffId);
          const needs = staffAction ? "can_review" : "can_view";
          if (!(await web.staffCan(guild, staffId, needs, canManage))) {
            sendJson(res, 403, { error: "You don't have permission to see appeals in this server." });
            return;
          }
          if (req.method === "GET" && !sub && !staffIdRaw) {
            sendJson(res, 200, await web.listWebAppeals(guild, web.parseAppealsQuery(url)));
            return;
          }
          if (req.method === "GET" && sub === "stats") {
            sendJson(res, 200, web.webAppealStats(guild, Number(url.searchParams.get("days")) || 30));
            return;
          }
          if (req.method === "GET" && sub === "diagnostics") {
            sendJson(res, 200, await web.appealDiagnostics(guild));
            return;
          }
          if (staffIdRaw && !staffAction && req.method === "GET") {
            const appeal = await web.getWebAppeal(guild, Number(staffIdRaw), staffId);
            if (!appeal) {
              sendJson(res, 404, { error: "Appeal not found" });
              return;
            }
            sendJson(res, 200, { appeal });
            return;
          }
          if (staffIdRaw && staffAction && req.method === "POST") {
            const appealId = Number(staffIdRaw);
            const result = await web.staffAppealAction(guild, appealId, staffId, staffAction as "decision" | "info" | "note", body);
            if (!result.ok) {
              sendJson(res, 409, { error: result.error });
              return;
            }
            if (staffAction === "decision") {
              trackDashboardAction(client, guildId, staffId, {
                eventType: "dashboard_config",
                title: result.appeal.status === "approved" ? "Appeal approved" : "Appeal denied",
                summary: `Appeal \`#${appealId}\` was ${result.appeal.status} from the dashboard.`,
                targetId: String(appealId),
                details: result.appeal.decisionReason ? [`Reason: ${result.appeal.decisionReason}`] : [],
                payload: { action: "appeal_decision", appealId, decision: result.appeal.status },
              });
            }
            sendJson(res, 200, { ok: true, notes: result.notes, appeal: await web.getWebAppeal(guild, appealId, staffId) });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (formResultsMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const web = await import("./webApplications.js");
          const [, , formId, kind] = formResultsMatch;
          if (kind === "results") {
            const results = await web.getWebFormResults(guild, formId!);
            if (!results) {
              sendJson(res, 404, { error: "Form not found" });
              return;
            }
            sendJson(res, 200, results);
            return;
          }
          const exported = await web.exportWebFormCsv(guild, formId!);
          if (!exported) {
            sendJson(res, 404, { error: "Form not found" });
            return;
          }
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_config",
            title: "Form responses exported",
            summary: `Exported ${exported.rows} response${exported.rows === 1 ? "" : "s"} from form \`${formId}\` as CSV on the dashboard.`,
            targetId: formId,
            payload: { action: "form_export", openingId: formId, rows: exported.rows },
          });
          sendJson(res, 200, exported);
          return;
        }

        if (applicationNoteMatch || applicationExtraMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const web = await import("./webApplications.js");
          let body: Record<string, unknown> = {};
          if (req.method === "POST") {
            try {
              body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }

          if (applicationExtraMatch) {
            const kind = applicationExtraMatch[2];
            if (kind === "stats" && req.method === "GET") {
              sendJson(res, 200, web.getWebApplicationStats(guild, url.searchParams.get("opening")?.trim() || null));
              return;
            }
            if (kind === "bulk" && req.method === "POST") {
              if (body.decision !== "accepted" && body.decision !== "denied") {
                sendJson(res, 400, { error: "decision must be accepted or denied" });
                return;
              }
              const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) || null : null;
              const result = await web.bulkDecideWebApplications(guild, body.ids, body.decision, userId, reason);
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              if (result.ok.length > 0) {
                trackDashboardAction(client, guildId, userId, {
                  eventType: "dashboard_config",
                  title: body.decision === "accepted" ? "Applications accepted" : "Applications denied",
                  summary: `${result.ok.length} application${result.ok.length === 1 ? " was" : "s were"} ${body.decision} from the dashboard.`,
                  details: [
                    `Applications: ${result.ok.map((id) => `\`#${id}\``).join(", ")}`.slice(0, 1000),
                    ...(reason ? [`Reason: ${reason}`] : []),
                  ],
                  payload: { action: "application_bulk_decision", ids: result.ok, decision: body.decision },
                });
              }
              sendJson(res, 200, result);
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          const applicationId = Number(applicationNoteMatch![2]);
          const noteIdRaw = applicationNoteMatch![3];
          if (!noteIdRaw && req.method === "POST") {
            const result = await web.addWebApplicationNote(guild, applicationId, userId, body.content);
            if ("error" in result) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "Application note added",
              summary: `Added a staff note to application \`#${applicationId}\` from the dashboard.`,
              targetId: String(applicationId),
              payload: { action: "application_note_add", applicationId },
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (noteIdRaw && req.method === "DELETE") {
            const noteId = Number(noteIdRaw);
            if (!web.deleteWebApplicationNote(guild, applicationId, noteId)) {
              sendJson(res, 404, { error: "Note not found." });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "Application note deleted",
              summary: `Deleted a staff note on application \`#${applicationId}\` from the dashboard.`,
              targetId: String(applicationId),
              payload: { action: "application_note_delete", applicationId, noteId },
            });
            sendJson(res, 200, { ok: true, deleted: noteId });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (applicationsMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { decideWebApplication, listWebApplications, parseApplicationsQuery, publishOpening } =
            await import("./webApplications.js");
          const [, , applicationIdRaw, decisionPath, openingId] = applicationsMatch;

          if (openingId) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const result = await publishOpening(guild, openingId, userId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: result.updated ? "Application post updated" : "Application opening published",
              summary: `Opening \`${openingId}\` was ${result.updated ? "updated" : "posted"} from the dashboard.`,
              targetId: openingId,
              payload: { action: "application_publish", openingId, messageId: result.messageId },
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (!applicationIdRaw) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            sendJson(res, 200, await listWebApplications(guild, parseApplicationsQuery(url)));
            return;
          }

          const applicationId = Number(applicationIdRaw);
          if (decisionPath === "/status" || decisionPath === "/rsvp") {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let body: { status?: unknown; rsvp?: unknown; reason?: unknown } = {};
            try {
              body = JSON.parse((await readBody(req)) || "{}") as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const { setWebApplicationStatus, setWebRsvp } = await import("./webApplications.js");
            if (decisionPath === "/status") {
              const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) || null : null;
              const result = await setWebApplicationStatus(guild, applicationId, body.status, userId, reason);
              if ("error" in result) {
                sendJson(res, 409, { error: result.error });
                return;
              }
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Form response status changed",
                summary: `Response \`#${applicationId}\` is now ${result.application.statusLabel} (changed on the dashboard).`,
                targetId: String(applicationId),
                details: reason ? [`Reason: ${reason}`] : [],
                payload: { action: "form_status", applicationId, status: result.application.status },
              });
              sendJson(res, 200, { ok: true, ...result });
              return;
            }
            const result = await setWebRsvp(guild, applicationId, body.rsvp, userId);
            if ("error" in result) {
              sendJson(res, 409, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: "RSVP changed",
              summary: `RSVP \`#${applicationId}\` was set to ${String(body.rsvp).replace("_", " ")} on the dashboard.`,
              targetId: String(applicationId),
              payload: { action: "form_rsvp", applicationId, rsvp: body.rsvp, promoted: result.promoted },
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (decisionPath) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let body: { decision?: string; reason?: string } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            if (body.decision !== "accepted" && body.decision !== "denied") {
              sendJson(res, 400, { error: "decision must be accepted or denied" });
              return;
            }
            const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) || null : null;
            const result = await decideWebApplication(guild, applicationId, body.decision, userId, reason);
            if ("error" in result) {
              sendJson(res, 409, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_config",
              title: body.decision === "accepted" ? "Application accepted" : "Application denied",
              summary: `Application \`#${applicationId}\` was ${body.decision} from the dashboard.`,
              targetId: String(applicationId),
              details: reason ? [`Reason: ${reason}`] : [],
              payload: { action: "application_decision", applicationId, decision: body.decision },
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { getWebApplicationDetail } = await import("./webApplications.js");
          const detail = await getWebApplicationDetail(guild, applicationId);
          if (!detail) {
            sendJson(res, 404, { error: "Application not found" });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }

        if (reviewActionMatch || reviewStatsMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { actOnWebReview, getWebReviewStats } = await import("./webReviews.js");
          if (reviewStatsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            sendJson(res, 200, await getWebReviewStats(guild));
            return;
          }
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          let body: { reply?: unknown } = {};
          try {
            body = JSON.parse((await readBody(req)) || "{}") as typeof body;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const reviewId = Number(reviewActionMatch![2]);
          const action = reviewActionMatch![3] as import("./webReviews.js").WebReviewAction;
          const result = await actOnWebReview(guild, reviewId, action, userId, body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          const titles: Record<typeof action, string> = {
            reply: result.review.reply ? "Review reply saved" : "Review reply removed",
            hide: "Review hidden",
            unhide: "Review shown again",
            feature: "Review featured",
            unfeature: "Review unfeatured",
          };
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_review",
            title: titles[action],
            summary: `Review \`#${reviewId}\`: ${titles[action].toLowerCase()} from the dashboard.`,
            details: action === "reply" && result.review.reply ? [`Reply: ${result.review.reply.slice(0, 500)}`] : [],
            targetId: String(reviewId),
            payload: { reviewId, action },
          });
          sendJson(res, 200, { ok: true, review: result.review, note: result.note });
          return;
        }

        if (reviewsMatch || reviewOneMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { parseWebReviewsQuery, listWebReviews, getWebReview, deleteWebReview } =
            await import("./webReviews.js");

          if (reviewsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const query = parseWebReviewsQuery(url);
            const result = await listWebReviews(guild, query);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...result,
            });
            return;
          }

          const reviewId = Number(reviewOneMatch![2]);
          if (!Number.isFinite(reviewId) || reviewId <= 0) {
            sendJson(res, 400, { error: "Invalid review id" });
            return;
          }

          if (req.method === "DELETE") {
            const deleted = await deleteWebReview(guild, reviewId);
            if (!deleted) {
              sendJson(res, 404, { error: "Review not found" });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_review",
              title: "Review deleted",
              summary: "A review was deleted from the dashboard.",
              details: [`Review id: \`${reviewId}\``],
              targetId: String(reviewId),
              payload: { reviewId },
            });
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              deleted: true,
              id: reviewId,
            });
            return;
          }

          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const detail = await getWebReview(guild, reviewId);
          if (!detail) {
            sendJson(res, 404, { error: "Review not found" });
            return;
          }
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            ...detail,
          });
          return;
        }

        if (suggestionCommentsMatch || suggestionCommentOneMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const { listWebSuggestionComments, addWebSuggestionComment, deleteWebSuggestionComment } =
            await import("./webSuggestions.js");

          if (suggestionCommentOneMatch) {
            if (req.method !== "DELETE") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const commentId = Number(suggestionCommentOneMatch[3]);
            const result = await deleteWebSuggestionComment(guild, Number(suggestionCommentOneMatch[2]), commentId);
            if (!result.ok) {
              sendJson(res, 404, { error: "Comment not found" });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_suggestion",
              title: "Suggestion comment deleted",
              summary: `Comment \`#${commentId}\` was deleted from the dashboard.`,
              targetId: String(commentId),
              payload: { commentId, action: "comment_delete" },
            });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }

          const suggestionId = Number(suggestionCommentsMatch![2]);
          if (req.method === "GET") {
            const comments = await listWebSuggestionComments(guild, suggestionId);
            if (!comments) {
              sendJson(res, 404, { error: "Suggestion not found" });
              return;
            }
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, comments });
            return;
          }
          if (req.method === "POST") {
            let body: { content?: string } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const content = body.content?.trim();
            if (!content) {
              sendJson(res, 400, { error: "content is required" });
              return;
            }
            const result = await addWebSuggestionComment(guild, suggestionId, userId, content);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_suggestion",
              title: "Suggestion comment added",
              summary: `Commented on suggestion \`#${suggestionId}\` from the dashboard.`,
              targetId: String(suggestionId),
              payload: { suggestionId, action: "comment_add", commentId: result.comment.id },
            });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (suggestionsMatch || suggestionOneMatch || suggestionStatsMatch || suggestionActionMatch) {
          if (suggestionActionMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let body: {
              userId?: string;
              reason?: string;
              silent?: boolean;
              status?: string;
              /** Optional staff comment posted on the suggestion after the action. */
              note?: string;
              /** Deny as a duplicate of this suggestion number. */
              duplicateOf?: number;
            } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const userId = body.userId?.trim() || url.searchParams.get("userId")?.trim();
            if (!userId) {
              sendJson(res, 400, { error: "userId is required" });
              return;
            }
            if (!(await memberCanManage(guild, userId))) {
              sendJson(res, 403, { error: "Missing Manage Server permission." });
              return;
            }

            const suggestionId = Number(suggestionActionMatch[2]);
            const action = suggestionActionMatch[3]!;
            const {
              webApproveSuggestion,
              webDenySuggestion,
              webMarkSuggestion,
              getWebSuggestion,
              isDisplayStatus,
              addWebSuggestionComment,
            } = await import("./webSuggestions.js");

            let result: { suggestion: unknown; error?: string };
            if (action === "approve") {
              result = await webApproveSuggestion(guild, suggestionId, userId);
            } else if (action === "deny") {
              const duplicateOf =
                typeof body.duplicateOf === "number" && Number.isInteger(body.duplicateOf) && body.duplicateOf > 0
                  ? body.duplicateOf
                  : null;
              result = await webDenySuggestion(guild, suggestionId, userId, body.reason, body.silent, duplicateOf);
            } else {
              const status = body.status?.trim();
              if (!isDisplayStatus(status)) {
                sendJson(res, 400, { error: "status must be one of none, considered, progress, implemented, no" });
                return;
              }
              result = await webMarkSuggestion(guild, suggestionId, userId, status);
            }

            if (result.error || !result.suggestion) {
              sendJson(res, 400, { error: result.error ?? "Action failed" });
              return;
            }
            // The optional staff note goes through the normal comment flow (post refresh, log, DMs).
            const note = typeof body.note === "string" ? body.note.trim() : "";
            let noteError: string | null = null;
            if (note && action !== "deny") {
              const commented = await addWebSuggestionComment(guild, suggestionId, userId, note);
              if ("error" in commented) noteError = commented.error;
            }
            const actionLabel =
              action === "approve" ? "approved" : action === "deny" ? "denied" : "marked";
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_suggestion",
              title: `Suggestion ${actionLabel}`,
              summary: `Suggestion \`#${suggestionId}\` was ${actionLabel} from the dashboard.`,
              details: [
                action === "mark" && body.status?.trim() ? `Status: \`${body.status.trim()}\`` : "",
                action === "deny" && body.reason?.trim() ? `Reason: ${body.reason.trim()}` : "",
              ],
              targetId: String(suggestionId),
              payload: { suggestionId, action, status: body.status ?? null },
            });
            const detail = await getWebSuggestion(guild, suggestionId);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              suggestion: detail,
              noteError,
            });
            return;
          }

          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const {
            parseWebSuggestionsQuery,
            listWebSuggestions,
            getWebSuggestion,
            getWebSuggestionStats,
            webDeleteSuggestion,
          } = await import("./webSuggestions.js");

          if (suggestionStatsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const stats = await getWebSuggestionStats(guild);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...stats,
            });
            return;
          }

          if (suggestionsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const query = parseWebSuggestionsQuery(url);
            const result = await listWebSuggestions(guild, query);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...result,
            });
            return;
          }

          const suggestionId = Number(suggestionOneMatch![2]);
          if (!Number.isFinite(suggestionId) || suggestionId <= 0) {
            sendJson(res, 400, { error: "Invalid suggestion id" });
            return;
          }

          if (req.method === "DELETE") {
            const result = await webDeleteSuggestion(guild, suggestionId, userId, url.searchParams.get("silent") === "true");
            if (result.error || !result.suggestion) {
              sendJson(res, 400, { error: result.error ?? "Delete failed" });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_suggestion",
              title: "Suggestion deleted",
              summary: `Suggestion \`#${suggestionId}\` was deleted from the dashboard.`,
              targetId: String(suggestionId),
              payload: { suggestionId, action: "delete" },
            });
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              deleted: true,
              id: suggestionId,
            });
            return;
          }

          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const byNumber = url.searchParams.get("byNumber") === "true";
          if (byNumber) {
            const found = await getWebSuggestion(guild, suggestionId, true);
            if (!found) {
              sendJson(res, 404, { error: "Suggestion not found" });
              return;
            }
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, suggestion: found });
            return;
          }
          const { getWebSuggestionDetail } = await import("./webSuggestions.js");
          const detail = await getWebSuggestionDetail(guild, suggestionId);
          if (!detail) {
            sendJson(res, 404, { error: "Suggestion not found" });
            return;
          }
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            ...detail,
          });
          return;
        }

        if (suggestionExtraMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const kind = suggestionExtraMatch[2];
          const targetUserId = suggestionExtraMatch[3] ?? null;
          const web = await import("./webSuggestions.js");
          const guildInfo = { id: guild.id, name: guild.name, icon: guild.icon };

          if (kind === "bulk") {
            if (req.method !== "POST" || targetUserId) {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let body: { ids?: unknown; action?: string; reason?: string; status?: string; silent?: boolean } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const { parseBulkIds } = await import("../plugins/suggestions/functions/states.js");
            const ids = parseBulkIds(body.ids, 50);
            const action = body.action;
            if (ids.length === 0) {
              sendJson(res, 400, { error: "Pick at least one suggestion." });
              return;
            }
            if (action !== "approve" && action !== "deny" && action !== "mark" && action !== "delete") {
              sendJson(res, 400, { error: "action must be approve, deny, mark or delete" });
              return;
            }
            if (action === "mark" && !web.isDisplayStatus(body.status)) {
              sendJson(res, 400, { error: "status must be one of none, considered, progress, implemented, no" });
              return;
            }
            const result = await web.webBulkSuggestions(guild, userId, {
              ids,
              action,
              reason: typeof body.reason === "string" ? body.reason : undefined,
              status: web.isDisplayStatus(body.status) ? body.status : undefined,
              silent: body.silent === true,
            });
            if (result.ok.length > 0) {
              const verb =
                action === "approve" ? "approved" : action === "deny" ? "denied" : action === "mark" ? "marked" : "deleted";
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_suggestion",
                title: "Suggestions updated in bulk",
                summary: `${result.ok.length} suggestion${result.ok.length === 1 ? " was" : "s were"} ${verb} from the dashboard.`,
                details: [
                  action === "mark" && body.status ? `Status: \`${body.status}\`` : "",
                  action === "deny" && body.reason?.trim() ? `Reason: ${body.reason.trim()}` : "",
                ],
                payload: { action, ids: result.ok, status: body.status ?? null },
              });
            }
            sendJson(res, 200, { guild: guildInfo, ...result });
            return;
          }

          // Blocked members.
          if (targetUserId) {
            if (req.method !== "DELETE") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const removed = await web.webUnblockSuggester(guild, targetUserId);
            if (removed) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_suggestion",
                title: "Member unblocked from suggesting",
                summary: `<@${targetUserId}> can suggest again (unblocked from the dashboard).`,
                targetId: targetUserId,
                payload: { action: "unblock", userId: targetUserId },
              });
            }
            sendJson(res, 200, { guild: guildInfo, ok: removed });
            return;
          }
          if (req.method === "GET") {
            sendJson(res, 200, { guild: guildInfo, blocks: await web.listWebSuggestionBlocks(guild) });
            return;
          }
          if (req.method === "POST") {
            let body: { targetUserId?: string; reason?: string; duration?: string } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const target = String(body.targetUserId ?? "").trim();
            const result = await web.webBlockSuggester(guild, userId, {
              userId: target,
              reason: body.reason,
              duration: body.duration,
            });
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_suggestion",
              title: "Member blocked from suggesting",
              summary: `<@${target}> was blocked from suggesting from the dashboard.`,
              details: [
                body.reason?.trim() ? `Reason: ${body.reason.trim()}` : "",
                body.duration?.trim() ? `For: ${body.duration.trim()}` : "",
              ],
              targetId: target,
              payload: { action: "block", userId: target, duration: body.duration ?? null },
            });
            sendJson(res, 200, { guild: guildInfo, ...result });
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (filesMatch) {
          const { handleFilesRequest } = await import("./webFiles.js");
          try {
            const result = await handleFilesRequest({
              guild,
              method: req.method ?? "GET",
              rest: filesMatch[2] ? filesMatch[2].split("/") : [],
              query: url.searchParams,
              userId: url.searchParams.get("userId")?.trim() || null,
              managesServer: (userId) => memberCanManage(guild, userId),
              pluginManager: async (userId, plugin) => {
                try {
                  const { hasPermission } = await import("../core/permissionRoles.js");
                  const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId));
                  return await hasPermission(guild.id, plugin, "can_manage", member, await configManager.getEffectiveConfig(guild.id));
                } catch {
                  return false;
                }
              },
              readJson: async () => {
                try {
                  const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
                  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
                } catch {
                  return null;
                }
              },
            });
            if ("binary" in result) {
              res.writeHead(result.status, result.headers);
              res.end(req.method === "HEAD" ? undefined : result.binary);
            } else {
              sendJson(res, result.status, result.json);
            }
          } catch (error) {
            log.error("Server Files bridge request failed:", error);
            sendJson(res, 500, { error: "Server Files request failed" });
          }
          return;
        }

        if (characterAvatarMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const { readCharacterAvatar } = await import("./webCharacters.js");
          const buf = readCharacterAvatar(guild, characterAvatarMatch[2]!);
          if (!buf) {
            sendJson(res, 404, { error: "Image not found" });
            return;
          }
          sendBinary(res, 200, buf, "image/png");
          return;
        }

        if (charactersMatch) {
          const [, , target, action] = charactersMatch;
          let body: Record<string, unknown> = {};
          if (req.method !== "GET") {
            try {
              body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
              return;
            }
          }
          const userId = (typeof body.userId === "string" ? body.userId : url.searchParams.get("userId") ?? "").trim();
          if (!userId) {
            sendJson(res, 400, { ok: false, error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { ok: false, error: "Missing Manage Server permission." });
            return;
          }
          const web = await import("./webCharacters.js");
          const charId = target && target !== "assets" ? Number(target) : null;

          if (!target && req.method === "GET") {
            sendJson(res, 200, await web.getCharactersOverview(guild));
            return;
          }
          if (!target && req.method === "POST") {
            const result = await web.createWebCharacter(guild, userId, body);
            if (result.body.ok) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Character created",
                summary: `The character **${result.body.character.name}** was created from the dashboard.`,
                payload: { action: "character_create", characterId: result.body.character.id, approved: result.body.review.approved },
              });
            }
            sendJson(res, result.status, result.body);
            return;
          }
          if (target === "assets" && !action && req.method === "POST") {
            const result = await web.uploadCharacterAvatar(guild, body.imageBase64);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (charId !== null && !action && req.method === "PATCH") {
            const result = await web.updateWebCharacter(guild, charId, body);
            if (result.body.ok) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Character updated",
                summary: `The character **${result.body.character.name}** was updated from the dashboard.`,
                payload: { action: "character_update", characterId: charId, approved: result.body.review.approved },
              });
            }
            sendJson(res, result.status, result.body);
            return;
          }
          if (charId !== null && !action && req.method === "DELETE") {
            const removed = await web.deleteWebCharacter(guild, charId);
            if (removed) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_config",
                title: "Character deleted",
                summary: "A character was deleted from the dashboard.",
                payload: { action: "character_delete", characterId: charId },
              });
            }
            sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { ok: false, error: "That character doesn't exist any more." });
            return;
          }
          if (charId !== null && action === "greet" && req.method === "POST") {
            const result = await web.greetWebCharacter(guild, charId, body.channelId);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (charId !== null && action === "test" && req.method === "POST") {
            const result = await web.testWebCharacter(guild, charId, userId, body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (charId !== null && action === "role" && req.method === "POST") {
            const result = await web.recreateWebCharacterRole(guild, charId);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }

        if (ticketAiMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const ai = await import("./webTicketAi.js");
          const [, , area, idRaw] = ticketAiMatch;
          const readJson = async (): Promise<Record<string, unknown> | null> => {
            try {
              return JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
            } catch {
              return null;
            }
          };

          if (!area && req.method === "GET") {
            sendJson(res, 200, await ai.getTicketAiOverview(guild));
            return;
          }
          if (area === "knowledge" && !idRaw && req.method === "GET") {
            sendJson(res, 200, ai.listWebKnowledge(guild, url));
            return;
          }
          if (area === "knowledge" && !idRaw && req.method === "POST") {
            const body = await readJson();
            if (!body) {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const result = ai.createWebKnowledge(guild, userId, body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (area === "knowledge" && idRaw && req.method === "PATCH") {
            const body = await readJson();
            if (!body) {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const result = ai.updateWebKnowledge(guild, Number(idRaw), body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          if (area === "knowledge" && idRaw && req.method === "DELETE") {
            const removed = ai.deleteWebKnowledge(guild, Number(idRaw));
            sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: "That entry doesn't exist any more." });
            return;
          }
          if (area === "autotrain" && req.method === "POST") {
            const result = await ai.runWebAutotrain(client, guild);
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_ticket",
              title: "AI Responder Autotrain run",
              summary: result.ok
                ? `Autotrain read ${result.messagesRead} messages and kept ${result.factsAdded} new facts.`
                : `Autotrain didn't finish: ${result.error ?? "unknown error"}`,
              payload: { action: "ticket_ai_autotrain", ...result },
            });
            sendJson(res, 200, result);
            return;
          }
          if (area === "test" && req.method === "POST") {
            const body = await readJson();
            if (!body) {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const result = await ai.testTicketAi(guild, userId, body);
            sendJson(res, result.ok ? 200 : 400, result);
            return;
          }
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (ticketTranscriptMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          // The site passes its own signed-in session user here, never a browser-supplied id.
          const viewerId = url.searchParams.get("userId")?.trim() ?? "";
          if (!/^\d{5,20}$/.test(viewerId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { getWebTranscript } = await import("./webTickets.js");
          const result = await getWebTranscript(guild, ticketTranscriptMatch[2]!.toLowerCase(), viewerId, () =>
            memberCanManage(guild, viewerId),
          );
          if (!result.ok) {
            sendJson(res, result.code === "not_found" ? 404 : 403, {
              error: result.code === "not_found" ? "Transcript not found" : "You don't have access to this transcript.",
              code: result.code,
            });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (ticketsMatch || ticketOneMatch || ticketStatsMatch || ticketBulkMatch || ticketActionMatch || ticketPanelPublishMatch || ticketBlacklistMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const {
            parseWebTicketsQuery,
            listGuildTickets,
            getGuildTicket,
            getGuildTicketStats,
            performTicketAction,
            performTicketBulk,
            deleteGuildTicket,
            webRenameTicket,
            publishTicketPanel,
            listGuildTicketBlacklist,
            addGuildTicketBlacklist,
            removeGuildTicketBlacklist,
          } = await import("./webTickets.js");

          if (ticketStatsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const daysParam = Number(url.searchParams.get("days"));
            const stats = await getGuildTicketStats(guild, { sinceDays: Number.isFinite(daysParam) && daysParam > 0 ? daysParam : undefined });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, stats });
            return;
          }

          if (ticketBulkMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(await readBody(req));
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const { parseTicketBulkBody } = await import("./webTicketsLogic.js");
            const parsed = parseTicketBulkBody(raw);
            if ("error" in parsed) {
              sendJson(res, 400, { error: parsed.error });
              return;
            }
            const result = await performTicketBulk(guild, userId, parsed);
            if (result.ok.length) {
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_ticket",
                title: `Tickets: bulk ${parsed.action}`,
                summary: `${result.ok.length} ticket${result.ok.length === 1 ? " was" : "s were"} ${parsed.action === "close" ? "closed" : parsed.action === "claim" ? "claimed" : parsed.action === "assign" ? "assigned" : "deleted"} from the dashboard.`,
                payload: { action: `bulk_${parsed.action}`, ids: result.ok },
              });
            }
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }

          if (ticketBlacklistMatch) {
            if (req.method === "GET") {
              sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, blacklist: await listGuildTicketBlacklist(guild) });
              return;
            }
            if (req.method === "POST") {
              let body: { targetId?: string; targetType?: "user" | "role"; reason?: string } = {};
              try {
                body = JSON.parse(await readBody(req)) as typeof body;
              } catch {
                sendJson(res, 400, { error: "Invalid JSON body" });
                return;
              }
              if (!body.targetId || !/^\d{15,22}$/.test(body.targetId)) {
                sendJson(res, 400, { error: "targetId is required" });
                return;
              }
              const blacklist = await addGuildTicketBlacklist(guild, body.targetId, body.targetType ?? "user", body.reason);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_ticket",
                title: "Ticket blacklist updated",
                summary: `\`${body.targetId}\` was blocked from opening tickets from the dashboard.`,
                targetId: body.targetId,
                payload: { action: "blacklist_add", targetId: body.targetId },
              });
              sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, blacklist });
              return;
            }
            if (req.method === "DELETE") {
              const targetId = ticketBlacklistMatch[2];
              if (!targetId) {
                sendJson(res, 400, { error: "targetId is required" });
                return;
              }
              const blacklist = await removeGuildTicketBlacklist(guild, targetId);
              trackDashboardAction(client, guildId, userId, {
                eventType: "dashboard_ticket",
                title: "Ticket blacklist updated",
                summary: `\`${targetId}\` was unblocked from opening tickets from the dashboard.`,
                targetId,
                payload: { action: "blacklist_remove", targetId },
              });
              sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, blacklist });
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          if (ticketPanelPublishMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const panelId = ticketPanelPublishMatch[2]!;
            const result = await publishTicketPanel(guild, panelId, userId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_ticket",
              title: "Ticket panel published",
              summary: `Panel \`${panelId}\` was posted from the dashboard.`,
              targetId: panelId,
              payload: { action: "panel_publish", panelId, messageId: result.messageId },
            });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }

          if (ticketActionMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            let body: {
              reason?: string;
              userId?: string;
              targetUserId?: string;
              name?: string;
              status?: string;
              priority?: string;
              content?: string;
            } = {};
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            const ticketId = Number(ticketActionMatch[2]);
            const action = ticketActionMatch[3]!;

            if (action === "rename") {
              if (!body.name?.trim()) {
                sendJson(res, 400, { error: "name is required" });
                return;
              }
              const result = await webRenameTicket(guild, ticketId, body.name.trim());
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ok: true });
              return;
            }

            const result = await performTicketAction(
              guild,
              ticketId,
              action as import("./webTickets.js").TicketAction,
              userId,
              body,
            );
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            const actionSummary =
              action === "status"
                ? `set to \`${body.status}\``
                : action === "priority"
                  ? `set to \`${body.priority}\` priority`
                  : action === "reply"
                    ? "replied to"
                    : `${action}${action.endsWith("e") ? "d" : "ed"}`;
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_ticket",
              title: `Ticket ${action}`,
              summary: `Ticket \`#${ticketId}\` was ${actionSummary} from the dashboard.`,
              targetId: String(ticketId),
              payload: { ticketId, action },
            });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ticket: result.ticket });
            return;
          }

          if (ticketsMatch) {
            if (req.method !== "GET") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const query = parseWebTicketsQuery(url);
            const result = await listGuildTickets(guild, query);
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...result });
            return;
          }

          const ticketId = Number(ticketOneMatch![2]);
          if (!Number.isFinite(ticketId) || ticketId <= 0) {
            sendJson(res, 400, { error: "Invalid ticket id" });
            return;
          }

          if (req.method === "DELETE") {
            const result = await deleteGuildTicket(guild, ticketId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            trackDashboardAction(client, guildId, userId, {
              eventType: "dashboard_ticket",
              title: "Ticket deleted",
              summary: `Ticket \`#${ticketId}\` was deleted from the dashboard.`,
              targetId: String(ticketId),
              payload: { ticketId, action: "delete" },
            });
            sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, deleted: true, id: ticketId });
            return;
          }

          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const detail = await getGuildTicket(guild, ticketId);
          if (!detail) {
            sendJson(res, 404, { error: "Ticket not found" });
            return;
          }
          sendJson(res, 200, { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ticket: detail });
          return;
        }

        if (
          giveawaysMatch ||
          giveawayOneMatch ||
          giveawayActionMatch ||
          giveawayEntrantsMatch ||
          giveawayBlacklistMatch ||
          giveawayTemplatesMatch ||
          giveawayTemplateOneMatch ||
          giveawayPreviewMatch
        ) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          // Every giveaway route is staff-only: Manage Server, checked against the live member.
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const guildInfo = { id: guild.id, name: guild.name, icon: guild.icon };
          const readJson = async <T,>(): Promise<T | null> => {
            if (req.method === "GET" || req.method === "HEAD") return {} as T;
            try {
              const raw = await readBody(req);
              return (raw.trim() ? JSON.parse(raw) : {}) as T;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return null;
            }
          };
          const track = (title: string, summary: string, targetId: string, payload: Record<string, unknown>) =>
            trackDashboardAction(client, guildId, userId, { eventType: "dashboard_giveaway", title, summary, targetId, payload });

          const gw = await import("./webGiveaways.js");

          if (giveawayPreviewMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const body = await readJson<unknown>();
            if (body === null) return;
            sendJson(res, 200, { guild: guildInfo, ...(await gw.buildGiveawayPreview(client, guild, body)) });
            return;
          }

          if (giveawayBlacklistMatch) {
            const targetUser = giveawayBlacklistMatch[2];
            if (req.method === "GET" && !targetUser) {
              sendJson(res, 200, { guild: guildInfo, ...(await gw.listGuildGiveawayBlacklist(guild)) });
              return;
            }
            if (req.method === "POST" && !targetUser) {
              const body = await readJson<{ userId?: string; reason?: string }>();
              if (body === null) return;
              const result = await gw.addGuildGiveawayBlacklist(guild, userId, body);
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              track("Giveaway blacklist", `<@${body.userId}> was blocked from giveaways from the dashboard.`, String(body.userId), {
                action: "blacklist_add",
                targetUserId: body.userId,
              });
              sendJson(res, 200, { guild: guildInfo, ok: true });
              return;
            }
            if (req.method === "DELETE" && targetUser) {
              const result = await gw.removeGuildGiveawayBlacklist(guild, targetUser);
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              track("Giveaway blacklist", `<@${targetUser}> was unblocked from giveaways from the dashboard.`, targetUser, {
                action: "blacklist_remove",
                targetUserId: targetUser,
              });
              sendJson(res, 200, { guild: guildInfo, ok: true });
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          if (giveawayTemplatesMatch) {
            if (req.method === "GET") {
              sendJson(res, 200, { guild: guildInfo, ...(await gw.listGuildGiveawayTemplates(guild)) });
              return;
            }
            if (req.method === "POST") {
              const body = await readJson<{ name?: string; settings?: Record<string, unknown> }>();
              if (body === null) return;
              const result = await gw.createGuildGiveawayTemplate(guild, userId, body.name ?? "", body.settings ?? {});
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              track("Giveaway template saved", `Template \`${result.template.name}\` was saved from the dashboard.`, String(result.template.id), {
                action: "template_create",
                templateId: result.template.id,
              });
              sendJson(res, 200, { guild: guildInfo, ...result });
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          if (giveawayTemplateOneMatch) {
            if (req.method !== "DELETE") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const templateId = Number(giveawayTemplateOneMatch[2]);
            const result = await gw.deleteGuildGiveawayTemplate(guild, templateId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            track("Giveaway template deleted", `Template \`#${templateId}\` was deleted from the dashboard.`, String(templateId), {
              action: "template_delete",
              templateId,
            });
            sendJson(res, 200, { guild: guildInfo, ok: true });
            return;
          }

          if (giveawayEntrantsMatch) {
            const giveawayId = Number(giveawayEntrantsMatch[2]);
            const targetUser = giveawayEntrantsMatch[3];
            if (req.method === "GET" && !targetUser) {
              const result = await gw.listGuildGiveawayEntrants(guild, giveawayId, {
                q: url.searchParams.get("q") ?? "",
                offset: Number(url.searchParams.get("offset") ?? 0),
                limit: Number(url.searchParams.get("limit") ?? 25),
              });
              if ("error" in result) {
                sendJson(res, 404, { error: result.error });
                return;
              }
              sendJson(res, 200, { guild: guildInfo, ...result });
              return;
            }
            if (req.method === "DELETE" && targetUser) {
              const body = await readJson<{ blacklist?: boolean; reason?: string }>();
              if (body === null) return;
              const result = await gw.removeGuildGiveawayEntrant(guild, giveawayId, targetUser, userId, body);
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              track(
                "Giveaway entrant removed",
                `<@${targetUser}> was removed from giveaway \`#${giveawayId}\`${body.blacklist ? " and blocked from giveaways" : ""} from the dashboard.`,
                String(giveawayId),
                { action: "entrant_remove", giveawayId, targetUserId: targetUser, blacklist: body.blacklist === true },
              );
              sendJson(res, 200, { guild: guildInfo, ...result });
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          if (giveawayActionMatch) {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "Method not allowed" });
              return;
            }
            const action = giveawayActionMatch[3] as import("./webGiveaways.js").GiveawayAction;
            const body = await readJson<{ winnerId?: string; winnerIds?: string[]; minutes?: number }>();
            if (body === null) return;
            const giveawayId = Number(giveawayActionMatch[2]);
            const result = await gw.performGiveawayAction(guild, giveawayId, action, body, userId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            const verb = { end: "ended", reroll: "rerolled", pause: "paused", resume: "resumed", cancel: "cancelled", extend: "extended" }[action];
            track(
              `Giveaway ${verb}`,
              `Giveaway \`#${giveawayId}\` was ${verb} from the dashboard${result.detail ? ` (${result.detail})` : ""}.`,
              String(giveawayId),
              { giveawayId, action, ...(action === "extend" ? { minutes: body.minutes } : {}) },
            );
            sendJson(res, 200, { guild: guildInfo, giveaway: result.giveaway });
            return;
          }

          if (giveawaysMatch) {
            if (req.method === "GET") {
              sendJson(res, 200, { guild: guildInfo, ...(await gw.listGuildGiveaways(guild)) });
              return;
            }
            if (req.method === "POST") {
              const body = await readJson<import("./webGiveaways.js").CreateGiveawayInput>();
              if (body === null) return;
              const result = await gw.createGuildGiveaway(guild, userId, body);
              if ("error" in result) {
                sendJson(res, 400, { error: result.error });
                return;
              }
              track("Giveaway created", `Giveaway \`${result.giveaway.prize}\` was created from the dashboard.`, String(result.giveaway.id), {
                action: "create",
                giveawayId: result.giveaway.id,
              });
              sendJson(res, 200, { guild: guildInfo, giveaway: result.giveaway });
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          const giveawayId = Number(giveawayOneMatch![2]);
          if (!Number.isFinite(giveawayId) || giveawayId <= 0) {
            sendJson(res, 400, { error: "Invalid giveaway id" });
            return;
          }

          if (req.method === "GET") {
            const result = await gw.getGuildGiveaway(guild, giveawayId);
            if ("error" in result) {
              sendJson(res, 404, { error: result.error });
              return;
            }
            sendJson(res, 200, { guild: guildInfo, ...result });
            return;
          }

          if (req.method === "PATCH") {
            const body = await readJson<Partial<import("./webGiveaways.js").CreateGiveawayInput>>();
            if (body === null) return;
            const result = await gw.updateGuildGiveaway(guild, giveawayId, userId, body);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            track("Giveaway updated", `Giveaway \`#${giveawayId}\` was updated from the dashboard.`, String(giveawayId), { action: "update", giveawayId });
            sendJson(res, 200, { guild: guildInfo, giveaway: result.giveaway });
            return;
          }

          if (req.method === "DELETE") {
            const result = await gw.deleteGuildGiveaway(guild, giveawayId);
            if ("error" in result) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            track("Giveaway deleted", `Giveaway \`#${giveawayId}\` was deleted from the dashboard.`, String(giveawayId), { action: "delete", giveawayId });
            sendJson(res, 200, { guild: guildInfo, ok: true });
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        if (dbTablesMatch || dbTableMatch || dbRowMatch) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }

          const {
            listGuildDbTables,
            queryGuildDbTable,
            getGuildDbRow,
          } = await import("./webDatabase.js");

          if (dbTablesMatch) {
            const result = await listGuildDbTables(guildId);
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              tables: result.tables,
            });
            return;
          }

          if (dbTableMatch) {
            const result = await queryGuildDbTable(guildId, dbTableMatch[2]!, {
              q: url.searchParams.get("q") ?? undefined,
              limit: Number(url.searchParams.get("limit") ?? 50),
              offset: Number(url.searchParams.get("offset") ?? 0),
              orderBy: url.searchParams.get("orderBy") ?? undefined,
              order: url.searchParams.get("order") ?? undefined,
            });
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            const { ok: _ok, ...payload } = result;
            sendJson(res, 200, {
              guild: { id: guild.id, name: guild.name, icon: guild.icon },
              ...payload,
            });
            return;
          }

          const result = await getGuildDbRow(guildId, dbRowMatch![2]!, dbRowMatch![3]!);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          const { ok: _ok, ...payload } = result;
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            ...payload,
          });
          return;
        }

        if (commandsMatch) {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId || !/^\d{15,22}$/.test(userId)) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          const { handleCommandsRequest } = await import("./dreamCommands.js");
          const result = await handleCommandsRequest({
            client,
            guild,
            userId,
            method: req.method ?? "GET",
            subPath: commandsMatch[2] ?? "",
            managesServer: await memberCanManage(guild, userId),
            readJson: async () => {
              try {
                const raw = await readBody(req);
                const parsed = raw.trim() ? (JSON.parse(raw) as unknown) : {};
                return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
              } catch {
                return null;
              }
            },
          });
          sendJson(res, result.status, result.status === 200 && result.body && typeof result.body === "object" ? { guild: { id: guild.id, name: guild.name, icon: guild.icon }, ...(result.body as object) } : result.body);
          return;
        }

        if (blueskyResolveMatch || blueskyFeedTestMatch || blueskyFeedOneMatch || blueskyFeedsMatch || blueskyExtraMatch) {
          const bluesky = await import("./bluesky.js");
          let body: { userId?: string } & Record<string, unknown> = {};
          if (req.method === "POST" || req.method === "PATCH") {
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
          }
          const requesterId =
            req.method === "GET" || req.method === "DELETE" ? url.searchParams.get("userId")?.trim() : body.userId?.trim();
          if (!requesterId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const feedId = Number((blueskyFeedTestMatch ?? blueskyFeedOneMatch)?.[2]);
          const track = (title: string, feed: { id: number; handle: string }, verb: string) =>
            trackDashboardAction(client, guildId, requesterId, {
              eventType: "dashboard_command",
              title,
              summary: `A Bluesky feed for **@${feed.handle}** was ${verb} from the dashboard.`,
              targetId: String(feed.id),
              payload: { handle: feed.handle },
            });

          const blueskyExtra = blueskyExtraMatch?.[2];
          let result;
          if (blueskyExtra === "showcase" && req.method === "GET") {
            result = await bluesky.getBridgeBlueskyShowcase(guildId);
          } else if (blueskyExtra === "search" && req.method === "GET") {
            result = await bluesky.searchBridgeBlueskyActors(requesterId, url.searchParams.get("q") ?? "");
          } else if (blueskyExtra === "import/preview" && req.method === "POST") {
            result = await bluesky.previewBridgeBlueskyImport(guildId, body);
          } else if (blueskyExtra === "import" && req.method === "POST") {
            {
              const invalid = await validateGuildTargets(guild, body as { discordChannelId?: unknown; mentionRoleIds?: unknown });
              if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
              }
            }
            result = await bluesky.importBridgeBlueskyFeeds(guildId, requesterId, body);
            if (result.ok && result.created.length) {
              trackDashboardAction(client, guildId, requesterId, {
                eventType: "dashboard_command",
                title: "Bluesky accounts imported",
                summary: `${result.created.length} Bluesky ${result.created.length === 1 ? "account was" : "accounts were"} imported from the dashboard.`,
                targetId: String(result.created[0]!.id),
                payload: { handles: result.created.map((feed) => feed.handle) },
              });
            }
          } else if (blueskyResolveMatch && req.method === "POST") {
            if (typeof body.input !== "string" || !body.input.trim()) {
              sendJson(res, 400, { error: "input is required" });
              return;
            }
            result = await bluesky.resolveBridgeBlueskyProfile(body.input);
          } else if (blueskyFeedTestMatch && req.method === "POST") {
            result = await bluesky.testSendBridgeBlueskyFeed(client, guildId, feedId);
          } else if (blueskyFeedsMatch && req.method === "GET") {
            result = await bluesky.listBridgeBlueskyFeeds(guildId);
          } else if (blueskyFeedsMatch && req.method === "POST") {
            {
              const invalid = await validateGuildTargets(guild, body as { discordChannelId?: unknown; mentionRoleIds?: unknown });
              if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
              }
            }
            result = await bluesky.createBridgeBlueskyFeed(guildId, requesterId, body);
            if (result.ok) track("Bluesky feed created", result.feed, "created");
          } else if (blueskyFeedOneMatch && req.method === "PATCH") {
            {
              const invalid = await validateGuildTargets(guild, body as { discordChannelId?: unknown; mentionRoleIds?: unknown });
              if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
              }
            }
            result = await bluesky.updateBridgeBlueskyFeed(guildId, feedId, body);
            if (result.ok) track("Bluesky feed updated", result.feed, "updated");
          } else if (blueskyFeedOneMatch && req.method === "DELETE") {
            result = await bluesky.deleteBridgeBlueskyFeed(guildId, feedId);
            if (result.ok) track("Bluesky feed deleted", result.feed, "deleted");
          } else {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (feedsCollectionMatch || feedsExtraMatch || feedOneMatch || feedActionMatch) {
          const feeds = await import("./feeds.js");
          let body: { userId?: string } & Record<string, unknown> = {};
          if (req.method === "POST" || req.method === "PATCH") {
            try {
              body = JSON.parse(await readBody(req)) as typeof body;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body", code: "bad_request" });
              return;
            }
          }
          const requesterId =
            req.method === "GET" || req.method === "DELETE" ? url.searchParams.get("userId")?.trim() : body.userId?.trim();
          if (!requesterId) {
            sendJson(res, 400, { error: "userId is required", code: "bad_request" });
            return;
          }
          if (!(await feeds.memberCanManageFeeds(guild, requesterId, await memberCanManage(guild, requesterId)))) {
            sendJson(res, 403, { error: "You need Manage Server or the Notifications manage permission.", code: "forbidden" });
            return;
          }
          const feedId = Number((feedOneMatch ?? feedActionMatch)?.[2]);
          const extra = feedsExtraMatch?.[2];
          const action = feedActionMatch?.[3];
          const track = (title: string, feed: { id: number; source: { title: string; type: string } }, verb: string) =>
            trackDashboardAction(client, guildId, requesterId, {
              eventType: "dashboard_command",
              title,
              summary: `A ${FEED_TYPE_LABELS[feed.source.type] ?? "notification"} feed for **${feed.source.title}** was ${verb} from the dashboard.`,
              targetId: String(feed.id),
              payload: { source: feed.source.title, type: feed.source.type },
            });
          const checkTargets = async (): Promise<boolean> => {
            const invalid = await validateGuildTargets(guild, feeds.feedTargets(body));
            if (invalid) sendJson(res, 400, { error: invalid, code: "bad_request" });
            return !invalid;
          };

          let result:
            | { ok: true; [key: string]: unknown }
            | { ok: false; status: number; code: string; error: string };
          if (feedsCollectionMatch && req.method === "GET") {
            result = await feeds.listBridgeFeeds(guildId);
            if (result.ok) result = { ...result, guild: { id: guild.id, name: guild.name, icon: guild.icon } };
          } else if (feedsCollectionMatch && req.method === "POST") {
            if (!(await checkTargets())) return;
            const created = await feeds.createBridgeFeed(client, guildId, requesterId, body);
            if (created.ok) track("Notification feed created", created.feed, "created");
            result = created;
          } else if (extra === "preview" && req.method === "POST") {
            result = await feeds.previewBridgeFeed(requesterId, body);
          } else if (extra === "search" && req.method === "GET") {
            result = await feeds.searchBridgeFeeds(requesterId, url.searchParams.get("type") ?? "", url.searchParams.get("q") ?? "");
          } else if (extra === "bulk" && req.method === "POST") {
            const set = (body.set && typeof body.set === "object" ? body.set : {}) as Record<string, unknown>;
            const invalid = await validateGuildTargets(guild, feeds.feedTargets(set));
            if (invalid) {
              sendJson(res, 400, { error: invalid, code: "bad_request" });
              return;
            }
            result = await feeds.bulkBridgeFeeds(guildId, body);
          } else if (feedOneMatch && req.method === "GET") {
            result = await feeds.getBridgeFeed(guildId, feedId);
          } else if (feedOneMatch && req.method === "PATCH") {
            if (!(await checkTargets())) return;
            const updated = await feeds.updateBridgeFeed(guildId, feedId, body);
            if (updated.ok) track("Notification feed updated", updated.feed, "updated");
            result = updated;
          } else if (feedOneMatch && req.method === "DELETE") {
            const deleted = await feeds.deleteBridgeFeed(guildId, feedId);
            if (deleted.ok) track("Notification feed deleted", deleted.feed, "deleted");
            result = deleted;
          } else if (action === "test" && req.method === "POST") {
            result = await feeds.testBridgeFeed(client, guildId, feedId);
          } else if (action === "items" && req.method === "GET") {
            result = await feeds.listBridgeFeedItems(guildId, feedId, Number(url.searchParams.get("limit") ?? 20) || 20);
          } else {
            sendJson(res, 405, { error: "Method not allowed", code: "bad_request" });
            return;
          }
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (entityStatsMatch && req.method === "GET") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const kind = entityStatsMatch[2]!;
          const entityId = entityStatsMatch[3]!;
          const {
            parseWebStatsQuery,
            buildWebUserStats,
            buildWebChannelStats,
          } = await import("./webStats.js");
          const { cached } = await import("./responseCache.js");
          const query = parseWebStatsQuery(url);
          const payload = await cached(
            `entity-stats:${guild.id}:${kind}:${entityId}:${JSON.stringify(query)}`,
            30_000,
            async () =>
              kind === "users"
                ? await buildWebUserStats(guild, entityId, query)
                : await buildWebChannelStats(guild, entityId, query),
          );
          sendJson(res, 200, payload);
          return;
        }

        if (statsIntelMatch && req.method === "GET") {
          const requesterId = url.searchParams.get("userId")?.trim();
          if (!requesterId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, requesterId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const section = statsIntelMatch[2]!;
          if (section === "health") {
            const { parseWebStatsRangeQuery } = await import("./webStatsRange.js");
            const { buildWebCommunityHealth } = await import("./webCommunityHealth.js");
            const { cachedSwr } = await import("./responseCache.js");
            const healthQuery = parseWebStatsRangeQuery(url);
            if ("error" in healthQuery) {
              sendJson(res, 400, { error: healthQuery.error });
              return;
            }
            // Never served stale: the page updates itself while it's open, and a new message should show.
            const payload = await cachedSwr(
              `stats-health:${guild.id}:${healthQuery.from}:${healthQuery.to}:${healthQuery.compare}`,
              5_000,
              5_000,
              () => buildWebCommunityHealth(guild, healthQuery),
            );
            sendJson(res, 200, payload);
            return;
          }
          if (section === "range") {
            // The stats page's date-range view: explicit from/to (validated, clamped to this guild's
            // own data and a max span), optional comparison range, cached per range key.
            const { parseWebStatsRangeQuery, buildWebGuildStatsRange } = await import("./webStatsRange.js");
            const { cached: cachedRange } = await import("./responseCache.js");
            const rangeQuery = parseWebStatsRangeQuery(url);
            if ("error" in rangeQuery) {
              sendJson(res, 400, { error: rangeQuery.error });
              return;
            }
            const rangeKey = `${guild.id}:${rangeQuery.from}:${rangeQuery.to}:${rangeQuery.compare}`;
            // Member / channel detail views over the same range (?member=<id> or ?channel=<id>).
            const memberParam = url.searchParams.get("member");
            const channelParam = url.searchParams.get("channel");
            if (memberParam || channelParam) {
              const entityId = memberParam ?? channelParam ?? "";
              if (!/^\d{17,20}$/.test(entityId)) {
                sendJson(res, 400, { error: "Invalid id" });
                return;
              }
              const { buildWebGuildMemberRange, buildWebGuildChannelRange } = await import("./webStatsEntityRange.js");
              const payload = memberParam
                ? await cachedRange(`stats-range-member:${rangeKey}:${entityId}`, 60_000, () =>
                    buildWebGuildMemberRange(guild, entityId, rangeQuery),
                  )
                : await cachedRange(`stats-range-channel:${rangeKey}:${entityId}`, 60_000, () =>
                    buildWebGuildChannelRange(guild, entityId, rangeQuery),
                  );
              sendJson(res, 200, payload);
              return;
            }
            const payload = await cachedRange(`stats-range:${rangeKey}`, 60_000, () =>
              buildWebGuildStatsRange(guild, rangeQuery),
            );
            sendJson(res, 200, payload);
            return;
          }
          const {
            parseWebStatsIntelQuery,
            buildWebGuildInsights,
            buildWebGuildActivityAnalytics,
            buildWebGuildMemberAnalytics,
            buildWebGuildChannelAnalytics,
            buildWebGuildModerationAnalytics,
            buildWebGuildCorrelations,
          } = await import("./webStatsInsights.js");
          const { cached } = await import("./responseCache.js");
          const query = parseWebStatsIntelQuery(url);
          const cacheKey = `stats-intel:${section}:${guild.id}:${JSON.stringify(query)}`;

          if (section === "insights") {
            const payload = await cached(cacheKey, 60_000, () => buildWebGuildInsights(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "activity") {
            const payload = await cached(cacheKey, 30_000, () => buildWebGuildActivityAnalytics(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "members") {
            const payload = await cached(cacheKey, 30_000, () => buildWebGuildMemberAnalytics(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "channels") {
            const payload = await cached(cacheKey, 30_000, () => buildWebGuildChannelAnalytics(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "moderation") {
            const payload = await cached(cacheKey, 30_000, () => buildWebGuildModerationAnalytics(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "correlations") {
            const payload = await cached(cacheKey, 30_000, () => buildWebGuildCorrelations(guild, query));
            sendJson(res, 200, payload);
            return;
          }
          if (section === "timeline") {
            const { getWebLogStats, listWebLogs, parseWebLogsQuery } = await import("./webLogs.js");
            const logsQuery = parseWebLogsQuery(url);
            const days = "days" in query ? (query.days === 0 ? 90 : Math.min(query.days, 90)) : 90;
            const payload = await cached(cacheKey, 20_000, async () => {
              const [stats, logs] = await Promise.all([getWebLogStats(guild, days), listWebLogs(guild, logsQuery)]);
              return { ...stats, logs: logs.logs, logsTotal: logs.total };
            });
            sendJson(res, 200, payload);
            return;
          }

          sendJson(res, 404, { error: "Not found" });
          return;
        }

        const action = guildMatch![2]!;

        if (action === "stats" && req.method === "GET") {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const { parseWebStatsQuery, buildWebServerStats } = await import("./webStats.js");
          const { cached } = await import("./responseCache.js");
          const query = parseWebStatsQuery(url);
          const payload = await cached(
            `stats:guild:${guild.id}:${JSON.stringify(query)}`,
            90_000,
            () => buildWebServerStats(guild, query),
          );
          sendJson(res, 200, payload);
          return;
        }

        if (action === "entities" && req.method === "GET") {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const entities = await buildEntities(guild, url.searchParams.get("fresh") === "1");
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            ...entities,
          });
          return;
        }

        if (action === "config" && req.method === "GET") {
          const userId = url.searchParams.get("userId")?.trim();
          if (!userId) {
            sendJson(res, 400, { error: "userId is required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const yaml = await configManager.getDownloadYaml(guildId);
          const config = (await configManager.getEffectiveConfig(guildId)) as unknown as Record<
            string,
            unknown
          >;
          sendJson(res, 200, {
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            yaml,
            config,
          });
          return;
        }

        if (action === "config" && req.method === "PUT") {
          let body: { yaml?: string; userId?: string };
          try {
            body = JSON.parse(await readBody(req)) as { yaml?: string; userId?: string };
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
          const userId = body.userId?.trim();
          const yaml = body.yaml;
          if (!userId || typeof yaml !== "string") {
            sendJson(res, 400, { error: "yaml and userId are required" });
            return;
          }
          if (!(await memberCanManage(guild, userId))) {
            sendJson(res, 403, { error: "Missing Manage Server permission." });
            return;
          }
          const beforeConfig = await configManager.getEffectiveConfig(guildId);
          // Turning Scam Protect on makes the bot create its honeypot channel: Manage Channels.
          if (beforeConfig.plugins.scam_protect?.enabled !== true) {
            let turnsOn = false;
            try {
              turnsOn = configManager.mergePreview(yaml).plugins.scam_protect?.enabled === true;
            } catch {
              turnsOn = false; // invalid YAML: saveGuildConfig below reports it
            }
            if (turnsOn && !(await actorAllowed(res, guild, userId, ["ManageChannels"], "turn on Scam Protect (it creates a channel)"))) return;
          }
          // Ticket thread channels newly picked on the dashboard: in this server, a text channel,
          // and Dreamliner can create and manage private threads there.
          {
            let nextTickets: TicketsConfig | null = null;
            try {
              nextTickets = (configManager.mergePreview(yaml).plugins.tickets?.config as TicketsConfig | undefined) ?? null;
            } catch {
              nextTickets = null; // invalid YAML: saveGuildConfig below reports it
            }
            if (nextTickets) {
              const { newThreadChannelProblems } = await import("../plugins/tickets/functions/channels.js");
              const previousTickets = (beforeConfig.plugins.tickets?.config as TicketsConfig | undefined) ?? null;
              const problems = await newThreadChannelProblems(guild, nextTickets, previousTickets);
              if (problems.length) {
                sendJson(res, 400, { error: problems[0], errors: problems });
                return;
              }
            }
          }
          const result = await configManager.saveGuildConfig(guildId, yaml, userId);
          if (!result.success) {
            if (result.code === ROLE_GRANT_REFUSED) {
              // Refused by the role-grant check (grantableRoleFields.ts): the saver can't give that role.
              sendJson(res, 403, { error: result.errors[0], code: result.code, errors: result.errors });
              return;
            }
            sendJson(res, 400, { error: "Validation failed", errors: result.errors });
            return;
          }
          if (result.data.plugins.scam_protect?.enabled === true) {
            const { ensureScamProtectChannel, getScamProtectConfig } = await import("../plugins/scam_protect/functions/ensure.js");
            // The honeypot's channel/message ids are written by the bot after it creates the
            // channel, so a dashboard that loaded its copy earlier saves them back as empty. Without
            // this, ensureScamProtectChannel would see no channel and create a brand-new one on
            // every settings save. Keep the ids the bot already had.
            const before = getScamProtectConfig(beforeConfig);
            const after = getScamProtectConfig(result.data);
            const keep: Record<string, string> = {};
            if (before.channel_id && !after.channel_id) keep.channel_id = before.channel_id;
            if (before.warning_message_id && !after.warning_message_id) keep.warning_message_id = before.warning_message_id;
            const restore = Object.keys(keep).length
              ? configManager.patchPluginConfig(guildId, "scam_protect", keep, "system:scam_protect")
              : Promise.resolve(null);
            void restore.then(() => ensureScamProtectChannel(guild)).catch(() => null);
          }
          const { diffConfigValues, formatConfigChangeLines } = await import("../config/diff.js");
          const changes = diffConfigValues(beforeConfig, result.data);
          const changeLines = formatConfigChangeLines(changes);
          trackDashboardAction(client, guildId, userId, {
            eventType: "dashboard_config",
            title: "Config updated",
            summary:
              changes.length > 0
                ? `Updated ${changes.length} setting${changes.length === 1 ? "" : "s"} from the dashboard.`
                : "Server configuration was saved from the dashboard (no field changes detected).",
            changes: changeLines,
          });
          sendJson(res, 200, {
            ok: true,
            guild: { id: guild.id, name: guild.name, icon: guild.icon },
            config: result.data,
          });
          return;
        }

        sendJson(res, 405, { error: "Method not allowed" });
      } catch (error) {
        log.error(`Request error (${method} ${requestPath}):`, error);
        const status = error instanceof PayloadTooLargeError ? error.status : 500;
        sendJson(res, status, {
          error: error instanceof Error ? error.message : "Internal bridge error",
        });
      }
    })();
  };

  server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handleRequest) : http.createServer(handleRequest);

  server.on("error", (error) => {
    log.error(`HTTP server error on port ${port}:`, error);
  });

  // Bound how long a connection can sit idle/slow so a stalled or malicious client can't hold
  // one open indefinitely. Generous relative to any real dashboard request.
  server.headersTimeout = 60_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  // Public leaderboards: load the stored copies (a restart serves them at once), then keep the
  // global boards and recently visited servers' boards fresh in the background.
  startLeaderboardWarmer(client);

  // Store art no product uses any more (the retired cosmetics' frames, icons and backgrounds).
  void Promise.all([import("../core/pageAssets.js"), import("../core/store/products.js")])
    .then(([assets, products]) => {
      const removed = assets.pruneUnreferencedPageAssets(assets.GLOBAL_ASSET_KEY, "store", products.referencedStoreAssetIds());
      if (removed > 0) log.info(`[store] Removed ${removed} unused store image(s).`);
    })
    .catch((error: unknown) => log.warn("[store] Unused store image cleanup failed.", error));

  server.listen(port, "0.0.0.0", () => {
    log.success(
      `Dashboard bridge listening on ${tls ? "https" : "http"}://0.0.0.0:${port} (${getDreamlinerEnv()})`,
    );
    if (tls) {
      log.info(
        `Bridge TLS certificate (${tls.source}, valid to ${tls.validTo}) SHA-256 ${tls.fingerprint256}. ` +
          `Set the website's BOT_BRIDGE_TLS_CERT to: ${tls.pin}`,
      );
    } else if (getDreamlinerEnv() === "prod") {
      log.warn("Dashboard bridge is serving plain HTTP. Set DASHBOARD_BRIDGE_TLS=on so the secret and data are encrypted.");
    }
  });
}

export function stopDashboardBridge(): void {
  if (!server) return;
  server.close();
  server = null;
}
