import type { Client, Guild } from "discord.js";
import { FREE_AUTOMATIONS, FREE_CONNECTIONS, ONE_AUTOMATIONS, ONE_CONNECTIONS, maxAutomations, maxConnections, zConnection, type Connection } from "../config/schemas/connections.js";
import { configManager } from "../config/manager.js";
import { pluginEnabled } from "../core/pluginCommand.js";
import { hasPremium } from "../core/premiumStatus.js";
import { httpUrl, plainText, type DailyPost } from "../plugins/images/functions/dailyMessage.js";
import { canBeReached, lastReach, sendAlert } from "../plugins/connections/functions/checkins.js";
import { automationState, syncAutomations } from "../plugins/connections/functions/automationStore.js";
import { run, sampleValues } from "../plugins/connections/functions/automations.js";
import { SAMPLES } from "../plugins/connections/functions/details.js";
import { actionRow, actionRowsOf, newSigningSecret, removeTarget, saveTarget, syncSaved, targetOf, type Target } from "../plugins/connections/functions/actionStore.js";
import { DeliveryError, postMessage, postPanel } from "../plugins/connections/functions/deliver.js";
import { basicsOf, flatten, parseKept, type Data } from "../plugins/connections/functions/payload.js";
import { TargetError, checkTarget, hostOf } from "../plugins/connections/functions/outbound.js";
import { runAction } from "../plugins/connections/functions/press.js";
import { prepare } from "../plugins/connections/functions/receive.js";
import { renderAlert, renderPanel } from "../plugins/connections/functions/render.js";
import {
  EVENTS_PAGE, PLUGIN, addressOf, automationsIn, connectionsIn, downtimeOf, getState, lastPayloadOf, listEvents, patchState, replaceAddress, runningAutomations, runningConnection, uptime,
  type EventKind, type State,
} from "../plugins/connections/functions/store.js";
import { fill } from "../plugins/connections/functions/template.js";
import { trackDashboardAction } from "./dashboardAudit.js";
import { SlidingWindowLimiter } from "./rateLimit.js";

// The dashboard's Connections pages. Everything here needs Manage Server, because an address lets
// whoever has it post in the server.
//
//   GET  /connections                     every saved connection's address and how it's doing
//   GET  /connections/activity            what arrived (?connection, ?kind, ?before)
//   GET  /connections/c/:id               one connection, with what it last received
//   POST /connections/c/:id/address       a new address, which stops the old one
//   POST /connections/c/:id/mute          pause its alerts for a while ({minutes}, 0 to stop)
//   POST /connections/c/:id/panel         post the message with only its buttons, or update it
//   POST /connections/c/:id/action/:id    where a button sends to ({do: save, remove, secret, new_secret, send})
//   GET  /connections/automations         when each automation last ran
//   POST /connections/automations/:id     run one now, with nothing filled in
//   POST /connections/preview             the message as it would be posted ({connection, source, show})
//   POST /connections/test                post it in Discord now (the same)

export type ConnectionsResponse = { status: number; json: Record<string, unknown> };

const DAY = 86_400_000;
const HISTORY_DAYS = 30;
const MUTE_MAX_MINUTES = 7 * 24 * 60;
const KINDS: readonly EventKind[] = ["posted", "updated", "skipped", "failed", "down", "back", "sent"];
const tests = new SlidingWindowLimiter(12, 60_000);

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

function summary(state: State, connection: Connection, now: number) {
  const since = Math.max(now - HISTORY_DAYS * DAY, Number(state.createdAt));
  return {
    address: addressOf(state),
    status: state.status,
    statusSince: iso(state.statusSince),
    lastSeenAt: iso(state.lastSeenAt),
    lastReceivedAt: iso(state.lastReceivedAt),
    received: state.received,
    mutedUntil: state.mutedUntil && Number(state.mutedUntil) > now ? iso(state.mutedUntil) : null,
    lastError: state.lastError,
    lastErrorAt: iso(state.lastErrorAt),
    uptime: connection.checkin.enabled && state.lastSeenAt ? uptime(downtimeOf(state.guildId, state.connectionId, since), since, now) : null,
  };
}

/** The share of each of the last 30 days it was heard from. Null before it existed. */
function daily(state: State, now: number) {
  const downtime = downtimeOf(state.guildId, state.connectionId, now - HISTORY_DAYS * DAY);
  const today = Math.floor(now / DAY) * DAY;
  return {
    days: Array.from({ length: HISTORY_DAYS }, (_, index) => {
      const start = today - (HISTORY_DAYS - 1 - index) * DAY;
      const from = Math.max(start, Number(state.createdAt));
      return { day: new Date(start).toISOString().slice(0, 10), up: uptime(downtime, from, Math.min(start + DAY, now)) };
    }),
    outages: downtime.slice(0, 10).map((item) => ({ from: new Date(item.startedAt).toISOString(), to: item.endedAt ? new Date(item.endedAt).toISOString() : null })),
  };
}

function shownEvent(row: ReturnType<typeof listEvents>[number]) {
  const { guildId, at, payload, ...rest } = row;
  return { ...rest, at: at.toISOString(), payload: payload ?? null, url: row.channelId && row.messageId ? `https://discord.com/channels/${guildId}/${row.channelId}/${row.messageId}` : null };
}

const spend = (userId: string) => {
  if (!tests.take(userId).ok) throw new Refused("That's a lot at once. Wait a minute and try again.", 429);
};

// ── Preview and test ────────────────────────────────────────────────────────

type Show = "message" | "down" | "back" | "panel";
const SHOWS: readonly Show[] = ["message", "down", "back", "panel"];

function readRequest(body: Record<string, unknown>) {
  const parsed = zConnection.safeParse(body.connection);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Refused(issue ? `${issue.path.join(" › ")}: ${issue.message}` : "Those settings aren't valid.");
  }
  return { connection: parsed.data, show: SHOWS.find((item) => item === body.show) ?? "message", example: body.source === "example" };
}

function exampleData(guild: Guild, connection: Connection, wantExample: boolean): { data: Data; source: "last" | "example" } {
  const state = wantExample ? null : getState(guild.id, connection.id);
  const last = state && !state.removedAt ? lastPayloadOf(state) : null;
  return last ? { data: parseKept(last), source: "last" } : { data: parseKept(connection.sample), source: "example" };
}

/** A picture of nothing in particular, which the dashboard draws itself. */
const STAND_IN = "stand-in:picture";

/**
 * A picture whose address came from outside is never loaded by the dashboard: it would tell whoever
 * sent it the address of the staff member looking. Discord fetches them itself, so posts are fine.
 */
function safeToPreview(post: DailyPost, connection: Connection, fixed: (value: string) => string | null): DailyPost {
  const { message } = connection;
  const own = (url: string | null, source: string, template: string) => (url === null || source === "guild" || source === "bot" ? url : (fixed(template) ?? STAND_IN));
  return {
    ...post,
    images: post.images.map((image) => ({ ...image, url: (message.image === "url" ? fixed(message.image_url) : null) ?? STAND_IN })),
    thumbnailUrl: own(post.thumbnailUrl, message.thumbnail, message.thumbnail_url),
    author: post.author && { ...post.author, iconUrl: own(post.author.iconUrl, message.author_icon, message.author_icon_url) },
    footer: post.footer && { ...post.footer, iconUrl: own(post.footer.iconUrl, message.footer_icon, message.footer_icon_url) },
  };
}
const fixedUrl = (template: string) => (template.includes("{") ? null : httpUrl(template));

const quietFor = (connection: Connection, now: Date) => ({ now, lastSeen: Number(now) - connection.checkin.after_seconds * 1000 });

function preview(guild: Guild, body: Record<string, unknown>) {
  const { connection, show, example } = readRequest(body);
  const { data, source } = exampleData(guild, connection, example);
  const now = new Date();
  const fields = flatten(data, 80).map((item) => ({ path: `data.${item.path}`, value: item.value.slice(0, 200) }));
  const known = basicsOf(data);
  if (show !== "message") {
    const post = show === "panel" ? renderPanel(connection, guild, true) : renderAlert(show, connection, guild, quietFor(connection, now), true);
    return { post: safeToPreview(post, connection, fixedUrl), sender: null, fields, known, source, rule: null, posts: true, group: "" };
  }
  const received = getState(guild.id, connection.id)?.received ?? 0;
  const prepared = prepare(guild, connection, { data, picture: null, event: "" }, { count: received + 1, previous: null, now, preview: true });
  const { sender } = connection.message;
  return {
    post: safeToPreview(prepared.out.post, connection, fixedUrl),
    sender: sender.enabled ? { name: plainText(fill(sender.name, prepared.out.values)).slice(0, 80) || connection.name, avatarUrl: sender.avatar_url ? (fixedUrl(sender.avatar_url) ?? STAND_IN) : null } : null,
    pingRoles: prepared.out.message.ping_roles,
    fields,
    known,
    source,
    rule: prepared.rule,
    posts: prepared.show,
    group: prepared.group,
  };
}

async function test(client: Client, guild: Guild, userId: string, body: Record<string, unknown>) {
  spend(userId);
  const { connection, show, example } = readRequest(body);
  try {
    if (show === "panel") throw new Refused("Use “Post the panel” instead.");
    if (show !== "message") {
      const sent = await sendAlert(guild, connection, show, quietFor(connection, new Date()), { test: true });
      return `Posted in #${sent.channelName}, without pings.`;
    }
    const { data } = exampleData(guild, connection, example);
    const prepared = prepare(guild, connection, { data, picture: null, event: "" }, { count: 1, previous: null });
    const sent = await postMessage(client, prepared.out, { test: true });
    const note = connection.message.sender.enabled && !sent.custom ? " It was posted as Dreamliner, because the custom name couldn't be used. It needs Manage Webhooks." : "";
    return `Posted in #${sent.channelName}, without pings or a thread.${prepared.show ? "" : " Your rules would normally leave this one out."}${note}`;
  } catch (error) {
    if (error instanceof DeliveryError) throw new Refused(error.message, 422);
    throw error;
  }
}

// ── Buttons ─────────────────────────────────────────────────────────────────

/** Everything about a button's request that can be shown. The path, the values and the secret can't. */
function shownTarget(row: NonNullable<ReturnType<typeof actionRow>>) {
  const target = targetOf(row);
  return { host: target ? hostOf(target) : null, method: target?.method ?? "POST", headers: target?.headers.map((item) => item.name) ?? [], body: target?.body ?? "", updatedAt: row.updatedAt.toISOString(), lastPressedAt: iso(row.lastPressedAt), lastResult: row.lastResult };
}

/**
 * What someone typed. Nothing that's saved is filled in for them: a saved key can do more than one
 * thing, so changing what a button does means having the address and the key.
 */
async function readTarget(body: Record<string, unknown>, old: Target | null): Promise<Target> {
  const target = await checkTarget({ url: body.url, method: body.method, headers: body.headers, body: body.body });
  // Whatever checks the signatures is most likely still the same.
  return { ...target, secret: old && new URL(old.url).origin === new URL(target.url).origin ? old.secret : newSigningSecret() };
}

// ── Routes ──────────────────────────────────────────────────────────────────

export async function handleConnectionsBridge(client: Client, guild: Guild, method: string, parts: string[], params: URLSearchParams, body: Record<string, unknown>, userId: string, canManage: boolean): Promise<ConnectionsResponse> {
  const ok = (json: Record<string, unknown>): ConnectionsResponse => ({ status: 200, json: { ok: true, ...json } });
  try {
    if (!canManage) throw new Refused("You need Manage Server to see or change connections.", 403);
    const [area, id, action] = parts;
    if (method === "POST" && !id && area === "preview") return ok(preview(guild, body));
    if (method === "POST" && !id && area === "test") return ok({ detail: await test(client, guild, userId, body) });

    const config = await configManager.getEffectiveConfig(guild.id);
    const saved = connectionsIn(config);
    const states = syncSaved(guild.id, saved);
    const premium = await hasPremium(guild.id);
    const now = Date.now();
    const enabled = pluginEnabled(config, PLUGIN);

    if (method === "GET" && !area) {
      // Looked at in the background, so a slow answer never holds the page up.
      if (enabled && saved.some((item) => item.checkin.enabled)) void canBeReached();
      return ok({
        enabled, premium, limit: maxConnections(premium), free: FREE_CONNECTIONS, max: ONE_CONNECTIONS, reachable: lastReach(),
        connections: Object.fromEntries(saved.map((item) => [item.id, summary(states.get(item.id)!, item, now)])),
      });
    }
    if (method === "GET" && area === "activity") {
      const wanted = params.get("connection");
      const kind = KINDS.find((item) => item === params.get("kind"));
      const before = Number(params.get("before"));
      const rows = listEvents(guild.id, { connectionIds: saved.map((item) => item.id).filter((item) => !wanted || item === wanted), kinds: kind ? [kind] : undefined, before: Number.isSafeInteger(before) && before > 0 ? before : undefined, limit: EVENTS_PAGE + 1 });
      return ok({ events: rows.slice(0, EVENTS_PAGE).map(shownEvent), more: rows.length > EVENTS_PAGE, names: Object.fromEntries(saved.map((item) => [item.id, item.name])) });
    }

    if (area === "automations") {
      const list = automationsIn(config);
      syncAutomations(guild.id, list.map((item) => item.id));
      if (method === "POST" && id) {
        spend(userId);
        const automation = (await runningAutomations(guild.id, config)).find((item) => item.id === id);
        if (!automation) throw new Refused(list.some((item) => item.id === id) ? "It isn't running. Check that it's on, does something, and is within your server's limit." : "Save your changes first.");
        const by = { id: userId, username: (await guild.members.fetch(userId).catch(() => null))?.user.username ?? "Dashboard" };
        const done = await run(guild, automation, { person: by, values: sampleValues(guild, automation, by) }, { by });
        trackDashboardAction(client, guild.id, userId, { eventType: "dashboard_config", title: "Ran a connection automation", summary: `“${automation.name || "Automation"}”.`, payload: { action: "connection_automation", automation: id } });
        if (!done.ok) throw new Refused(done.said.replace(/<t:(\d+):R>/g, "in a moment"), 422);
        return ok({ detail: done.said });
      }
      if (method === "GET" && !id) {
        return ok({
          samples: SAMPLES, targets: saved.flatMap((item) => actionRowsOf(guild.id, item.id).map((row) => `${item.id}:${row.actionId}`)), limit: maxAutomations(premium), free: FREE_AUTOMATIONS, max: ONE_AUTOMATIONS,
          automations: Object.fromEntries(list.map((item) => {
            const row = automationState(guild.id, item.id);
            return [item.id, { lastRunAt: iso(row?.lastRunAt ?? null), ok: row?.lastOk ?? null, result: row?.lastResult ?? null, runs: row?.runs ?? 0 }];
          })),
        });
      }
    }

    const connection = area === "c" ? saved.find((item) => item.id === id) : undefined;
    const state = connection && states.get(connection.id);
    // One that's only on the dashboard so far has no address until the settings are saved.
    if (!connection || !state) throw new Refused("Save your changes first. A connection gets its address when it's saved.", 404);
    const detail = () => ({
      ...summary(state, connection, now),
      lastPayload: lastPayloadOf(state),
      ...daily(state, now),
      events: listEvents(guild.id, { connectionIds: [connection.id], limit: 8 }).map(shownEvent),
      actions: Object.fromEntries(actionRowsOf(guild.id, connection.id).map((row) => [row.actionId, shownTarget(row)])),
      savedActions: connection.actions.map((item) => item.id),
      panelUrl: state.panelChannelId && state.panelMessageId ? `https://discord.com/channels/${guild.id}/${state.panelChannelId}/${state.panelMessageId}` : null,
    });
    if (method === "GET" && !action) return ok({ connection: detail() });
    if (method === "POST" && action === "address") {
      replaceAddress(state);
      trackDashboardAction(client, guild.id, userId, { eventType: "dashboard_config", title: "Made a new connection address", summary: `The old address of “${connection.name}” has stopped working.`, payload: { action: "connection_address", connection: connection.id } });
      return ok({ connection: detail() });
    }
    if (method === "POST" && action === "mute") {
      const minutes = Number(body.minutes);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > MUTE_MAX_MINUTES) throw new Refused("Pick a time of up to 7 days.");
      patchState(state, { mutedUntil: minutes ? new Date(now + minutes * 60_000) : null });
      trackDashboardAction(client, guild.id, userId, { eventType: "dashboard_config", title: minutes ? "Paused a connection's alerts" : "Turned a connection's alerts back on", summary: `“${connection.name}”${minutes ? `, for ${minutes >= 60 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`}` : ""}.`, payload: { action: "connection_mute", connection: connection.id, minutes } });
      return ok({ connection: detail() });
    }
    if (method === "POST" && action === "panel") {
      spend(userId);
      const post = renderPanel(connection, guild);
      if (!post.actions?.length) throw new Refused("Add a button first, say where it sends to, and save your changes.");
      const sent = await postPanel(client, { guild, connection, message: connection.message, post, channelId: connection.panel.channel_id || connection.channel_id, values: { known: {}, data: {} }, picture: null }, { channelId: state.panelChannelId, messageId: state.panelMessageId });
      patchState(state, { panelChannelId: sent.channelId, panelMessageId: sent.messageId });
      return ok({ connection: detail(), detail: `${sent.what === "updated" ? "Updated" : "Posted"} in #${sent.channelName}.` });
    }
    const wanted = method === "POST" && action === "action" ? connection.actions.find((item) => item.id === parts[3]) : undefined;
    if (wanted) {
      spend(userId);
      const done = (text: string) => ok({ connection: detail(), detail: text });
      const note = (title: string, summary: string) => trackDashboardAction(client, guild.id, userId, { eventType: "dashboard_config", title, summary, payload: { action: "connection_button", connection: connection.id, button: wanted.id } });
      const row = actionRow(guild.id, connection.id, wanted.id);
      const name = `“${wanted.label || "Button"}” on “${connection.name}”`;
      if (body.do === "save") {
        const target = await readTarget(body, targetOf(row));
        // Looking the address up takes a moment, and the server may have been erased in it.
        if (getState(guild.id, connection.id) !== state) throw new Refused("This connection is gone.", 404);
        saveTarget(guild.id, connection.id, wanted.id, target);
        note("Changed where a button sends to", `${name} sends to ${hostOf(target)}.`);
        return done("Saved. The button can be used now.");
      }
      if (!row) throw new Refused("Say where this button sends to first.");
      if (body.do === "remove") {
        removeTarget(row);
        note("Removed where a button sends to", `${name} doesn't send anywhere any more.`);
        return done("Removed. The button won't be on new messages.");
      }
      if (body.do === "secret" || body.do === "new_secret") {
        const target = targetOf(row);
        if (!target) throw new Refused("This can't be read any more. Enter the address again.");
        const secret = body.do === "secret" ? target.secret : newSigningSecret();
        if (body.do === "new_secret") {
          saveTarget(guild.id, connection.id, wanted.id, { ...target, secret });
          note("Made a new signing secret for a button", `${name}.`);
        } else note("Looked at a button's signing secret", `${name}.`);
        return ok({ secret });
      }
      if (body.do === "send") {
        // Off is off, wherever it's pressed.
        if (typeof (await runningConnection(guild.id, connection.id)) === "string") throw new Refused("This connection isn't running, so its buttons are off too.");
        if (!wanted.enabled) throw new Refused("This button is turned off.");
        const member = await guild.members.fetch(userId).catch(() => null);
        const result = await runAction(guild, connection, wanted, { id: userId, username: member?.user.username ?? "Dashboard" });
        if (!result.sent) throw new Refused(result.said.replace(/<t:(\d+):R>/g, (_, at: string) => `in ${Math.max(1, Number(at) - Math.floor(Date.now() / 1000))} seconds`), 429);
        return done(result.said);
      }
    }
    throw new Refused(action === "action" ? "Save your changes first." : "Not found", 404);
  } catch (error) {
    if (error instanceof DeliveryError || error instanceof TargetError) return { status: 422, json: { error: error.message } };
    if (error instanceof Refused) return { status: error.status, json: { error: error.message } };
    throw error;
  }
}
