import { and, desc, eq, isNotNull, lte, ne } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { blogPosts } from "../../db/schema.js";
import {
  BlogValidationError,
  blogDocAssetIds,
  blogReadMinutes,
  isBlogSlug,
  parseBlogDoc,
  safeParseBlogDoc,
  slugify,
  type BlogCategory,
  type BlogDoc,
  type BlogStatus,
} from "./doc.js";

/** Blog posts (table blog_posts): written by platform superusers on the website dashboard. */

type Row = typeof blogPosts.$inferSelect;

export type BlogAuthor = { id: string; name: string | null; avatar: string | null };

/** A post in a list: no blocks. */
export type BlogPostSummary = {
  id: number;
  slug: string;
  title: string;
  summary: string;
  category: BlogCategory;
  tags: string[];
  featured: boolean;
  readMinutes: number;
  cover: BlogDoc["cover"];
  author: BlogAuthor | null;
  publishedAt: string | null;
  updatedAt: string;
};

export type BlogPost = BlogPostSummary & { doc: BlogDoc };

/** What the dashboard sees: drafts and scheduled posts too. */
export type AdminBlogPost = BlogPost & { status: BlogStatus; createdAt: string; createdBy: string; updatedBy: string };

export type BlogWriteInput = {
  doc: unknown;
  status?: unknown;
  featured?: unknown;
  publishedAt?: unknown;
  actor: BlogAuthor;
};

function readDoc(row: Row): BlogDoc | null {
  try {
    return safeParseBlogDoc(JSON.parse(row.docJson));
  } catch {
    return null;
  }
}

function toSummary(row: Row, doc: BlogDoc): BlogPostSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    category: doc.category,
    tags: doc.tags,
    featured: row.featured,
    readMinutes: row.readMinutes,
    cover: doc.cover,
    author: doc.layout.showAuthor ? { id: row.authorId, name: row.authorName, avatar: row.authorAvatar } : null,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAdmin(row: Row): AdminBlogPost | null {
  const doc = readDoc(row);
  if (!doc) return null;
  return {
    ...toSummary(row, doc),
    // The dashboard always shows who wrote it, even when the post hides the byline.
    author: { id: row.authorId, name: row.authorName, avatar: row.authorAvatar },
    doc,
    status: row.status === "published" ? "published" : "draft",
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
  };
}

const livePosts = (now: Date) => and(eq(blogPosts.status, "published"), isNotNull(blogPosts.publishedAt), lte(blogPosts.publishedAt, now));

/** Published posts, newest first (scheduled ones appear once their time comes). */
export async function listPublishedPosts(limit = 200): Promise<BlogPostSummary[]> {
  const rows = await getDb()
    .select()
    .from(blogPosts)
    .where(livePosts(new Date()))
    .orderBy(desc(blogPosts.publishedAt))
    .limit(Math.max(1, Math.min(500, limit)));
  return rows.flatMap((row) => {
    const doc = readDoc(row);
    return doc ? [toSummary(row, doc)] : [];
  });
}

export async function getPublishedPost(slug: string): Promise<BlogPost | null> {
  if (!isBlogSlug(slug)) return null;
  const [row] = await getDb()
    .select()
    .from(blogPosts)
    .where(and(eq(blogPosts.slug, slug), livePosts(new Date())))
    .limit(1);
  const doc = row ? readDoc(row) : null;
  return row && doc ? { ...toSummary(row, doc), doc } : null;
}

export async function listAdminPosts(): Promise<AdminBlogPost[]> {
  const rows = await getDb().select().from(blogPosts).orderBy(desc(blogPosts.updatedAt));
  return rows.map(toAdmin).filter((p): p is AdminBlogPost => p !== null);
}

export async function getAdminPost(id: number): Promise<AdminBlogPost | null> {
  const [row] = await getDb().select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1);
  return row ? toAdmin(row) : null;
}

/** Every image any post still uses (drafts included). */
export function referencedBlogAssetIds(): Set<string> {
  const rows = getDb().select({ docJson: blogPosts.docJson }).from(blogPosts).all();
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const doc = safeParseBlogDoc(JSON.parse(row.docJson));
      if (doc) for (const id of blogDocAssetIds(doc)) ids.add(id);
    } catch {
      // A broken row has no images worth keeping.
    }
  }
  return ids;
}

function parseStatus(value: unknown, fallback: BlogStatus): BlogStatus {
  if (value === undefined) return fallback;
  if (value === "draft" || value === "published") return value;
  throw new BlogValidationError("status must be draft or published.");
}

function parsePublishedAt(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) throw new BlogValidationError("That publish date isn't a valid date.");
  return date;
}

/** The doc's own slug if it set one, else one made from the title; made unique with -2, -3... */
async function resolveSlug(doc: BlogDoc, exceptId: number | null): Promise<string> {
  const wanted = doc.slug ? doc.slug.toLowerCase() : slugify(doc.title);
  if (doc.slug && !isBlogSlug(wanted)) {
    throw new BlogValidationError("The link can only use lowercase letters, numbers and single hyphens.");
  }
  const base = wanted || "post";
  const db = getDb();
  for (let n = 1; n < 200; n++) {
    const candidate = n === 1 ? base : `${base.slice(0, 76)}-${n}`;
    const clash = await db
      .select({ id: blogPosts.id })
      .from(blogPosts)
      .where(exceptId === null ? eq(blogPosts.slug, candidate) : and(eq(blogPosts.slug, candidate), ne(blogPosts.id, exceptId)))
      .limit(1);
    if (!clash.length) {
      // A slug the author typed must be used as typed: say so instead of quietly renaming it.
      if (doc.slug && n > 1) throw new BlogValidationError(`Another post already uses the link "${base}".`);
      return candidate;
    }
  }
  throw new BlogValidationError("Couldn't find a free link for this post.");
}

function columnsFor(doc: BlogDoc, slug: string) {
  const summary = doc.summary || doc.seo.description || "";
  return {
    slug,
    title: doc.title,
    summary,
    category: doc.category,
    readMinutes: blogReadMinutes(doc),
    docJson: JSON.stringify({ ...doc, slug }),
  };
}

export async function createPost(input: BlogWriteInput): Promise<AdminBlogPost> {
  const doc = parseBlogDoc(input.doc);
  const status = parseStatus(input.status, "draft");
  const slug = await resolveSlug(doc, null);
  const now = new Date();
  let publishedAt = parsePublishedAt(input.publishedAt) ?? null;
  if (status === "published" && !publishedAt) publishedAt = now;
  const [row] = await getDb()
    .insert(blogPosts)
    .values({
      ...columnsFor(doc, slug),
      status,
      featured: input.featured === true,
      authorId: input.actor.id,
      authorName: input.actor.name,
      authorAvatar: input.actor.avatar,
      publishedAt,
      createdBy: input.actor.id,
      updatedBy: input.actor.id,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const post = row ? toAdmin(row) : null;
  if (!post) throw new Error("Couldn't save the post.");
  return post;
}

/** Saves the editor's document. Status, featured and the date only change when they're sent. */
export async function updatePost(id: number, input: BlogWriteInput): Promise<AdminBlogPost | null> {
  const db = getDb();
  const [existing] = await db.select().from(blogPosts).where(eq(blogPosts.id, id)).limit(1);
  if (!existing) return null;
  const doc = parseBlogDoc(input.doc);
  const status = parseStatus(input.status, existing.status === "published" ? "published" : "draft");
  const slug = await resolveSlug(doc, id);
  const requested = parsePublishedAt(input.publishedAt);
  let publishedAt = requested === undefined ? existing.publishedAt : requested;
  // Publishing for the first time with no date set means "now".
  if (status === "published" && !publishedAt) publishedAt = new Date();
  const [row] = await db
    .update(blogPosts)
    .set({
      ...columnsFor(doc, slug),
      status,
      ...(input.featured !== undefined ? { featured: input.featured === true } : {}),
      publishedAt,
      updatedBy: input.actor.id,
      updatedAt: new Date(),
    })
    .where(eq(blogPosts.id, id))
    .returning();
  return row ? toAdmin(row) : null;
}

export async function deletePost(id: number): Promise<boolean> {
  const rows = await getDb().delete(blogPosts).where(eq(blogPosts.id, id)).returning({ id: blogPosts.id });
  return rows.length > 0;
}

/** Makes a copy as a new draft ("Copy of ..."). */
export async function duplicatePost(id: number, actor: BlogAuthor): Promise<AdminBlogPost | null> {
  const source = await getAdminPost(id);
  if (!source) return null;
  return createPost({
    doc: { ...source.doc, title: `Copy of ${source.doc.title}`.slice(0, 120), slug: "" },
    status: "draft",
    actor,
  });
}
