/**
 * Dreamliner One gift links (contract: docs/one-gifts.md). Platform superusers create a link; the
 * person who opens it picks a server they manage, and that server gets One for the gift's length
 * through the grant row (note "Gift", so every One check, badge and the admin list see it).
 *
 * The code is only returned once, at creation; only its SHA-256 hash is stored. Redeeming is one
 * SQLite transaction: re-check the link, take a use with a guarded UPDATE (uses < max_uses), record
 * the redemption (unique per link and user) and extend the grant. better-sqlite3 transactions are
 * synchronous and serialised, so two people racing for the last use can't both get it.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Client } from "discord.js";
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { oneGiftLinks, oneGiftRedemptions } from "../db/schema.js";
import { extendOneGrant } from "../core/store/oneGrant.js";
import { GIFT_NOTE } from "./dreamlinerOne.js";

export const GIFT_LIMITS = { minDays: 1, maxDays: 3650, minUses: 1, maxUses: 1000, noteMax: 500 } as const;

/** 18 random bytes = 24 URL-safe characters (144 bits). */
const CODE_BYTES = 18;
const CODE_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

export type GiftAdmin = {
  id: string;
  days: number | null;
  maxUses: number;
  uses: number;
  expiresAt: string | null;
  revokedAt: string | null;
  note: string | null;
  createdAt: string;
  createdBy: string;
  /** userId is null once the redeemer erased their data. */
  redemptions: Array<{ userId: string | null; guildId: string; redeemedAt: string }>;
};

export type GiftState = "ok" | "used_up" | "expired" | "revoked" | "not_found" | "already_redeemed";

export type GiftLookup = { state: GiftState; days: number | null; expiresAt: string | null };

export type GiftFailCode =
  | "invalid_input"
  | "not_found"
  | "revoked"
  | "expired"
  | "used_up"
  | "already_redeemed"
  | "forever"
  | "not_manager"
  | "not_in_server";

export type GiftFail = { ok: false; status: number; code: GiftFailCode; error: string };

type LinkRow = typeof oneGiftLinks.$inferSelect;

export function generateGiftCode(): string {
  return randomBytes(CODE_BYTES).toString("base64url");
}

export function hashGiftCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/** A well-formed code, trimmed, or null. */
export function normaliseGiftCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim();
  return CODE_PATTERN.test(code) ? code : null;
}

function fail(status: number, code: GiftFailCode, error: string): GiftFail {
  return { ok: false, status, code, error };
}

const FAILS: Record<Exclude<GiftState, "ok">, GiftFail> = {
  not_found: fail(404, "not_found", "That gift link doesn't exist."),
  revoked: fail(410, "revoked", "This gift link has been withdrawn."),
  expired: fail(410, "expired", "This gift link has expired."),
  used_up: fail(409, "used_up", "This gift link has been used up."),
  already_redeemed: fail(409, "already_redeemed", "You've already redeemed this gift link."),
};

/** The link's own state (not counting whether this user already used it). */
function linkState(row: LinkRow, now: Date): Exclude<GiftState, "already_redeemed" | "not_found"> {
  if (row.revokedAt) return "revoked";
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return "expired";
  if (row.uses >= row.maxUses) return "used_up";
  return "ok";
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function toAdmin(row: LinkRow, redemptions: Array<typeof oneGiftRedemptions.$inferSelect>): GiftAdmin {
  return {
    id: row.id,
    days: row.days,
    maxUses: row.maxUses,
    uses: row.uses,
    expiresAt: iso(row.expiresAt),
    revokedAt: iso(row.revokedAt),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    redemptions: redemptions
      .filter((r) => r.linkId === row.id)
      .sort((a, b) => b.redeemedAt.getTime() - a.redeemedAt.getTime())
      .map((r) => ({ userId: r.userId, guildId: r.guildId, redeemedAt: r.redeemedAt.toISOString() })),
  };
}

// --- Superuser -------------------------------------------------------------------------------

/** Validates and creates a gift link. The plain code is only ever returned here. */
export function createGiftLink(
  actorId: string,
  body: Record<string, unknown>,
  now = new Date(),
): { ok: true; gift: GiftAdmin; code: string } | { ok: false; status: 400; error: string } {
  const bad = (error: string) => ({ ok: false as const, status: 400 as const, error });

  let days: number | null;
  if (body.days === null) days = null;
  else if (
    typeof body.days === "number" &&
    Number.isInteger(body.days) &&
    body.days >= GIFT_LIMITS.minDays &&
    body.days <= GIFT_LIMITS.maxDays
  ) {
    days = body.days;
  } else return bad(`days must be ${GIFT_LIMITS.minDays} to ${GIFT_LIMITS.maxDays}, or null for forever.`);

  let maxUses = 1;
  if (body.maxUses !== undefined && body.maxUses !== null) {
    if (
      typeof body.maxUses !== "number" ||
      !Number.isInteger(body.maxUses) ||
      body.maxUses < GIFT_LIMITS.minUses ||
      body.maxUses > GIFT_LIMITS.maxUses
    ) {
      return bad(`maxUses must be ${GIFT_LIMITS.minUses} to ${GIFT_LIMITS.maxUses}.`);
    }
    maxUses = body.maxUses;
  }

  let expiresAt: Date | null = null;
  if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
    if (typeof body.expiresAt !== "string") return bad("expiresAt must be an ISO date.");
    const parsed = new Date(body.expiresAt);
    if (!Number.isFinite(parsed.getTime())) return bad("expiresAt must be an ISO date.");
    if (parsed.getTime() <= now.getTime()) return bad("expiresAt must be in the future.");
    expiresAt = parsed;
  }

  let note: string | null = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") return bad("note must be text.");
    note = body.note.trim().slice(0, GIFT_LIMITS.noteMax) || null;
  }

  const code = generateGiftCode();
  const row: LinkRow = {
    id: randomUUID(),
    codeHash: hashGiftCode(code),
    createdBy: actorId,
    createdAt: now,
    days,
    maxUses,
    uses: 0,
    expiresAt,
    revokedAt: null,
    note,
  };
  getDb().insert(oneGiftLinks).values(row).run();
  return { ok: true, gift: toAdmin(row, []), code };
}

/** Every gift link, newest first, with its redemptions. */
export function listGiftLinks(): GiftAdmin[] {
  const db = getDb();
  const links = db.select().from(oneGiftLinks).orderBy(desc(oneGiftLinks.createdAt)).all();
  if (links.length === 0) return [];
  const redemptions = db
    .select()
    .from(oneGiftRedemptions)
    .where(inArray(oneGiftRedemptions.linkId, links.map((link) => link.id)))
    .all();
  return links.map((link) => toAdmin(link, redemptions));
}

/** Withdraws a link (idempotent: the first revoke time is kept). Null if there's no such link. */
export function revokeGiftLink(id: string, now = new Date()): GiftAdmin | null {
  const db = getDb();
  const row = db.select().from(oneGiftLinks).where(eq(oneGiftLinks.id, id)).get();
  if (!row) return null;
  if (!row.revokedAt) {
    db.update(oneGiftLinks).set({ revokedAt: now }).where(eq(oneGiftLinks.id, id)).run();
    row.revokedAt = now;
  }
  const redemptions = db.select().from(oneGiftRedemptions).where(eq(oneGiftRedemptions.linkId, id)).all();
  return toAdmin(row, redemptions);
}

// --- Claim window ----------------------------------------------------------------------------

function findLink(code: string): LinkRow | undefined {
  return getDb().select().from(oneGiftLinks).where(eq(oneGiftLinks.codeHash, hashGiftCode(code))).get();
}

function hasRedeemed(linkId: string, userId: string): boolean {
  return Boolean(
    getDb()
      .select({ id: oneGiftRedemptions.id })
      .from(oneGiftRedemptions)
      .where(and(eq(oneGiftRedemptions.linkId, linkId), eq(oneGiftRedemptions.userId, userId)))
      .get(),
  );
}

/** Public state for the claim window. Never reveals the creator or the note. */
export function lookupGift(code: string | null, userId: string | null, now = new Date()): GiftLookup {
  const row = code ? findLink(code) : undefined;
  if (!row) return { state: "not_found", days: null, expiresAt: null };
  const base = { days: row.days, expiresAt: iso(row.expiresAt) };
  if (userId && hasRedeemed(row.id, userId)) return { state: "already_redeemed", ...base };
  return { state: linkState(row, now), ...base };
}

export type GiftRedeemOk = { ok: true; guildId: string; expiresAt: string | null };

/**
 * The redemption itself, in one transaction (no Discord checks: `redeemGift` does those first).
 * Every check is repeated inside the transaction, so a link revoked or used up while the
 * Manage Server check ran is still refused.
 */
export function redeemGiftInDb(input: { code: string; userId: string; guildId: string; now?: Date }): GiftRedeemOk | GiftFail {
  try {
    return runRedemption(input);
  } catch (error) {
    if (error instanceof GiftAbort) return error.result;
    throw error;
  }
}

function runRedemption(input: { code: string; userId: string; guildId: string; now?: Date }): GiftRedeemOk | GiftFail {
  const now = input.now ?? new Date();
  const codeHash = hashGiftCode(input.code);
  const db = getDb();
  return db.transaction((tx) => {
    const row = tx.select().from(oneGiftLinks).where(eq(oneGiftLinks.codeHash, codeHash)).get();
    if (!row) return FAILS.not_found;
    const already = tx
      .select({ id: oneGiftRedemptions.id })
      .from(oneGiftRedemptions)
      .where(and(eq(oneGiftRedemptions.linkId, row.id), eq(oneGiftRedemptions.userId, input.userId)))
      .get();
    if (already) return FAILS.already_redeemed;
    const state = linkState(row, now);
    if (state !== "ok") return FAILS[state];

    // Take a use only if one is still free and the link is still live.
    const taken = tx
      .update(oneGiftLinks)
      .set({ uses: sql`${oneGiftLinks.uses} + 1` })
      .where(
        and(
          eq(oneGiftLinks.id, row.id),
          lt(oneGiftLinks.uses, oneGiftLinks.maxUses),
          isNull(oneGiftLinks.revokedAt),
          or(isNull(oneGiftLinks.expiresAt), gt(oneGiftLinks.expiresAt, now)),
        ),
      )
      .run();
    if (taken.changes === 0) return FAILS.used_up;

    const inserted = tx
      .insert(oneGiftRedemptions)
      .values({ linkId: row.id, userId: input.userId, guildId: input.guildId, redeemedAt: now })
      .onConflictDoNothing()
      .run();
    if (inserted.changes === 0) {
      // Throwing rolls the use back too.
      throw new GiftAbort(FAILS.already_redeemed);
    }

    const grant = extendOneGrant(tx, {
      guildId: input.guildId,
      days: row.days,
      actorId: input.userId,
      note: GIFT_NOTE,
      now,
    });
    if (!grant.ok) {
      throw new GiftAbort(fail(409, "forever", "That server already has Dreamliner One for good, so the gift is still yours to use elsewhere."));
    }
    return { ok: true as const, guildId: input.guildId, expiresAt: iso(grant.expiresAt) };
  });
}

/** Rolls the redemption transaction back and returns `result` instead. */
class GiftAbort extends Error {
  constructor(readonly result: GiftFail) {
    super(result.code);
  }
}

/**
 * Full redemption for the bridge: quick state check, then Dreamliner in the server and the user
 * holding Manage Server (or Administrator) there right now, then the transaction.
 */
export async function redeemGift(
  client: Client,
  input: { code: string; userId: string; guildId: string },
): Promise<GiftRedeemOk | GiftFail> {
  const pre = lookupGift(input.code, input.userId);
  if (pre.state !== "ok") return FAILS[pre.state];

  const { liveCanManage } = await import("./webOneBilling.js");
  const access = await liveCanManage(client, input.guildId, input.userId);
  if (!access.ok) {
    return access.code === "bot_missing"
      ? fail(404, "not_in_server", "Dreamliner isn't in that server.")
      : fail(403, "not_manager", "You need Manage Server in that server.");
  }
  return redeemGiftInDb(input);
}

// --- User data -------------------------------------------------------------------------------

export function exportUserGiftRedemptions(userId: string) {
  return getDb().select().from(oneGiftRedemptions).where(eq(oneGiftRedemptions.userId, userId)).all();
}

export function countUserGiftRedemptions(userId: string): number {
  const row = getDb()
    .select({ total: sql<number>`count(*)` })
    .from(oneGiftRedemptions)
    .where(eq(oneGiftRedemptions.userId, userId))
    .get();
  return Number(row?.total ?? 0);
}

/** Erase: the server keeps its days and the link keeps its count; who redeemed is removed. */
export function anonymiseUserGiftRedemptions(userId: string): number {
  return getDb().update(oneGiftRedemptions).set({ userId: null }).where(eq(oneGiftRedemptions.userId, userId)).run().changes;
}
