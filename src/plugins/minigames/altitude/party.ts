import type { AltitudePrompt, Tier } from "./data.js";
import type { Verdict } from "./judge.js";
import { TIERS } from "./game.js";

/*
 * Altitude party mode: a live game for everyone in one Discord Activity. Players take turns naming an
 * answer to the current prompt; each accepted answer passes the turn on. Somewhere in each round a
 * hidden clock runs out: "the gate closes", and whoever is holding the turn loses a seat. Rare
 * answers fill an upgrade meter that wins a seat back. No answer can be used twice in a round. The
 * last player with a seat left wins.
 *
 * One Room per Activity instance, all in memory (src/activity/realtime.ts owns the sockets). The
 * room never sends the gate's real closing time to anyone, only how close it's getting.
 */

export type FuseSetting = "short" | "normal" | "long";
export type RoomPhase = "lobby" | "playing" | "over";

const FUSE_RANGES: Record<FuseSetting, [number, number]> = { short: [12_000, 24_000], normal: [20_000, 38_000], long: [30_000, 52_000] };
export const UPGRADE_AT = 200;
export const MAX_PLAYERS = 12;
const INTERMISSION_MS = 3500;
/** If a valid answer lands after the gate closed while it was being checked, the next player gets this long. */
const LATE_GRACE_MS = 2000;
const FEED_LENGTH = 14;

export type Player = {
  id: string;
  name: string;
  seats: number;
  upgrade: number;
  out: boolean;
  connected: boolean;
  answers: number;
  rareAnswers: number;
};

export type FeedItem =
  | { kind: "answer"; userId: string; text: string; tier: Tier; points: number }
  | { kind: "reject"; userId: string; text: string }
  | { kind: "gate"; userId: string; seatsLeft: number }
  | { kind: "upgrade"; userId: string }
  | { kind: "out"; userId: string }
  | { kind: "round"; prompt: string };

export type RoomView = {
  phase: RoomPhase;
  hostId: string | null;
  settings: { seats: number; fuse: FuseSetting };
  players: Player[];
  /** Players in turn order while playing. */
  order: string[];
  holderId: string | null;
  prompt: string | null;
  round: number;
  /** 0 calm .. 3 final call. */
  urgency: number;
  between: boolean;
  judging: boolean;
  draft: string;
  used: string[];
  feed: FeedItem[];
  winnerId: string | null;
};

export type RoomDeps = {
  judge: (prompt: AltitudePrompt, text: string) => Promise<Verdict>;
  pickPrompt: (exclude: Set<string>) => AltitudePrompt | null;
  record?: (promptId: string, key: string) => Promise<void>;
  onChange: () => void;
  onFinish?: (result: { winnerId: string; players: Player[]; rounds: number }) => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class PartyRoom {
  phase: RoomPhase = "lobby";
  hostId: string | null = null;
  seatsSetting = 3;
  fuse: FuseSetting = "normal";
  players = new Map<string, Player>();
  order: string[] = [];
  holderIndex = 0;
  prompt: AltitudePrompt | null = null;
  usedPrompts = new Set<string>();
  used = new Map<string, string>();
  round = 0;
  gateAt = 0;
  roundStartedAt = 0;
  between = false;
  judging = false;
  draft = "";
  feed: FeedItem[] = [];
  winnerId: string | null = null;
  lastActivity = Date.now();
  private timers = new Set<unknown>();
  private gateTimer: unknown = null;
  private urgencyTimers: unknown[] = [];
  private urgency = 0;

  constructor(
    readonly id: string,
    readonly guildId: string,
    readonly channelId: string,
    private readonly deps: RoomDeps,
  ) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }
  private rand() {
    return this.deps.random?.() ?? Math.random();
  }
  private later(fn: () => void, ms: number): unknown {
    const set = this.deps.setTimer ?? ((f: () => void, t: number) => setTimeout(f, t));
    const handle = set(() => {
      this.timers.delete(handle);
      fn();
    }, ms);
    this.timers.add(handle);
    return handle;
  }
  private cancel(handle: unknown) {
    if (!handle) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(handle);
    this.timers.delete(handle);
  }
  dispose() {
    for (const t of [...this.timers]) this.cancel(t);
  }
  private changed() {
    this.lastActivity = this.now();
    this.deps.onChange();
  }
  private push(item: FeedItem) {
    this.feed.push(item);
    if (this.feed.length > FEED_LENGTH) this.feed.splice(0, this.feed.length - FEED_LENGTH);
  }

  // --- Lobby ------------------------------------------------------------------------------------

  /** A member opened the Activity (or reconnected). */
  connect(id: string, name: string) {
    const p = this.players.get(id);
    if (p) {
      p.connected = true;
      p.name = name;
      this.changed();
    }
  }

  disconnect(id: string) {
    const p = this.players.get(id);
    if (!p) return;
    p.connected = false;
    if (this.phase === "lobby") {
      this.players.delete(id);
      if (this.hostId === id) this.hostId = this.players.keys().next().value ?? null;
    } else if (this.phase === "playing") {
      if (this.hostId === id) this.passHost();
      this.checkForWinner();
      if (this.phase === "playing" && this.holderId() === id && !this.between) this.advance();
    }
    this.changed();
  }

  private passHost() {
    const next = [...this.players.values()].find((p) => p.connected && p.id !== this.hostId);
    this.hostId = next?.id ?? null;
  }

  join(id: string, name: string): string | null {
    if (this.phase !== "lobby") return "Wait for this game to finish, then join the next one.";
    if (this.players.has(id)) return null;
    if (this.players.size >= MAX_PLAYERS) return `This game is full (${MAX_PLAYERS} players).`;
    this.players.set(id, { id, name, seats: this.seatsSetting, upgrade: 0, out: false, connected: true, answers: 0, rareAnswers: 0 });
    if (!this.hostId) this.hostId = id;
    this.changed();
    return null;
  }

  leave(id: string): string | null {
    if (this.phase !== "lobby") return "You can't leave in the middle of a game.";
    this.players.delete(id);
    if (this.hostId === id) this.hostId = this.players.keys().next().value ?? null;
    this.changed();
    return null;
  }

  configure(id: string, settings: { seats?: unknown; fuse?: unknown }): string | null {
    if (id !== this.hostId) return "Only the host can change the settings.";
    if (this.phase !== "lobby") return "Settings can only change between games.";
    if (typeof settings.seats === "number" && [1, 2, 3, 4, 5].includes(settings.seats)) this.seatsSetting = settings.seats;
    if (settings.fuse === "short" || settings.fuse === "normal" || settings.fuse === "long") this.fuse = settings.fuse;
    for (const p of this.players.values()) p.seats = this.seatsSetting;
    this.changed();
    return null;
  }

  start(id: string): string | null {
    if (id !== this.hostId) return "Only the host can start.";
    if (this.phase !== "lobby") return "The game's already going.";
    const ready = [...this.players.values()].filter((p) => p.connected);
    if (ready.length < 2) return "You need at least two players.";
    for (const p of this.players.values()) {
      if (!p.connected) this.players.delete(p.id);
      else Object.assign(p, { seats: this.seatsSetting, upgrade: 0, out: false, answers: 0, rareAnswers: 0 });
    }
    // Random seating.
    this.order = [...this.players.keys()];
    for (let i = this.order.length - 1; i > 0; i--) {
      const j = Math.floor(this.rand() * (i + 1));
      [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
    }
    this.phase = "playing";
    this.round = 0;
    this.usedPrompts.clear();
    this.feed = [];
    this.winnerId = null;
    this.holderIndex = 0;
    this.startRound();
    return null;
  }

  /** Back to the lobby with the same players, after a game ends. */
  again(id: string): string | null {
    if (id !== this.hostId) return "Only the host can start another game.";
    if (this.phase !== "over") return null;
    this.phase = "lobby";
    for (const [pid, p] of this.players) if (!p.connected) this.players.delete(pid);
    for (const p of this.players.values()) Object.assign(p, { seats: this.seatsSetting, upgrade: 0, out: false });
    this.prompt = null;
    this.order = [];
    this.feed = [];
    this.changed();
    return null;
  }

  // --- Rounds -----------------------------------------------------------------------------------

  holderId(): string | null {
    return this.phase === "playing" ? (this.order[this.holderIndex] ?? null) : null;
  }

  private canHold(id: string) {
    const p = this.players.get(id);
    return !!p && !p.out && p.connected;
  }

  private startRound() {
    const prompt = this.deps.pickPrompt(this.usedPrompts);
    if (!prompt) {
      this.finish(this.leader());
      return;
    }
    this.prompt = prompt;
    this.usedPrompts.add(prompt.id);
    this.used.clear();
    this.round++;
    this.between = false;
    this.draft = "";
    if (!this.canHold(this.order[this.holderIndex] ?? "")) this.holderIndex = this.nextIndex(this.holderIndex);
    const [min, max] = FUSE_RANGES[this.fuse];
    this.roundStartedAt = this.now();
    this.setGate(this.roundStartedAt + min + Math.floor(this.rand() * (max - min)));
    this.push({ kind: "round", prompt: prompt.text });
    this.changed();
  }

  private setGate(at: number) {
    this.cancel(this.gateTimer);
    for (const t of this.urgencyTimers) this.cancel(t);
    this.urgencyTimers = [];
    this.gateAt = at;
    this.urgency = 0;
    const total = Math.max(1, at - this.roundStartedAt);
    // Urgency steps at 45%, 70% and 88% of the round, each nudged so it can't be timed exactly.
    [0.45, 0.7, 0.88].forEach((fraction, i) => {
      const jitter = (this.rand() - 0.5) * 0.08;
      const when = this.roundStartedAt + total * (fraction + jitter) - this.now();
      this.urgencyTimers.push(
        this.later(() => {
          this.urgency = Math.max(this.urgency, i + 1);
          this.changed();
        }, Math.max(0, when)),
      );
    });
    this.gateTimer = this.later(() => this.gateCloses(), Math.max(0, at - this.now()));
  }

  private nextIndex(from: number): number {
    for (let step = 1; step <= this.order.length; step++) {
      const i = (from + step) % this.order.length;
      if (this.canHold(this.order[i])) return i;
    }
    return from;
  }

  /** Passes the turn to the next player still in. */
  private advance() {
    this.holderIndex = this.nextIndex(this.holderIndex);
    this.draft = "";
  }

  private gateCloses() {
    if (this.phase !== "playing" || this.between) return;
    if (this.judging) {
      // Wait for the answer being checked: it was given in time.
      this.gateTimer = this.later(() => this.gateCloses(), 150);
      return;
    }
    const loserId = this.holderId();
    for (const t of this.urgencyTimers) this.cancel(t);
    this.urgency = 3;
    if (loserId) {
      const p = this.players.get(loserId)!;
      p.seats -= 1;
      this.push({ kind: "gate", userId: loserId, seatsLeft: Math.max(0, p.seats) });
      if (p.seats <= 0) {
        p.out = true;
        this.push({ kind: "out", userId: loserId });
      }
    }
    this.between = true;
    this.draft = "";
    if (this.checkForWinner()) return;
    this.changed();
    this.later(() => {
      if (this.phase !== "playing") return;
      this.advance();
      this.startRound();
    }, INTERMISSION_MS);
  }

  private stillIn(): Player[] {
    return this.order.map((id) => this.players.get(id)!).filter((p) => p && !p.out && p.connected);
  }

  private leader(): string | null {
    const ranked = [...this.players.values()].sort((a, b) => b.seats - a.seats || b.rareAnswers - a.rareAnswers || b.answers - a.answers);
    return ranked[0]?.id ?? null;
  }

  private checkForWinner(): boolean {
    if (this.phase !== "playing") return false;
    const left = this.stillIn();
    if (left.length <= 1) {
      this.finish(left[0]?.id ?? this.leader());
      return true;
    }
    return false;
  }

  private finish(winnerId: string | null) {
    this.cancel(this.gateTimer);
    for (const t of this.urgencyTimers) this.cancel(t);
    this.phase = "over";
    this.winnerId = winnerId;
    this.between = false;
    this.judging = false;
    this.changed();
    if (winnerId) this.deps.onFinish?.({ winnerId, players: [...this.players.values()], rounds: this.round });
  }

  // --- Turns ------------------------------------------------------------------------------------

  type(id: string, text: string) {
    if (this.phase !== "playing" || this.between || this.holderId() !== id) return;
    const next = text.slice(0, 60);
    if (next === this.draft) return;
    this.draft = next;
    this.changed();
  }

  async answer(id: string, text: string): Promise<string | null> {
    if (this.phase !== "playing" || this.between) return "Wait for the next round.";
    if (this.holderId() !== id) return "It's not your turn.";
    if (this.judging) return null;
    const prompt = this.prompt;
    if (!prompt) return null;
    const submittedAt = this.now();
    if (submittedAt > this.gateAt) return null;
    this.judging = true;
    this.changed();
    let verdict: Verdict;
    try {
      verdict = await this.deps.judge(prompt, text);
    } catch {
      verdict = { ok: false, reason: "busy" };
    }
    this.judging = false;
    // The round may have ended (e.g. the player left) while checking.
    if (this.phase !== "playing" || this.prompt !== prompt || this.holderId() !== id) {
      this.changed();
      return null;
    }
    const shown = text.trim().slice(0, 40);
    if (!verdict.ok) {
      this.push({ kind: "reject", userId: id, text: shown });
      this.changed();
      return verdict.reason === "invalid" ? `"${shown}" doesn't fit.` : verdict.reason === "busy" ? "Couldn't check that one. Try another." : `"${shown}" isn't on the radar.`;
    }
    if (this.used.has(verdict.key)) {
      this.push({ kind: "reject", userId: id, text: shown });
      this.changed();
      return `${this.used.get(verdict.key)} has already been called this round.`;
    }
    this.used.set(verdict.key, verdict.display);
    const points = TIERS[verdict.tier].points;
    const p = this.players.get(id)!;
    p.answers++;
    if (points >= 60) p.rareAnswers++;
    p.upgrade += points;
    this.push({ kind: "answer", userId: id, text: verdict.display, tier: verdict.tier, points });
    if (p.upgrade >= UPGRADE_AT) {
      p.upgrade -= UPGRADE_AT;
      if (p.seats < this.seatsSetting + 1) {
        p.seats++;
        this.push({ kind: "upgrade", userId: id });
      }
    }
    void this.deps.record?.(prompt.id, verdict.key).catch(() => undefined);
    this.advance();
    if (this.now() > this.gateAt) this.setGate(this.now() + LATE_GRACE_MS);
    this.changed();
    return null;
  }

  view(): RoomView {
    return {
      phase: this.phase,
      hostId: this.hostId,
      settings: { seats: this.seatsSetting, fuse: this.fuse },
      players: [...this.players.values()].map((p) => ({ ...p })),
      order: [...this.order],
      holderId: this.holderId(),
      prompt: this.prompt?.text ?? null,
      round: this.round,
      urgency: this.phase === "playing" ? this.urgency : 0,
      between: this.between,
      judging: this.judging,
      draft: this.draft,
      used: [...this.used.values()],
      feed: [...this.feed],
      winnerId: this.winnerId,
    };
  }
}
