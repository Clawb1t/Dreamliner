import { imageDimensions, MAX_IMAGE_SIDE } from "../../../core/safeImage.js";

/**
 * Turns whatever was sent to a connection into data its messages can use. Anything goes: JSON, a web
 * form, plain text, a picture on its own, or a form with a picture in it. Pure: nothing is posted,
 * fetched or saved here, and a picture is only checked, never decoded.
 */

export const MAX_TEXT_BYTES = 256 * 1024;
/** The website can't take much more than this in one request. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How much of what arrived is remembered, for the preview and the activity list. */
export const KEPT_PAYLOAD = 8_000;

export type Data = Record<string, unknown>;
export type Picture = { data: Buffer; name: string };
export type Received = { data: Data; picture: Picture | null; event: string };

/** Something about the request itself is wrong. The message goes back to whoever sent it. */
export class PayloadError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const isObject = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);

const TYPES: Record<string, string> = { png: "png", jpeg: "jpg", gif: "gif", webp: "webp" };

export function readPicture(data: Buffer): Picture {
  const found = imageDimensions(data);
  const extension = found ? TYPES[found.format] : undefined;
  if (!found || !extension) throw new PayloadError("That isn't a picture Discord can show. Send a PNG, JPEG, GIF or WebP.", 415);
  if (found.width < 1 || found.height < 1 || found.width > MAX_IMAGE_SIDE || found.height > MAX_IMAGE_SIDE) throw new PayloadError(`That picture is too big. Keep each side under ${MAX_IMAGE_SIDE} pixels.`, 413);
  return { data, name: `picture.${extension}` };
}

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** A picture inside JSON: a data: link, or bare base64 under a name that says it's a picture. */
function pictureFromText(key: string, value: unknown): Picture | null {
  if (typeof value !== "string" || value.length < 60) return null;
  const inline = /^data:image\/[\w.+-]+;base64,/.exec(value.slice(0, 80));
  if (!inline && (!/^(?:image|picture|photo|snapshot|thumbnail)(?:_?(?:data|base64|b64))?$/i.test(key) || value.length < 200)) return null;
  const body = (inline ? value.slice(inline[0].length) : value).replace(/\s+/g, "");
  if (!BASE64.test(body)) return null;
  try {
    return readPicture(Buffer.from(body, "base64"));
  } catch (error) {
    if (inline) throw error;
    return null;
  }
}

/** Takes the first picture out of the top of the data (or one level down), leaving a note in its place. */
function takePicture(data: Data): Picture | null {
  const places: Data[] = [data, ...Object.values(data).filter(isObject)];
  for (const place of places) {
    for (const [key, value] of Object.entries(place)) {
      const picture = pictureFromText(key, value);
      if (!picture) continue;
      place[key] = "(picture)";
      return picture;
    }
  }
  return null;
}

/** Data nested deeper than this is never real, only an attempt to break whatever walks through it. */
const MAX_DEPTH = 40;
/** More separate values than any real alert has. Each one costs time every time the data is looked through. */
const MAX_VALUES = 10_000;
/** A single text this long can only be a picture, so it isn't counted as text here. */
const PICTURE_TEXT = MAX_TEXT_BYTES / 2;

/** What's wrong with some JSON, found by reading along it once: parsing it first is the expensive part. */
function problemWith(text: string): PayloadError | null {
  let depth = 0;
  let values = 0;
  let pictures = 0;
  let quotedFrom = -1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (quotedFrom >= 0) {
      if (code === 92) i++;
      else if (code === 34) {
        if (i - quotedFrom > PICTURE_TEXT) pictures += i - quotedFrom;
        quotedFrom = -1;
      }
    } else if (code === 34) quotedFrom = i;
    else if (code === 44 || code === 58) {
      if (++values > MAX_VALUES) return new PayloadError("That JSON has too many values in it.", 413);
    } else if (code === 91 || code === 123) {
      if (++depth > MAX_DEPTH) return new PayloadError("That JSON is nested too deeply.");
    } else if (code === 93 || code === 125) depth--;
  }
  return text.length - pictures > MAX_TEXT_BYTES ? new PayloadError("That's too much text. Keep it under 256 KB.", 413) : null;
}

function parseJson(text: string): unknown {
  const problem = problemWith(text);
  if (problem) throw problem;
  try {
    return JSON.parse(text);
  } catch {
    throw new PayloadError("That isn't valid JSON.");
  }
}

function fromJson(text: string): Data {
  const value = parseJson(text);
  if (isObject(value)) return value;
  return Array.isArray(value) ? { items: value } : { message: value === null ? "" : String(value) };
}

/** `a.b=1` and repeated names stay flat: this is for simple tools, not for rebuilding objects. */
function fromForm(entries: Iterable<[string, string]>): Data {
  const data: Data = {};
  let left = 200;
  for (const [key, value] of entries) if (key.length <= 100 && key !== "__proto__" && left-- > 0) data[key] = value;
  // GitHub, Slack and others can wrap their JSON in one form field.
  if (typeof data.payload === "string" && data.payload.trimStart().startsWith("{")) return fromJson(data.payload);
  return data;
}

const MAX_PARTS = 200;

async function fromMultipart(body: Buffer, contentType: string): Promise<{ data: Data; picture: Picture | null }> {
  const found = /;\s*boundary=(?:"([\w'()+,./:=? -]{1,70})"|([\w'()+./:=?-]{1,70}))/i.exec(contentType);
  const boundary = found?.[1] ?? found?.[2];
  if (!boundary) throw new PayloadError("That form couldn't be read.");
  // Counted first: thousands of tiny parts take far longer to read than their size suggests.
  let parts = 0;
  for (let at = body.indexOf(`--${boundary}`); at >= 0; at = body.indexOf(`--${boundary}`, at + boundary.length + 2)) if (++parts > MAX_PARTS + 1) throw new PayloadError("That form has too many parts.", 413);
  let form: FormData;
  try {
    // Read with the same boundary that was counted, whatever else the header says.
    form = await new Response(new Uint8Array(body), { headers: { "content-type": `multipart/form-data; boundary="${boundary}"` } }).formData();
  } catch {
    throw new PayloadError("That form couldn't be read.");
  }
  const fields: Array<[string, string]> = [];
  let picture: Picture | null = null;
  let text = 0;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      if ((text += value.length) > MAX_TEXT_BYTES) throw new PayloadError("That's too much text.", 413);
      // Discord's own webhooks put the message in a payload_json field next to the files.
      fields.push([key === "payload_json" ? "payload" : key, value]);
    } else if (!picture) picture = readPicture(Buffer.from(await value.arrayBuffer()));
  }
  return { data: fromForm(fields), picture };
}

/** Headers tools use to say what kind of event this is. */
const EVENT_HEADERS = ["x-github-event", "x-gitlab-event", "x-gitea-event", "x-event-key", "x-event-type", "x-event"];

export async function readPayload(input: { contentType: string; body: Buffer; query?: URLSearchParams; headers?: Record<string, string> }): Promise<Received> {
  const { body } = input;
  if (body.length > MAX_BODY_BYTES) throw new PayloadError("That's too big. Keep it under 4 MB.", 413);
  const type = input.contentType.split(";")[0]!.trim().toLowerCase();
  const query = fromForm([...(input.query ?? [])]);
  let data: Data = {};
  let picture: Picture | null = null;

  if (type.startsWith("image/") || (type === "application/octet-stream" && body.length)) {
    picture = readPicture(body);
  } else if (type === "multipart/form-data") {
    ({ data, picture } = await fromMultipart(body, input.contentType));
  } else if (body.length) {
    if (body.length > MAX_TEXT_BYTES && !(type === "application/json" || type.endsWith("+json"))) throw new PayloadError("That's too much text. Keep it under 256 KB.", 413);
    const text = body.toString("utf8").replace(/^\uFEFF/, "").trim();
    // Plenty of tools send JSON without saying so, curl included.
    const looksJson = /^[{[]/.test(text) && /[}\]]$/.test(text);
    if (type === "application/json" || type.endsWith("+json")) data = fromJson(text || "{}");
    else if (looksJson) {
      try {
        data = fromJson(text);
      } catch (error) {
        // Broken JSON is only text, but JSON that's out of bounds is refused.
        if (problemWith(text)) throw error;
        data = { message: text };
      }
    } else if (type === "application/x-www-form-urlencoded" && text.includes("=")) data = fromForm(new URLSearchParams(text));
    else data = { message: text };
  }
  picture ??= takePicture(data);
  // Measured once any picture is out of it: what's left is text.
  if (body.length > MAX_TEXT_BYTES && JSON.stringify(data).length > MAX_TEXT_BYTES) throw new PayloadError("That's too much text. Keep it under 256 KB.", 413);
  const headers = input.headers ?? {};
  const event = EVENT_HEADERS.map((name) => headers[name]).find(Boolean) ?? "";
  return { data: { ...query, ...data }, picture, event: event.slice(0, 100) };
}

// ── What the data most likely means ─────────────────────────────────────────

export type Basics = { title: string; message: string; status: string; level: string; url: string; image: string };

const NAMES: Record<keyof Basics, string[]> = {
  title: ["title", "subject", "summary", "headline"],
  message: ["message", "text", "content", "msg", "body", "description", "details", "detail", "reason"],
  status: ["status", "state"],
  level: ["level", "severity", "priority"],
  url: ["url", "link", "html_url", "externalurl"],
  image: ["image_url", "image", "picture", "photo", "snapshot_url"],
};

const simple = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "");

function pick(data: Data, names: string[]): string {
  const byName = new Map(Object.entries(data).map(([key, value]) => [key.toLowerCase(), value]));
  for (const name of names) {
    const value = simple(byName.get(name));
    if (value) return value;
  }
  return "";
}

/**
 * The parts nearly every tool sends under one name or another, so {title} and {message} work without
 * any setup. Messages written for Discord or Slack webhooks are understood too.
 */
export function basicsOf(data: Data): Basics {
  const nested = [data.embeds, data.attachments].map((list) => (Array.isArray(list) ? list.find(isObject) : null)).find(Boolean) ?? null;
  const from = (name: keyof Basics) => pick(data, NAMES[name]) || (nested ? pick(nested, NAMES[name]) : "");
  const basics = { title: from("title"), message: from("message"), status: from("status"), level: from("level"), url: from("url"), image: from("image") };
  if (!basics.image && nested && isObject(nested.image)) basics.image = simple(nested.image.url);
  // Discord webhooks can have both a line of text and an embed's description: the embed says more.
  if (nested && basics.title && !pick(data, NAMES.title)) basics.message = pick(nested, NAMES.message) || basics.message;
  return basics;
}

/** Every single value in the data with the path to it, in order. */
export function flatten(data: Data, max = 200): Array<{ path: string; value: string }> {
  const out: Array<{ path: string; value: string }> = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (out.length >= max || depth > 8) return;
    if (Array.isArray(value)) {
      if (value.length && value.every((item) => typeof item !== "object" || item === null)) out.push({ path, value: value.map(simple).join(", ") });
      else value.slice(0, 5).forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) if (/^[\w$ -]{1,60}$/.test(key)) visit(child, path ? `${path}.${key}` : key, depth + 1);
    } else if (path) out.push({ path, value: value === null || value === undefined ? "" : String(value) });
  };
  visit(data, "", 0);
  return out;
}

/** What's kept of the data: all of it when it's small enough, otherwise as many of its values as fit. */
export function keepPayload(data: Data, max = KEPT_PAYLOAD): string {
  const shorten = (value: unknown, text: number, items: number, depth = 0): unknown => {
    if (typeof value === "string") return value.length > text ? `${value.slice(0, text)}…` : value;
    if (depth > 8) return null;
    if (Array.isArray(value)) return value.slice(0, items).map((item) => shorten(item, text, items, depth + 1));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).slice(0, items * 4).map(([key, child]) => [key, shorten(child, text, items, depth + 1)]));
    return value;
  };
  for (const [text, items] of [[2_000, 50], [300, 10], [100, 3], [40, 1]] as const) {
    const kept = JSON.stringify(shorten(data, text, items));
    if (kept.length <= max) return kept;
  }
  return "{}";
}

export function parseKept(text: string | null | undefined): Data {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : { message: String(value) };
  } catch {
    // An example typed on the dashboard can be plain text too.
    return { message: text };
  }
}
