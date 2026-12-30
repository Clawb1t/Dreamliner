import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, type ButtonInteraction, type Guild, type InteractionUpdateOptions, type MessageActionRowComponentBuilder } from "discord.js";
import type { Connection, ConnectionAction } from "../../../config/schemas/connections.js";
import { ExactLimiter } from "../../../bridge/rateLimit.js";
import { APP_EMOJI } from "../../../core/appEmojis.js";
import { resultEdit, resultReply } from "../../../core/responses.js";
import { plainText, type DailyPostAction } from "../../images/functions/dailyMessage.js";
import { actionRow, patchAction, targetOf } from "./actionStore.js";
import { sendRequest } from "./outbound.js";
import { getState, logEvent, runningConnection } from "./store.js";

/**
 * Buttons that send a request out: restart a server, start a backup, open a gate. The limits are
 * tight on purpose. Nobody needs to restart something five times a minute, and nothing here should
 * ever be useful for flooding someone.
 */

export const CONNECTION_PREFIX = "conn:";
const CONFIRM_MS = 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const PER_USER = new ExactLimiter(3, MINUTE);
const PER_SERVER = new ExactLimiter(10, MINUTE);
const PER_SERVER_HOUR = new ExactLimiter(60, HOUR);
const IN_ALL = new ExactLimiter(120, MINUTE);
/** Automations have a share of their own, so they can never use up what staff need in an emergency. */
const AUTO_PER_SERVER = new ExactLimiter(5, MINUTE);
const AUTO_PER_SERVER_HOUR = new ExactLimiter(30, HOUR);
const AUTO_IN_ALL = new ExactLimiter(300, MINUTE);
const AUTO_WAIT_MS = MINUTE;
/** What happens in Dreamliner waits its turn instead of being left out, so it has more room. */
const QUEUE_PER_SERVER = new ExactLimiter(20, MINUTE);
const QUEUE_PER_SERVER_HOUR = new ExactLimiter(300, HOUR);
const QUEUE_IN_ALL = new ExactLimiter(300, MINUTE);
/** When an automation last pressed each button. Automations wait for people, but people never wait for an automation: something that keeps arriving would lock them out. */
const byAutomation = new Map<string, number>();
/** After this many failures in a row, a button rests. */
const FAILURES = 5;
const REST_MS = 10 * MINUTE;
const failures = new Map<string, { count: number; until: number }>();

export type Where = keyof ConnectionAction["show"];

/** The buttons for one message. Ones that don't send anywhere yet are left out, unless it's only a preview. */
export function actionsFor(guildId: string, connection: Pick<Connection, "id"> & { actions?: ConnectionAction[] }, where: Where, all = false): DailyPostAction[] {
  return (connection.actions ?? [])
    .filter((action) => action.enabled && action.show[where] && (all || actionRow(guildId, connection.id, action.id)))
    .map((action) => ({ customId: `${CONNECTION_PREFIX}press:${connection.id}:${action.id}`, label: plainText(action.label).trim().slice(0, 80), emoji: action.emoji.trim(), style: action.style }))
    // Discord refuses the whole message when a button says nothing.
    .filter((action) => action.label);
}

type Presser = { id: string; username: string };
/** What pressed it, when it wasn't a button. */
export type Via = { automation?: { id: string; name: string }; command?: string; note?: string; id?: string; trigger?: string; details?: Record<string, unknown>; test?: boolean; /** From the outbox, which keeps to its own pace and tries again. */ queued?: boolean };
type PressListener = (guild: Guild, connection: Connection, action: ConnectionAction, by: Presser, outcome: Outcome) => void;
let pressListener: PressListener | null = null;
/** Told about presses by people, never ones by automations: those can't set each other off. */
export const onPress = (listener: PressListener): void => void (pressListener = listener);
export type Outcome = { sent: boolean; ok: boolean; said: string };
const no = (said: string): Outcome => ({ sent: false, ok: false, said });

const wait = (ms: number) => `<t:${Math.ceil((Date.now() + ms) / 1000)}:R>`;

/** How long until it can be pressed again, or 0. */
export function coolingDown(guildId: string, connectionId: string, action: ConnectionAction, automation = false, now = Date.now()): number {
  const last = Number(actionRow(guildId, connectionId, action.id)?.lastPressedAt ?? 0);
  if (!automation && byAutomation.get(`${guildId}:${connectionId}:${action.id}`) === last) return 0;
  return Math.max(0, last + action.cooldown_seconds * 1000 - now);
}

/** Sends it, for a button in Discord or on the dashboard. The caller has checked who's asking. */
export async function runAction(guild: Guild, connection: Connection, action: ConnectionAction, by: Presser | null, via: Via = {}): Promise<Outcome> {
  const row = actionRow(guild.id, connection.id, action.id);
  const target = targetOf(row);
  if (!row || !target) return no("This button isn't set up yet. Someone who runs the server needs to add where it sends to.");
  const auto = via.automation;
  const key = `${guild.id}:${connection.id}:${action.id}${auto ? ":auto" : ""}`;
  const resting = (failures.get(key)?.until ?? 0) - Date.now();
  if (resting > 0) return no(`This button failed ${FAILURES} times in a row, so it's resting. Try again ${wait(resting)}.`);
  const cooling = via.queued ? 0 : coolingDown(guild.id, connection.id, auto ? { ...action, cooldown_seconds: Math.max(action.cooldown_seconds, AUTO_WAIT_MS / 1000) } : action, Boolean(auto));
  if (cooling) return no(`It was pressed recently. Try again ${wait(cooling)}.`);
  const limits = via.queued
    ? ([[QUEUE_PER_SERVER, guild.id], [QUEUE_PER_SERVER_HOUR, guild.id], [QUEUE_IN_ALL, "all"]] as const)
    : auto
    ? ([[AUTO_PER_SERVER, guild.id], [AUTO_PER_SERVER_HOUR, guild.id], [AUTO_IN_ALL, "all"]] as const)
    : ([[PER_USER, by?.id ?? guild.id], [PER_SERVER, guild.id], [PER_SERVER_HOUR, guild.id], [IN_ALL, "all"]] as const);
  for (const [limiter, name] of limits) {
    const taken = limiter.take(name);
    if (!taken.ok) return no(`Too many buttons have been pressed. Try again ${wait(taken.retryAfterMs)}.`);
  }
  // Marked before it's sent, so two presses at the same moment can't both get through.
  if (!via.queued) {
    const at = new Date();
    if (byAutomation.size > 20_000) byAutomation.clear();
    if (auto) byAutomation.set(`${guild.id}:${connection.id}:${action.id}`, Number(at));
    else byAutomation.delete(`${guild.id}:${connection.id}:${action.id}`);
    patchAction(row, { lastPressedAt: at });
  }
  const label = action.label.trim() || "Button";
  const answer = await sendRequest(target, { action: { id: action.id, label }, connection: { id: connection.id, name: connection.name }, guild: { id: guild.id, name: guild.name }, user: by, automation: auto, note: via.note?.slice(0, 500), id: via.id, trigger: via.trigger, details: via.details, test: via.test });
  if (answer.ok) failures.delete(key);
  else if (!answer.busy) {
    const count = (failures.get(key)?.count ?? 0) + 1;
    if (failures.size > 5_000) failures.clear();
    failures.set(key, count >= FAILURES ? { count: 0, until: Date.now() + REST_MS } : { count, until: 0 });
  }
  patchAction(row, { lastResult: answer.said });
  const state = getState(guild.id, connection.id);
  if (state) logEvent(state, answer.ok ? "sent" : "failed", `${auto ? `The automation “${auto.name}” used` : `${by?.username ?? "Someone"} pressed`} “${label}”${via.command ? ` with /${via.command}` : ""}. ${answer.said}`);
  const outcome = { sent: !answer.busy, ok: answer.ok, said: answer.said };
  if (by && !auto && outcome.sent) pressListener?.(guild, connection, action, by, outcome);
  return outcome;
}

const refuse = (title: string, text: string) => resultReply(title, text, true, { tone: "error" });

/** A press in Discord. Everything is looked up again: the message may be older than the settings. */
export async function handleConnectionButton(interaction: ButtonInteraction): Promise<void> {
  const [, step, connectionId = "", actionId = "", at = ""] = interaction.customId.split(":");
  if (step === "no") return void (await interaction.update(resultEdit("Cancelled", "Nothing was sent.", undefined, []) as InteractionUpdateOptions));
  if (!interaction.inCachedGuild() || (step !== "press" && step !== "yes")) return;
  const { guild, member } = interaction;

  const connection = await runningConnection(guild.id, connectionId);
  const action = typeof connection === "string" ? undefined : connection.actions.find((item) => item.id === actionId);
  if (typeof connection === "string" || !action?.enabled) return void (await interaction.reply(refuse("Button Turned Off", "This button doesn't do anything any more.")));
  // @everyone's id is the server's own, and must never count as a role that was picked.
  const allowed = member.permissions.has(PermissionFlagsBits.ManageGuild) || action.roles.some((id) => id !== guild.id && member.roles.cache.has(id));
  if (!allowed) return void (await interaction.reply(refuse("Not Allowed", "You don't have a role that can press this button.")));

  if (step === "press" && action.confirm) {
    const cooling = coolingDown(guild.id, connection.id, action);
    if (cooling) return void (await interaction.reply(refuse("Too Soon", `It was pressed recently. Try again ${wait(cooling)}.`)));
    const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${CONNECTION_PREFIX}yes:${connection.id}:${action.id}:${Date.now().toString(36)}`).setLabel("Yes, send it").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`${CONNECTION_PREFIX}no`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
    );
    await interaction.reply(resultReply(action.label.trim(), action.confirm_text.trim() || `Press **${plainText(action.label)}**? This sends a request to another system.`, true, { tone: "neutral" }, [row]));
    return;
  }
  if (step === "yes") {
    const age = Date.now() - parseInt(at, 36);
    if (!(age >= 0 && age < CONFIRM_MS)) return void (await interaction.reply(refuse("Too Late", "That took too long to confirm. Press the button again.")));
    await interaction.deferUpdate();
  } else await interaction.deferReply({ flags: 64 });

  const result = await runAction(guild, connection, action, { id: interaction.user.id, username: interaction.user.username });
  await interaction.editReply(resultEdit(result.ok ? "Sent" : "Not Sent", result.ok ? `Sent. ${result.said}` : result.sent ? `That didn't work. ${result.said}` : result.said, { tone: result.ok ? "success" : "error" }, []));
  if (result.sent && action.announce) {
    await interaction.followUp({ content: `-# ${result.ok ? APP_EMOJI.online : APP_EMOJI.offline} <@${interaction.user.id}> pressed **${plainText(action.label)}**. ${result.said}`, allowedMentions: { parse: [] } }).catch(() => null);
  }
}
