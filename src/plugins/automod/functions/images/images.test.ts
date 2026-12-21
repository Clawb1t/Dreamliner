/** Image scanning: where pictures are found, the server's own lists, QR verdicts, and one real pass through the worker. */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { Collection, StickerFormatType, type GuildMember, type Message } from "discord.js";
import sharp from "sharp";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-image-scan-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../../db/client.js");
const { zAutomodConfig } = await import("../../../../config/schemas/automod.js");
const { stopOffloadWorkers } = await import("../../../../core/offload.js");
const { framesToCheck, regionsToCheck } = await import("./analyse.js");
const { analyseBytes } = await import("./scan.js");
const { judgeCode } = await import("./codes.js");
const { avatarImage, messageImages } = await import("./sources.js");
const lists = await import("./guildImages.js");
const scams = await import("../scamImageHashes.js");
const { hammingDistance, imagePrint } = await import("../imageHash.js");
const { imageAlertButtons } = await import("./alerts.js");
const { detectAvatar, nudityThreshold } = await import("../detectors/images.js");
const { buildMessageContext, runMessageDetectors } = await import("../detectors/index.js");
const { parseAutomodConfig } = await import("../migrate.js");
const { applyPresetToConfig } = await import("../presets.js");
const { handleAutomodAvatar } = await import("../handlers.js");
const { configManager } = await import("../../../../config/manager.js");
const { drawQr } = await import("./qrFixture.js");

const GUILD = "110000000000000055";
const OTHER_GUILD = "110000000000000056";

after(async () => {
  await stopOffloadWorkers();
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const planes = new URL("../../../../../assets/planes/", import.meta.url);
const [photoName, otherName] = readdirSync(planes).filter((name) => /\.(png|jpe?g|webp)$/i.test(name));
const photo = readFileSync(new URL(photoName!, planes));
const otherPhoto = readFileSync(new URL(otherName!, planes));

describe("finding pictures in a message", () => {
  const attachment = (name: string, extra = {}) => ({ url: `https://cdn.discordapp.com/${name}`, name, size: 1000, contentType: null, ...extra });
  const message = (parts: Record<string, unknown>) =>
    ({ attachments: new Collection(), stickers: new Collection(), embeds: [], messageSnapshots: new Collection(), ...parts }) as unknown as Message;
  const all = { stickers: true, links: true };
  const of = (...items: { name?: string }[]) => new Collection(items.map((item, i) => [String(i), item]));

  it("reads uploads, stickers, previews and forwarded messages", () => {
    const m = message({
      attachments: of(attachment("a.png"), attachment("notes.txt"), attachment("big.png", { size: 30 * 1024 * 1024 }), attachment("no-ext", { contentType: "image/webp" })),
      stickers: of({ name: "s", format: StickerFormatType.PNG, url: "https://cdn.discordapp.com/s.png" } as never, { name: "l", format: StickerFormatType.Lottie, url: "https://x/l.json" } as never),
      embeds: [{ thumbnail: { url: "https://evil.example/t.png", proxyURL: "https://images-ext-1.discordapp.net/external/t.png" }, image: { url: "https://evil.example/i.png", proxyURL: "https://evil.example/i.png" } }],
      messageSnapshots: new Collection([["1", { attachments: of(attachment("forwarded.jpg")), stickers: new Collection(), embeds: [] }]]),
    });
    assert.deepEqual(messageImages(m, all).map((i) => `${i.source}:${i.name}`), ["upload:a.png", "upload:no-ext", "sticker:s", "link:link preview", "upload:forwarded.jpg"]);
    assert.deepEqual(messageImages(m, { stickers: false, links: false }).map((i) => i.name), ["a.png", "no-ext", "forwarded.jpg"]);
    // The linked site itself is never contacted: only Discord's own copy of the preview.
    assert.ok(messageImages(m, all).every((i) => new URL(i.url).hostname.includes("discordapp")));
    assert.deepEqual(messageImages(m, { ...all, only: "link" }).map((i) => i.source), ["link"]);
  });
});

describe("a server's own image lists", () => {
  it("blocks, allows and moves pictures, per server", () => {
    const phash = "0f1e2d3c4b5a6978";
    const added = lists.addGuildImage(GUILD, { phash, kind: "block", label: " Raid picture ", addedBy: "1" });
    assert.equal(added.label, "Raid picture");
    assert.equal(lists.closestGuildImage(GUILD, "0f1e2d3c4b5a6979", "block")?.distance, 1);
    assert.equal(lists.closestGuildImage(OTHER_GUILD, phash, "block"), null);
    assert.throws(() => lists.addGuildImage(GUILD, { phash, kind: "block", label: "", addedBy: "1" }), /already on the list/);

    lists.addGuildImage(GUILD, { phash, kind: "allow", label: "", addedBy: "1" });
    assert.equal(lists.listGuildImages(GUILD).length, 1);
    assert.equal(lists.isAllowedImage(GUILD, phash), true);
    assert.equal(lists.isAllowedImage(OTHER_GUILD, phash), false);

    const [only] = lists.listGuildImages(GUILD);
    assert.equal(lists.removeGuildImage(OTHER_GUILD, only!.id), false);
    assert.equal(lists.removeGuildImage(GUILD, only!.id), true);
    assert.equal(lists.isAllowedImage(GUILD, phash), false);
  });

  it("refuses pictures too plain to tell apart", () => {
    assert.throws(() => lists.addGuildImage(GUILD, { phash: null, kind: "block", label: "", addedBy: "1" }), /too plain/);
    assert.equal(imagePrint(new Uint8Array(256 * 256).fill(200)), null);
  });
});

describe("QR verdicts", () => {
  const config = parseAutomodConfig({ rules: { links: { settings: { blocked_domains: ["bad.example"] } }, domain_intel: { settings: { trusted_domains: ["steam-fans.example"] } } } });
  const verdict = async (text: string, settings = {}, malicious = false) =>
    (await judgeCode(text, zAutomodConfig.shape.rules.parse({ r: { settings } }).r!, config, async () => malicious))?.reason ?? null;

  it("flags login codes, invites and dangerous links, and leaves ordinary ones", async () => {
    assert.equal(await verdict("https://discord.com/ra/AbC123"), "Discord login QR code");
    assert.equal(await verdict("https://discord.gg/abc"), "Discord invite in a QR code");
    assert.equal(await verdict("https://discord.gg/abc", { invites: false }), null);
    assert.equal(await verdict("https://www.bad.example/x"), "QR code to a blocked domain");
    assert.equal(await verdict("discord-nitro-gift.top/claim"), "QR code to a suspicious domain");
    assert.equal(await verdict("https://steam-fans.example"), null);
    assert.equal(await verdict("https://malware.example", {}, true), "QR code to a known malicious domain");
    assert.equal(await verdict("https://www.wikipedia.org/"), null);
    assert.equal(await verdict("WIFI:T:WPA;S:Cafe;P:hunter2;;"), null);
    assert.equal(await verdict("https://www.wikipedia.org/", { mode: "any" }), "QR code");
  });
});

describe("what gets looked at", () => {
  it("spreads frames across an animation", () => {
    assert.deepEqual(framesToCheck(1), [0]);
    assert.deepEqual(framesToCheck(3), [0, 1, 2]);
    assert.deepEqual(framesToCheck(100), [0, 33, 66, 99]);
    assert.ok(Math.max(...framesToCheck(5000)) < 300);
  });

  it("adds close-ups of very long pictures, inside their edges", () => {
    assert.deepEqual(regionsToCheck(1200, 900), [null]);
    const tall = regionsToCheck(400, 1500);
    assert.equal(tall.length, 5);
    for (const r of tall.slice(1)) assert.ok(r!.top >= 0 && r!.top + r!.height <= 1500 && r!.width === 400);
    assert.equal(tall.at(-1)!.top + 400, 1500);
  });

  it("sensitivity moves how sure the nudity check has to be", () => {
    const at = (sensitivity: "lenient" | "balanced" | "strict" | "custom", settings = {}) => nudityThreshold({ sensitivity, settings });
    assert.deepEqual([at("lenient"), at("balanced"), at("strict"), at("custom", { min_score: 65 })], [90, 80, 60, 65]);
  });
});

describe("one look at a real picture", () => {
  it("fingerprints it the same after resizing and recompressing", async () => {
    const wants = { codes: false, nudity: false };
    const original = await analyseBytes(photo, wants);
    const repost = await analyseBytes(await sharp(photo).flatten({ background: "#ffffff" }).resize(500).jpeg({ quality: 45 }).toBuffer(), wants);
    const other = await analyseBytes(otherPhoto, wants);
    const [near, far] = [repost, other].map((picture) => hammingDistance(original.phash!, picture.phash!));
    assert.equal(near! <= 5, true, `repost was ${near} away`);
    assert.equal(far! > 10, true, `different picture was ${far} away`);

    // The shared scam list matches on either fingerprint, so its older entries still work.
    await scams.addScamImageHash(original.dhash!, "older entry", "1");
    assert.equal((await scams.closestScamImageHash(original))?.distance, 0);
    await scams.addScamImageHashFromBuffer(photo, "newer entry", "1");
    const match = await scams.closestScamImageHash(repost);
    assert.deepEqual([match?.entry.label, match!.distance <= 5], ["newer entry", true]);
    for (const entry of await scams.listScamImageHashes()) await scams.removeScamImageHash(entry.id);
    assert.equal(original.nudity, null);
    assert.equal(original.codes, null);
  });

  it("reads a QR code inside a larger picture, and scores an ordinary picture as safe", async () => {
    const qr = await sharp(await drawQr("https://discord.com/ra/abcDEF123", 6)).png().toBuffer();
    const poster = await sharp({ create: { width: 1100, height: 800, channels: 3, background: "#4477aa" } }).composite([{ input: qr, left: 640, top: 380 }]).jpeg({ quality: 80 }).toBuffer();
    const result = await analyseBytes(poster, { codes: true, nudity: true });
    assert.deepEqual(result.codes, ["https://discord.com/ra/abcDEF123"]);
    const plane = await analyseBytes(photo, { codes: true, nudity: true });
    assert.deepEqual(plane.codes, []);
    assert.ok(plane.nudity !== null && plane.nudity < 0.5, `scored ${plane.nudity}`);
  });

  it("finds a code on a later frame of an animation", async () => {
    const side = 246;
    const blank = await sharp({ create: { width: side, height: side, channels: 3, background: "#ffffff" } }).raw().toBuffer();
    const qr = await sharp(await drawQr("https://discord.gg/later", 6)).resize(side, side).removeAlpha().raw().toBuffer();
    const gif = await sharp(Buffer.concat([blank, qr]), { raw: { width: side, height: side * 2, channels: 3, pageHeight: side } as never }).gif().toBuffer();
    const { codes } = await analyseBytes(gif, { codes: true, nudity: false });
    assert.deepEqual(codes, ["https://discord.gg/later"]);
  });

  it("doesn't judge a blank picture", async () => {
    const skin = await sharp({ create: { width: 400, height: 400, channels: 3, background: "#e0ac8a" } }).png().toBuffer();
    assert.equal((await analyseBytes(skin, { codes: false, nudity: true })).nudity, 0);
  });

  it("rejects files that aren't pictures", async () => {
    await assert.rejects(analyseBytes(Buffer.from("not an image"), { codes: true, nudity: true }));
    await assert.rejects(analyseBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="99" height="99"/>'), { codes: true, nudity: true }));
  });
});

describe("the image rules on a message", () => {
  let server: http.Server;
  let base = "";
  let downloads = 0;
  const files = new Map<string, Buffer>();
  before(async () => {
    files.set("/photo.png", photo);
    files.set("/other.png", otherPhoto);
    files.set("/qr.png", await sharp(await drawQr("https://discord.com/ra/abcDEF123", 6)).png().toBuffer());
    server = http.createServer((req, res) => {
      downloads += 1;
      const file = files.get(req.url ?? "");
      res.statusCode = file ? 200 : 404;
      res.end(file);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    downloads = 0;
  });

  const rule = (extra = {}) => ({ enabled: true, ...extra });
  async function check(rules: Record<string, unknown>, uploads: string[], options: { nsfw?: boolean; roles?: string[] } = {}) {
    const channel = { id: "310000000000000001", nsfw: options.nsfw ?? false, isThread: () => false, parentId: null };
    const member = { roles: { cache: new Collection((options.roles ?? []).map((id) => [id, {}])) } } as unknown as GuildMember;
    const message = {
      id: "1", content: "", guild: { id: GUILD }, channel, member, embeds: [], stickers: new Collection(), messageSnapshots: new Collection(),
      author: { id: "2", bot: false }, mentions: { users: new Collection(), everyone: false },
      attachments: new Collection(uploads.map((name, i) => [String(i), { url: `${base}/${name}`, name, size: 100, contentType: "image/png" }])),
    } as unknown as Message;
    return runMessageDetectors(buildMessageContext(message, parseAutomodConfig({ rules })));
  }

  it("downloads each picture once, however many checks are on", async () => {
    const hit = await check({ image_qr: rule(), image_scan: rule(), image_blocked: rule(), image_nudity: rule() }, ["photo.png", "missing.png", "qr.png"]);
    assert.equal(hit?.ruleId, "image_qr");
    assert.equal(hit?.reason, "Discord login QR code");
    assert.equal(hit?.image?.source, "upload");
    assert.equal(downloads, 3);
  });

  it("doesn't download anything for members, channels or servers the checks skip", async () => {
    assert.equal(await check({ image_qr: rule({ ignored_roles: ["9"] }) }, ["qr.png"], { roles: ["9"] }), null);
    assert.equal(await check({ image_nudity: rule() }, ["photo.png"], { nsfw: true }), null);
    assert.equal(await check({}, ["qr.png"]), null);
    assert.equal(downloads, 0);
    await check({ image_nudity: rule({ settings: { skip_age_restricted: false } }) }, ["photo.png"], { nsfw: true });
    assert.equal(downloads, 1);
  });

  it("catches a blocked picture, and lets an allowed one through every check", async () => {
    const { phash } = await analyseBytes(photo, { codes: false, nudity: false });
    lists.addGuildImage(GUILD, { phash: phash!, kind: "block", label: "Raid", addedBy: "1" });
    const hit = await check({ image_blocked: rule() }, ["other.png", "photo.png"]);
    assert.deepEqual([hit?.ruleId, hit?.detail], ["image_blocked", "Raid"]);

    const code = await analyseBytes(files.get("/qr.png")!, { codes: false, nudity: false });
    lists.addGuildImage(GUILD, { phash: code.phash!, kind: "allow", label: "", addedBy: "1" });
    assert.equal(await check({ image_qr: rule() }, ["qr.png"]), null);
  });

  it("checks the profile picture of someone joining, only when that's turned on", async () => {
    const member = (picture: string | null, roles: string[] = []) =>
      ({
        guild: { id: OTHER_GUILD },
        roles: { cache: new Collection(roles.map((id) => [id, {}])) },
        user: { avatarURL: () => (picture ? `${base}/${picture}` : null) },
      }) as unknown as GuildMember;
    const config = (extra: object, rules: object = { image_qr: rule({ ignored_roles: ["9"] }), image_nudity: rule() }) =>
      parseAutomodConfig({ rules, image_scanning: extra });

    assert.equal(await detectAvatar(member("qr.png"), config({})), null);
    assert.equal(await detectAvatar(member(null), config({ scan_avatars: true })), null);
    assert.equal(await detectAvatar(member("qr.png"), config({ scan_avatars: true }, {})), null);
    assert.equal(downloads, 0);
    const hit = await detectAvatar(member("qr.png"), config({ scan_avatars: true }));
    assert.deepEqual([hit?.ruleId, hit?.reason, hit?.image?.source], ["image_qr", "Discord login QR code", "avatar"]);
    assert.equal(await detectAvatar(member("qr.png", ["9"]), config({ scan_avatars: true })), null);
    assert.equal(await detectAvatar(member("photo.png"), config({ scan_avatars: true })), null);
    assert.equal(avatarImage({ avatarURL: () => null }), null);
  });

  it("acts on a caught profile picture, and never shows it in the alert or logs", async () => {
    const CHANNEL = "410000000000000001";
    const LOGS = "410000000000000002";
    const posts: { channel: string; text: string }[] = [];
    const channel = (id: string) => ({
      id, guildId: OTHER_GUILD, isTextBased: () => true, isSendable: () => true, isDMBased: () => false,
      send: async (payload: unknown) => void posts.push({ channel: id, text: JSON.stringify(payload) }),
    });
    const channels = new Collection<string, unknown>([CHANNEL, LOGS].map((id) => [id, channel(id)]));
    const client = { user: { id: "1", username: "Dreamliner", displayAvatarURL: () => "https://x/bot.png" }, channels: { cache: channels, fetch: async (id: string) => channels.get(id) }, guilds: { cache: new Collection() } };
    const done: string[] = [];
    const guild = { id: OTHER_GUILD, name: "Test", client, roles: { cache: new Collection() }, channels: { cache: channels }, members: { me: null, cache: new Collection() } };
    const join = (id: string) => {
      class FakeUser {
        id = id;
        username = "sam";
        bot = false;
        defaultAvatarURL = "https://x/default.png";
        avatarURL = () => `${base}/qr.png`;
        displayAvatarURL() {
          return `${base}/qr.png`;
        }
        send = async () => null;
      }
      return { id, guild, client, user: new FakeUser(), roles: { cache: new Collection() }, kickable: true, kick: async () => void done.push(`kick ${id}`) } as unknown as GuildMember;
    };
    const save = (avatar_action: string) =>
      configManager.patchPluginConfig(
        OTHER_GUILD,
        "automod",
        { log_channel_id: LOGS, rules: { image_qr: { enabled: true, points: 3, ladder: [{ after: 1, actions: [{ type: "ban" }] }] } }, image_scanning: { scan_avatars: true, avatar_action, alert_channel_id: CHANNEL } },
        "1",
      );
    await configManager.setPluginEnabled(OTHER_GUILD, "automod", true, "1");

    await save("alert");
    await handleAutomodAvatar(join("510000000000000001"));
    assert.deepEqual(done, []);
    const alert = posts.find((post) => post.channel === CHANNEL)!.text;
    assert.match(alert, /Profile picture: Discord login QR code/);
    assert.match(alert, /just reported it/);
    assert.doesNotMatch(alert, /amimg:delete/);

    await save("kick");
    await handleAutomodAvatar(join("510000000000000002"));
    assert.deepEqual(done, ["kick 510000000000000002"]);
    assert.ok(posts.some((post) => post.channel === LOGS), "logged");
    for (const post of posts) assert.doesNotMatch(post.text, /qr\.png/);
  });

  it("keeps image checks as they are when a preset is applied", () => {
    const config = parseAutomodConfig({ rules: { image_nudity: rule({ settings: { min_score: 70 } }) } });
    const next = applyPresetToConfig(config, "strict");
    assert.equal(next.rules.image_nudity!.enabled, true);
    assert.equal(next.rules.image_nudity!.settings.min_score, 70);
    assert.equal(next.rules.spam!.enabled, true);
  });
});

describe("staff alert buttons", () => {
  const ids = (input: Partial<Parameters<typeof imageAlertButtons>[0]>) =>
    imageAlertButtons({ phash: "0f1e2d3c4b5a6978", message: { channelId: "1234567890123456789", id: "1234567890123456789" }, deleted: false, blocked: false, ...input })
      ?.components.map((b) => (b.data as { custom_id: string }).custom_id) ?? [];

  it("offers only what still makes sense, within Discord's length limit", () => {
    assert.deepEqual(ids({}).map((id) => id.split(":")[1]), ["delete", "block", "allow"]);
    assert.deepEqual(ids({ deleted: true }).map((id) => id.split(":")[1]), ["block", "allow"]);
    assert.deepEqual(ids({ blocked: true }).map((id) => id.split(":")[1]), ["delete", "allow"]);
    assert.deepEqual(ids({ phash: null, deleted: true }), []);
    assert.deepEqual(ids({ message: null }).map((id) => id.split(":")[1]), ["block", "allow"]);
    assert.ok(ids({}).every((id) => id.length <= 100));
  });
});
