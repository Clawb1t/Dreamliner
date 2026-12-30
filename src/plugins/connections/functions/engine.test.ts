/** Reading what arrives, filling in messages and picking rules. All pure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Guild } from "discord.js";
import { zConnection, type Connection } from "../../../config/schemas/connections.js";
import { PayloadError, basicsOf, flatten, keepPayload, readPayload } from "./payload.js";
import { renderAlert, renderMessage, withRule } from "./render.js";
import { decide } from "./rules.js";
import { fill, type Values } from "./template.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const json = (value: unknown) => readPayload({ contentType: "application/json", body: Buffer.from(JSON.stringify(value)) });
const read = (contentType: string, body: string | Buffer, query = "") => readPayload({ contentType, body: Buffer.from(body as string), query: new URLSearchParams(query) });
const guild = { id: "1", name: "Northwind", memberCount: 1200, iconURL: () => "https://cdn.example/icon.png", client: { user: { displayAvatarURL: () => "https://cdn.example/bot.png" } } } as unknown as Guild;
const make = (patch: Record<string, unknown> = {}): Connection => zConnection.parse({ id: "abc12345", name: "Web server", channel_id: "500000000000000001", ...patch });
const now = new Date("2026-12-30T12:00:00Z");
const render = (data: Record<string, unknown>, message: Record<string, unknown> = {}) => renderMessage(make({ message }).message, { guild, connection: make(), now, data });

test("JSON, forms, text and links are all understood", async () => {
  assert.deepEqual((await json({ title: "Hi", n: 1 })).data, { title: "Hi", n: 1 });
  assert.deepEqual((await json([1, 2])).data, { items: [1, 2] });
  assert.deepEqual((await json("just text")).data, { message: "just text" });
  assert.deepEqual((await read("application/x-www-form-urlencoded", "title=Hi+there&n=2")).data, { title: "Hi there", n: "2" });
  // curl -d sends JSON as a form unless told otherwise.
  assert.deepEqual((await read("application/x-www-form-urlencoded", '{"title":"a=b"}')).data, { title: "a=b" });
  assert.deepEqual((await read("application/x-www-form-urlencoded", `payload=${encodeURIComponent('{"action":"opened"}')}`)).data, { action: "opened" });
  assert.deepEqual((await read("text/plain", "Backup finished\n")).data, { message: "Backup finished" });
  assert.deepEqual((await read("", "")).data, {});
  assert.deepEqual((await read("", "", "message=Door+open&state=on")).data, { message: "Door open", state: "on" });
});

test("pictures arrive on their own, in a form, or inside JSON", async () => {
  assert.equal((await read("image/png", PNG)).picture?.name, "picture.png");
  assert.equal((await read("application/octet-stream", PNG)).picture?.name, "picture.png");
  const inline = await json({ title: "Door", image: `data:image/png;base64,${PNG.toString("base64")}` });
  assert.ok(inline.picture?.data.equals(PNG));
  assert.equal(inline.data.image, "(picture)");
  const form = new FormData();
  form.append("title", "Front door");
  form.append("file", new Blob([new Uint8Array(PNG)], { type: "image/png" }), "../../evil.exe");
  const request = new Response(form);
  const sent = await readPayload({ contentType: request.headers.get("content-type")!, body: Buffer.from(await request.arrayBuffer()) });
  assert.equal(sent.data.title, "Front door");
  assert.equal(sent.picture?.name, "picture.png");
});

test("the usual names, and Discord or Slack messages, fill in title and message", () => {
  assert.deepEqual(basicsOf({ Title: "T", text: "M", state: true, severity: 3 }), { title: "T", message: "M", status: "true", level: "3", url: "", image: "" });
  const discord = basicsOf({ content: "hey", embeds: [{ title: "Build", description: "Passed", url: "https://ci.example", image: { url: "https://ci.example/a.png" } }] });
  assert.deepEqual([discord.title, discord.message, discord.url, discord.image], ["Build", "Passed", "https://ci.example", "https://ci.example/a.png"]);
  assert.equal(basicsOf({ attachments: [{ title: "Slack", text: "Said" }] }).title, "Slack");
});

test("placeholders reach into the data, and filters change what they show", () => {
  const values: Values = { known: { title: "Known", empty: "" }, data: { a: { b: [{ c: 5 }] }, temp: 21.456, up: 1, size: 1536, when: 1_767_225_600, tags: ["x", "y"], "data": { inner: "deep" }, "full name": "Sam", title: "Data" } };
  const say = (text: string) => fill(text, values);
  assert.equal(say("{data.a.b[0].c}/{a.b[0].c}/{data.full name}"), "5/5/Sam");
  assert.equal(say("{title} {data.title} {data.inner}"), "Known Data deep");
  assert.equal(say("{temp|round:1}°C {up|map:1=Online,0=Offline} {up|map:9=x,*=other}"), "21.5°C Online other");
  assert.equal(say("{size|bytes} {when|ago} {tags} {tags|count} {tags|list}"), "1.5 KB <t:1767225600:R> x, y 2 - x\n- y");
  assert.equal(say("{missing}{missing|default:None} {title|upper|cut:3}"), "None KNO…");
  assert.equal(say("{temp|times:2|plus:1|round:0} {when|time} {up|duration}"), "44 <t:1767225600:f> 1s");
  // Things in brackets that aren't ours stay as they were.
  assert.equal(say('{ "a": 1 } {}'), '{ "a": 1 } {}');
});

test("a message is built from the data, and never comes out empty", () => {
  const post = render({ title: "Disk full", message: "91% used", url: "https://status.example/1", host: "web-1" }, { fields: [{ name: "Host", value: "{data.host}" }, { name: "Region", value: "{data.region}" }], buttons: [{ label: "Open", url: "{url}" }, { label: "No link", url: "{data.nope}" }] });
  assert.deepEqual([post.title, post.titleUrl, post.description], ["Disk full", "https://status.example/1", "91% used"]);
  assert.deepEqual(post.fields.map((f) => f.name), ["Host"]);
  assert.equal(post.buttons.length, 1);
  const unknown = render({ sensor: "hall", value: 21 });
  assert.equal(unknown.title, "Web server");
  assert.equal(unknown.description, "**sensor** hall\n**value** 21");
  assert.ok(render({}).description);
  const long = render({ title: "t".repeat(900), message: "m".repeat(9_000) }, { footer_text: "f".repeat(900), content: "c".repeat(1_900) });
  assert.ok([long.title, long.description, long.content, long.footer?.text ?? ""].join("").length <= 3_700);
});

test("the first rule that fits decides, and changes only what it says", () => {
  const rule = (id: string, field: string, op: string, value: string, extra = {}) => ({ id, conditions: [{ field, op, value }], ...extra });
  const connection = make({ rules: [rule("r001", "level", "is", "Info", { action: "ignore" }), rule("r002", "data.temp", "more_than", "30", { title: "Too hot", color: 0xff0000, ping_roles: ["9"] }), rule("r003", "temp", "changed", "")] });
  const values = (data: Record<string, unknown>): Values => ({ known: basicsOf(data), data });
  const run = (data: Record<string, unknown>, before?: Record<string, unknown>) => decide(connection, values(data), before ? values(before) : null);
  assert.deepEqual([run({ level: "INFO" }).show, run({ level: "INFO" }).rule?.id], [false, "r001"]);
  assert.equal(run({ temp: 31 }).rule?.id, "r002");
  assert.equal(run({ temp: "warm" }).rule, null);
  assert.equal(run({ temp: 20 }, { temp: 19 }).rule?.id, "r003");
  assert.equal(run({ temp: 20 }, { temp: 20 }).rule, null);
  assert.equal(run({ temp: 20 }).rule, null, "the first time isn't a change");
  assert.equal(decide({ ...connection, otherwise: "ignore" }, values({}), null).show, false);
  const changed = withRule(connection.message, connection.rules[1]!);
  assert.deepEqual([changed.title, changed.color, changed.description, changed.ping_roles], ["Too hot", 0xff0000, "{message}", ["9"]]);
  // Unfinished rules never fit, or they'd catch everything.
  assert.equal(decide({ rules: [{ ...connection.rules[0]!, conditions: [] }], otherwise: "post" }, values({}), null).rule, null);
});

test("alerts say when it was last heard from and how long it was away", () => {
  const lastSeen = Number(now) - 3_720_000;
  const down = renderAlert("down", make(), guild, { now, lastSeen });
  assert.match(down.title, /Web server has gone quiet$/);
  assert.equal(down.description, `Nothing has arrived since <t:${lastSeen / 1000}:R>.`);
  assert.equal(renderAlert("back", make(), guild, { now, lastSeen }).description, "It was quiet for 1h 2m.");
});

test("what's kept of the data is always valid JSON and never too long", () => {
  assert.equal(keepPayload({ a: 1 }), '{"a":1}');
  const big = keepPayload(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`key${i}`, "x".repeat(3_000)])));
  assert.ok(big.length <= 8_000 && JSON.parse(big));
  assert.deepEqual(flatten({ a: { b: 1 }, list: [{ c: 2 }] }), [{ path: "a.b", value: "1" }, { path: "list[0].c", value: "2" }]);
});

test("things that can't be read are refused with a reason", async () => {
  await assert.rejects(read("application/json", "{oops"), PayloadError);
  await assert.rejects(read("image/png", "not a picture"), /isn't a picture/);
  await assert.rejects(read("text/plain", "x".repeat(300_000)), /too much text/);
  await assert.rejects(read("image/png", Buffer.alloc(4 * 1024 * 1024 + 1)), /too big/);
});
