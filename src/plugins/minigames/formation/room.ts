import { drop, emptyBoard, isFull, winningLine, type Board, type Piece } from "./rules.js";

/*
 * Formation party: a live two-player game in one Discord Activity. Anyone in the channel's game can
 * take one of the two seats; everyone else watches. Each move has a 30-second clock (running out
 * loses the game), standing up mid-game hands the win to the other seat, and "Play again" swaps who
 * goes first. A series score is kept while the same two stay seated.
 *
 * One room per Activity instance, in memory (src/activity/realtime.ts owns the sockets).
 */

export const MOVE_SECONDS = 30;
/** How long a seat is held for someone who drops out of the lobby, in case they're reconnecting. */
const SEAT_HOLD_MS = 20_000;

export type Seat = 0 | 1;
export type FinishReason = "four" | "timeout" | "left" | "draw";
export type SeatPlayer = { id: string; name: string; connected: boolean };

export type FormationView = {
  phase: "lobby" | "playing" | "over";
  seats: (SeatPlayer | null)[];
  board: Board;
  turn: Seat;
  /** When the current move's clock runs out (server time), while playing. */
  deadline: number | null;
  now: number;
  winner: Seat | null;
  line: number[] | null;
  reason: FinishReason | null;
  lastMove: number | null;
  /** Wins for each seat while the same two players stay seated. */
  series: [number, number];
  moves: number;
};

export type FormationResult = { winnerId: string | null; players: { id: string; name: string }[]; board: Board; line: number[] | null; reason: FinishReason; moves: number };

export type FormationDeps = {
  onChange: () => void;
  onFinish?: (result: FormationResult) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class FormationRoom {
  phase: FormationView["phase"] = "lobby";
  seats: (SeatPlayer | null)[] = [null, null];
  board: Board = emptyBoard();
  turn: Seat = 0;
  first: Seat = 0;
  deadline: number | null = null;
  winner: Seat | null = null;
  line: number[] | null = null;
  reason: FinishReason | null = null;
  lastMove: number | null = null;
  series: [number, number] = [0, 0];
  moves = 0;
  private connected = new Map<string, string>();
  private clock: unknown = null;
  private holds = new Map<string, unknown>();

  constructor(
    readonly id: string,
    readonly guildId: string,
    readonly channelId: string,
    private readonly deps: FormationDeps,
  ) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }
  private later(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f: () => void, t: number) => setTimeout(f, t)))(fn, ms);
  }
  private cancel(handle: unknown) {
    if (handle) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(handle);
  }
  dispose() {
    this.cancel(this.clock);
    for (const h of this.holds.values()) this.cancel(h);
    this.holds.clear();
  }

  private seatOf(id: string): Seat | null {
    return this.seats[0]?.id === id ? 0 : this.seats[1]?.id === id ? 1 : null;
  }

  connect(id: string, name: string) {
    this.connected.set(id, name);
    this.cancel(this.holds.get(id));
    this.holds.delete(id);
    const seat = this.seatOf(id);
    if (seat !== null) this.seats[seat] = { id, name, connected: true };
    this.deps.onChange();
  }

  disconnect(id: string) {
    this.connected.delete(id);
    const seat = this.seatOf(id);
    if (seat !== null) {
      this.seats[seat] = { ...this.seats[seat]!, connected: false };
      // Mid-game the move clock deals with it; otherwise free the seat if they don't come back.
      if (this.phase !== "playing") {
        this.holds.set(
          id,
          this.later(() => {
            this.holds.delete(id);
            const still = this.seatOf(id);
            if (still !== null && !this.connected.has(id)) this.vacate(still);
            this.deps.onChange();
          }, SEAT_HOLD_MS),
        );
      }
    }
    this.deps.onChange();
  }

  private vacate(seat: Seat) {
    this.seats[seat] = null;
    this.series = [0, 0];
  }

  sit(id: string, name: string, wanted: unknown): string | null {
    if (this.phase === "playing") return "Wait for this game to finish.";
    if (this.seatOf(id) !== null) return "You're already sitting.";
    const seat: Seat | null = wanted === 0 || wanted === 1 ? wanted : this.seats[0] ? (this.seats[1] ? null : 1) : 0;
    if (seat === null || this.seats[seat]) return "That seat's taken.";
    this.seats[seat] = { id, name, connected: this.connected.has(id) };
    this.series = [0, 0];
    this.deps.onChange();
    return null;
  }

  stand(id: string): string | null {
    const seat = this.seatOf(id);
    if (seat === null) return "You're not sitting.";
    if (this.phase === "playing") {
      this.finish(seat === 0 ? 1 : 0, "left");
    }
    this.vacate(seat);
    this.deps.onChange();
    return null;
  }

  start(id: string): string | null {
    if (this.phase === "playing") return "A game's already on.";
    if (this.seatOf(id) === null) return "Take a seat to start.";
    if (!this.seats[0] || !this.seats[1]) return "Formation needs two players.";
    if (this.phase === "over") this.first = this.first === 0 ? 1 : 0;
    this.board = emptyBoard();
    this.turn = this.first;
    this.winner = null;
    this.line = null;
    this.reason = null;
    this.lastMove = null;
    this.moves = 0;
    this.phase = "playing";
    this.startClock();
    this.deps.onChange();
    return null;
  }

  private startClock() {
    this.cancel(this.clock);
    this.deadline = this.now() + MOVE_SECONDS * 1000;
    const turn = this.turn;
    const moves = this.moves;
    this.clock = this.later(() => {
      if (this.phase !== "playing" || this.turn !== turn || this.moves !== moves) return;
      this.finish(turn === 0 ? 1 : 0, "timeout");
      this.deps.onChange();
    }, MOVE_SECONDS * 1000 + 500);
  }

  move(id: string, col: unknown): string | null {
    if (this.phase !== "playing") return "The game hasn't started.";
    const seat = this.seatOf(id);
    if (seat === null) return "You're watching this one.";
    if (seat !== this.turn) return "It's not your turn.";
    const index = drop(this.board, Number(col), (seat + 1) as Piece);
    if (index < 0) return "That column's full.";
    this.moves++;
    this.lastMove = index;
    const line = winningLine(this.board, index);
    if (line) {
      this.line = line;
      this.finish(seat, "four");
    } else if (isFull(this.board)) {
      this.finish(null, "draw");
    } else {
      this.turn = seat === 0 ? 1 : 0;
      this.startClock();
    }
    this.deps.onChange();
    return null;
  }

  private finish(winner: Seat | null, reason: FinishReason) {
    this.cancel(this.clock);
    this.clock = null;
    this.deadline = null;
    this.phase = "over";
    this.winner = winner;
    this.reason = reason;
    if (winner !== null) this.series[winner]++;
    const players = this.seats.filter((s): s is SeatPlayer => !!s).map((s) => ({ id: s.id, name: s.name }));
    const winnerId = winner === null ? null : (this.seats[winner]?.id ?? null);
    if (players.length === 2) this.deps.onFinish?.({ winnerId, players, board: [...this.board], line: this.line, reason, moves: this.moves });
  }

  /** One message from a player's page. Returns an error to show them, or null. */
  handle(id: string, name: string, msg: Record<string, unknown>): string | null {
    switch (msg.t) {
      case "sit":
        return this.sit(id, name, msg.seat);
      case "stand":
        return this.stand(id);
      case "start":
      case "again":
        return this.start(id);
      case "move":
        return this.move(id, msg.col);
      default:
        return null;
    }
  }

  view(): FormationView {
    return {
      phase: this.phase,
      seats: this.seats.map((s) => (s ? { ...s, connected: this.connected.has(s.id) } : null)),
      board: this.board,
      turn: this.turn,
      deadline: this.deadline,
      now: this.now(),
      winner: this.winner,
      line: this.line,
      reason: this.reason,
      lastMove: this.lastMove,
      series: this.series,
      moves: this.moves,
    };
  }
}
