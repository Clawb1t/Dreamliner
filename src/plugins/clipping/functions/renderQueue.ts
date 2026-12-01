/**
 * A small keyed job queue for clip renders: at most `concurrency` renders run at once (so a busy
 * server can't start a dozen ffmpeg processes), and asking to render a clip that's already queued
 * or running never stacks up copies. A request made while a clip is rendering marks it dirty, and
 * it renders once more afterwards with the newest settings. Each request's promise resolves when
 * a render that started after the request finishes (true) or fails (false).
 */

import { cpus } from "node:os";

type Entry = {
  running: boolean;
  queued: boolean;
  dirty: boolean;
  /** Resolve when the next run (not the current one) finishes. */
  waiting: Array<(ok: boolean) => void>;
  /** Resolve when the current run finishes. */
  current: Array<(ok: boolean) => void>;
};

export class KeyedRenderQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly order: string[] = [];
  private active = 0;

  constructor(
    private readonly run: (key: string) => Promise<void>,
    private readonly concurrency = Math.max(1, Math.min(2, Math.floor(cpus().length / 4))),
  ) {}

  request(key: string, options: { priority?: boolean } = {}): Promise<boolean> {
    return new Promise((resolve) => {
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { running: false, queued: false, dirty: false, waiting: [], current: [] };
        this.entries.set(key, entry);
      }
      entry.waiting.push(resolve);
      if (entry.running) {
        entry.dirty = true;
        return;
      }
      if (!entry.queued) {
        entry.queued = true;
        if (options.priority) this.order.unshift(key);
        else this.order.push(key);
      }
      this.pump();
    });
  }

  isBusy(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry && (entry.running || entry.queued));
  }

  /** True when another run of `key` is due after the current one (a newer request came in). */
  hasPendingRerun(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry && (entry.dirty || entry.waiting.length > 0));
  }

  private pump(): void {
    while (this.active < this.concurrency && this.order.length > 0) {
      const key = this.order.shift()!;
      const entry = this.entries.get(key);
      if (!entry) continue;
      entry.queued = false;
      entry.running = true;
      entry.dirty = false;
      entry.current = entry.waiting;
      entry.waiting = [];
      this.active++;
      void this.run(key)
        .then(
          () => true,
          () => false,
        )
        .then((ok) => {
          this.active--;
          entry.running = false;
          for (const resolve of entry.current) resolve(ok);
          entry.current = [];
          if (entry.dirty || entry.waiting.length > 0) {
            entry.queued = true;
            this.order.push(key);
          } else {
            this.entries.delete(key);
          }
          this.pump();
        });
    }
  }
}
