import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { resolveSiteUrl } from "../bridge/env.js";
import { publicLeaderboardUrl } from "./publicLeaderboard.js";

/** Official website origin — follows DREAMLINER_ENV (local vs prod). */
export function getSiteUrl(): string {
  return resolveSiteUrl();
}

/** @deprecated Prefer getSiteUrl() — kept for call sites that import a constant. */
export const SITE_URL = resolveSiteUrl();

/** The website's help centre (the old /docs pages redirect here). */
export function getDocsUrl(): string {
  return `${resolveSiteUrl()}/helpcenter`;
}

/** Old docs paths that have a direct guide; everything else opens the guides home. */
const GUIDE_FOR_DOCS_PATH: Record<string, string> = {
  "getting-started": "getting-started/add-dreamliner",
  permissions: "getting-started/staff-permissions",
  "terms-of-service": "legal/terms-of-service",
  "privacy-policy": "legal/privacy-policy",
};

export function getEditorUrl(): string {
  return `${resolveSiteUrl()}/dashboard`;
}

export function getDashboardUrl(): string {
  return `${resolveSiteUrl()}/dashboard`;
}

/** Public server page on the website. */
export function getGuildServerPageUrl(guildId: string): string {
  return `${resolveSiteUrl()}/server/${guildId}`;
}

/** Public appeals page for a guild, optionally opened on one infraction. */
export function getAppealsUrl(guildId: string, caseId?: number | null): string {
  return `${resolveSiteUrl()}/server/${guildId}/appeals${caseId ? `?case=${caseId}` : ""}`;
}

/** The appellant's own status page for one appeal. */
export function getAppealStatusUrl(guildId: string, appealId: number): string {
  return `${resolveSiteUrl()}/server/${guildId}/appeals/${appealId}`;
}

/** The dashboard's View Appeals page, optionally opened on one appeal. */
export function getGuildAppealsDashboardUrl(guildId: string, appealId?: number | null): string {
  return `${resolveSiteUrl()}/dashboard/${guildId}?section=appeals${appealId ? `&appeal=${appealId}` : ""}`;
}

/** Web transcript of a closed ticket (access is checked on the page: participants and staff only). */
export function getTicketTranscriptUrl(guildId: string, transcriptId: string): string {
  return `${resolveSiteUrl()}/server/${guildId}/tickets/transcript/${encodeURIComponent(transcriptId)}`;
}

/** A member's identity card for one server (Member Identity; only that server's members can open it). */
export function getIdentityCardUrl(guildId: string, userId: string): string {
  return `${resolveSiteUrl()}/identity/${guildId}/${userId}`;
}

/** Public Passport verification page for a guild. */
export function getPassportUrl(guildId: string): string {
  return `${resolveSiteUrl()}/passport/${guildId}`;
}

/** Team Control's web clock-in kiosk for a guild (staff sign in with Discord to run their shift). */
export function getTeamKioskUrl(guildId: string): string {
  return `${resolveSiteUrl()}/kiosk/${guildId}`;
}

/** Guild-scoped dashboard (config editor for one server). */
export function getGuildDashboardUrl(guildId: string): string {
  return `${resolveSiteUrl()}/dashboard/${guildId}`;
}

/** Guild dashboard opened on the Stats section. */
export function getGuildStatsDashboardUrl(guildId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=stats`;
}

/** Guild dashboard opened on the Logs section. */
export function getGuildLogsDashboardUrl(guildId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=logs`;
}

/** A positive integer id, or null for anything else (so a bad id never ends up in a link). */
function positiveId(id: number | string | null | undefined): string | null {
  if (id == null) return null;
  const text = String(id).trim();
  return /^\d{1,12}$/.test(text) && Number(text) > 0 ? text : null;
}

/** Guild dashboard opened on the moderation Cases section, optionally with one case open. */
export function getGuildCasesDashboardUrl(guildId: string, caseId?: number | null): string {
  const id = positiveId(caseId);
  return `${getGuildDashboardUrl(guildId)}?section=cases${id ? `&case=${id}` : ""}`;
}

/** Guild dashboard opened on Cases, filtered to everyone in one /multi command. */
export function getGuildCaseBatchDashboardUrl(guildId: string, batchId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=cases&batch=${encodeURIComponent(batchId)}`;
}

/** Guild dashboard opened on View Tickets, optionally with one ticket open. */
export function getGuildTicketsDashboardUrl(guildId: string, ticketId?: number | string | null): string {
  const id = positiveId(ticketId);
  return `${getGuildDashboardUrl(guildId)}?section=tickets${id ? `&ticket=${id}` : ""}`;
}

/** Guild dashboard opened on the Incidents page, optionally with one incident open. */
export function getGuildIncidentsDashboardUrl(guildId: string, incidentId?: number | string | null): string {
  const id = positiveId(incidentId);
  return `${getGuildDashboardUrl(guildId)}?section=incidents${id ? `&incident=${id}` : ""}`;
}

/** Staff-only Member 360 hub on the dashboard: everything this server knows about one member. */
export function getGuildMemberHubUrl(guildId: string, userId: string): string {
  const id = /^\d{17,20}$/.test(userId) ? userId : "";
  return `${getGuildDashboardUrl(guildId)}?section=member${id ? `&user=${id}` : ""}`;
}

/** Guild dashboard opened on the Commands plugin page. */
export function getGuildCommandsDashboardUrl(guildId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=plugin:dream_commands`;
}

/** Guild dashboard opened on the Social Notifications plugin page. */
export function getGuildSocialDashboardUrl(guildId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=plugin:social`;
}

/** Guild dashboard opened on the Bluesky plugin page. */
export function getGuildBlueskyDashboardUrl(guildId: string): string {
  return `${getGuildDashboardUrl(guildId)}?section=plugin:bluesky`;
}

/** Per-guild "Spotify-style" web music player - queue tracks, see album art, control playback. */
export function getGuildMusicPlayerUrl(guildId: string): string {
  return `${resolveSiteUrl()}/dashboard/${guildId}/music`;
}

/** Account page's Voice tab — lets a member preview and pick from every installed TTS voice. */
export function getAccountVoiceUrl(): string {
  return `${resolveSiteUrl()}/account?tab=voice`;
}

/** Account page's Connections tab, where a member connects their Bluesky account. */
export function getAccountConnectionsUrl(): string {
  return `${resolveSiteUrl()}/account?tab=connections`;
}

/** Settings › Billing › Earn Premium, where credits from votes buy days of Premium (was /store). */
export function getStoreUrl(): string {
  return `${resolveSiteUrl()}/?settings=billing/earn-premium`;
}

/** Same page: Premium days are the only thing credits buy, so there's no per-product link. */
export function getStoreProductUrl(_productId: string): string {
  return getStoreUrl();
}

/** Old name, from when the store was a tab on the account page. Same link as getStoreUrl(). */
export function getAccountStoreUrl(): string {
  return getStoreUrl();
}

/** Dreamliner Wrapped, the yearly recap (sign-in required; redirects to the current edition). */
export function getWrappedUrl(): string {
  return `${resolveSiteUrl()}/wrapped`;
}

/** Dreamliner Clips gallery — clips a member captured, and clips they appear in. */
export function getClipsGalleryUrl(): string {
  return `${resolveSiteUrl()}/clips`;
}

/** A single clip's public/shareable page. */
export function getClipUrl(clipId: string): string {
  return `${resolveSiteUrl()}/clips/${clipId}`;
}

export function getGlobalStatsUrl(): string {
  return `${resolveSiteUrl()}/stats`;
}

/** A user's public profile page on the site. */
export function getPublicProfileUrl(userId: string): string {
  return `${resolveSiteUrl()}/profile/${userId}`;
}

export function getGlobalLeaderboardUrl(): string {
  return `${resolveSiteUrl()}/leaderboard/global`;
}

export function getStatusUrl(): string {
  return `${resolveSiteUrl()}/status`;
}

export function getInviteUrl(): string {
  return `${resolveSiteUrl()}/invite`;
}

/** @deprecated Prefer getDocsUrl(). */
export const DOCS_URL = getDocsUrl();
/** @deprecated Prefer getEditorUrl(). */
export const EDITOR_URL = getEditorUrl();

export const SUPPORT_URL = "https://discord.gg/cGzfZbtrpR";

/** Dreamliner's top.gg vote page itself (not the bot listing), for every "vote" button and link. */
export const VOTE_URL = "https://top.gg/bot/1524053555114151946/vote";

/** @deprecated Prefer DOCS_URL — kept for call sites that still resolve a base. */
export const DEFAULT_DOCS_URL = DOCS_URL;

export function resolveDocsUrl(): string {
  return getDocsUrl();
}

/** A guides URL for a legacy docs path (help maps still use `plugins/x.md` style paths). */
export function docsPageUrl(page: string, base = getDocsUrl()): string {
  const clean = page
    .replace(/\.md$/i, "")
    .replace(/^\//, "")
    .replace(/\/$/, "");
  const root = base.replace(/\/$/, "");
  const guide = GUIDE_FOR_DOCS_PATH[clean];
  return guide ? `${root}/${guide}` : root;
}

export function linkButton(label: string, url: string): ButtonBuilder {
  return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
}

export function siteLinkRow(
  ...buttons: Array<{ label: string; url: string }>
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...buttons.slice(0, 5).map((b) => linkButton(b.label, b.url)),
  );
}

export function supportLinkRow(): ActionRowBuilder<ButtonBuilder> {
  return siteLinkRow({ label: "Support server", url: SUPPORT_URL });
}

export function configEditorLinkRow(guildId?: string): ActionRowBuilder<ButtonBuilder> {
  return siteLinkRow(
    { label: "Dashboard", url: guildId ? getGuildDashboardUrl(guildId) : getDashboardUrl() },
    { label: "Guides", url: docsPageUrl("getting-started") },
  );
}

export function configEditorWithSupportRow(guildId?: string): ActionRowBuilder<ButtonBuilder> {
  return siteLinkRow(
    { label: "Dashboard", url: guildId ? getGuildDashboardUrl(guildId) : getDashboardUrl() },
    { label: "Guides", url: docsPageUrl("getting-started") },
    { label: "Support server", url: SUPPORT_URL },
  );
}

/** Link row for stats replies: dashboard + public leaderboards. */
export function statsDashboardLinkRow(guildId: string): ActionRowBuilder<ButtonBuilder> {
  const publicLb = publicLeaderboardUrl(guildId);
  const buttons: Array<{ label: string; url: string }> = [
    { label: "Server dashboard", url: getGuildStatsDashboardUrl(guildId) },
    { label: "Global stats", url: getGlobalStatsUrl() },
    { label: "Global leaderboard", url: getGlobalLeaderboardUrl() },
  ];
  if (publicLb) buttons.splice(1, 0, { label: "Public leaderboard", url: publicLb });
  return siteLinkRow(...buttons.slice(0, 5));
}

/** The dashboard's Consistency page, optionally opened on one case. */
export function getGuildConsistencyDashboardUrl(guildId: string, caseId?: number | null): string {
  const id = positiveId(caseId);
  return `${getGuildDashboardUrl(guildId)}?section=${encodeURIComponent("plugin:consistency/decisions")}${id ? `&decision=${id}` : ""}`;
}

/** The dashboard's quarantine list, optionally opened on one quarantine. */
export function getGuildQuarantineDashboardUrl(guildId: string, quarantineId?: number | string | null): string {
  const id = positiveId(quarantineId);
  return `${getGuildDashboardUrl(guildId)}?section=quarantine${id ? `&quarantine=${id}` : ""}`;
}
