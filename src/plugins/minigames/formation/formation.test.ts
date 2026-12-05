import { test } from "node:test";
import assert from "node:assert/strict";
import { COLS, drop, emptyBoard, isFull, landingRow, validColumns, winningLine } from "./rules.js";
import { FormationRoom, MOVE_SECONDS, type FormationResult } from "./room.js";
import { chooseMove } from "../../../../activity/src/games/formationAi.js";

test("pieces stack from the bottom and full columns refuse", () => {
  const b = emptyBoard();
  assert.equal(drop(b, 3, 1), 3);
  assert.equal(drop(b, 3, 2), COLS + 3);
  for (let i = 0; i < 4; i++) drop(b, 3, 1);
  assert.equal(landingRow(b, 3), -1);
  assert.equal(drop(b, 3, 1), -1);
  assert.ok(!validColumns(b).includes(3));
  assert.equal(drop(b, 9, 1), -1);
});

test("finds lines across, up and both diagonals", () => {
  const across = emptyBoard();
  let last = -1;
  for (const c of [0, 1, 2, 3]) last = drop(across, c, 1);
  assert.deepEqual(winningLine(across, last)?.sort((a, b) => a - b), [0, 1, 2, 3]);

  const up = emptyBoard();
  for (let i = 0; i < 4; i++) last = drop(up, 5, 2);
  assert.equal(winningLine(up, last)?.length, 4);

  // Rising diagonal: 0,0 1,1 2,2 3,3
  const diag = emptyBoard();
  const fill = [[], [2], [2, 2], [2, 2, 2]];
  for (let c = 0; c < 4; c++) {
    for (const p of fill[c]) drop(diag, c, p as 1 | 2);
    last = drop(diag, c, 1);
  }
  assert.equal(winningLine(diag, last)?.length, 4);

  const three = emptyBoard();
  for (const c of [0, 1, 2]) last = drop(three, c, 1);
  assert.equal(winningLine(three, last), null);
});

test("a full board with no line is a draw board", () => {
  const b = emptyBoard();
  // Columns in pairs of 2 stacked as 1,1,2,2,1,1 shifting by column so no four line up.
  const pattern = [1, 1, 2, 2, 1, 1];
  for (let c = 0; c < COLS; c++) for (let r = 0; r < 6; r++) drop(b, c, (c % 2 === 0 ? pattern[r] : 3 - pattern[r]) as 1 | 2);
  assert.ok(isFull(b));
});

function room() {
  let now = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let id = 1;
  const results: FormationResult[] = [];
  const r = new FormationRoom("i", "g", "c", {
    onChange: () => undefined,
    onFinish: (res) => results.push(res),
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn, id: id++ };
      timers.push(t);
      return t.id;
    },
    clearTimer: (h) => (timers = timers.filter((t) => t.id !== h)),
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
  r.connect("a", "Ann");
  r.connect("b", "Ben");
  return { r, advance, results };
}

test("two players sit, take turns and a line wins", () => {
  const { r, results } = room();
  assert.equal(r.start("a"), "Take a seat to start.");
  r.sit("a", "Ann", 0);
  assert.equal(r.start("a"), "Formation needs two players.");
  assert.equal(r.sit("b", "Ben", 0), "That seat's taken.");
  r.sit("b", "Ben", null);
  assert.equal(r.start("b"), null);
  assert.equal(r.move("b", 0), "It's not your turn.");
  for (const c of [0, 1, 0, 1, 0, 1]) assert.equal(r.move(r.turn === 0 ? "a" : "b", c), null);
  r.move("a", 0);
  assert.equal(r.phase, "over");
  assert.equal(results[0].winnerId, "a");
  assert.equal(results[0].reason, "four");
  assert.deepEqual(r.series, [1, 0]);
  // Play again swaps who goes first.
  r.start("a");
  assert.equal(r.turn, 1);
});

test("running out the clock or standing up forfeits", () => {
  const { r, advance, results } = room();
  r.sit("a", "Ann", 0);
  r.sit("b", "Ben", 1);
  r.start("a");
  r.move("a", 3);
  advance(MOVE_SECONDS * 1000 + 600);
  assert.equal(results[0].winnerId, "a");
  assert.equal(results[0].reason, "timeout");

  r.start("a");
  r.stand(r.turn === 0 ? "a" : "b");
  assert.equal(results[1].reason, "left");
  assert.equal(r.move("a", 0), "The game hasn't started.");
});

test("Dreamliner takes a win and blocks a loss", () => {
  const win = emptyBoard();
  for (const c of [0, 1, 2]) drop(win, c, 2);
  for (const c of [0, 1, 2]) drop(win, c, 1);
  assert.equal(chooseMove(win, 2, "hard"), 3);

  const block = emptyBoard();
  for (const c of [4, 4, 4]) drop(block, c, 1);
  drop(block, 0, 2);
  drop(block, 6, 2);
  for (const d of ["medium", "hard"] as const) assert.equal(chooseMove(block, 2, d), 4, d);
});
