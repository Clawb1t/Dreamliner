/**
 * Clips v2 bridge routes (docs/clips-v2.md). Called from dashboardBridge.ts after the Bearer check
 * and rate limit. User ids come from the path or the website's session (`userId`/`viewerId` the
 * website forwards); every read of a clip goes through webClips.ts's resolveClipAccess.
 */

import type http from "node:http";

type Helpers = {
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readBody: (req: http.IncomingMessage) => Promise<string>;
};

const CLIP = "([a-zA-Z0-9-]{1,64})";
const USER = "(\\d{15,22})";
const COLLECTION = "([0-9a-fA-F-]{36})";

const routes = {
  edit: new RegExp(`^/bridge/clips/${CLIP}/edit$`),
  reset: new RegExp(`^/bridge/clips/${CLIP}/edit/reset$`),
  removeMe: new RegExp(`^/bridge/clips/${CLIP}/remove-me$`),
  waveform: new RegExp(`^/bridge/clips/${CLIP}/waveform$`),
  download: new RegExp(`^/bridge/clips/${CLIP}/download$`),
  reactions: new RegExp(`^/bridge/clips/${CLIP}/reactions$`),
  view: new RegExp(`^/bridge/clips/${CLIP}/view$`),
  favourite: new RegExp(`^/bridge/clips/${CLIP}/favourite$`),
  favourites: new RegExp(`^/bridge/users/${USER}/clips/favourites$`),
  collections: new RegExp(`^/bridge/users/${USER}/clips/collections$`),
  collection: new RegExp(`^/bridge/users/${USER}/clips/collections/${COLLECTION}$`),
  collectionItems: new RegExp(`^/bridge/users/${USER}/clips/collections/${COLLECTION}/items$`),
  search: new RegExp(`^/bridge/users/${USER}/clips/search$`),
  optout: new RegExp(`^/bridge/users/${USER}/clips/recording-optout$`),
};

const SNOWFLAKE = /^\d{15,22}$/;

function userIdFrom(value: unknown): string | null {
  return typeof value === "string" && SNOWFLAKE.test(value.trim()) ? value.trim() : null;
}

type Result = { ok: true } | { ok: false; status: number; error: string };

/** Returns true when it handled the request. */
export async function handleClipsV2Route(req: http.IncomingMessage, res: http.ServerResponse, url: URL, helpers: Helpers): Promise<boolean> {
  const { sendJson, readBody } = helpers;
  const path = url.pathname;
  if (!path.startsWith("/bridge/clips/") && !/^\/bridge\/users\/\d+\/clips\//.test(path)) return false;
  const method = req.method ?? "GET";

  const reply = (result: Result & Record<string, unknown>) => {
    if (!result.ok) sendJson(res, result.status, { error: result.error });
    else sendJson(res, 200, result);
  };
  const body = async (): Promise<Record<string, unknown> | null> => {
    try {
      const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const badBody = () => sendJson(res, 400, { error: "Invalid JSON body" });
  const needUser = () => sendJson(res, 400, { error: "userId is required" });

  const viewerId = userIdFrom(url.searchParams.get("viewerId"));
  const passwordVerified = url.searchParams.get("passwordVerified") === "true";
  const web = await import("./webClips.js");
  let m: RegExpExecArray | null;

  if ((m = routes.reset.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    const userId = userIdFrom(b.userId);
    if (!userId) return needUser(), true;
    reply(await web.resetClipEdit(m[1]!, userId));
    return true;
  }

  if ((m = routes.edit.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    const userId = userIdFrom(b.userId);
    if (!userId) return needUser(), true;
    reply(await web.editClip(m[1]!, userId, { trimStartMs: b.trimStartMs, trimEndMs: b.trimEndMs, mutedUserIds: b.mutedUserIds }));
    return true;
  }

  if ((m = routes.removeMe.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    const userId = userIdFrom(b.userId);
    if (!userId) return needUser(), true;
    reply(await web.removeMeFromClip(m[1]!, userId));
    return true;
  }

  if ((m = routes.waveform.exec(path)) && method === "GET") {
    reply(await web.getClipWaveform(m[1]!, viewerId, passwordVerified));
    return true;
  }

  if ((m = routes.download.exec(path)) && method === "GET") {
    const format = url.searchParams.get("format") ?? "mp4";
    const result = await web.getClipDownload(m[1]!, viewerId, passwordVerified, format, userIdFrom(url.searchParams.get("userId")));
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    const { download } = result;
    res.writeHead(200, {
      "Content-Type": download.contentType,
      "Content-Length": download.size,
      "Content-Disposition": web.contentDisposition(download.fileName),
      "Cache-Control": "private, no-store",
    });
    const stream = web.openDownloadStream(download);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return true;
  }

  if ((m = routes.reactions.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    const userId = userIdFrom(b.userId);
    if (!userId) return needUser(), true;
    reply(await web.toggleReaction(m[1]!, userId, b.emoji, b.passwordVerified === true));
    return true;
  }

  if ((m = routes.view.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    reply(await web.countView(m[1]!, b.viewerKey));
    return true;
  }

  if ((m = routes.favourite.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    const userId = userIdFrom(b.userId);
    if (!userId) return needUser(), true;
    if (typeof b.favourite !== "boolean") {
      sendJson(res, 400, { error: "favourite must be true or false." });
      return true;
    }
    reply(await web.setFavourite(m[1]!, userId, b.favourite, b.passwordVerified === true));
    return true;
  }

  if ((m = routes.favourites.exec(path)) && method === "GET") {
    reply(await web.listFavourites(m[1]!));
    return true;
  }

  if ((m = routes.collections.exec(path))) {
    if (method === "GET") {
      reply(await web.listClipCollections(m[1]!));
      return true;
    }
    if (method === "POST") {
      const b = await body();
      if (!b) return badBody(), true;
      reply(await web.createClipCollection(m[1]!, b.name));
      return true;
    }
  }

  if ((m = routes.collectionItems.exec(path)) && method === "POST") {
    const b = await body();
    if (!b) return badBody(), true;
    if (typeof b.add !== "boolean") {
      sendJson(res, 400, { error: "add must be true or false." });
      return true;
    }
    reply(await web.setClipCollectionItem(m[1]!, m[2]!, b.clipId, b.add, b.passwordVerified === true));
    return true;
  }

  if ((m = routes.collection.exec(path))) {
    if (method === "GET") {
      reply(await web.getClipCollection(m[1]!, m[2]!));
      return true;
    }
    if (method === "PATCH") {
      const b = await body();
      if (!b) return badBody(), true;
      reply(await web.renameClipCollection(m[1]!, m[2]!, b.name));
      return true;
    }
    if (method === "DELETE") {
      reply(await web.deleteClipCollection(m[1]!, m[2]!));
      return true;
    }
  }

  if ((m = routes.search.exec(path)) && method === "GET") {
    reply(await web.searchClips(m[1]!, url.searchParams.get("q")));
    return true;
  }

  if ((m = routes.optout.exec(path))) {
    if (method === "GET") {
      sendJson(res, 200, web.getRecordingOptOut(m[1]!));
      return true;
    }
    if (method === "PUT") {
      const b = await body();
      if (!b) return badBody(), true;
      if (typeof b.optedOut !== "boolean") {
        sendJson(res, 400, { error: "optedOut must be true or false." });
        return true;
      }
      sendJson(res, 200, web.putRecordingOptOut(m[1]!, b.optedOut));
      return true;
    }
  }

  return false;
}
