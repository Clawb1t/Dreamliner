/**
 * The Community Health Index score: five parts, each 0 to 100, averaged by weight. Pure maths, so
 * the same inputs always give the same score and every number on the page can be traced back.
 *
 * A part with nothing to measure (raid detection is off, no messages) is left out of the
 * average and shown as not measured, never counted as a pass.
 */

export type HealthTotals = {
  scanned: number;
  insults: number;
  slurs: number;
  threats: number;
  harassment: number;
  kind: number;
};

export type HealthInputs = {
  tone: HealthTotals;
  raids: number;
  /** False when no raid detection is on, so "no raids" would mean nothing. */
  raidsTracked: boolean;
  /** Warnings, mutes, kicks and bans, overturned ones left out. */
  actions: number;
  actionsTracked: boolean;
  /** Messages sent in the same days as `actions`. */
  messages: number;
  spanDays: number;
};

export const HEALTH_PARTS = ["toxicity", "harassment", "respect", "raids", "moderation"] as const;
export type HealthPartId = (typeof HEALTH_PARTS)[number];
export type HealthPart = { id: HealthPartId; score: number | null; weight: number };
export type HealthBand = "healthy" | "fair" | "strained" | "critical";
export type HealthScore = { score: number | null; band: HealthBand | null; parts: HealthPart[] };

export const HEALTH_WEIGHTS: Record<HealthPartId, number> = { toxicity: 30, harassment: 30, respect: 15, raids: 15, moderation: 10 };

/**
 * Scores start from the first message. Until this many have been read, rates are worked out as if
 * there were this many, so one insult in a quiet week doesn't read as a server in crisis.
 */
export const STEADY_MESSAGES = 200;
/** The same idea for respect: hostile messages are weighed against at least this many. */
const STEADY_RESPECT_SIGNALS = 10;
/** Short ranges count raids as if over this many days, so one raid in a week isn't a zero. */
const RAID_PERIOD_DAYS = 30;

/** 100 at none, falling away as the rate grows. `tolerance` is the rate that scores about 37. */
const decay = (rate: number, tolerance: number) => Math.round(100 * Math.exp(-rate / tolerance));

export const perThousand = (count: number, total: number) => (total > 0 ? (count / total) * 1000 : 0);

export function hostileCount(t: Pick<HealthTotals, "insults" | "slurs" | "threats">): number {
  return t.insults + t.slurs + t.threats;
}

export function healthBand(score: number): HealthBand {
  if (score >= 80) return "healthy";
  if (score >= 60) return "fair";
  if (score >= 40) return "strained";
  return "critical";
}

export function scoreHealth(input: HealthInputs): HealthScore {
  const { tone } = input;
  const read = tone.scanned > 0;
  const scanned = Math.max(tone.scanned, STEADY_MESSAGES);
  const hostile = hostileCount(tone);
  // Slurs weigh double and threats triple.
  const weighted = tone.insults + tone.slurs * 2 + tone.threats * 3;
  const aimed = tone.harassment + tone.threats * 2;
  const signals = hostile + tone.kind;

  const scores: Record<HealthPartId, number | null> = {
    toxicity: read ? decay(perThousand(weighted, scanned), 25) : null,
    harassment: read ? decay(perThousand(aimed, scanned), 10) : null,
    respect: signals > 0 ? Math.round((1 - hostile / Math.max(signals, STEADY_RESPECT_SIGNALS)) * 100) : null,
    raids: input.raidsTracked ? decay((input.raids / Math.max(input.spanDays, RAID_PERIOD_DAYS)) * RAID_PERIOD_DAYS, 2.5) : null,
    moderation: input.actionsTracked && input.messages > 0 ? decay(perThousand(input.actions, Math.max(input.messages, STEADY_MESSAGES)), 15) : null,
  };
  const parts = HEALTH_PARTS.map((id) => ({ id, score: scores[id], weight: HEALTH_WEIGHTS[id] }));
  if (!read) return { score: null, band: null, parts };

  const measured = parts.filter((part): part is HealthPart & { score: number } => part.score != null);
  const weight = measured.reduce((sum, part) => sum + part.weight, 0);
  const score = Math.round(measured.reduce((sum, part) => sum + part.score * part.weight, 0) / weight);
  return { score, band: healthBand(score), parts };
}

/** Joins flagged within this long of each other are one raid. */
const RAID_GAP_MS = 10 * 60_000;

export type RaidEvent = { at: number; userId: string | null };
export type Raid = { startedAt: number; endedAt: number; members: number };

/** Automod flags every joiner in a burst: groups those flags back into separate raids. */
export function groupRaids(events: readonly RaidEvent[]): Raid[] {
  const raids: Array<{ startedAt: number; endedAt: number; users: Set<string> }> = [];
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    const last = raids.at(-1);
    if (last && event.at - last.endedAt <= RAID_GAP_MS) last.endedAt = event.at;
    else raids.push({ startedAt: event.at, endedAt: event.at, users: new Set() });
    if (event.userId) raids.at(-1)!.users.add(event.userId);
  }
  return raids.map(({ users, ...raid }) => ({ ...raid, members: users.size }));
}

export type OffenderCounts = { insults: number; slurs: number; threats: number; harassment: number; actions: number };

/** Ranks members by how serious their messages were, plus what staff have already acted on. */
export function offenderPoints(c: OffenderCounts): number {
  return c.insults + c.slurs * 2 + c.threats * 4 + c.harassment * 2 + c.actions * 3;
}
