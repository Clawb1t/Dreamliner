import type { Client } from "discord.js";
import { getLogger } from "../core/logger.js";
import { cancelAccountErasure, getPendingErasure, scheduleAccountErasure, ERASURE_GRACE_DAYS } from "../core/dataDeletion/accountErasure.js";
import { previewGuildData, purgeGuildData } from "../core/dataDeletion/guildPurge.js";
import {
  createGuildDeletionRequest,
  declineDeletionRequest,
  DeletionRequestError,
  listRequestsBy,
  listRequestsForReview,
  openRequestsForTarget,
  recordCompletedDeletion,
  withdrawDeletionRequest,
  type DeletionRequest,
} from "../core/dataDeletion/requests.js";
import { isDashboardSuperuser } from "./superuser.js";

const log = getLogger("data-deletion");

/**
 * Bridge routes for data deletion:
 * - /bridge/users/:userId/erasure[...]           the signed-in user's own erasure grace period
 * - /bridge/users/:userId/data-requests[...]     the request portal (server owners/managers)
 * - /bridge/platform/data-deletion[...]          superuser review and direct deletion
 * The site checks the session; superuser routes check the acting user again here.
 */

export type BridgeResult = { status: number; body: unknown };
type Json = Record<string, unknown>;

const ok = (body: Json): BridgeResult => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string): BridgeResult => ({ status, body: { error } });

function requestView(row: DeletionRequest) {
  return {
    id: row.id,
    kind: row.kind,
    targetId: row.targetId,
    targetName: row.targetName,
    requesterId: row.requesterId,
    requesterIsOwner: row.requesterIsOwner,
    requesterCanManage: row.requesterCanManage,
    reason: row.reason,
    status: row.status,
    createdAt: new Date(row.createdAt).toISOString(),
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt ? new Date(row.reviewedAt).toISOString() : null,
    reviewNote: row.reviewNote,
    deletedRows: row.deletedRows,
  };
}

async function userBrief(client: Client, userId: string) {
  const user = await client.users.fetch(userId).catch(() => null);
  if (!user) return { id: userId, username: null, displayName: null, avatarUrl: null };
  return { id: user.id, username: user.username, displayName: user.globalName ?? user.username, avatarUrl: user.displayAvatarURL({ size: 64, extension: "png" }) };
}

/** What we can tell about a server for cross-checking: its live owner if Dreamliner is still in it. */
async function guildBrief(client: Client, guildId: string) {
  const guild = client.guilds.cache.get(guildId) ?? null;
  if (!guild) return { id: guildId, inGuild: false, name: null, iconUrl: null, memberCount: null, owner: null };
  const owner = await userBrief(client, guild.ownerId);
  return {
    id: guild.id,
    inGuild: true,
    name: guild.name,
    iconUrl: guild.iconURL({ size: 64, extension: "png" }),
    memberCount: guild.memberCount,
    owner,
  };
}

function errorResult(error: unknown): BridgeResult {
  if (error instanceof DeletionRequestError) return fail(error.status, error.message);
  throw error;
}

export async function handleDataDeletionRoute(
  client: Client,
  method: string,
  pathname: string,
  query: URLSearchParams,
  readJson: () => Promise<Json>,
): Promise<BridgeResult | null> {
  // ── Own account: erasure grace period ─────────────────────────────────────
  const erasure = /^\/bridge\/users\/(\d{15,22})\/erasure(\/cancel)?$/.exec(pathname);
  if (erasure) {
    const userId = erasure[1]!;
    if (!erasure[2] && method === "GET") {
      const pending = getPendingErasure(userId);
      return ok({ pending: pending ? { requestedAt: new Date(pending.requestedAt).toISOString(), purgeAfter: new Date(pending.purgeAfter).toISOString() } : null, graceDays: ERASURE_GRACE_DAYS });
    }
    if (!erasure[2] && method === "POST") {
      const body = await readJson().catch(() => ({}) as Json);
      if (body.immediate === true) {
        const { deleteUserPersonalData } = await import("./userProfiles.js");
        return ok({ erased: true, result: await deleteUserPersonalData(userId) });
      }
      const pending = scheduleAccountErasure(userId);
      return ok({ erased: false, purgeAfter: new Date(pending.purgeAfter).toISOString(), graceDays: ERASURE_GRACE_DAYS });
    }
    if (erasure[2] && method === "POST") {
      const restored = cancelAccountErasure(userId);
      if (restored) log.info(`[erasure] ${userId} signed back in; erasure cancelled.`);
      return ok({ restored });
    }
    return fail(405, "Method not allowed.");
  }

  // ── Request portal ────────────────────────────────────────────────────────
  const portal = /^\/bridge\/users\/(\d{15,22})\/data-requests(?:\/(\d+)\/withdraw)?$/.exec(pathname);
  if (portal) {
    const userId = portal[1]!;
    try {
      if (!portal[2] && method === "GET") return ok({ requests: listRequestsBy(userId).map(requestView) });
      if (!portal[2] && method === "POST") {
        const body = await readJson();
        const guildId = typeof body.guildId === "string" ? body.guildId.trim() : "";
        const request = createGuildDeletionRequest({
          guildId,
          guildName: typeof body.guildName === "string" ? body.guildName : null,
          requesterId: userId,
          // Worked out by the website from the requester's own Discord server list.
          isOwner: body.isOwner === true,
          canManage: body.canManage === true,
          reason: typeof body.reason === "string" ? body.reason : null,
        });
        log.info(`[requests] ${userId} asked for server ${guildId} to be deleted (request ${request.id}).`);
        return ok({ request: requestView(request) });
      }
      if (portal[2] && method === "POST") return ok({ request: requestView(withdrawDeletionRequest(Number(portal[2]), userId)) });
    } catch (error) {
      return errorResult(error);
    }
    return fail(405, "Method not allowed.");
  }

  // ── Superuser ─────────────────────────────────────────────────────────────
  if (!pathname.startsWith("/bridge/platform/data-deletion")) return null;
  const body = method === "GET" ? ({} as Json) : await readJson().catch(() => ({}) as Json);
  const actorId = (method === "GET" ? query.get("userId") : typeof body.userId === "string" ? body.userId : null)?.trim() ?? "";
  if (!actorId || !isDashboardSuperuser(actorId)) return fail(403, "Platform access required.");
  const note = typeof body.note === "string" ? body.note : null;

  try {
    if (pathname === "/bridge/platform/data-deletion" && method === "GET") {
      const { open, history } = listRequestsForReview();
      const enriched = await Promise.all(
        open.map(async (row) => ({ ...requestView(row), requester: await userBrief(client, row.requesterId), guild: row.kind === "guild" ? await guildBrief(client, row.targetId) : null })),
      );
      return ok({ open: enriched, history: history.map(requestView) });
    }

    const decline = /^\/bridge\/platform\/data-deletion\/requests\/(\d+)\/decline$/.exec(pathname);
    if (decline && method === "POST") {
      const row = declineDeletionRequest(Number(decline[1]), actorId, note);
      log.info(`[requests] ${actorId} declined request ${row.id}.`);
      return ok({ request: requestView(row) });
    }

    const guildMatch = /^\/bridge\/platform\/data-deletion\/guild\/(\d{15,22})$/.exec(pathname);
    if (guildMatch) {
      const guildId = guildMatch[1]!;
      if (method === "GET") {
        const requests = await Promise.all(openRequestsForTarget("guild", guildId).map(async (row) => ({ ...requestView(row), requester: await userBrief(client, row.requesterId) })));
        return ok({ guild: await guildBrief(client, guildId), summary: previewGuildData(guildId), requests });
      }
      if (method === "POST") {
        // Typed back in full, so a pasted-wrong ID can't wipe the wrong server.
        if (body.confirmId !== guildId) return fail(400, "Type the server ID exactly to confirm.");
        const brief = await guildBrief(client, guildId);
        const name = brief.name ?? openRequestsForTarget("guild", guildId)[0]?.targetName ?? null;
        const summary = purgeGuildData(guildId);
        const { configManager } = await import("../config/manager.js");
        configManager.invalidateCache(guildId);
        let left = false;
        if (body.leave === true) {
          const guild = client.guilds.cache.get(guildId);
          if (guild) left = await guild.leave().then(() => true).catch(() => false);
        }
        const requests = recordCompletedDeletion({ kind: "guild", targetId: guildId, targetName: name, reviewerId: actorId, deletedRows: summary.totalRows, note });
        log.warn(`[delete] ${actorId} deleted server ${guildId} (${name ?? "unknown"}): ${summary.totalRows} rows, ${summary.files.files} files${left ? ", left the server" : ""}.`);
        return ok({ summary, left, requests: requests.map(requestView) });
      }
    }

    const userMatch = /^\/bridge\/platform\/data-deletion\/user\/(\d{15,22})$/.exec(pathname);
    if (userMatch) {
      const targetId = userMatch[1]!;
      const { previewUserPersonalData, deleteUserPersonalData } = await import("./userProfiles.js");
      if (method === "GET") {
        const pending = getPendingErasure(targetId);
        return ok({
          user: await userBrief(client, targetId),
          inventory: await previewUserPersonalData(targetId),
          pendingErasure: pending ? { purgeAfter: new Date(pending.purgeAfter).toISOString() } : null,
        });
      }
      if (method === "POST") {
        if (body.confirmId !== targetId) return fail(400, "Type the user ID exactly to confirm.");
        const user = await userBrief(client, targetId);
        const result = await deleteUserPersonalData(targetId);
        const total = Object.values(result.deleted).reduce((a, b) => a + (Number(b) || 0), 0);
        recordCompletedDeletion({ kind: "user", targetId, targetName: user.username, reviewerId: actorId, deletedRows: total, note });
        log.warn(`[delete] ${actorId} erased user ${targetId}: ${total} rows.`);
        return ok({ result });
      }
    }
  } catch (error) {
    return errorResult(error);
  }
  return fail(404, "Not found.");
}
