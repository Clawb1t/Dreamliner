import { COLS, ROWS, drop, validColumns, winningLine, type Board, type Piece } from "../../../src/plugins/minigames/formation/rules";

/*
 * Dreamliner's Formation moves, worked out in the page. Easy plays loosely (it takes a win and
 * usually blocks one), Medium looks four moves ahead and Hard seven, with a little randomness among
 * equally good moves so games don't repeat.
 */

export type Difficulty = "easy" | "medium" | "hard";

const ORDER = [3, 2, 4, 1, 5, 0, 6];
const WIN = 1_000_000;

const other = (p: Piece): Piece => (p === 1 ? 2 : 1);

function scoreWindow(a: number, b: number, c: number, d: number, me: Piece): number {
  let mine = 0;
  let theirs = 0;
  for (const v of [a, b, c, d]) {
    if (v === me) mine++;
    else if (v !== 0) theirs++;
  }
  if (mine && theirs) return 0;
  if (mine === 3) return 6;
  if (mine === 2) return 2;
  if (theirs === 3) return -5;
  if (theirs === 2) return -2;
  return 0;
}

/** How good the board looks for `me`: open threes and twos, and pieces in the middle column. */
function evaluate(board: Board, me: Piece): number {
  let score = 0;
  const at = (c: number, r: number) => board[r * COLS + c];
  for (let r = 0; r < ROWS; r++) if (at(3, r) === me) score += 3;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (c + 3 < COLS) score += scoreWindow(at(c, r), at(c + 1, r), at(c + 2, r), at(c + 3, r), me);
      if (r + 3 < ROWS) score += scoreWindow(at(c, r), at(c, r + 1), at(c, r + 2), at(c, r + 3), me);
      if (c + 3 < COLS && r + 3 < ROWS) score += scoreWindow(at(c, r), at(c + 1, r + 1), at(c + 2, r + 2), at(c + 3, r + 3), me);
      if (c + 3 < COLS && r - 3 >= 0) score += scoreWindow(at(c, r), at(c + 1, r - 1), at(c + 2, r - 2), at(c + 3, r - 3), me);
    }
  }
  return score;
}

function ordered(board: Board): number[] {
  const valid = new Set(validColumns(board));
  return ORDER.filter((c) => valid.has(c));
}

function negamax(board: Board, depth: number, alpha: number, beta: number, piece: Piece): number {
  const moves = ordered(board);
  if (!moves.length) return 0;
  for (const col of moves) {
    const i = drop(board, col, piece);
    const won = winningLine(board, i);
    board[i] = 0;
    if (won) return WIN + depth;
  }
  if (depth === 0) return evaluate(board, piece);
  let best = -Infinity;
  for (const col of moves) {
    const i = drop(board, col, piece);
    const score = -negamax(board, depth - 1, -beta, -alpha, other(piece));
    board[i] = 0;
    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return best;
}

/** The column where `piece` wins straight away, if there is one. */
function winningMove(board: Board, piece: Piece): number | null {
  for (const col of ordered(board)) {
    const i = drop(board, col, piece);
    const won = winningLine(board, i);
    board[i] = 0;
    if (won) return col;
  }
  return null;
}

export function chooseMove(start: Board, me: Piece, difficulty: Difficulty, rand: () => number = Math.random): number {
  const board = [...start];
  const moves = ordered(board);
  if (moves.length === 1) return moves[0];
  const win = winningMove(board, me);
  if (win !== null) return win;

  if (difficulty === "easy") {
    const block = winningMove(board, other(me));
    if (block !== null && rand() < 0.75) return block;
    // Leans towards the middle, like a person would.
    const weights = moves.map((c) => 4 - Math.abs(3 - c));
    let roll = rand() * weights.reduce((a, b) => a + b, 0);
    for (let k = 0; k < moves.length; k++) {
      roll -= weights[k];
      if (roll <= 0) return moves[k];
    }
    return moves[0];
  }

  const depth = difficulty === "medium" ? 4 : 7;
  const scored = moves.map((col) => {
    const i = drop(board, col, me);
    const score = -negamax(board, depth - 1, -Infinity, Infinity, other(me));
    board[i] = 0;
    return { col, score };
  });
  const best = Math.max(...scored.map((s) => s.score));
  // Medium sometimes settles for a slightly worse move; Hard only picks among the best.
  const slack = difficulty === "medium" ? 4 : 0;
  const choices = scored.filter((s) => s.score >= best - slack && (best < WIN / 2 || s.score === best));
  return choices[Math.floor(rand() * choices.length)].col;
}
