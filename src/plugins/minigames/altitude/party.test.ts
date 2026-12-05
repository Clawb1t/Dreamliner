import { test } from "node:test";
import assert from "node:assert/strict";
import { PartyRoom } from "./party.js";
import { promptById } from "./data.js";
import type { Verdict } from "./judge.js";

/** A room on a fake clock: timers only fire when `advance` moves time past them. */
function setup() {
  let now = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const finished: string[] = [];
  const prompts = ["fruit", "weather", "fruit", "weather"].map((id) => promptById(id)!);
  let dealt = 0;
  const room = new PartyRoom("i", "g", "c", {
    judge: async (_p, text): Promise<Verdict> => (text === "nope" ? { ok: false, reason: "invalid" } : { ok: true, key: text.toLowerCase(), display: text, tier: text.startsWith("rare") ? "space" : "runway" }),
    pickPrompt: () => prompts[dealt++ % prompts.length],
    onChange: () => undefined,
    onFinish: (r) => finished.push(r.winnerId),
    now: () => now,
    random: () => 0,
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn, id: nextId++ };
      timers.push(t);
      return t.id;
    },
    clearTimer: (id) => (timers = timers.filter((t) => t.id !== id)),
  });
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = end;
  };
  return { room, advance, finished };
}

test("lobby: host, join limits and starting", () => {
  const { room } = setup();
  assert.equal(room.join("a", "A"), null);
  assert.equal(room.hostId, "a");
  assert.equal(room.start("a"), "You need at least two players.");
  room.join("b", "B");
  assert.equal(room.start("b"), "Only the host can start.");
  assert.equal(room.start("a"), null);
  assert.equal(room.phase, "playing");
});

test("answers pass the turn; repeats and wrong turns are refused", async () => {
  const { room } = setup();
  room.join("a", "A");
  room.join("b", "B");
  room.start("a");
  const first = room.holderId()!;
  const second = first === "a" ? "b" : "a";
  assert.equal(await room.answer(second, "Apple"), "It's not your turn.");
  assert.equal(await room.answer(first, "Apple"), null);
  assert.equal(room.holderId(), second);
  assert.match((await room.answer(second, "apple")) ?? "", /already been called/);
  assert.match((await room.answer(second, "nope")) ?? "", /doesn't fit/);
  assert.equal(room.holderId(), second);
});

test("the gate takes a seat from whoever holds the turn, and the last one in wins", () => {
  const { room, advance, finished } = setup();
  room.join("a", "A");
  room.join("b", "B");
  room.configure("a", { seats: 1 });
  room.start("a");
  const loser = room.holderId()!;
  advance(60_000);
  assert.equal(room.phase, "over");
  assert.equal(room.players.get(loser)!.out, true);
  assert.deepEqual(finished, [loser === "a" ? "b" : "a"]);
});

test("rare answers fill the upgrade meter and win a seat back", async () => {
  const { room } = setup();
  room.join("a", "A");
  room.join("b", "B");
  room.start("a");
  const first = room.holderId()!;
  const p = room.players.get(first)!;
  p.seats = 2;
  await room.answer(first, "rare");
  const other = room.holderId()!;
  await room.answer(other, "x1");
  await room.answer(first, "rare2");
  // Two Edge of space answers (100 each) reach the 200 mark: one seat back, meter reset.
  assert.equal(p.seats, 3);
  assert.equal(p.upgrade, 0);
  assert.equal(p.rareAnswers, 2);
});
