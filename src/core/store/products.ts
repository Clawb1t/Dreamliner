import { and, desc, eq, sql } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { storeCreditLedger, storeEntitlements, storeProducts, storeRetiredProducts } from "../../db/schema.js";
import { STORE_PRICING } from "./pricing.js";
import { extendOneGrant } from "./oneGrant.js";

/**
 * The Dreamliner Store catalog: days of Premium for a server, bought with credits earned by
 * voting. Products live in the store_products table (managed by platform superusers from the
 * dashboard). Buying is one SQLite transaction: the balance check, the Premium extension, the
 * ledger charge and the entitlement row all happen together or not at all.
 */

/** Same shape as pageAssets ids (kept here so the store core does not load the image stack). */
const ASSET_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export const DREAMLINER_ONE_PRODUCT_ID = "dreamliner-one";

/** The only product type: days of Premium for a server. */
export type ProductType = "one_days";

export type OneDaysConfig = { dayStep: number; maxDays: number };

/** Names of products that no longer exist (the retired cosmetics), read once: the list never changes. */
let retiredNames: Map<string, string> | null = null;

/** A product's display name, also for retired (deleted) products, so store history reads properly. */
export function productDisplayName(productId: string): string {
  const live = getProduct(productId)?.name;
  if (live) return live;
  retiredNames ??= new Map(getDb().select().from(storeRetiredProducts).all().map((row) => [row.id, row.name]));
  return retiredNames.get(productId) ?? productId;
}

export type StoreProduct = {
  id: string;
  type: ProductType;
  name: string;
  tagline: string;
  description: string;
  /** Credits per day. */
  priceCredits: number;
  imageAssetId: string | null;
  heroAssetId: string | null;
  accentColor: number | null;
  badge: string | null;
  section: string;
  featured: boolean;
  sortOrder: number;
  active: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  config: OneDaysConfig;
  createdAt: Date;
  updatedAt: Date;
  updatedBy: string | null;
};

export type StorePurchaseErrorCode =
  | "invalid_days"
  | "invalid_input"
  | "insufficient_credits"
  | "one_forever"
  | "not_available"
  | "unknown_product"
  | "duplicate_request";

export class StorePurchaseError extends Error {
  constructor(
    readonly code: StorePurchaseErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** HTTP status for a purchase error, for the bridge. */
export function purchaseErrorStatus(code: StorePurchaseErrorCode): number {
  if (code === "invalid_days" || code === "invalid_input") return 400;
  if (code === "unknown_product") return 404;
  return 409;
}

// --- Reading the catalog ---------------------------------------------------------------------

const DEFAULT_ONE_DAYS_CONFIG: OneDaysConfig = {
  dayStep: STORE_PRICING.dayStep,
  maxDays: STORE_PRICING.maxDaysPerPurchase,
};

function parseConfig(json: string): OneDaysConfig {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // Fall back to the defaults below.
  }
  const dayStep = isPositiveInt(raw.dayStep) ? raw.dayStep : DEFAULT_ONE_DAYS_CONFIG.dayStep;
  const maxDays = isPositiveInt(raw.maxDays) && raw.maxDays >= dayStep ? raw.maxDays : Math.max(dayStep, DEFAULT_ONE_DAYS_CONFIG.maxDays);
  return { dayStep, maxDays };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

type ProductRow = typeof storeProducts.$inferSelect;

function fromRow(row: ProductRow): StoreProduct | null {
  // A row of a type this build doesn't know is skipped, not crashed on.
  if (row.type !== "one_days") return null;
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    tagline: row.tagline,
    description: row.description,
    priceCredits: row.priceCredits,
    imageAssetId: row.imageAssetId,
    heroAssetId: row.heroAssetId,
    accentColor: row.accentColor,
    badge: row.badge,
    section: row.section,
    featured: row.featured,
    sortOrder: row.sortOrder,
    active: row.active,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    config: parseConfig(row.configJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
}

/** Every uploaded image the catalog still points at (card and hero art), archived products
 *  included. Pruning old uploads never deletes art a product still shows. */
export function referencedStoreAssetIds(): Set<string> {
  const ids = new Set<string>();
  const rows = getDb().select({ image: storeProducts.imageAssetId, hero: storeProducts.heroAssetId }).from(storeProducts).all();
  for (const row of rows) {
    if (row.image) ids.add(row.image);
    if (row.hero) ids.add(row.hero);
  }
  return ids;
}

const CACHE_MS = 30_000;
let cache: { at: number; products: StoreProduct[] } | null = null;

function compareProducts(a: StoreProduct, b: StoreProduct): number {
  if (a.featured !== b.featured) return a.featured ? -1 : 1;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  return a.name.localeCompare(b.name);
}

function allProducts(): StoreProduct[] {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.products;
  const products = getDb()
    .select()
    .from(storeProducts)
    .all()
    .map(fromRow)
    .filter((product): product is StoreProduct => product !== null)
    .sort(compareProducts);
  cache = { at: Date.now(), products };
  return products;
}

/** Products, featured first then by sort order and name. Inactive (archived) ones only on request. */
export function listProducts(options: { includeInactive?: boolean } = {}): StoreProduct[] {
  const products = allProducts();
  return options.includeInactive ? [...products] : products.filter((product) => product.active);
}

export function getProduct(id: string): StoreProduct | null {
  return allProducts().find((product) => product.id === id) ?? null;
}

/** Active and inside its availability window. */
export function isPurchasable(product: StoreProduct, now: Date = new Date()): boolean {
  if (!product.active) return false;
  if (product.startsAt && product.startsAt.getTime() > now.getTime()) return false;
  if (product.endsAt && product.endsAt.getTime() <= now.getTime()) return false;
  return true;
}

/** Shown in the public catalog: active, and not ended (upcoming ones show as not yet available). */
function isListed(product: StoreProduct, now: Date): boolean {
  return product.active && !(product.endsAt && product.endsAt.getTime() <= now.getTime());
}

// --- Buying ------------------------------------------------------------------------------------

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

type OneDaysInput = { guildId: string; days: number };

/** Checks and normalizes a purchase's { guildId, days } (throws StorePurchaseError). */
function validateInput(input: unknown, product: StoreProduct): OneDaysInput {
  const config = product.config;
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const days = record.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < config.dayStep || days > config.maxDays || days % config.dayStep !== 0) {
    throw new StorePurchaseError("invalid_days", `Pick ${config.dayStep} to ${config.maxDays} days, in steps of ${config.dayStep}.`);
  }
  const guildId = typeof record.guildId === "string" ? record.guildId.trim() : "";
  if (!guildId) throw new StorePurchaseError("invalid_input", "Pick a server to add Premium to.");
  return { guildId, days };
}

export type PurchaseReceipt = {
  ledgerId: number;
  product: { id: string; name: string };
  /** Credits charged. */
  cost: number;
  /** The credits balance right after this purchase. */
  balance: number;
  guildId: string | null;
  days: number | null;
  expiresAt: Date | null;
  /** True when this requestId was already bought, so this is the original receipt (no charge). */
  replayed: boolean;
};

export const MAX_REQUEST_ID_LENGTH = 64;

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REQUEST_ID_LENGTH && /^[\x21-\x7e]+$/.test(value);
}

/** A member's credits balance (optionally only up to a ledger row). */
function sumBalance(tx: Tx, userId: string, upToLedgerId?: number): number {
  const base = and(eq(storeCreditLedger.userId, userId), eq(storeCreditLedger.currency, "credits"));
  const where = upToLedgerId === undefined ? base : and(base, sql`${storeCreditLedger.id} <= ${upToLedgerId}`);
  const row = tx
    .select({ total: sql<number>`coalesce(sum(${storeCreditLedger.delta}), 0)` })
    .from(storeCreditLedger)
    .where(where)
    .get();
  return Number(row?.total ?? 0);
}

/** The original receipt of an earlier purchase with this requestId, or null. */
function findReceipt(tx: Tx, userId: string, requestId: string): PurchaseReceipt | null {
  const ledger = tx
    .select()
    .from(storeCreditLedger)
    .where(and(eq(storeCreditLedger.userId, userId), eq(storeCreditLedger.requestId, requestId)))
    .get();
  if (!ledger) return null;
  const productId = ledger.productId ?? DREAMLINER_ONE_PRODUCT_ID;
  const entitlement = tx.select().from(storeEntitlements).where(eq(storeEntitlements.ledgerId, ledger.id)).get();
  const name = tx.select({ name: storeProducts.name }).from(storeProducts).where(eq(storeProducts.id, productId)).get()?.name;
  return {
    ledgerId: ledger.id,
    product: { id: productId, name: name ?? productId },
    cost: -ledger.delta,
    balance: sumBalance(tx, userId, ledger.id),
    guildId: ledger.guildId,
    days: ledger.days,
    expiresAt: entitlement?.expiresAt ?? null,
    replayed: true,
  };
}

/** An earlier purchase by this member with this requestId, if there was one. */
export function findPurchaseByRequest(userId: string, requestId: string): PurchaseReceipt | null {
  if (!isRequestId(requestId)) return null;
  return getDb().transaction((tx) => findReceipt(tx, userId, requestId));
}

/**
 * Buys days of Premium for a server. With a requestId, a repeat of the same purchase (a double
 * click, a retried request) returns the original receipt instead of charging again; reusing a
 * requestId for a different product throws duplicate_request.
 */
export function purchaseProduct(params: {
  userId: string;
  productId: string;
  input: unknown;
  requestId?: string | null;
  now?: Date;
}): PurchaseReceipt {
  const now = params.now ?? new Date();
  const requestId = params.requestId ?? null;
  if (requestId !== null && !isRequestId(requestId)) {
    throw new StorePurchaseError("invalid_input", `requestId must be 1 to ${MAX_REQUEST_ID_LENGTH} characters.`);
  }

  return getDb().transaction((tx) => {
    if (requestId) {
      const previous = findReceipt(tx, params.userId, requestId);
      if (previous) {
        if (previous.product.id !== params.productId) {
          throw new StorePurchaseError("duplicate_request", "That purchase request was already used for something else.");
        }
        return previous;
      }
    }

    const row = tx.select().from(storeProducts).where(eq(storeProducts.id, params.productId)).get();
    const product = row ? fromRow(row) : null;
    if (!product) throw new StorePurchaseError("unknown_product", "That product isn't in the store.");
    if (!isPurchasable(product, now)) {
      throw new StorePurchaseError("not_available", `${product.name} isn't available right now.`);
    }

    const input = validateInput(params.input, product);
    const cost = input.days * product.priceCredits;
    const balance = sumBalance(tx, params.userId);
    if (balance < cost) {
      throw new StorePurchaseError("insufficient_credits", `You need ${cost} credits for ${input.days} days.`);
    }

    // Days stack on top of an active grant; an expired or revoked grant starts fresh from now.
    const grant = extendOneGrant(tx, { guildId: input.guildId, days: input.days, actorId: params.userId, note: "Store credits", now });
    if (!grant.ok) throw new StorePurchaseError("one_forever", "This server already has Premium for good.");
    const expiresAt = grant.expiresAt!;

    let ledgerId: number;
    try {
      ledgerId = Number(
        tx
          .insert(storeCreditLedger)
          .values({
            userId: params.userId,
            delta: -cost,
            kind: "purchase",
            guildId: input.guildId,
            days: input.days,
            productId: product.id,
            requestId,
            createdAt: now,
          })
          .run().lastInsertRowid,
      );
    } catch (error) {
      if (String((error as { code?: unknown })?.code ?? "").startsWith("SQLITE_CONSTRAINT")) {
        throw new StorePurchaseError("duplicate_request", "That purchase request was already used.");
      }
      throw error;
    }

    tx.insert(storeEntitlements)
      .values({
        userId: params.userId,
        productId: product.id,
        guildId: input.guildId,
        quantity: 1,
        days: input.days,
        expiresAt,
        ledgerId,
        createdAt: now,
      })
      .run();

    return {
      ledgerId,
      product: { id: product.id, name: product.name },
      cost,
      balance: balance - cost,
      guildId: input.guildId,
      days: input.days,
      expiresAt,
      replayed: false,
    } satisfies PurchaseReceipt;
  });
}

export type OwnedEntitlement = { productId: string; guildId: string | null; days: number | null; createdAt: Date };

/** What a member bought, newest first. */
export function listEntitlements(userId: string, limit = 200): OwnedEntitlement[] {
  return getDb()
    .select({
      productId: storeEntitlements.productId,
      guildId: storeEntitlements.guildId,
      days: storeEntitlements.days,
      createdAt: storeEntitlements.createdAt,
    })
    .from(storeEntitlements)
    .where(eq(storeEntitlements.userId, userId))
    .orderBy(desc(storeEntitlements.id))
    .limit(limit)
    .all();
}

// --- Purchase request bodies --------------------------------------------------------------------

export type ParsedPurchaseBody =
  | { ok: true; productId: string; input: Record<string, unknown>; requestId: string | null }
  | { ok: false; error: string };

/**
 * The website's purchase body: { productId, input: { guildId, days }, requestId }. The older
 * { guildId, days } body (from before the catalog) still works and buys Premium.
 */
export function parsePurchaseBody(body: unknown): ParsedPurchaseBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Invalid JSON body" };
  const record = body as Record<string, unknown>;

  let requestId: string | null = null;
  if (record.requestId !== undefined && record.requestId !== null) {
    if (!isRequestId(record.requestId)) {
      return { ok: false, error: `requestId must be 1 to ${MAX_REQUEST_ID_LENGTH} characters.` };
    }
    requestId = record.requestId;
  }

  if (record.productId === undefined) {
    if (typeof record.guildId !== "string" || typeof record.days !== "number") {
      return { ok: false, error: "guildId and days are required." };
    }
    return { ok: true, productId: DREAMLINER_ONE_PRODUCT_ID, input: { guildId: record.guildId, days: record.days }, requestId };
  }

  if (typeof record.productId !== "string" || !record.productId.trim()) {
    return { ok: false, error: "productId is required." };
  }
  const input = record.input;
  if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) {
    return { ok: false, error: "input must be an object." };
  }
  return { ok: true, productId: record.productId.trim(), input: (input as Record<string, unknown> | undefined) ?? {}, requestId };
}

// --- Admin -----------------------------------------------------------------------------------------

export class StoreProductInputError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

type Fields = Omit<StoreProduct, "id" | "createdAt" | "updatedAt" | "updatedBy">;

function text(input: Record<string, unknown>, field: string, max: number, required: boolean): string | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new StoreProductInputError(`${field} must be text.`, field);
  const trimmed = value.trim();
  if (required && !trimmed) throw new StoreProductInputError(`${field} is required.`, field);
  if (trimmed.length > max) throw new StoreProductInputError(`${field} must be ${max} characters or fewer.`, field);
  return trimmed;
}

function bool(input: Record<string, unknown>, field: string): boolean | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new StoreProductInputError(`${field} must be true or false.`, field);
  return value;
}

function int(input: Record<string, unknown>, field: string, min: number, max: number): number | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new StoreProductInputError(`${field} must be a whole number from ${min} to ${max}.`, field);
  }
  return value;
}

function assetId(input: Record<string, unknown>, field: string): string | null | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !ASSET_ID.test(value)) throw new StoreProductInputError(`${field} isn't a valid image.`, field);
  return value;
}

function date(input: Record<string, unknown>, field: string): Date | null | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const parsed = typeof value === "string" ? new Date(value) : null;
  if (!parsed || !Number.isFinite(parsed.getTime())) throw new StoreProductInputError(`${field} must be a date.`, field);
  return parsed;
}

/** { dayStep, maxDays } from admin input's `config`, or undefined when untouched. */
function config(raw: Record<string, unknown>, current: OneDaysConfig): OneDaysConfig | undefined {
  if (raw.config === undefined) return undefined;
  if (!raw.config || typeof raw.config !== "object" || Array.isArray(raw.config)) {
    throw new StoreProductInputError("config must be an object.", "config");
  }
  const nested = raw.config as Record<string, unknown>;
  const dayStep = nested.dayStep === undefined ? current.dayStep : nested.dayStep;
  const maxDays = nested.maxDays === undefined ? current.maxDays : nested.maxDays;
  if (typeof dayStep !== "number" || !Number.isInteger(dayStep) || dayStep < 1 || dayStep > 30) {
    throw new StoreProductInputError("dayStep must be a whole number from 1 to 30.", "config.dayStep");
  }
  if (typeof maxDays !== "number" || !Number.isInteger(maxDays) || maxDays < dayStep || maxDays > 365) {
    throw new StoreProductInputError(`maxDays must be a whole number from ${dayStep} to 365.`, "config.maxDays");
  }
  return { dayStep, maxDays };
}

/** Validates admin input onto a base (the existing product, or defaults for a new one). */
function applyInput(base: Fields, raw: Record<string, unknown>): Fields {
  if (raw.type !== undefined && raw.type !== "one_days") throw new StoreProductInputError("type must be one_days.", "type");

  let badge: string | null | undefined;
  if (raw.badge === null) badge = null;
  else {
    const value = text(raw, "badge", 24, false);
    badge = value === undefined ? undefined : value || null;
  }

  let accentColor: number | null | undefined;
  if (raw.accentColor === null) accentColor = null;
  else accentColor = int(raw, "accentColor", 0, 0xffffff);

  const imageAssetId = assetId(raw, "imageAssetId");
  const heroAssetId = assetId(raw, "heroAssetId");
  const startsAt = date(raw, "startsAt");
  const endsAt = date(raw, "endsAt");
  const next: Fields = {
    type: "one_days",
    name: text(raw, "name", 80, true) ?? base.name,
    tagline: text(raw, "tagline", 160, false) ?? base.tagline,
    description: text(raw, "description", 4000, false) ?? base.description,
    priceCredits: int(raw, "priceCredits", 1, 1_000_000) ?? base.priceCredits,
    imageAssetId: imageAssetId === undefined ? base.imageAssetId : imageAssetId,
    heroAssetId: heroAssetId === undefined ? base.heroAssetId : heroAssetId,
    accentColor: accentColor === undefined ? base.accentColor : accentColor,
    badge: badge === undefined ? base.badge : badge,
    section: text(raw, "section", 40, false) ?? base.section,
    featured: bool(raw, "featured") ?? base.featured,
    sortOrder: int(raw, "sortOrder", -100_000, 100_000) ?? base.sortOrder,
    startsAt: startsAt === undefined ? base.startsAt : startsAt,
    endsAt: endsAt === undefined ? base.endsAt : endsAt,
    active: bool(raw, "active") ?? base.active,
    config: config(raw, base.config) ?? base.config,
  };
  if (!next.name) throw new StoreProductInputError("name is required.", "name");
  if (!next.section) next.section = next.name;
  if (next.startsAt && next.endsAt && next.endsAt.getTime() <= next.startsAt.getTime()) {
    throw new StoreProductInputError("endsAt must be after startsAt.", "endsAt");
  }
  return next;
}

function toValues({ config: productConfig, ...fields }: Fields) {
  return { ...fields, configJson: JSON.stringify(productConfig) };
}

function readFresh(id: string): StoreProduct | null {
  const row = getDb().select().from(storeProducts).where(eq(storeProducts.id, id)).get();
  return row ? fromRow(row) : null;
}

/** Adds a product. id, type (one_days), name and priceCredits are required. */
export function createProduct(raw: Record<string, unknown>, actorId: string, now: Date = new Date()): StoreProduct {
  if (typeof raw.id !== "string" || !SLUG.test(raw.id)) {
    throw new StoreProductInputError("id must be 2 to 40 lowercase letters, numbers or dashes, starting with a letter or number.", "id");
  }
  if (raw.type === undefined) throw new StoreProductInputError("type is required.", "type");
  if (raw.name === undefined) throw new StoreProductInputError("name is required.", "name");
  if (raw.priceCredits === undefined) throw new StoreProductInputError("priceCredits is required.", "priceCredits");
  const id = raw.id;
  if (getDb().select({ id: storeProducts.id }).from(storeProducts).where(eq(storeProducts.id, id)).get()) {
    throw new StoreProductInputError("A product with that id already exists.", "id");
  }
  const base: Fields = {
    type: "one_days",
    name: "",
    tagline: "",
    description: "",
    priceCredits: 1,
    imageAssetId: null,
    heroAssetId: null,
    accentColor: null,
    badge: null,
    section: "",
    featured: false,
    sortOrder: 0,
    startsAt: null,
    endsAt: null,
    active: true,
    config: { ...DEFAULT_ONE_DAYS_CONFIG },
  };
  const fields = applyInput(base, raw);
  getDb()
    .insert(storeProducts)
    .values({ id, ...toValues(fields), createdAt: now, updatedAt: now, updatedBy: actorId })
    .run();
  cache = null;
  return readFresh(id)!;
}

/** Changes a product (any subset of fields; the id can't change). Null when it doesn't exist. */
export function updateProduct(id: string, raw: Record<string, unknown>, actorId: string, now: Date = new Date()): StoreProduct | null {
  const existing = readFresh(id);
  if (!existing) return null;
  if (raw.id !== undefined && raw.id !== id) throw new StoreProductInputError("A product's id can't be changed.", "id");
  const fields = applyInput(existing, raw);
  getDb()
    .update(storeProducts)
    .set({ ...toValues(fields), updatedAt: now, updatedBy: actorId })
    .where(eq(storeProducts.id, id))
    .run();
  cache = null;
  return readFresh(id);
}

/** Takes a product off the store (purchases and entitlements stay). */
export function archiveProduct(id: string, actorId: string): StoreProduct | null {
  return updateProduct(id, { active: false }, actorId);
}

// --- Payloads for the website ------------------------------------------------------------------------

export type StoreProductPayload = {
  id: string;
  type: ProductType;
  name: string;
  tagline: string;
  description: string;
  /** Credits per day. */
  priceCredits: number;
  imageUrl: string | null;
  heroUrl: string | null;
  accentColor: number | null;
  badge: string | null;
  section: string;
  featured: boolean;
  sortOrder: number;
  startsAt: string | null;
  endsAt: string | null;
  available: boolean;
  config: OneDaysConfig;
  createdAt: string;
};

export type StoreAdminProductPayload = StoreProductPayload & {
  active: boolean;
  imageAssetId: string | null;
  heroAssetId: string | null;
  updatedAt: string;
  updatedBy: string | null;
};

/** Site-relative URL the website serves a store image at. */
function storeAssetUrl(assetId: string | null): string | null {
  return assetId ? `/api/store/assets/${assetId}` : null;
}

function toProductPayload(product: StoreProduct, now: Date): StoreProductPayload {
  return {
    id: product.id,
    type: product.type,
    name: product.name,
    tagline: product.tagline,
    description: product.description,
    priceCredits: product.priceCredits,
    imageUrl: storeAssetUrl(product.imageAssetId),
    heroUrl: storeAssetUrl(product.heroAssetId),
    accentColor: product.accentColor,
    badge: product.badge,
    section: product.section,
    featured: product.featured,
    sortOrder: product.sortOrder,
    startsAt: product.startsAt?.toISOString() ?? null,
    endsAt: product.endsAt?.toISOString() ?? null,
    available: isPurchasable(product, now),
    config: { ...product.config },
    createdAt: product.createdAt.toISOString(),
  };
}

export function toAdminProductPayload(product: StoreProduct, now: Date = new Date()): StoreAdminProductPayload {
  return {
    ...toProductPayload(product, now),
    active: product.active,
    imageAssetId: product.imageAssetId,
    heroAssetId: product.heroAssetId,
    updatedAt: product.updatedAt.toISOString(),
    updatedBy: product.updatedBy,
  };
}

/** The public catalog: listed products (active and not ended) and the vote pricing. */
export function getStoreCatalog(now: Date = new Date()): {
  ok: true;
  products: StoreProductPayload[];
  pricing: { creditsPerVote: number };
} {
  return {
    ok: true,
    products: listProducts()
      .filter((product) => isListed(product, now))
      .map((product) => toProductPayload(product, now)),
    pricing: { creditsPerVote: STORE_PRICING.creditsPerVote },
  };
}
