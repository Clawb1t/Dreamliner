import { it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client, User } from "discord.js";

// /profile end to end: someone in Ghost Mode shows the "Ghost Mode is on" card to others, and
// their own live numbers to themselves (and to their allow list).
const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-profile-ghost-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;

const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../db/client.js");
const ghost = await import("../../../core/privacy/ghostMode.js");
const { renderUserProfileCard } = await import("./profileCard.js");

const raw = () => (getDb() as unknown as { session: { client: Database.Database } }).session.client;

after(() => {
  try {
    raw().close();
  } catch {
    /* best effort */
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* Windows can hold the file a moment longer */
  }
});

const SUBJECT = "200000000000000001";
const VIEWER = "200000000000000002";
const FRIEND = "200000000000000003";

const user = {
  id: SUBJECT,
  username: "subject",
  globalName: "Subject",
  createdAt: new Date("2020-01-01T00:00:00Z"),
  // A data URI keeps the test offline.
  displayAvatarURL: () => "data:image/png;base64,",
  bannerURL: () => null,
  avatarDecorationURL: () => null,
} as unknown as User;
const client = { users: { fetch: async () => user } } as unknown as Client;

raw().exec(`INSERT INTO user_profiles (user_id, accent_color, updated_at) VALUES ('${SUBJECT}', '#5865f2', 0)`);
raw().exec(`INSERT INTO user_message_counts (user_id, count, last_message_at) VALUES ('${SUBJECT}', 1234, ${Math.floor(Date.now() / 1000)})`);

it("hides cross-server stats from other viewers while Ghost Mode is on", async () => {
  ghost.setGhostMode(SUBJECT, "24h");
  ghost.addToGhostAllowlist(SUBJECT, FRIEND);

  const other = await renderUserProfileCard(client, user, VIEWER);
  if (!other.ok) throw new Error("card refused");
  assert.equal(other.stats.hidden, true);
  assert.equal(other.stats.totalMessages, 0);

  const self = await renderUserProfileCard(client, user, SUBJECT);
  if (!self.ok) throw new Error("card refused");
  assert.notEqual(self.stats.hidden, true);
  assert.equal(self.stats.totalMessages, 1234);

  const friend = await renderUserProfileCard(client, user, FRIEND);
  if (!friend.ok) throw new Error("card refused");
  assert.equal(friend.stats.totalMessages, 1234);

  ghost.setGhostMode(SUBJECT, null);
  const after = await renderUserProfileCard(client, user, VIEWER);
  if (!after.ok) throw new Error("card refused");
  assert.notEqual(after.stats.hidden, true);
});
