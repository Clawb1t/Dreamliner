import { z } from "zod";

/**
 * The blog post document: everything a superuser builds on the website's blog editor (cover,
 * layout, SEO text and an ordered list of blocks). The website renders it; the bot only stores
 * it, so this file is the single check on what can be saved.
 *
 * Text is plain strings or a small Markdown subset (the website's renderer escapes HTML), images
 * are ids of PNGs the bot re-encoded itself (core/pageAssets.ts, folder "blog"), and links must be
 * http(s), mailto or site-relative.
 */

export const BLOG_CATEGORIES = ["announcements", "product", "guides", "behind-the-scenes", "community"] as const;
export type BlogCategory = (typeof BLOG_CATEGORIES)[number];

export const BLOG_STATUSES = ["draft", "published"] as const;
export type BlogStatus = (typeof BLOG_STATUSES)[number];

export const BLOG_LIMITS = {
  title: 120,
  summary: 280,
  slug: 80,
  blocks: 150,
  markdown: 20_000,
  short: 300,
  listItems: 30,
  tags: 8,
  galleryImages: 4,
  tableColumns: 6,
  tableRows: 40,
} as const;

const ASSET_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const KEY = /^[a-z0-9-]{1,32}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class BlogValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlogValidationError";
  }
}

const str = (max: number) => z.string().trim().max(max);
const optStr = (max: number) => z.string().trim().max(max).default("");
const md = z.string().max(BLOG_LIMITS.markdown).default("");
const assetId = z.string().regex(ASSET_ID, "Invalid image.");
const optAsset = z.union([assetId, z.null()]).default(null);

/** Links: http(s), mailto, site-relative paths or in-page anchors. Never javascript: and friends. */
const link = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(v), "Links must start with https://, / or #.");

const listOf = <T extends z.ZodTypeAny>(item: T, max: number = BLOG_LIMITS.listItems) => z.array(item).max(max).default([]);

const base = { id: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/, "Invalid block id.") };

const blockSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("text"), md }),
  z.object({ ...base, type: z.literal("heading"), text: str(160), level: z.union([z.literal(2), z.literal(3)]).default(2) }),
  z.object({
    ...base,
    type: z.literal("image"),
    assetId: optAsset,
    alt: optStr(BLOG_LIMITS.short),
    caption: optStr(BLOG_LIMITS.short),
    size: z.enum(["normal", "wide"]).default("normal"),
  }),
  z.object({
    ...base,
    type: z.literal("gallery"),
    images: listOf(z.object({ assetId, alt: optStr(BLOG_LIMITS.short) }), BLOG_LIMITS.galleryImages),
    caption: optStr(BLOG_LIMITS.short),
  }),
  z.object({
    ...base,
    type: z.literal("callout"),
    tone: z.enum(["tip", "note", "warning", "premium"]).default("note"),
    title: optStr(120),
    md,
  }),
  z.object({ ...base, type: z.literal("quote"), text: str(1_000), cite: optStr(160) }),
  z.object({ ...base, type: z.literal("checklist"), items: listOf(str(BLOG_LIMITS.short)) }),
  z.object({
    ...base,
    type: z.literal("keypoints"),
    items: listOf(z.object({ icon: z.string().regex(KEY).default("spark"), title: str(80), body: optStr(BLOG_LIMITS.short) }), 6),
  }),
  z.object({
    ...base,
    type: z.literal("table"),
    columns: listOf(str(80), BLOG_LIMITS.tableColumns),
    rows: listOf(z.array(str(BLOG_LIMITS.short)).max(BLOG_LIMITS.tableColumns), BLOG_LIMITS.tableRows),
  }),
  z.object({
    ...base,
    type: z.literal("buttons"),
    items: listOf(z.object({ label: str(60), href: link, style: z.enum(["primary", "secondary"]).default("primary") }), 3),
  }),
  z.object({
    ...base,
    type: z.literal("video"),
    url: z
      .string()
      .trim()
      .max(300)
      .refine((v) => v === "" || youtubeId(v) !== null, "Use a YouTube link."),
    caption: optStr(BLOG_LIMITS.short),
  }),
  z.object({ ...base, type: z.literal("code"), code: z.string().max(10_000).default(""), language: z.string().regex(/^[a-z0-9+#-]{0,20}$/).default("") }),
  z.object({ ...base, type: z.literal("stats"), items: listOf(z.object({ value: str(24), label: str(80) }), 4) }),
  z.object({
    ...base,
    type: z.literal("compare"),
    goodTitle: optStr(80),
    good: listOf(str(BLOG_LIMITS.short), 10),
    badTitle: optStr(80),
    bad: listOf(str(BLOG_LIMITS.short), 10),
  }),
  z.object({ ...base, type: z.literal("faq"), items: listOf(z.object({ q: str(200), a: z.string().max(4_000).default("") }), 20) }),
  z.object({ ...base, type: z.literal("divider") }),
]);

export type BlogBlock = z.infer<typeof blockSchema>;

export const blogDocSchema = z.object({
  title: str(BLOG_LIMITS.title),
  summary: optStr(BLOG_LIMITS.summary),
  slug: z.string().trim().max(BLOG_LIMITS.slug).default(""),
  category: z.enum(BLOG_CATEGORIES).default("announcements"),
  tags: listOf(str(30), BLOG_LIMITS.tags),
  template: z.string().regex(KEY).default("blank"),
  cover: z
    .object({
      /** "banner": a colour panel with the icon (like a help centre tile); "image": a cover photo. */
      style: z.enum(["banner", "image"]).default("banner"),
      color: z.string().regex(HEX).default("#5662f5"),
      icon: z.string().regex(KEY).default("spark"),
      imageAssetId: optAsset,
      imageAlt: optStr(BLOG_LIMITS.short),
    })
    .default({}),
  layout: z
    .object({
      /** The "On this page" rail beside the article, built from its headings. */
      toc: z.boolean().default(true),
      showAuthor: z.boolean().default(true),
      /** "Read next" posts at the end. */
      related: z.boolean().default(true),
    })
    .default({}),
  seo: z
    .object({
      title: optStr(70),
      description: optStr(170),
    })
    .default({}),
  blocks: z.array(blockSchema).max(BLOG_LIMITS.blocks).default([]),
});

export type BlogDoc = z.infer<typeof blogDocSchema>;

/** Validates a document from the editor, with a readable first problem when it fails. */
export function parseBlogDoc(input: unknown): BlogDoc {
  const result = blogDocSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    throw new BlogValidationError(`${issue?.message ?? "Invalid post"}${where}`);
  }
  const doc = result.data;
  if (!doc.title) throw new BlogValidationError("Give the post a title.");
  return doc;
}

/** A stored document read back; null if it no longer validates. */
export function safeParseBlogDoc(input: unknown): BlogDoc | null {
  const result = blogDocSchema.safeParse(input);
  return result.success ? result.data : null;
}

/** "Hello, World!" -> "hello-world". */
export function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, BLOG_LIMITS.slug)
    .replace(/-+$/g, "");
}

export function isBlogSlug(value: string): boolean {
  return value.length > 0 && value.length <= BLOG_LIMITS.slug && SLUG.test(value);
}

/** The YouTube video id from a watch, share, shorts or embed link. */
export function youtubeId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, "");
    let id: string | null = null;
    if (host === "youtu.be") id = u.pathname.slice(1);
    else if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (u.pathname === "/watch") id = u.searchParams.get("v");
      else id = /^\/(?:embed|shorts|live)\/([^/]+)/.exec(u.pathname)?.[1] ?? null;
    }
    return id && /^[a-zA-Z0-9_-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Plain words a reader reads, for the reading time. */
export function blogDocWords(doc: BlogDoc): number {
  const parts: string[] = [doc.title, doc.summary];
  for (const block of doc.blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.md);
        break;
      case "heading":
        parts.push(block.text);
        break;
      case "callout":
        parts.push(block.title, block.md);
        break;
      case "quote":
        parts.push(block.text);
        break;
      case "checklist":
        parts.push(...block.items);
        break;
      case "keypoints":
        parts.push(...block.items.flatMap((i) => [i.title, i.body]));
        break;
      case "table":
        parts.push(...block.columns, ...block.rows.flat());
        break;
      case "compare":
        parts.push(...block.good, ...block.bad);
        break;
      case "faq":
        parts.push(...block.items.flatMap((i) => [i.q, i.a]));
        break;
      case "image":
      case "gallery":
      case "video":
        parts.push(block.caption);
        break;
      default:
        break;
    }
  }
  return parts.join(" ").split(/\s+/).filter(Boolean).length;
}

/** About 220 words a minute, at least one minute; images add a few seconds each. */
export function blogReadMinutes(doc: BlogDoc): number {
  const images = doc.blocks.reduce((n, b) => n + (b.type === "image" ? 1 : b.type === "gallery" ? b.images.length : 0), 0);
  return Math.max(1, Math.round(blogDocWords(doc) / 220 + images * 0.1));
}

/** Every uploaded image the document uses, so pruning never deletes one that's still shown. */
export function blogDocAssetIds(doc: BlogDoc): string[] {
  const ids: string[] = [];
  if (doc.cover.imageAssetId) ids.push(doc.cover.imageAssetId);
  for (const block of doc.blocks) {
    if (block.type === "image" && block.assetId) ids.push(block.assetId);
    if (block.type === "gallery") ids.push(...block.images.map((i) => i.assetId));
  }
  return ids;
}
