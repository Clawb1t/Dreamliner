import { PermissionFlagsBits, type Client, type Guild } from "discord.js";
import { AI_ONE_REQUIRED, consumeAiGate } from "../core/ai/gate.js";
import { AI_FREE_USES_LIMIT, getAiGateStatus } from "../core/ai/usage.js";
import { getLogger } from "../core/logger.js";
import { actorHas, type ActorInfo } from "../core/actorPermissions.js";
import { parseAnswers } from "../core/serverAutopilot/answers.js";
import { freshSnapshot, initialSteps, isGuildBusy, runBuildJob } from "../core/serverAutopilot/build.js";
import { detectNaming } from "../core/serverAutopilot/detect.js";
import { runGeneration } from "../core/serverAutopilot/generate.js";
import { computePlan } from "../core/serverAutopilot/plan.js";
import { structureOf, type GuildSnapshot } from "../core/serverAutopilot/snapshot.js";
import {
  activeBuild,
  getBuild,
  getGeneration,
  insertBuild,
  insertGeneration,
  listBuilds,
  listGenerations,
  runningGeneration,
  updateBuild,
} from "../core/serverAutopilot/store.js";
import { normalizeTemplate, parseTemplateInput } from "../core/serverAutopilot/template.js";
import { SA_LIMITS, SA_MODES, type SAMode, type SATemplate } from "../core/serverAutopilot/types.js";
import { SABridgeError, actorFor, audit, buildLimiter, confirmMatches, generateLimiter, limited, ok, personOf, resolvePeople, safeJson, toBuild, type SABridgeResponse } from "./serverAutopilotShared.js";

// Response shapes are the bot ⇄ website contract for Server Autopilot (see the spec mirrored in
// the website's src/lib/serverAutopilot.ts). Every route answers fast: generations and builds are
// background jobs the site polls.

const log = getLogger("server_autopilot");

// ── Actor ───────────────────────────────────────────────────────────────────

/** What the scan page shows about the member's own permissions (the bot re-checks on build). */
function actorSummary(actor: ActorInfo) {
  return {
    owner: actor.owner,
    administrator: actor.administrator || actor.superuser,
    manageChannels: actorHas(actor, PermissionFlagsBits.ManageChannels),
    manageRoles: actorHas(actor, PermissionFlagsBits.ManageRoles),
    highestRolePosition: actor.owner || actor.superuser ? null : actor.highestPosition,
  };
}

function refuseMissing(plan: { blockers: string[]; missingPermissions?: string[]; permissions?: unknown }): void {
  if (!plan.missingPermissions?.length) return;
  throw new SABridgeError(plan.blockers[0]!, 403, { code: "missing_permissions", missing: plan.missingPermissions, permissions: plan.permissions, blockers: plan.blockers });
}

// ── Inputs ──────────────────────────────────────────────────────────────────

function parseMode(value: unknown): SAMode {
  if (typeof value === "string" && (SA_MODES as readonly string[]).includes(value)) return value as SAMode;
  throw new SABridgeError("mode must be add, merge or fresh.");
}

function parseKeep(value: unknown): { channelIds: string[]; roleIds: string[] } {
  const rec = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^\d{15,25}$/.test(x)))].slice(0, 500) : []);
  return { channelIds: ids(rec.channelIds), roleIds: ids(rec.roleIds) };
}

function parseTemplate(value: unknown): SATemplate {
  const parsed = parseTemplateInput(value);
  if (!parsed.ok) throw new SABridgeError("This template has problems to fix first.", 422, { issues: parsed.issues });
  return normalizeTemplate(parsed.template).template;
}

/** Keep-list ids must belong to this guild (cross-guild safety). */
function keepInGuild(snap: GuildSnapshot, keep: { channelIds: string[]; roleIds: string[] }) {
  const channels = new Set(snap.channels.map((c) => c.id));
  const roles = new Set(snap.roles.map((r) => r.id));
  return { channelIds: keep.channelIds.filter((id) => channels.has(id)), roleIds: keep.roleIds.filter((id) => roles.has(id)) };
}

// ── Routes ──────────────────────────────────────────────────────────────────

async function scanRoute(guild: Guild, userId: string): Promise<SABridgeResponse> {
  const actor = await actorFor(guild, userId);
  const snap = await freshSnapshot(guild);
  const detected = detectNaming({
    text: snap.channels.filter((c) => c.kind === "text" || c.kind === "announcement" || c.kind === "forum").map((c) => c.name),
    voice: snap.channels.filter((c) => c.kind === "voice" || c.kind === "stage").map((c) => c.name),
    categories: snap.channels.filter((c) => c.kind === "category").map((c) => c.name),
  });
  const ai = await getAiGateStatus(guild.id);
  const perms = BigInt(snap.bot.permissions);
  const has = (flag: bigint) => snap.bot.administrator || (perms & flag) !== 0n;
  const generation = runningGeneration(guild.id);
  const build = activeBuild(guild.id);
  return ok({
    guild: {
      id: guild.id,
      name: guild.name,
      iconUrl: guild.iconURL({ size: 128, extension: "png" }),
      memberCount: guild.memberCount,
      boostTier: guild.premiumTier,
      community: snap.community,
    },
    structure: structureOf(snap),
    detected,
    bot: {
      manageChannels: has(PermissionFlagsBits.ManageChannels),
      manageRoles: has(PermissionFlagsBits.ManageRoles),
      administrator: snap.bot.administrator,
      highestRolePosition: snap.bot.highestPosition,
    },
    actor: actorSummary(actor),
    ai: { oneActive: ai.oneActive, freeUsesRemaining: ai.freeUsesRemaining, freeUsesLimit: AI_FREE_USES_LIMIT },
    limits: SA_LIMITS,
    running: { generationId: generation?.id ?? null, buildId: build?.id ?? null },
  });
}

async function generateRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  if (runningGeneration(guild.id)) throw new SABridgeError("Autopilot is already generating templates for this server.", 409, { code: "busy" });
  const answers = parseAnswers(body.answers);
  // Peek first, so a guild with no uses left doesn't burn a rate-limit slot on a blocked request.
  const standing = await getAiGateStatus(guild.id);
  if (!standing.oneActive && standing.freeUsesRemaining <= 0) throw new SABridgeError(AI_ONE_REQUIRED, 403, { code: "one_required" });
  limited(generateLimiter, guild.id, "generations");
  const gate = await consumeAiGate(guild.id);
  if (!gate.ok) throw new SABridgeError(gate.error, 403, { code: "one_required" });
  const row = insertGeneration({ guildId: guild.id, answers: JSON.stringify(answers), charged: !gate.oneActive, createdBy: userId });
  runGeneration(guild, row.id, answers);
  audit(client, guild.id, userId, "Server Autopilot templates generated", "Autopilot started designing 3 server templates.", { generationId: row.id });
  return ok({ generationId: row.id }, 202);
}

async function generationRoute(guild: Guild, id: number): Promise<SABridgeResponse> {
  const row = getGeneration(guild.id, id);
  if (!row) throw new SABridgeError("That generation doesn't exist.", 404);
  const people = await resolvePeople(guild, [row.createdBy]);
  return ok({
    generation: {
      id: row.id,
      status: row.status,
      progress: { done: Math.min(SA_LIMITS.generateTemplates, row.progress), total: SA_LIMITS.generateTemplates },
      answers: safeJson(row.answers, {}),
      templates: safeJson(row.templates, []),
      error: row.error,
      createdAt: row.createdAt.toISOString(),
      createdBy: personOf(people, row.createdBy),
    },
  });
}

async function generationsRoute(guild: Guild): Promise<SABridgeResponse> {
  const rows = listGenerations(guild.id);
  const people = await resolvePeople(guild, rows.map((r) => r.createdBy));
  return ok({
    generations: rows.map((row) => ({
      id: row.id,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      createdBy: personOf(people, row.createdBy),
      templateNames: safeJson<Array<{ name?: string }>>(row.templates, []).map((t) => t.name ?? "").filter(Boolean),
    })),
  });
}

async function planRoute(guild: Guild, body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  const template = parseTemplate(body.template);
  const mode = parseMode(body.mode);
  const actor = await actorFor(guild, userId);
  const snap = await freshSnapshot(guild);
  // Planned for this member: what they can't do is trimmed or listed in plan.permissions/blockers.
  const { plan } = computePlan({ template, mode, keep: keepInGuild(snap, parseKeep(body.keep)), snap, actor });
  return ok({ plan, template });
}

async function buildRoute(client: Client, guild: Guild, body: Record<string, unknown>, userId: string): Promise<SABridgeResponse> {
  if (activeBuild(guild.id) || isGuildBusy(guild.id)) throw new SABridgeError("A build is already running on this server.", 409, { code: "busy" });
  const template = parseTemplate(body.template);
  const mode = parseMode(body.mode);
  const actor = await actorFor(guild, userId);
  const snap = await freshSnapshot(guild);
  const keep = keepInGuild(snap, parseKeep(body.keep));
  const { plan } = computePlan({ template, mode, keep, snap, actor });
  refuseMissing(plan);
  if (plan.blockers.length) throw new SABridgeError(plan.blockers[0]!, 400, { code: "blocked", blockers: plan.blockers });
  if (plan.requiresConfirm && !confirmMatches(guild, body.confirmName)) {
    throw new SABridgeError("This build removes channels or roles. Type the server name to confirm.", 400, { code: "confirm_required" });
  }
  limited(buildLimiter, guild.id, "builds");
  const generationId = typeof body.generationId === "number" && Number.isInteger(body.generationId) && getGeneration(guild.id, body.generationId) ? body.generationId : null;
  const row = insertBuild({
    guildId: guild.id,
    kind: "build",
    status: "queued",
    mode,
    templateName: template.name,
    generationId,
    template: JSON.stringify(template),
    naming: JSON.stringify(template.naming),
    keep: JSON.stringify(keep),
    plan: JSON.stringify(plan),
    steps: JSON.stringify(initialSteps()),
    errors: "[]",
    idMap: "{}",
    createdBy: userId,
    createdAt: new Date(),
  });
  runBuildJob(client, guild, row.id);
  audit(client, guild.id, userId, "Server Autopilot build started", `Building "${template.name}" in ${mode} mode (${plan.counts.create} to create, ${plan.counts.update} to update, ${plan.counts.delete} to delete).`, {
    buildId: row.id,
    mode,
    counts: plan.counts,
  });
  return ok({ buildId: row.id }, 202);
}

async function buildsRoute(guild: Guild): Promise<SABridgeResponse> {
  const rows = listBuilds(guild.id, 20);
  const people = await resolvePeople(guild, rows.map((r) => r.createdBy));
  return ok({ builds: rows.map((row) => toBuild(row, people)) });
}

async function buildOneRoute(guild: Guild, id: number): Promise<SABridgeResponse> {
  const row = getBuild(guild.id, id);
  if (!row) throw new SABridgeError("That build doesn't exist.", 404);
  const people = await resolvePeople(guild, [row.createdBy]);
  return ok({ build: toBuild(row, people) });
}

function cancelRoute(guild: Guild, id: number): SABridgeResponse {
  const row = getBuild(guild.id, id);
  if (!row) throw new SABridgeError("That build doesn't exist.", 404);
  if (row.status === "queued" || row.status === "running") updateBuild(row.id, { cancelRequested: true });
  return ok();
}

/**
 * Routes under /bridge/guilds/:guildId/server-autopilot/. The bridge has already checked
 * Manage Server for `userId`; that only opens the page. Plans, builds and restores are limited to
 * the member's own Discord permissions (actorPermissions.ts), checked here and again at run time.
 */
export async function handleServerAutopilotBridge(
  client: Client,
  guild: Guild,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  userId: string,
): Promise<SABridgeResponse> {
  try {
    const [area, idPart, action] = segments;
    const id = idPart && /^\d{1,12}$/.test(idPart) ? Number(idPart) : null;
    if (idPart && id === null) throw new SABridgeError("Not found", 404);
    switch (area) {
      case "scan":
        if (method === "GET" && !idPart) return await scanRoute(guild, userId);
        break;
      case "generate":
        if (method === "POST" && !idPart) return await generateRoute(client, guild, body, userId);
        break;
      case "generations":
        if (method === "GET" && id === null) return await generationsRoute(guild);
        if (method === "GET" && id !== null && !action) return await generationRoute(guild, id);
        break;
      case "plan":
        if (method === "POST" && !idPart) return await planRoute(guild, body, userId);
        break;
      case "build":
        if (method === "POST" && !idPart) return await buildRoute(client, guild, body, userId);
        break;
      case "builds":
        if (method === "GET" && id === null) return await buildsRoute(guild);
        if (method === "GET" && id !== null && !action) return await buildOneRoute(guild, id);
        if (method === "POST" && id !== null && action === "cancel") return cancelRoute(guild, id);
        break;
      case "backups": {
        // Moved to /bridge/guilds/:guildId/backups (webBackups.ts); kept while older dashboards call it here.
        const { handleBackupsBridge } = await import("./webBackups.js");
        return await handleBackupsBridge(client, guild, method, segments.slice(1), body, userId);
      }
    }
    throw new SABridgeError("Not found", 404);
  } catch (error) {
    if (error instanceof SABridgeError) return { status: error.status, json: { error: error.message, ...error.extra } };
    log.error("[server_autopilot] Bridge request failed:", error);
    return { status: 500, json: { error: "Server Autopilot request failed" } };
  }
}
