import type http from "node:http";
import { getLogger } from "../core/logger.js";
import { BlogValidationError } from "../core/blog/doc.js";
import type { BlogAuthor } from "../core/blog/store.js";

/**
 * Bridge routes for the website blog.
 *
 *   GET    /bridge/public/blog                    published posts, newest first (cached)
 *   GET    /bridge/public/blog/:slug              one published post (cached)
 *   GET    /bridge/blog/assets/:id                a post image (public, unguessable id, re-encoded PNG)
 *   GET    /bridge/platform/blog?userId=          superusers: every post, drafts included
 *   POST   /bridge/platform/blog                  superusers: create
 *   PUT    /bridge/platform/blog/:id              superusers: save
 *   DELETE /bridge/platform/blog/:id              superusers: delete
 *   POST   /bridge/platform/blog/:id/duplicate    superusers: copy as a new draft
 *   POST   /bridge/platform/blog/images           superusers: upload an image (base64)
 *
 * Like every bridge route these need the bridge secret (only the website calls them); the
 * website limits visitors per IP. Platform routes check the superuser list on the acting user.
 */

export type BlogRouteDeps = {
  readBody(req: http.IncomingMessage): Promise<string>;
  sendJson(res: http.ServerResponse, status: number, body: unknown): void;
  sendBinary(res: http.ServerResponse, status: number, body: Buffer, contentType: string): void;
  isSuperuser(userId: string | null | undefined): boolean;
  cached<T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T>;
  invalidate(prefix: string): void;
};

const CACHE_PREFIX = "blog:";
const log = getLogger("blog");

async function readJson(req: http.IncomingMessage, deps: BlogRouteDeps): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse((await deps.readBody(req)) || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The acting superuser, with the name and avatar the website sent from their session. */
function actorFrom(body: Record<string, unknown>): BlogAuthor {
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const avatar = text(body.authorAvatar, 300);
  return {
    id: typeof body.userId === "string" ? body.userId.trim() : "",
    name: text(body.authorName, 64),
    // Only Discord's CDN, so a byline can't point anywhere else.
    avatar: avatar && /^https:\/\/cdn\.discordapp\.com\//.test(avatar) ? avatar : null,
  };
}

/** Handles the request if it's a blog route. Returns false for anything else. */
export async function handleBlogRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL, deps: BlogRouteDeps): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? "GET";
  const store = () => import("../core/blog/store.js");

  // --- Public ---------------------------------------------------------------------------------
  if (path === "/bridge/public/blog" || path.startsWith("/bridge/public/blog/")) {
    if (method !== "GET") {
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const { getPublishedPost, listPublishedPosts } = await store();
    if (path === "/bridge/public/blog") {
      // Short cache: a scheduled post should show up within a minute of its time.
      const posts = await deps.cached(`${CACHE_PREFIX}list`, 60_000, () => listPublishedPosts());
      deps.sendJson(res, 200, { ok: true, posts });
      return true;
    }
    const slug = path.slice("/bridge/public/blog/".length);
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) {
      deps.sendJson(res, 404, { error: "Post not found." });
      return true;
    }
    const post = await deps.cached(`${CACHE_PREFIX}post:${slug}`, 60_000, () => getPublishedPost(slug));
    if (!post) {
      deps.sendJson(res, 404, { error: "Post not found." });
      return true;
    }
    deps.sendJson(res, 200, { ok: true, post });
    return true;
  }

  const assetMatch = /^\/bridge\/blog\/assets\/([a-zA-Z0-9_-]{1,64})$/.exec(path);
  if (assetMatch) {
    if (method !== "GET") {
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const { GLOBAL_ASSET_KEY, readPageAsset } = await import("../core/pageAssets.js");
    const buf = readPageAsset(GLOBAL_ASSET_KEY, "blog", assetMatch[1]!);
    if (!buf) {
      deps.sendJson(res, 404, { error: "Image not found" });
      return true;
    }
    deps.sendBinary(res, 200, buf, "image/png");
    return true;
  }

  // --- Platform (superusers) ------------------------------------------------------------------
  if (path !== "/bridge/platform/blog" && !path.startsWith("/bridge/platform/blog/")) return false;

  const body = method === "GET" ? {} : await readJson(req, deps);
  if (!body) {
    deps.sendJson(res, 400, { error: "Invalid JSON body" });
    return true;
  }
  const actorId = (method === "GET" ? url.searchParams.get("userId") : typeof body.userId === "string" ? body.userId : "")?.trim();
  if (!actorId || !deps.isSuperuser(actorId)) {
    deps.sendJson(res, 403, { error: "Platform access required." });
    return true;
  }
  const done = () => deps.invalidate(CACHE_PREFIX);

  try {
    const { createPost, deletePost, duplicatePost, getAdminPost, listAdminPosts, updatePost, referencedBlogAssetIds } = await store();

    if (path === "/bridge/platform/blog") {
      if (method === "GET") {
        deps.sendJson(res, 200, { ok: true, posts: await listAdminPosts() });
        return true;
      }
      if (method === "POST") {
        const post = await createPost({ doc: body.doc, status: body.status, featured: body.featured, publishedAt: body.publishedAt, actor: actorFrom(body) });
        done();
        log.info(`[blog] ${actorId} created post ${post.id} (${post.slug}).`);
        deps.sendJson(res, 200, { ok: true, post });
        return true;
      }
      deps.sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }

    if (path === "/bridge/platform/blog/images") {
      if (method !== "POST") {
        deps.sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (typeof body.imageBase64 !== "string") {
        deps.sendJson(res, 400, { error: "imageBase64 is required." });
        return true;
      }
      const { GLOBAL_ASSET_KEY, decodeBase64Upload, registerAssetKeeper, savePageAsset } = await import("../core/pageAssets.js");
      registerAssetKeeper("blog", referencedBlogAssetIds);
      try {
        const saved = await savePageAsset(GLOBAL_ASSET_KEY, "blog", decodeBase64Upload(body.imageBase64));
        log.info(`[blog] ${actorId} uploaded an image (${saved.assetId}).`);
        deps.sendJson(res, 200, { ok: true, assetId: saved.assetId });
      } catch (error) {
        deps.sendJson(res, 400, { error: error instanceof Error ? error.message : "Upload failed." });
      }
      return true;
    }

    const idMatch = /^\/bridge\/platform\/blog\/(\d{1,9})(\/duplicate)?$/.exec(path);
    if (!idMatch) {
      deps.sendJson(res, 404, { error: "Unknown blog route" });
      return true;
    }
    const id = Number(idMatch[1]);

    if (idMatch[2]) {
      if (method !== "POST") {
        deps.sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      const post = await duplicatePost(id, actorFrom(body));
      if (!post) {
        deps.sendJson(res, 404, { error: "Post not found." });
        return true;
      }
      deps.sendJson(res, 200, { ok: true, post });
      return true;
    }

    if (method === "GET") {
      const post = await getAdminPost(id);
      deps.sendJson(res, post ? 200 : 404, post ? { ok: true, post } : { error: "Post not found." });
      return true;
    }
    if (method === "PUT") {
      const post = await updatePost(id, { doc: body.doc, status: body.status, featured: body.featured, publishedAt: body.publishedAt, actor: actorFrom(body) });
      if (!post) {
        deps.sendJson(res, 404, { error: "Post not found." });
        return true;
      }
      done();
      deps.sendJson(res, 200, { ok: true, post });
      return true;
    }
    if (method === "DELETE") {
      const ok = await deletePost(id);
      done();
      if (ok) log.info(`[blog] ${actorId} deleted post ${id}.`);
      deps.sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Post not found." });
      return true;
    }
    deps.sendJson(res, 405, { error: "Method not allowed" });
    return true;
  } catch (error) {
    if (error instanceof BlogValidationError) {
      deps.sendJson(res, 400, { error: error.message });
      return true;
    }
    throw error;
  }
}
