/** Ban evidence: a ban saves the member's last 7 days of messages, even ones the ban's wipe deleted. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";

const scratchDir = mkdtempSync(join(tmpdir(), "dreamliner-ban-evidence-"));
process.env.DATABASE_URL = `file:${join(scratchDir, "test.db")}`;
{
  const db = new Database(join(scratchDir, "test.db"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle/migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, file), "utf8"));
  db.close();
}

const { captureBanEvidence } = await import("./evidence.js");
const store = await import("./logging/messageStore.js");
const { flushAllWriteBatchers } = await import("./writeBatcher.js");
const { getDb } = await import("../db/client.js");
const { evidenceMessages, logMessages } = await import("../db/schema.js");

after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
  } catch {
    /* best effort */
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

const GUILD = "123456789012345678";
const USER = "223456789012345678";
const OTHER = "323456789012345678";
const CHANNEL = "423456789012345678";
const DISCORD_EPOCH = 1_420_070_400_000n;
const idAt = (ms: number, n: number) => String(((BigInt(ms) - DISCORD_EPOCH) << 22n) + BigInt(n));

async function store1(messageId: string, authorId: string, content: string, at: number): Promise<void> {
  await store.upsertLogMessage({ id: messageId, channelId: CHANNEL, guild: { id: GUILD }, author: { id: authorId, username: "someone", bot: false }, content, attachments: new Map(), channel: { name: "general", isTextBased: () => true, isDMBased: () => false, isThread: () => false } } as never);
  flushAllWriteBatchers();
  // The store stamps "now"; set the time the message was really sent.
  getDb().update(logMessages).set({ updatedAt: new Date(at) }).where(eq(logMessages.messageId, messageId)).run();
}

describe("ban evidence", () => {
  it("saves the last 7 days, including messages the ban just deleted, once per ban", async () => {
    const now = Date.now();
    const day = 86_400_000;
    const recentA = idAt(now - 1 * day, 1);
    const recentB = idAt(now - 6 * day, 2);
    const old = idAt(now - 9 * day, 3);
    const theirs = idAt(now - 60_000, 4);
    for (const [id, author, text, at] of [
      [recentA, USER, "recent one", now - 1 * day],
      [recentB, USER, "six days ago", now - 6 * day],
      [old, USER, "nine days ago", now - 9 * day],
      [theirs, OTHER, "someone else", now - 60_000],
    ] as const) {
      await store1(id, author, text, at);
    }

    // The ban's message wipe arrives as deletes before the ban is handled.
    await store.deleteLogMessage(GUILD, CHANNEL, recentA);
    await store.deleteLogMessages(GUILD, CHANNEL, [recentB]);

    const saved = captureBanEvidence({ guildId: GUILD, userId: USER, caseId: 7, capturedBy: OTHER });
    assert.ok(saved);
    assert.equal(saved.count, 2);
    const rows = getDb().select().from(evidenceMessages).all();
    assert.deepEqual(rows.map((r) => r.content).sort(), ["recent one", "six days ago"]);
    assert.ok(rows.every((r) => r.source === "ban" && r.caseId === 7 && r.userId === USER));

    // A second ban event for the same ban doesn't make a duplicate file.
    assert.equal(captureBanEvidence({ guildId: GUILD, userId: USER }), null);
    // Nothing to save for someone with no messages.
    assert.equal(captureBanEvidence({ guildId: GUILD, userId: "523456789012345678" }), null);
  });
});
