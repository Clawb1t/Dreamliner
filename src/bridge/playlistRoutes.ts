import type { IncomingMessage, ServerResponse } from "node:http";
import { getWebSharedPlaylist, importWebPlaylist, reorderWebPlaylist, shareWebPlaylist } from "./webPlaylists.js";

// The newer parts of a member's saved playlists: their order, share links and importing.
//
//   PUT        /bridge/users/:id/playlists/:name/order   { trackIds }
//   PUT|DELETE /bridge/users/:id/playlists/:name/share
//   POST       /bridge/users/:id/playlist-import         { url }
//   GET        /bridge/playlist-links/:code              for anyone with the link

type Helpers = { sendJson: (res: ServerResponse, status: number, body: unknown) => void; readBody: (req: IncomingMessage) => Promise<string> };

const OWN = /^\/bridge\/users\/(\d+)\/playlists\/([^/]+)\/(order|share)$/;
const IMPORT = /^\/bridge\/users\/(\d+)\/playlist-import$/;
const LINK = /^\/bridge\/playlist-links\/([\w-]{1,64})$/;

/** True when the request was one of these, and has been answered. */
export async function handlePlaylistRoute(req: IncomingMessage, res: ServerResponse, pathname: string, { sendJson, readBody }: Helpers): Promise<boolean> {
  const link = LINK.exec(pathname);
  if (link && req.method === "GET") {
    const playlist = await getWebSharedPlaylist(link[1]!);
    sendJson(res, playlist ? 200 : 404, playlist ? { playlist } : { error: "This link doesn't work any more." });
    return true;
  }
  const own = OWN.exec(pathname);
  const importing = IMPORT.exec(pathname);
  if (!own && !importing) return false;

  let body: Record<string, unknown> = {};
  let name = "";
  try {
    name = decodeURIComponent(own?.[2] ?? "");
    const parsed: unknown = req.method === "DELETE" ? {} : JSON.parse((await readBody(req)) || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    sendJson(res, 400, { error: "Invalid request" });
    return true;
  }

  if (importing) {
    if (req.method !== "POST") sendJson(res, 405, { error: "Method not allowed" });
    else {
      const result = await importWebPlaylist(typeof body.url === "string" ? body.url : "");
      sendJson(res, result.ok ? 200 : result.status, result.ok ? { playlist: result.playlist } : { error: result.error });
    }
    return true;
  }

  const [, userId, , action] = own!;
  if (req.method !== "PUT" && !(action === "share" && req.method === "DELETE")) {
    sendJson(res, 405, { error: "Method not allowed" });
  } else if (action === "order") {
    const result = await reorderWebPlaylist(userId!, name, body.trackIds);
    sendJson(res, result.ok ? 200 : result.status, result.ok ? { playlist: result.playlist } : { error: result.error });
  } else {
    const result = await shareWebPlaylist(userId!, name, req.method === "PUT");
    sendJson(res, result.ok ? 200 : result.status, result.ok ? { shareCode: result.shareCode } : { error: result.error });
  }
  return true;
}
