/** The parts of a backup that can be restored on their own, and who may restore each. */
import { PermissionFlagsBits, type Guild } from "discord.js";
import { joinList, missingActorPermissions, permissionLabel, type ActorInfo, type PermName } from "../actorPermissions.js";
import type { SAStepId } from "../serverAutopilot/types.js";
import type { ContentKey } from "./contents.js";

export const RESTORE_PARTS = ["structure", "server", "expressions", "automod", "events", "members", "bans"] as const;
export type RestorePart = (typeof RESTORE_PARTS)[number];

export const PART_CONTENTS: Record<Exclude<RestorePart, "structure">, readonly ContentKey[]> = {
  server: ["server"],
  expressions: ["emojis", "stickers", "sounds"],
  automod: ["automod"],
  events: ["events"],
  members: ["members"],
  bans: ["bans"],
};

/** What Discord asks for to do each by hand. The member restoring and Dreamliner both need it. */
const NEEDS: Record<RestorePart, readonly PermName[]> = {
  structure: ["ManageRoles", "ManageChannels"],
  server: ["ManageGuild"],
  expressions: ["CreateGuildExpressions"],
  automod: ["ManageGuild"],
  events: ["CreateEvents"],
  members: ["ManageRoles"],
  bans: ["BanMembers", "ManageGuild"],
};

export function parseParts(value: unknown): RestorePart[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return [];
  return RESTORE_PARTS.filter((part) => value.includes(part));
}

/** Why this part can't be restored by this member right now, or null when it can. */
export function partProblem(part: RestorePart, guild: Guild, actor: ActorInfo): string | null {
  const theirs = missingActorPermissions(actor, NEEDS[part]);
  if (theirs.length) return `You need ${joinList(theirs.map(permissionLabel))}.`;
  const mine = NEEDS[part].filter((name) => !guild.members.me?.permissions.has(PermissionFlagsBits[name]));
  return mine.length ? `Dreamliner needs ${joinList(mine.map(permissionLabel))}.` : null;
}

export function restoreSteps(parts: ReadonlySet<RestorePart>, restoreConfig: boolean): SAStepId[] {
  const steps: SAStepId[] = ["backup"];
  if (parts.has("structure")) steps.push("roles", "categories", "channels", "permissions", "order", "cleanup");
  for (const part of ["server", "expressions", "automod", "events"] as const) if (parts.has(part)) steps.push(part);
  if (restoreConfig || parts.has("structure")) steps.push("plugins");
  for (const part of ["members", "bans"] as const) if (parts.has(part)) steps.push(part);
  return steps;
}
