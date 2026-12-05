import { icon, type IconName } from "./icons";

/* Shared helpers for every game page: elements, the API, avatars, notices, toasts and dialogs. */

export type Game = { id: string; name: string; blurb: string };
export type Mode = "solo" | "party" | "infinite";
export type Session = {
  user: { id: string; name: string };
  guild: { id: string; name: string };
  games: Game[];
  open: string | null;
  mode: Mode | null;
};

/** Back to the game list (set by main.ts once the list exists). */
export const nav: { home: (() => void) | null } = { home: null };

/** The "All games" button for a game's top bar. */
export function homeButton(): HTMLElement | null {
  return nav.home ? el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => nav.home?.() }, icon("arrowLeft", 16), "All games") : null;
}

/** Who's signed in and where the Activity is running. Filled in at boot. */
export const ctx = { token: "", guildId: "", channelId: "", instanceId: "" };

export const app = document.getElementById("app")!;

type Child = Node | string | null | false | undefined;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) node.className = cls;
  Object.assign(node, rest);
  for (const c of children) if (c !== null && c !== false && c !== undefined) node.append(c);
  return node;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data: Record<string, unknown>,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/.proxy/api${path}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json", ...(ctx.token ? { Authorization: `Bearer ${ctx.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(data.error || "Something went wrong.", res.status, data as Record<string, unknown>);
  return data;
}

export const errorMessage = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

const AVATAR_TONES = ["#f59e0b", "#f43f5e", "#3b82f6", "#10b981", "#8b5cf6", "#ec4899", "#14b8a6", "#f97316"];

/** A member's avatar through the Activity proxy, falling back to a coloured initial (like the dashboard). */
export function avatar(userId: string, name: string, size = 28): HTMLElement {
  const fallback = el("span", { class: "avatar avatar-fallback", textContent: (name.trim()[0] ?? "?").toUpperCase(), ariaHidden: "true" } as Partial<HTMLSpanElement>);
  let h = 0;
  for (const c of userId || name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const tone = AVATAR_TONES[h % AVATAR_TONES.length];
  fallback.style.background = `linear-gradient(135deg, ${tone}, color-mix(in srgb, ${tone} 70%, #000))`;
  fallback.style.width = fallback.style.height = `${size}px`;
  fallback.style.fontSize = `${Math.round(size * 0.42)}px`;
  const img = el("img", { class: "avatar", src: `/.proxy/api/avatar/${userId}`, alt: "", width: size, height: size, loading: "lazy" });
  img.style.width = img.style.height = `${size}px`;
  img.onerror = () => img.replaceWith(fallback);
  return img;
}

export function logo(size = 28): HTMLImageElement {
  return el("img", { class: "logo", src: "assets/logo.png", alt: "", width: size, height: size });
}

export function loading(): HTMLElement {
  return el("div", { class: "dl-loading" }, el("span", { class: "dl-spinner" }), el("span", { textContent: "Loading…" }));
}

export function message(title: string, text: string, ...extra: Child[]): void {
  app.replaceChildren(el("div", { class: "notice" }, logo(44), el("h1", { textContent: title }), el("p", { class: "muted", textContent: text }), ...extra));
}

let toastTimer = 0;
export function toast(text: string): void {
  document.querySelector(".toast")?.remove();
  const t = el("div", { class: "toast", textContent: text, role: "status" } as Partial<HTMLDivElement>);
  document.body.append(t);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.remove(), 2600);
}

/** A modal with a title and a close button. Returns a function that closes it. */
export function dialog(title: string, ...body: Child[]): () => void {
  const close = () => backdrop.remove();
  const backdrop = el(
    "div",
    { class: "dialog-backdrop", onclick: (e: MouseEvent) => e.target === backdrop && close() } as Partial<HTMLDivElement>,
    el(
      "div",
      { class: "dialog", role: "dialog", ariaLabel: title } as Partial<HTMLDivElement>,
      el("div", { class: "dialog-head" }, el("h2", { textContent: title }), el("button", { class: "icon-btn", type: "button", ariaLabel: "Close", onclick: close } as Partial<HTMLButtonElement>, icon("close", 18))),
      ...body,
    ),
  );
  document.body.append(backdrop);
  return close;
}

/** Counts down to `at` in h:mm:ss while the node is on the page. */
export function countdown(node: HTMLElement, at: number): void {
  const tick = () => {
    const ms = Math.max(0, at - Date.now());
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    node.textContent = `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    if (ms > 0 && node.isConnected) window.setTimeout(tick, 1000);
  };
  tick();
}

export const feet = (n: number) => `${Math.round(n).toLocaleString("en-GB")} ft`;

/** Removes window listeners added by the page that's being left. */
const cleanups: (() => void)[] = [];
export function onLeave(fn: () => void): void {
  cleanups.push(fn);
}
export function leavePage(): void {
  for (const fn of cleanups.splice(0)) fn();
  document.querySelector(".dialog-backdrop")?.remove();
}

/**
 * The bar across the top of every screen, like the site's navbar: logo, "Dreamliner / <where>",
 * and the screen's controls on the right.
 */
export function topBar(where: string, ...right: Child[]): HTMLElement {
  return el(
    "header",
    { class: "topbar" },
    el(
      "div",
      { class: "bar-brand" },
      logo(26),
      el("strong", { textContent: "Dreamliner" }),
      el("span", { class: "bar-sep", textContent: "/" }),
      el("span", { class: "bar-where", textContent: where }),
    ),
    el("div", { class: "bar-actions" }, ...right),
  );
}

/** A page title with a line under it, like "Choose a server" on the dashboard. */
export function pageHead(title: string, sub: string, ...right: Child[]): HTMLElement {
  return el("div", { class: "page-head" }, el("div", {}, el("h1", { class: "page-title", textContent: title }), el("p", { class: "page-sub", textContent: sub })), ...right);
}

/** A section heading with its icon tile, like the dashboard's section heads. */
export function sectionHead(ic: IconName, title: string, sub?: string, ...right: Child[]): HTMLElement {
  return el(
    "div",
    { class: "section-head" },
    el("span", { class: "section-icon" }, icon(ic, 18)),
    el("div", { class: "section-head-text" }, el("h2", { textContent: title }), sub ? el("p", { textContent: sub }) : null),
    ...right,
  );
}

/** Dashboard-style tabs: a quiet track, the active one raised with accent text. */
export function tabs<T extends string>(items: [T, string, IconName?][], current: T, onPick: (value: T) => void, label = "View"): HTMLElement {
  return el(
    "div",
    { class: "tabs", role: "tablist", ariaLabel: label } as Partial<HTMLDivElement>,
    ...items.map(([value, text, ic]) =>
      el(
        "button",
        { class: `tab${value === current ? " active" : ""}`, type: "button", role: "tab", ariaSelected: String(value === current), onclick: () => value !== current && onPick(value) } as Partial<HTMLButtonElement>,
        ic ? icon(ic, 14) : null,
        text,
      ),
    ),
  );
}

/** A small stat tile, like the dashboard's metric cards. */
export function metric(ic: IconName, label: string, value: string, sub?: string): HTMLElement {
  return el("div", { class: "metric" }, el("span", { class: "metric-label" }, icon(ic, 14), label), el("strong", { class: "metric-value", textContent: value }), sub ? el("span", { class: "metric-sub", textContent: sub }) : null);
}

/**
 * One game in the Activity. Each game file exports one of these and games/index.ts lists them, so
 * the game list, shared-post buttons and start-up all work the same way for every game.
 */
export type GameModule = {
  id: string;
  /** Small labels on its card, e.g. Daily, Party. */
  tags: string[];
  /** The flat picture at the top of its card. */
  art: () => HTMLElement;
  /** The buttons on its card in the game list. */
  actions: (session: Session) => HTMLElement[];
  /** Opens the game; `mode` comes from a shared post's Play button. */
  open: (session: Session, mode: Mode | null) => void;
};

/** A "Try again" button for a screen that couldn't load. */
export function retryButton(again: () => void): HTMLElement {
  return el("button", { class: "btn btn-accent", type: "button", onclick: again }, icon("refresh", 16), "Try again");
}

/** A card button: the main one is a light pill, the rest are ghost pills. */
export function cardButton(label: string, ic: IconName, onclick: () => void, primary = true): HTMLButtonElement {
  return el("button", { class: `btn ${primary ? "btn-light" : "btn-ghost"}`, type: "button", onclick }, icon(ic, 15), label);
}

/**
 * "Invite the channel": posts an invite with a Join button to the channel this game is open in, so
 * people can hop in from chat. One per game per channel every 90 seconds (the bot says how long).
 */
export function inviteButton(game: "altitude" | "formation"): HTMLButtonElement {
  const btn = el("button", { class: "btn btn-ghost", type: "button" }, icon("send", 16), "Invite the channel");
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await api("/invite", { method: "POST", body: { guildId: ctx.guildId, channelId: ctx.channelId, game } });
      toast("Invite posted. Anyone who clicks Join lands here.");
      btn.replaceChildren(icon("check", 16), "Invite posted");
      window.setTimeout(() => {
        if (!btn.isConnected) return;
        btn.disabled = false;
        btn.replaceChildren(icon("send", 16), "Invite again");
      }, 90_000);
    } catch (error) {
      toast(errorMessage(error, "Couldn't post the invite."));
      btn.disabled = false;
    }
  };
  return btn;
}

/** A short "1:05" clock for mm:ss. */
export const mmss = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
