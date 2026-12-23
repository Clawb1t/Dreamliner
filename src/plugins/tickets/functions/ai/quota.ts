import {
  TICKET_AI_FREE_DAILY_BACKGROUND,
  TICKET_AI_FREE_DAILY_REPLIES,
  TICKET_AI_ONE_DAILY_BACKGROUND,
  TICKET_AI_ONE_DAILY_REPLIES,
} from "../../../../config/schemas/ticketAi.js";
import { hasPremium } from "../../../../core/premiumStatus.js";
import { getUsage, refundUsage, takeUsage, usageDay } from "./store.js";

/**
 * Daily limits for the AI Responder: 20 replies a day, or 1000 with Premium (per UTC day).
 * Background work (Autotrain, learning from staff) has its own smaller budget so it never eats
 * into the replies members see.
 */

export { hasPremium as guildHasOne };

export function dailyLimits(oneActive: boolean): { replies: number; background: number } {
  return oneActive
    ? { replies: TICKET_AI_ONE_DAILY_REPLIES, background: TICKET_AI_ONE_DAILY_BACKGROUND }
    : { replies: TICKET_AI_FREE_DAILY_REPLIES, background: TICKET_AI_FREE_DAILY_BACKGROUND };
}

/** Start of the next UTC day: when the daily counts reset. */
export function nextResetAt(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export type UsageSummary = {
  oneActive: boolean;
  day: string;
  replies: { used: number; limit: number };
  background: { used: number; limit: number };
  escalations: number;
  resolved: number;
  resetsAt: string;
};

export async function usageSummary(guildId: string): Promise<UsageSummary> {
  const oneActive = await hasPremium(guildId);
  const limits = dailyLimits(oneActive);
  const day = usageDay();
  const usage = getUsage(guildId, day);
  return {
    oneActive,
    day,
    replies: { used: usage.replies, limit: limits.replies },
    background: { used: usage.background, limit: limits.background },
    escalations: usage.escalations,
    resolved: usage.resolved,
    resetsAt: nextResetAt().toISOString(),
  };
}

/** Takes one of today's replies; false when the server is out for the day. */
export async function takeReply(guildId: string): Promise<boolean> {
  return takeUsage(guildId, "replies", dailyLimits(await hasPremium(guildId)).replies);
}

export async function takeBackground(guildId: string): Promise<boolean> {
  return takeUsage(guildId, "background", dailyLimits(await hasPremium(guildId)).background);
}

export { refundUsage };
