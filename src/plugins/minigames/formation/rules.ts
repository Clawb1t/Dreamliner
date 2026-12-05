/*
 * Formation's rules: four in a row on a 7 x 6 grid. Pieces drop to the lowest free space in a
 * column; four of one colour in a line (across, up or diagonally) wins. Shared by the bot's live
 * room and the Activity page (which also plays Dreamliner's moves), so it imports nothing.
 *
 * The board is 42 cells, index = row * COLS + col, row 0 at the bottom. 0 is empty, 1 and 2 are the
 * two players.
 */

export const COLS = 7;
export const ROWS = 6;
export type Piece = 1 | 2;
export type Board = number[];

export const emptyBoard = (): Board => new Array<number>(COLS * ROWS).fill(0);

/** The row a piece dropped in `col` would land on, or -1 if the column is full. */
export function landingRow(board: Board, col: number): number {
  if (!Number.isInteger(col) || col < 0 || col >= COLS) return -1;
  for (let row = 0; row < ROWS; row++) if (board[row * COLS + col] === 0) return row;
  return -1;
}

/** Drops a piece, changing the board. Returns the cell it landed in, or -1. */
export function drop(board: Board, col: number, piece: Piece): number {
  const row = landingRow(board, col);
  if (row < 0) return -1;
  const index = row * COLS + col;
  board[index] = piece;
  return index;
}

export function validColumns(board: Board): number[] {
  const out: number[] = [];
  for (let col = 0; col < COLS; col++) if (board[(ROWS - 1) * COLS + col] === 0) out.push(col);
  return out;
}

export const isFull = (board: Board) => validColumns(board).length === 0;

const DIRECTIONS: [number, number][] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

/** The cells of a line of four (or more) through `index`, if the piece there made one. */
export function winningLine(board: Board, index: number): number[] | null {
  const piece = board[index];
  if (!piece) return null;
  const col = index % COLS;
  const row = Math.floor(index / COLS);
  for (const [dc, dr] of DIRECTIONS) {
    const line = [index];
    for (const sign of [1, -1]) {
      let c = col + dc * sign;
      let r = row + dr * sign;
      while (c >= 0 && c < COLS && r >= 0 && r < ROWS && board[r * COLS + c] === piece) {
        line.push(r * COLS + c);
        c += dc * sign;
        r += dr * sign;
      }
    }
    if (line.length >= 4) return line.sort((a, b) => a - b);
  }
  return null;
}
