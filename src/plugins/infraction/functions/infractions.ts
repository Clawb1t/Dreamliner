import { and, desc, eq, gte, isNotNull, like, lte, or, sql } from "drizzle-orm";
import type { ActionRowBuilder, Client, Guild, GuildMember, MessageActionRowComponentBuilder, User } from "discord.js";
import { getDb } from "../../../db/client.js";
import { appeals, consistencyReviews, modCases } from "../../../db/schema.js";
import type { InfractionConfig } from "../../../config/schemas/infraction.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { InfractionType } from "../../../config/schemas/infraction.js";
import type { InfractionRecord } from "./embeds.js";
import { expiryFromDuration } from "./duration.js";
import { getLogger } from "../../../core/logger.js";
import type { Translator } from "../../../i18n/index.js";
const log = getLogger("infraction");

export function rowToRecord(row: typeof modCases.$inferSelect): InfractionRecord {
  return {
    id: row.id,
    guildId: row.guildId,
    userId: row.userId,
    modId: row.modId,
    type: row.type,
    reason: row.reason,
    active: row.active,
    expiresAt: row.expiresAt ?? null,
    createdAt: row.createdAt,
    batchId: row.batchId ?? null,
  };
}

const EXCLUDED_INFRACTION_COUNT_TYPES = ["note", "unmute", "unban"];

/** SQL condition: the mod case was NOT overturned by an approved appeal (`appeals.reversed = 1`).
 * Filters on the appeal rather than `mod_cases.active`, because kicks/softbans are created inactive. */
export function notOverturnedOnAppeal() {
  return sql`NOT EXISTS (SELECT 1 FROM ${appeals} WHERE ${appeals.caseId} = ${modCases.id} AND ${appeals.guildId} = ${modCases.guildId} AND ${appeals.reversed} = 1)`;
}

export async function countUserInfractions(
  guildId: string,
  userId: string,
  options: { excludeOverturned?: boolean; excludeCaseId?: number | null } = {},
): Promise<number> {
  const db = getDb();
  const rows = await db
    .select()
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.userId, userId),
        options.excludeOverturned ? notOverturnedOnAppeal() : undefined,
      ),
    );
  return rows.filter(
    (r) => !EXCLUDED_INFRACTION_COUNT_TYPES.includes(r.type) && (options.excludeCaseId == null || r.id !== options.excludeCaseId),
  ).length;
}

export async function countUserInfractionsGlobal(userId: string): Promise<number> {
  const db = getDb();
  const rows = await db.select().from(modCases).where(eq(modCases.userId, userId));
  return rows.filter((r) => !EXCLUDED_INFRACTION_COUNT_TYPES.includes(r.type)).length;
}

export async function createInfraction(input: {
  guildId: string;
  userId: string;
  modId: string;
  type: InfractionType | string;
  reason?: string | null;
  active?: boolean;
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  /** Groups the cases one /multi command makes. */
  batchId?: string | null;
}): Promise<InfractionRecord> {
  const db = getDb();
  const row = await db
    .insert(modCases)
    .values({
      guildId: input.guildId,
      userId: input.userId,
      modId: input.modId,
      type: input.type,
      reason: input.reason ?? null,
      active: input.active ?? true,
      expiresAt: input.expiresAt ?? null,
      metadata: input.metadata ? JSON.stringify(input.metadata) : null,
      batchId: input.batchId ?? null,
      createdAt: new Date(),
    })
    .returning()
    .get();

  void captureEvidenceOnCase(input.guildId, input.userId, row.id, input.modId).catch((err) =>
    log.error("Evidence capture error:", err),
  );
  void import("../../consistency/functions/live.js").then(({ onCaseCreated }) => onCaseCreated(row.guildId, row.id)).catch((err) => log.error("Consistency check error:", err));

  return rowToRecord(row);
}

/** Snapshots the target's 20 most recent messages whenever a moderation case is created
 * against them (warn, mute, kick, ban, etc.). Every case-creating command goes through
 * `createInfraction`, so this is the one place that needs to know about it. Gated by the
 * server's `evidence_capture_enabled` setting; never breaks the calling command on failure. */
async function captureEvidenceOnCase(
  guildId: string,
  userId: string,
  caseId: number,
  modId: string,
): Promise<void> {
  if (!userId || userId === "0") return;

  const { configManager } = await import("../../../config/manager.js");
  const { getPluginSettings } = await import("../../../core/permissionRoles.js");
  const guildConfig = await configManager.getEffectiveConfig(guildId);
  const settings = getPluginSettings(guildConfig, "infractions") as InfractionConfig;
  if (settings.evidence_capture_enabled === false) return;

  const { captureEvidence } = await import("../../../core/evidence.js");
  await captureEvidence({
    guildId,
    userId,
    limit: 20,
    capturedBy: modId,
    source: "case",
    caseId,
  });
}

/** The ban case made in the last few minutes for this member, if there is one (to link a ban's evidence to). */
export async function findRecentBanCase(guildId: string, userId: string): Promise<InfractionRecord | null> {
  const since = new Date(Date.now() - 5 * 60_000);
  const row = getDb()
    .select()
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.userId, userId),
        or(eq(modCases.type, "ban"), eq(modCases.type, "tempban"), eq(modCases.type, "softban")),
        gte(modCases.createdAt, since),
      ),
    )
    .orderBy(desc(modCases.id))
    .limit(1)
    .get();
  return row ? rowToRecord(row) : null;
}

export async function getInfraction(guildId: string, id: number): Promise<InfractionRecord | null> {
  const db = getDb();
  const row = await db
    .select()
    .from(modCases)
    .where(and(eq(modCases.guildId, guildId), eq(modCases.id, id)))
    .get();
  return row ? rowToRecord(row) : null;
}

export async function searchInfractions(
  guildId: string,
  query: string,
  limit = 15,
  type?: string,
): Promise<InfractionRecord[]> {
  const db = getDb();
  const trimmed = query.trim();
  const idNum = Number(trimmed.replace(/^#/, ""));
  const typeFilter = type ? eq(modCases.type, type) : undefined;
  let rows;

  if (!Number.isNaN(idNum) && idNum > 0) {
    rows = await db
      .select()
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), eq(modCases.id, idNum), ...(typeFilter ? [typeFilter] : [])))
      .limit(limit);
  } else if (/^\d{17,20}$/.test(trimmed)) {
    rows = await db
      .select()
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), or(eq(modCases.userId, trimmed), eq(modCases.modId, trimmed)), ...(typeFilter ? [typeFilter] : [])))
      .orderBy(desc(modCases.id))
      .limit(limit);
  } else if (trimmed) {
    rows = await db
      .select()
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), like(modCases.reason, `%${trimmed}%`), ...(typeFilter ? [typeFilter] : [])))
      .orderBy(desc(modCases.id))
      .limit(limit);
  } else {
    rows = await db
      .select()
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), ...(typeFilter ? [typeFilter] : [])))
      .orderBy(desc(modCases.id))
      .limit(limit);
  }

  return rows.map(rowToRecord);
}

export async function getActiveInfractions(
  guildId: string,
  userId: string,
  types: string[],
): Promise<InfractionRecord[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.userId, userId),
        eq(modCases.active, true),
        or(...types.map((t) => eq(modCases.type, t))),
      ),
    )
    .orderBy(desc(modCases.id));
  return rows.map(rowToRecord);
}

export async function deactivateInfractions(guildId: string, userId: string, types: string[]) {
  const db = getDb();
  await db
    .update(modCases)
    .set({ active: false })
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.userId, userId),
        eq(modCases.active, true),
        or(...types.map((t) => eq(modCases.type, t))),
      ),
    );
}

/** Marks one case lifted (active = false), e.g. a warning revoked by an approved appeal. */
export async function setInfractionActive(guildId: string, id: number, active: boolean) {
  await getDb()
    .update(modCases)
    .set({ active })
    .where(and(eq(modCases.guildId, guildId), eq(modCases.id, id)));
}

/**
 * Unbans a user and records it: lifts their ban cases and adds an unban case. Throws when Discord
 * refuses (not banned, missing Ban Members). Shared by /unban and approved appeals.
 */
export async function unbanUser(guild: Guild, userId: string, modId: string, reason: string | null, batchId: string | null = null): Promise<InfractionRecord> {
  await guild.members.unban(userId, reason ?? undefined);
  await deactivateInfractions(guild.id, userId, ["ban", "tempban"]);
  return createInfraction({ guildId: guild.id, userId, modId, type: "unban", reason, active: false, batchId });
}

/**
 * Removes a member's timeout (if they're still in the server and timed out) and records it: lifts
 * their mute cases and adds an unmute case. Throws when Discord refuses (missing Moderate Members).
 */
export async function unmuteUser(guild: Guild, userId: string, modId: string, reason: string | null, batchId: string | null = null): Promise<InfractionRecord> {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member && isTimedOut(member)) await clearTimeout(member, reason ?? "Dreamliner unmute");
  await deactivateInfractions(guild.id, userId, ["mute", "tempmute"]);
  return createInfraction({ guildId: guild.id, userId, modId, type: "unmute", reason, active: false, batchId });
}

export async function updateInfractionReason(guildId: string, id: number, reason: string) {
  const db = getDb();
  await db
    .update(modCases)
    .set({ reason })
    .where(and(eq(modCases.guildId, guildId), eq(modCases.id, id)));
}

export async function updateInfractionDuration(
  guildId: string,
  id: number,
  durationMs: number,
  type?: InfractionType,
): Promise<Date> {
  const record = await getInfraction(guildId, id);
  if (!record) throw new Error("Infraction not found");
  const expiresAt = expiryFromDuration(durationMs, record.createdAt);
  const db = getDb();
  await db
    .update(modCases)
    .set({
      expiresAt,
      active: true,
      ...(type ? { type } : {}),
    })
    .where(and(eq(modCases.guildId, guildId), eq(modCases.id, id)));
  return expiresAt;
}

export async function deleteInfraction(guildId: string, id: number) {
  const db = getDb();
  await db.delete(modCases).where(and(eq(modCases.guildId, guildId), eq(modCases.id, id)));
  await db.delete(consistencyReviews).where(and(eq(consistencyReviews.guildId, guildId), eq(consistencyReviews.caseId, id)));
}

export async function getExpiredActiveInfractions(): Promise<InfractionRecord[]> {
  const db = getDb();
  const now = new Date();
  const rows = await db
    .select()
    .from(modCases)
    .where(and(eq(modCases.active, true), isNotNull(modCases.expiresAt), lte(modCases.expiresAt, now)))
    .limit(50);
  return rows.map(rowToRecord);
}

export async function postCaseLog(
  client: Client,
  guildConfig: GuildConfig,
  // Unused now that case logs always go to moderation_log_channel_id. Kept for signature
  // stability across escalation.ts's several call sites.
  _pluginConfig: InfractionConfig,
  record: InfractionRecord,
  user?: User | null,
  mod?: User | null,
  options?: { durationLabel?: string | null },
) {
  const { buildCaseCreateLog } = await import("../../../core/logging/format.js");
  const { sendModerationLog } = await import("../../../core/logging/send.js");
  const { isLogEventType } = await import("../../../core/logging/events.js");
  const content = buildCaseCreateLog(record, {
    durationLabel: options?.durationLabel,
    user: user ? { id: user.id, name: user.username, avatarUrl: user.displayAvatarURL({ size: 128 }) } : { id: record.userId },
    mod: mod ? { id: mod.id, name: mod.username, avatarUrl: mod.displayAvatarURL({ size: 128 }) } : { id: record.modId },
  });
  // A specific "case_<type>" event (case_mute, case_ban, ...) when one exists, so each
  // infraction type can be toggled/routed on its own. Falls back to the original generic
  // "case_create" for any type that doesn't have its own key (isLogEventEnabled also falls
  // back to case_create's own setting for these when the specific key was never touched, so
  // existing configs that disabled case_create keep silencing every type exactly as before).
  const perTypeEventType = `case_${record.type}`;
  const eventType = isLogEventType(perTypeEventType) ? perTypeEventType : "case_create";
  await sendModerationLog(client, guildConfig, content, {
    guildId: record.guildId,
    eventType,
    caseId: record.id,
    actorId: record.modId,
    targetId: record.userId,
  });
}

export async function dmUser(
  user: User,
  pluginConfig: InfractionConfig,
  action: keyof InfractionConfig["notify"],
  message: string,
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [],
): Promise<boolean> {
  const settings = pluginConfig.notify[action];
  if (!settings?.dm) return false;
  try {
    await user.send(components.length > 0 ? { content: message, components } : message);
    return true;
  } catch {
    return false;
  }
}

export function buildNotifyMessage(
  pluginConfig: InfractionConfig,
  action: keyof InfractionConfig["notify"],
  vars: Record<string, string>,
  t?: Translator,
): string | null {
  const settings = pluginConfig.notify[action];
  if (!settings?.dm) return null;
  if (!settings.format) {
    return t
      ? t("infraction.defaultNotifyMessage", "You have been **{action}** in **{guild}**. Reason: {reason}", {
          action: vars.action ?? action,
          guild: vars.guild ?? "",
          reason: vars.reason ?? "",
        })
      : `You have been **${vars.action ?? action}** in **${vars.guild}**. Reason: ${vars.reason}`;
  }
  return settings.format
    .replace(/\{action\}/g, vars.action ?? action)
    .replace(/\{guild\}/g, vars.guild ?? "")
    .replace(/\{reason\}/g, vars.reason || (t ? t("infraction.noReasonProvidedShort", "No reason provided") : "No reason provided"))
    .replace(/\{mod\}/g, vars.mod || (t ? t("infraction.staff", "Staff") : "Staff"))
    .replace(/\{expires\}/g, vars.expires ?? "");
}

/** Discord timeouts cannot exceed 28 days. */
export const DISCORD_TIMEOUT_MAX_MS = 28 * 24 * 60 * 60 * 1000;

export function clampTimeoutMs(durationMs: number): number {
  return Math.min(Math.max(Math.floor(durationMs), 1_000), DISCORD_TIMEOUT_MAX_MS);
}

export async function applyTimeout(member: GuildMember, durationMs: number, reason = "Dreamliner mute") {
  await member.timeout(clampTimeoutMs(durationMs), reason);
}

export async function clearTimeout(member: GuildMember, reason = "Dreamliner unmute") {
  await member.timeout(null, reason);
}

export function isTimedOut(member: GuildMember): boolean {
  return member.isCommunicationDisabled();
}

export async function expireInfraction(client: Client, record: InfractionRecord) {
  const guild = await client.guilds.fetch(record.guildId).catch(() => null);
  if (!guild) return;

  const db = getDb();
  await db
    .update(modCases)
    .set({ active: false })
    .where(and(eq(modCases.guildId, record.guildId), eq(modCases.id, record.id)));

  const { configManager } = await import("../../../config/manager.js");
  const guildConfig = await configManager.getEffectiveConfig(record.guildId);
  const { buildMuteExpiredLog, buildTempbanExpiredLog } = await import("../../../core/logging/format.js");
  const { sendModerationLog } = await import("../../../core/logging/send.js");

  if (record.type === "tempmute" || record.type === "mute") {
    const member = await guild.members.fetch(record.userId).catch(() => null);
    if (member && isTimedOut(member)) {
      await clearTimeout(member, "Dreamliner mute expired").catch(() => null);
    }
    const user = await client.users.fetch(record.userId).catch(() => null);
    const userRef = user
      ? { id: user.id, name: user.username, avatarUrl: user.displayAvatarURL({ size: 128 }) }
      : { id: record.userId };
    await sendModerationLog(client, guildConfig, buildMuteExpiredLog(userRef), {
      guildId: record.guildId,
      eventType: "case_expire",
      caseId: record.id,
      targetId: record.userId,
    });
  }

  if (record.type === "tempban") {
    await guild.members.unban(record.userId, "Dreamliner tempban expired").catch(() => null);
    const user = await client.users.fetch(record.userId).catch(() => null);
    const userRef = user
      ? { id: user.id, name: user.username, avatarUrl: user.displayAvatarURL({ size: 128 }) }
      : { id: record.userId };
    await sendModerationLog(client, guildConfig, buildTempbanExpiredLog(userRef), {
      guildId: record.guildId,
      eventType: "case_expire",
      caseId: record.id,
      targetId: record.userId,
    });
  }
}

export async function processExpiredInfractions(client: Client) {
  const expired = await getExpiredActiveInfractions();
  for (const record of expired) {
    await expireInfraction(client, record).catch((err) => {
      log.error(`Failed to expire infraction #${record.id}:`, err);
    });
  }
}

export async function isUserMuted(guild: Guild, userId: string): Promise<boolean> {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  return isTimedOut(member);
}
