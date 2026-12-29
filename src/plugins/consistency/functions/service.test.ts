import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Client, Guild } from "discord.js";

const scratch = mkdtempSync(join(tmpdir(), "dreamliner-consistency-test-"));
process.env.DATABASE_URL = `file:${join(scratch, "test.db")}`;
const { runMigrations } = await import("../../../scripts/migrate.js");
runMigrations();
const { getDb } = await import("../../../db/client.js");
const { modCases } = await import("../../../db/schema.js");
const { configManager } = await import("../../../config/manager.js");
const { deleteInfraction } = await import("../../infraction/functions/infractions.js");
const { handleConsistencyBridge } = await import("../../../bridge/webConsistency.js");
const { analysisFor, expectationWords, forgetAnalysis, outcomeWords } = await import("./service.js");
const { alertMessage, nudgeFor, setConsistencyClient } = await import("./live.js");
const { caseSummary, decisionHint, similarReply } = await import("./lookup.js");
const { loadReviews } = await import("./store.js");

const GUILD = "100000000000000000";
const BOT = "900000000000000000";
const [OWNER, MOD, BOSS, MEMBER] = ["200000000000000000", "300000000000000000", "310000000000000000", "400000000000000000"];
const client = { user: { id: BOT }, users: { cache: new Map(), fetch: async () => null } } as unknown as Client;
const guild = { id: GUILD, ownerId: OWNER, client, members: { cache: new Map(), fetch: async () => null } } as unknown as Guild;

let ban = 0;
function add(patch: Partial<typeof modCases.$inferInsert> = {}): number {
  return getDb().insert(modCases).values({ guildId: GUILD, userId: String(500000000000000000n + BigInt(Math.floor(Math.random() * 1e9))), modId: MOD, type: "warn", reason: "Spam", createdAt: new Date(Date.now() - 3 * 86_400_000), ...patch }).returning().get().id;
}
const call = (method: string, path: string, query = "", body: Record<string, unknown> = {}, userId = OWNER, canManage = true) =>
  handleConsistencyBridge(client, guild, method, path.split("/").filter(Boolean), new URLSearchParams(query), body, userId, canManage);

before(async () => {
  for (let i = 0; i < 6; i++) add({ modId: i % 2 ? MOD : BOSS });
  ban = add({ type: "ban", userId: MEMBER });
  add({ modId: BOT, type: "ban" });
  assert.equal((await call("GET", "")).json.enabled, false, "off until it's switched on");
  await configManager.saveGuildConfig(GUILD, "plugins:\n  consistency:\n    enabled: true\n", OWNER);
});
after(() => {
  try {
    (getDb() as unknown as { session: { client: Database.Database } }).session.client.close();
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* Windows can hold the file a moment longer */
  }
});

describe("the dashboard", () => {
  it("sums the server up, leaving out what Dreamliner did itself", async () => {
    const { json } = await call("GET", "");
    const { total, score, offences } = json as unknown as { total: { decisions: number; toReview: number }; score: number; offences: Array<{ id: string }> };
    assert.deepEqual([total.decisions, total.toReview, score, offences[0]!.id], [7, 1, 86, "spam"]);
  });
  it("lists the ones that stand out, and filters", async () => {
    const list = async (query: string) => ((await call("GET", "decisions", query)).json.decisions as Array<{ id: number }>).map((item) => item.id);
    assert.deepEqual(await list(""), [ban]);
    assert.equal((await list("show=in_line")).length, 6);
    assert.equal((await list(`show=all&mod=${BOSS}`)).length, 3);
    assert.deepEqual(await list(`show=all&q=%23${ban}`), [ban]);
  });
  it("shows a case beside similar ones", async () => {
    const { json } = await call("GET", `decisions/${ban}`);
    const { decision, similar } = json as unknown as { decision: { standing: string; expected: { similar: number } }; similar: unknown[] };
    assert.deepEqual([decision.standing, decision.expected.similar, similar.length], ["harsher", 6, 6]);
    assert.match(String((await call("GET", "decisions/9999")).json.why), /isn't being compared/);
    const own = await call("GET", `decisions/${ban}`, "", {}, MEMBER);
    assert.deepEqual([own.json.decision, own.json.similar], [null, undefined], "never shown to the member it's about");
  });
});

describe("who can do what", () => {
  it("keeps moderators' figures and reviews to people allowed them", async () => {
    for (const [method, path] of [["GET", ""], ["GET", "decisions"], ["GET", `decisions/${ban}`], ["GET", `moderators/${MOD}`], ["GET", "usual"], ["POST", `decisions/${ban}/review`]] as const) {
      assert.equal((await call(method, path, "", { verdict: "justified" }, "700000000000000000", false)).status, 403, `${method} ${path}`);
    }
  });
  it("never lets someone review their own decision, or a case about them", async () => {
    for (const person of [MOD, MEMBER]) assert.equal((await call("POST", `decisions/${ban}/review`, "", { verdict: "justified" }, person)).status, 403);
    assert.equal(loadReviews(GUILD).size, 0);
  });
});

describe("in Discord", () => {
  it("tells a moderator what's unusual, and nothing when it's in line", async () => {
    setConsistencyClient(client);
    assert.match((await nudgeFor(client, GUILD, ban))!, /firmer than usual\. 6 similar cases for Spam usually led to a warning/);
    assert.equal(await nudgeFor(client, GUILD, add()), null);
    assert.match((await caseSummary(GUILD, ban, "show_on_appeals"))!, /This was a permanent ban: firmer than usual\./);
    assert.match((await decisionHint(GUILD, "spamming", MEMBER))!, /usually led to a warning/);
  });
  it("answers /infraction similar", async () => {
    assert.match((await similarReply(client, GUILD, "Spam in chat", null)).body, /usually led to a warning/);
    assert.match((await similarReply(client, GUILD, "hmm", null)).body, /couldn't tell/);
    assert.match((await similarReply(client, GUILD, "Racism", null)).body, /aren't enough cases/);
    assert.equal((await similarReply(client, "100000000000000009", "Spam", null)).tone, "error");
  });
  it("builds the post for senior staff", async () => {
    const analysis = (await analysisFor(client, GUILD))!;
    const text = JSON.stringify(alertMessage(GUILD, analysis, analysis.byCase.get(ban)!).toJSON());
    assert.match(text, /stands out/);
    assert.match(text, new RegExp(`decision=${ban}`));
  });
  it("puts outcomes into words", () => {
    assert.equal(outcomeWords({ type: "mute", durationMs: 8 * 3_600_000 }), "an 8h mute");
    assert.equal(outcomeWords({ type: "tempban", durationMs: 7 * 86_400_000 }), "a 1w ban");
    const end = { type: "warn" as const, durationMs: null, severity: 1 };
    assert.equal(expectationWords({ basis: "guide", usual: end, low: end, high: end, similar: 0, sameHistory: 0, matching: 0, spread: 0 }, "Spam"), "The penalty guide says a warning for Spam.");
  });
});

describe("reviewing", () => {
  it("takes a justified case off the list, and forgets it again when cleared", async () => {
    const done = await call("POST", `decisions/${ban}/review`, "", { verdict: "justified", note: "  Known scammer " }, BOSS);
    assert.equal(done.status, 200);
    assert.deepEqual([loadReviews(GUILD).get(ban)?.note, loadReviews(GUILD).get(ban)?.reviewedBy], ["Known scammer", BOSS]);
    assert.equal(((await call("GET", "")).json.total as { toReview: number }).toReview, 0);
    await call("POST", `decisions/${ban}/review`, "", { verdict: null, note: "" }, BOSS);
    assert.equal(loadReviews(GUILD).size, 0);
  });
  it("lets staff say what it was really for, from their own list only", async () => {
    assert.equal((await call("POST", `decisions/${ban}/review`, "", { offence: "made_up" })).status, 400);
    await call("POST", `decisions/${ban}/review`, "", { offence: "scam" });
    const { json } = await call("GET", `decisions/${ban}`);
    assert.deepEqual([(json.decision as { offence: string }).offence, (json.decision as { standing: string }).standing], ["scam", "unknown"]);
  });
  it("goes when the case is deleted", async () => {
    await deleteInfraction(GUILD, ban);
    forgetAnalysis(GUILD);
    assert.equal(loadReviews(GUILD).size, 0);
  });
});
