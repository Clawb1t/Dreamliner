import type { Guild } from "discord.js";
import type { AutomationTrigger } from "../../../config/schemas/connections.js";
import type { LogEmitMeta } from "../../../core/logging/send.js";

/**
 * What an automation knows about something that happened: {prize} in a message, and `details` in what's
 * sent to another system. Only looked up when an automation is waiting for it.
 */

export type Details = Record<string, unknown>;
export type Named = { id: string; username: string };

const url = (guildId: string, channelId: string | null, messageId?: string | null) => (channelId ? `https://discord.com/channels/${guildId}/${channelId}${messageId ? `/${messageId}` : ""}` : null);
const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
const cut = (text: string | null | undefined, max = 1_000) => (text ? text.slice(0, max) : null);

async function names(guild: Guild, ids: string[]): Promise<Named[]> {
  return Promise.all(ids.slice(0, 50).map(async (id, i) => ({ id, username: (guild.client.users.cache.get(id) ?? (i < 10 ? await guild.client.users.fetch(id).catch(() => null) : null))?.username ?? "" })));
}

export async function giveawayDetails(guild: Guild, id: number): Promise<Details> {
  const { getEntryCount, getGiveaway, listCurrentWinners } = await import("../../giveaways/functions/store.js");
  const giveaway = await getGiveaway(guild.id, id);
  if (!giveaway) return {};
  const rows = await listCurrentWinners(id);
  const people = await names(guild, rows.map((row) => row.userId));
  const winners = people.map((person) => ({ ...person, claimed: rows.find((row) => row.userId === person.id)?.status === "claimed" }));
  return {
    giveaway_id: id, prize: giveaway.prize, title: cut(giveaway.title), status: giveaway.status, url: url(guild.id, giveaway.channelId, giveaway.messageId),
    entries: await getEntryCount(id), ends_at: iso(giveaway.endsAt), claim_minutes: giveaway.claimWindowMinutes, winner_count: winners.length, winners,
  };
}

const idIn = (meta: LogEmitMeta, key: string): number | null => {
  const id = (meta.payload as Record<string, unknown> | undefined)?.[key];
  return typeof id === "number" ? id : null;
};

export async function detailsOf(guild: Guild, meta: LogEmitMeta): Promise<Details> {
  const giveawayId = idIn(meta, "giveawayId");
  if (giveawayId) return giveawayDetails(guild, giveawayId);
  const ticketId = idIn(meta, "ticketId");
  if (ticketId) {
    const { getTicket } = await import("../../tickets/functions/tickets.js");
    const ticket = await getTicket(guild.id, ticketId);
    if (!ticket) return {};
    const [opener] = await names(guild, [ticket.openerId]);
    return { ticket: ticket.number, ticket_id: ticket.id, opener, status: ticket.status, reason: cut(ticket.closeReason), closed_by: ticket.closedBy, opened_at: iso(ticket.createdAt), url: url(guild.id, ticket.threadId ?? ticket.channelId) };
  }
  const suggestionId = idIn(meta, "suggestionId");
  if (suggestionId) {
    const { getSuggestionById } = await import("../../suggestions/functions/store.js");
    const suggestion = await getSuggestionById(suggestionId);
    if (!suggestion || suggestion.guildId !== guild.id) return {};
    // Someone who asked not to be named isn't, anywhere it's sent.
    const author = suggestion.anonymous ? null : (await names(guild, [suggestion.authorId]))[0];
    return { suggestion: suggestion.suggestionNumber, text: cut(suggestion.content, 2_000), author, anonymous: suggestion.anonymous, status: suggestion.status, reason: cut(suggestion.denialReason), url: url(guild.id, suggestion.feedChannelId, suggestion.feedMessageId) };
  }
  if (meta.caseId && meta.eventType.startsWith("case_")) {
    const { getInfraction } = await import("../../infraction/functions/infractions.js");
    const record = await getInfraction(guild.id, meta.caseId);
    return record ? { case_id: record.id, type: record.type, reason: cut(record.reason), staff_id: record.modId } : {};
  }
  return meta.caseId ? { case_id: meta.caseId } : {};
}

const NOBODY = { id: "123456789012345678", username: "example" };
const GIVEAWAY = { giveaway_id: 12, prize: "Nitro", title: "Summer giveaway", status: "ended", url: "https://discord.com/channels/1/2/3", entries: 148, ends_at: "2026-07-01T18:00:00.000Z", claim_minutes: 1440, winner_count: 1, winners: [{ ...NOBODY, claimed: false }] };
const TICKET = { ticket: 31, ticket_id: 31, opener: NOBODY, status: "open", reason: null, closed_by: null, opened_at: "2026-07-01T18:00:00.000Z", url: "https://discord.com/channels/1/2" };
const SUGGESTION = { suggestion: 7, text: "Add a photo channel", author: NOBODY, anonymous: false, status: "approved", reason: null, url: "https://discord.com/channels/1/2/3" };
/** What the details look like, for tests from the dashboard and for the documentation. */
export const SAMPLES: Partial<Record<AutomationTrigger, Details>> = {
  giveaway_start: { ...GIVEAWAY, status: "active", winner_count: 0, winners: [] },
  giveaway_end: GIVEAWAY,
  giveaway_claim: { ...GIVEAWAY, winners: [{ ...NOBODY, claimed: true }], claimed_by: NOBODY },
  ticket_open: TICKET,
  ticket_close: { ...TICKET, status: "closed", reason: "Sorted", closed_by: NOBODY.id },
  suggestion: { ...SUGGESTION, status: "awaiting_review" },
  suggestion_approved: SUGGESTION,
  suggestion_denied: { ...SUGGESTION, status: "denied", reason: "We have one already" },
  case: { case_id: 204, type: "mute", reason: "Spam", staff_id: NOBODY.id },
};
