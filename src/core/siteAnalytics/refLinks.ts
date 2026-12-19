import { analyticsDb } from "./db.js";

/**
 * Reference links: dreamliner.site/r/<slug>, made by superusers and handed to partners. Opening
 * one counts a click and sends the visitor on to a page of the site; their visit (and anything
 * they do that day, like signing in) is credited to the link.
 */

export type RefLink = {
  id: number;
  slug: string;
  label: string;
  partner: string | null;
  destination: string;
  notes: string | null;
  archived: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

type Row = {
  id: number;
  slug: string;
  label: string;
  partner: string | null;
  destination: string;
  notes: string | null;
  archived: number;
  created_by: string;
  created_at: number;
  updated_at: number;
};

export class RefLinkError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export const REF_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

function toLink(row: Row): RefLink {
  return {
    id: row.id,
    slug: row.slug,
    label: row.label,
    partner: row.partner,
    destination: row.destination,
    notes: row.notes,
    archived: row.archived === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Destination for "straight to Discord's Add to Server screen": the website swaps in its invite URL. */
export const INVITE_DESTINATION = "@invite";

/**
 * Where a link sends people: a path on the site only ("/", "/premium", "/invite?x=1"), or
 * INVITE_DESTINATION. Never another site, so a reference link can't be turned into an open redirect.
 */
export function cleanDestination(input: unknown): string {
  const value = typeof input === "string" ? input.trim() : "";
  if (!value) return "/";
  if (value === INVITE_DESTINATION) return value;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\s\u0000-\u001f]/.test(value)) {
    throw new RefLinkError("The destination must be a page on the site, starting with /.");
  }
  if (value.length > 300) throw new RefLinkError("The destination is too long.");
  return value;
}

function text(input: unknown, max: number): string | null {
  if (typeof input !== "string") return null;
  const value = input.trim();
  return value ? value.slice(0, max) : null;
}

export type RefLinkInput = { slug?: unknown; label?: unknown; partner?: unknown; destination?: unknown; notes?: unknown; archived?: unknown };

function validate(input: RefLinkInput, existing?: RefLink) {
  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : (existing?.slug ?? "");
  if (!REF_SLUG.test(slug)) {
    throw new RefLinkError("The link name can use lower case letters, numbers and dashes, up to 40 characters.");
  }
  const label = input.label === undefined && existing ? existing.label : text(input.label, 80);
  if (!label) throw new RefLinkError("Give the link a name.");
  return {
    slug,
    label,
    partner: input.partner === undefined && existing ? existing.partner : text(input.partner, 80),
    destination: input.destination === undefined && existing ? existing.destination : cleanDestination(input.destination),
    notes: input.notes === undefined && existing ? existing.notes : text(input.notes, 500),
    archived: input.archived === undefined ? (existing?.archived ?? false) : input.archived === true,
  };
}

export function listRefLinks(): RefLink[] {
  return (analyticsDb().prepare("SELECT * FROM site_ref_links ORDER BY archived ASC, created_at DESC").all() as Row[]).map(toLink);
}

export function getRefLink(id: number): RefLink | null {
  const row = analyticsDb().prepare("SELECT * FROM site_ref_links WHERE id = ?").get(id) as Row | undefined;
  return row ? toLink(row) : null;
}

/** A live (not archived) link by its slug, for /r/<slug> and ?ref=<slug>. */
export function findRefLinkBySlug(slug: string): RefLink | null {
  const clean = slug.trim().toLowerCase();
  if (!REF_SLUG.test(clean)) return null;
  const row = analyticsDb().prepare("SELECT * FROM site_ref_links WHERE slug = ? AND archived = 0").get(clean) as Row | undefined;
  return row ? toLink(row) : null;
}

function slugTaken(slug: string, exceptId?: number): boolean {
  const row = analyticsDb().prepare("SELECT id FROM site_ref_links WHERE slug = ?").get(slug) as { id: number } | undefined;
  return Boolean(row && row.id !== exceptId);
}

export function createRefLink(input: RefLinkInput, actorId: string, now = Date.now()): RefLink {
  const value = validate(input);
  if (slugTaken(value.slug)) throw new RefLinkError("Another link already uses that name.", 409);
  const result = analyticsDb()
    .prepare(
      `INSERT INTO site_ref_links (slug, label, partner, destination, notes, archived, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(value.slug, value.label, value.partner, value.destination, value.notes, value.archived ? 1 : 0, actorId, now, now);
  return getRefLink(Number(result.lastInsertRowid))!;
}

export function updateRefLink(id: number, input: RefLinkInput, now = Date.now()): RefLink | null {
  const existing = getRefLink(id);
  if (!existing) return null;
  const value = validate(input, existing);
  if (slugTaken(value.slug, id)) throw new RefLinkError("Another link already uses that name.", 409);
  analyticsDb()
    .prepare(
      `UPDATE site_ref_links SET slug = ?, label = ?, partner = ?, destination = ?, notes = ?, archived = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(value.slug, value.label, value.partner, value.destination, value.notes, value.archived ? 1 : 0, now, id);
  return getRefLink(id);
}

/** Deletes the link. Visits it brought in stay in the reports, credited to a deleted link. */
export function deleteRefLink(id: number): boolean {
  return analyticsDb().prepare("DELETE FROM site_ref_links WHERE id = ?").run(id).changes > 0;
}
