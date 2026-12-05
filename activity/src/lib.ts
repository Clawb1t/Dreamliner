import { icon } from "./icons";

/* Shared helpers for every game page: elements, the API, avatars, notices, toasts and dialogs. */

export type Game = { id: string; name: string; blurb: string };
export type Mode = "solo" | "party";
export type Session = {
  user: { id: string; name: string };
  guild: { id: string; name: string };
  games: Game[];
  open: string | null;
  mode: Mode | null;
};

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

/** A member's avatar through the Activity proxy, falling back to their initial (like the site). */
export function avatar(userId: string, name: string, size = 28): HTMLElement {
  const fallback = el("span", { class: "avatar avatar-fallback", textContent: (name.trim()[0] ?? "?").toUpperCase(), ariaHidden: "true" } as Partial<HTMLSpanElement>);
  fallback.style.width = fallback.style.height = `${size}px`;
  const img = el("img", { class: "avatar", src: `/.proxy/api/avatar/${userId}`, alt: "", width: size, height: size, loading: "lazy" });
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
