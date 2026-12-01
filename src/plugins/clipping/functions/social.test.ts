import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";

// Isolated scratch DB, set before any getDb() call (see credits.test.ts).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-clips-test-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();

const social = await import("./social.js");
const optouts = await import("./optouts.js");
const web = await import("../../../bridge/webClips.js");
const { getDb } = await import("../../../db/client.js");
const { voiceClips, voiceClipParticipants } = await import("../../../db/schema.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* leftover temp dir is harmless */
  }
});

const GUILD = "100000000000000001";
const OWNER = "200000000000000001";
const ALICE = "200000000000000002";
const BOB = "200000000000000003";
const STRANGER = "200000000000000009";

let seq = 0;
function makeClip(opts: { privacy?: string; transcript?: Array<{ startMs: number; endMs: number; text: string }>; participants?: string[]; v2?: boolean } = {}): string {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const createdAt = new Date(Date.UTC(2026, 10, 1) + seq * 60_000);
  getDb()
    .insert(voiceClips)
    .values({
      id,
      guildId: GUILD,
      channelId: "300000000000000001",
      ownerId: OWNER,
      durationMs: 30_000,
      originalDurationMs: opts.v2 === false ? null : 30_000,
      fileName: `${id}.mp4`,
      byteSize: 1000,
      privacy: opts.privacy ?? "public",
      createdAt,
      transcript: opts.transcript ? JSON.stringify(opts.transcript) : null,
    })
    .run();
  for (const userId of opts.participants ?? [OWNER, ALICE]) {
    getDb().insert(voiceClipParticipants).values({ clipId: id, userId, displayName: `User ${userId.slice(-1)}`, username: `u${userId.slice(-1)}`, hasStem: true }).run();
  }
  return id;
}

describe("reactions", () => {
  it("toggles one of each emoji per user and counts them", () => {
    const clip = makeClip();
    let r = social.toggleClipReaction(clip, ALICE, "🔥");
    assert.deepEqual(r, { reactionCounts: { "🔥": 1 }, myReactions: ["🔥"] });
    r = social.toggleClipReaction(clip, BOB, "🔥");
    assert.equal(r.reactionCounts["🔥"], 2);
    r = social.toggleClipReaction(clip, ALICE, "😂");
    assert.deepEqual(r.myReactions, ["😂", "🔥"]);
    r = social.toggleClipReaction(clip, ALICE, "🔥");
    assert.deepEqual(r, { reactionCounts: { "🔥": 1, "😂": 1 }, myReactions: ["😂"] });
  });

  it("only accepts the fixed set (a bare heart counts as the red heart)", () => {
    assert.equal(social.normaliseReactionEmoji("❤"), "❤️");
    assert.equal(social.normaliseReactionEmoji("💀"), "💀");
    assert.equal(social.normaliseReactionEmoji("🍕"), null);
    assert.equal(social.normaliseReactionEmoji(5), null);
  });

  it("needs view access through the bridge", async () => {
    const privateClip = makeClip({ privacy: "private" });
    const denied = await web.toggleReaction(privateClip, STRANGER, "👍");
    assert.equal(denied.ok, false);
    const allowed = await web.toggleReaction(privateClip, ALICE, "👍");
    assert.ok(allowed.ok && allowed.myReactions.includes("👍"));
    const bad = await web.toggleReaction(privateClip, ALICE, "🍕");
    assert.ok(!bad.ok && bad.status === 400);
  });
});

describe("views", () => {
  it("counts a viewer once per 12 hours", () => {
    const clip = makeClip();
    const t0 = Date.now();
    assert.deepEqual(social.recordClipView(clip, "user:1", t0), { counted: true, viewCount: 1 });
    assert.deepEqual(social.recordClipView(clip, "user:1", t0 + 60_000), { counted: false, viewCount: 1 });
    assert.deepEqual(social.recordClipView(clip, "anon:abc", t0 + 60_000), { counted: true, viewCount: 2 });
    assert.deepEqual(social.recordClipView(clip, "user:1", t0 + social.VIEW_DEDUPE_MS + 1000), { counted: true, viewCount: 3 });
  });

  it("stores hashed viewer keys and prunes old rows", () => {
    const clip = makeClip();
    const t0 = Date.now() - 2 * social.VIEW_DEDUPE_MS;
    social.recordClipView(clip, "user:42", t0);
    const raw = (getDb() as unknown as { session: { client: Database.Database } }).session.client;
    const rows = raw.prepare("SELECT viewer_key FROM voice_clip_views WHERE clip_id = ?").all(clip) as Array<{ viewer_key: string }>;
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]!.viewer_key, "user:42");
    social.pruneOldViews();
    assert.equal((raw.prepare("SELECT count(*) AS n FROM voice_clip_views WHERE clip_id = ?").get(clip) as { n: number }).n, 0);
    // The running total stays.
    assert.equal(social.recordClipView(clip, "user:42").viewCount, 2);
  });
});

describe("favourites and collections", () => {
  it("stars and unstars, and lists only clips the user may see", async () => {
    const pub = makeClip();
    const priv = makeClip({ privacy: "private", participants: [OWNER] });
    assert.ok((await web.setFavourite(pub, BOB, true)).ok);
    const denied = await web.setFavourite(priv, BOB, true);
    assert.equal(denied.ok, false);
    const list = await web.listFavourites(BOB);
    assert.ok(list.ok);
    assert.deepEqual(
      list.clips.map((c) => c.id),
      [pub],
    );
    assert.equal(list.clips[0]!.favourited, true);
    assert.ok((await web.setFavourite(pub, BOB, false)).ok);
    const after = await web.listFavourites(BOB);
    assert.ok(after.ok && after.clips.length === 0);
  });

  it("creates, renames, fills and deletes collections within the limits", async () => {
    assert.equal(social.createCollection(BOB, "").ok, false);
    assert.equal(social.createCollection(BOB, "x".repeat(61)).ok, false);
    const created = await web.createClipCollection(BOB, "  Best   bits ");
    assert.ok(created.ok);
    assert.equal(created.collection.name, "Best bits");
    const cid = created.collection.id;

    const a = makeClip();
    const b = makeClip();
    const hidden = makeClip({ privacy: "private", participants: [OWNER] });
    assert.ok((await web.setClipCollectionItem(BOB, cid, a, true)).ok);
    assert.ok((await web.setClipCollectionItem(BOB, cid, b, true)).ok);
    assert.equal((await web.setClipCollectionItem(BOB, cid, hidden, true)).ok, false);
    assert.equal((await web.setClipCollectionItem(ALICE, cid, a, true)).ok, false, "someone else's collection");

    const got = await web.getClipCollection(BOB, cid);
    assert.ok(got.ok);
    assert.equal(got.collection.count, 2);
    assert.deepEqual(new Set(got.clips.map((c) => c.id)), new Set([a, b]));

    const renamed = await web.renameClipCollection(BOB, cid, "Renamed");
    assert.ok(renamed.ok && renamed.collection.name === "Renamed");

    const listed = await web.listClipCollections(BOB);
    assert.ok(listed.ok && listed.collections.length === 1 && listed.collections[0]!.coverClipIds.length === 2);

    assert.ok((await web.setClipCollectionItem(BOB, cid, a, false)).ok);
    assert.ok((await web.deleteClipCollection(BOB, cid)).ok);
    assert.equal((await web.getClipCollection(BOB, cid)).ok, false);
  });

  it("caps collections per user", () => {
    const user = "200000000000000077";
    for (let i = 0; i < social.MAX_COLLECTIONS_PER_USER; i++) assert.ok(social.createCollection(user, `C${i}`).ok);
    const over = social.createCollection(user, "One more");
    assert.ok(!over.ok && over.status === 400);
  });
});

describe("transcript search", () => {
  it("searches clips the user owns or appears in, never removed ones, newest first", async () => {
    const t = [{ startMs: 1000, endMs: 2000, text: "The pineapple pizza debate" }];
    const older = makeClip({ transcript: t, participants: [OWNER, ALICE] });
    const newer = makeClip({ transcript: t, participants: [OWNER, ALICE] });
    const removed = makeClip({ transcript: t, participants: [OWNER, ALICE] });
    getDb()
      .update(voiceClipParticipants)
      .set({ removedAt: new Date() })
      .where(and(eq(voiceClipParticipants.clipId, removed), eq(voiceClipParticipants.userId, ALICE)))
      .run();

    const alice = await web.searchClips(ALICE, "Pineapple");
    assert.ok(alice.ok);
    assert.deepEqual(
      alice.results.map((r) => r.clip.id),
      [newer, older],
    );
    assert.deepEqual(alice.results[0]!.matches, [{ startMs: 1000, endMs: 2000, text: "The pineapple pizza debate" }]);

    const owner = await web.searchClips(OWNER, "pizza debate");
    assert.ok(owner.ok && owner.results.some((r) => r.clip.id === removed));

    const stranger = await web.searchClips(STRANGER, "pineapple");
    assert.ok(stranger.ok && stranger.results.length === 0);

    assert.equal((await web.searchClips(ALICE, "p")).ok, false);
  });

  it("applies the trim to match times", async () => {
    const clip = makeClip({ transcript: [{ startMs: 10_000, endMs: 12_000, text: "trimmed words here" }] });
    getDb()
      .update(voiceClips)
      .set({ editJson: JSON.stringify({ trimStartMs: 5000, trimEndMs: 20_000, mutedUserIds: [] }) })
      .where(eq(voiceClips.id, clip))
      .run();
    const res = await web.searchClips(OWNER, "trimmed words");
    assert.ok(res.ok);
    const hit = res.results.find((r) => r.clip.id === clip);
    assert.deepEqual(hit?.matches, [{ startMs: 5000, endMs: 7000, text: "trimmed words here" }]);
  });
});

describe("clip detail and access", () => {
  it("hides private clips, asks for password clips, and adds the v2 fields", async () => {
    const priv = makeClip({ privacy: "private" });
    const pw = makeClip({ privacy: "password" });
    assert.equal((await web.getClip(priv, STRANGER)).ok, false);
    const needs = await web.getClip(pw, STRANGER);
    assert.ok(needs.ok && "requiresPassword" in needs);
    const withProof = await web.getClip(pw, STRANGER, true);
    assert.ok(withProof.ok && "clip" in withProof);

    const asAlice = await web.getClip(priv, ALICE);
    assert.ok(asAlice.ok && "clip" in asAlice);
    const detail = asAlice.clip;
    assert.equal(detail.isParticipant, true);
    assert.equal(detail.canRemoveSelf, true);
    assert.equal(detail.canEdit, false);
    assert.equal(detail.renderVersion, 1);
    assert.equal(detail.renderState, "ready");
    assert.equal(detail.originalDurationMs, 30_000);
    assert.deepEqual(detail.myReactions, []);
    assert.deepEqual(
      detail.speakers.map((s) => s.userId),
      [OWNER, ALICE],
    );

    const asOwner = await web.getClip(priv, OWNER);
    assert.ok(asOwner.ok && "clip" in asOwner && asOwner.clip.canEdit && !asOwner.clip.canRemoveSelf);
  });

  it("refuses edits from non-owners and on v1 clips, and remove-me from the owner", async () => {
    const v2 = makeClip();
    const v1 = makeClip({ v2: false });
    const notOwner = await web.editClip(v2, ALICE, { trimStartMs: 0, trimEndMs: 5000 });
    assert.ok(!notOwner.ok && notOwner.status === 403);
    const old = await web.editClip(v1, OWNER, { trimStartMs: 0, trimEndMs: 5000 });
    assert.ok(!old.ok && old.status === 409);
    const ownerRemove = await web.removeMeFromClip(v2, OWNER);
    assert.ok(!ownerRemove.ok && ownerRemove.status === 400);
    const strangerRemove = await web.removeMeFromClip(v2, STRANGER);
    assert.ok(!strangerRemove.ok && strangerRemove.status === 404);
    const stems = await web.getClipDownload(v2, ALICE, false, "stems", null);
    assert.ok(!stems.ok && stems.status === 403);
  });

  it("deleting a clip removes its social rows", async () => {
    const clip = makeClip();
    social.toggleClipReaction(clip, ALICE, "👍");
    social.setClipFavourite(ALICE, clip, true);
    social.recordClipView(clip, "x");
    assert.ok((await web.deleteClip(clip, OWNER)).ok);
    const raw = (getDb() as unknown as { session: { client: Database.Database } }).session.client;
    for (const table of ["voice_clip_reactions", "voice_clip_favourites", "voice_clip_views"]) {
      assert.equal((raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE clip_id = ?`).get(clip) as { n: number }).n, 0, table);
    }
  });
});

describe("recording opt-out", () => {
  it("persists and is read from memory", () => {
    assert.deepEqual(web.getRecordingOptOut(BOB), { ok: true, optedOut: false });
    let dropped: string | null = null;
    optouts.onRecordingOptOut((id) => (dropped = id));
    web.putRecordingOptOut(BOB, true);
    assert.equal(dropped, BOB);
    assert.equal(optouts.isRecordingOptedOut(BOB), true);
    optouts.resetRecordingOptOutCache();
    assert.equal(optouts.isRecordingOptedOut(BOB), true, "reloaded from the DB");
    web.putRecordingOptOut(BOB, false);
    assert.equal(optouts.isRecordingOptedOut(BOB), false);
  });
});
