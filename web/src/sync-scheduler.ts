import { isSyncAbort } from "./sync";

/** Runs sync passes one at a time: concurrent timers, manual clicks and
 * space.state events coalesce instead of overlapping on the same directory. */
export class SyncScheduler {
  private running = false;
  private queued = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private current: Promise<void> | null = null;

  constructor(
    private readonly run: (signal: AbortSignal) => Promise<void>,
    private readonly onError?: (error: unknown) => void,
  ) {}

  trigger(delayMs = 0): void {
    if (this.stopped) return;
    if (delayMs > 0) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.trigger(0);
      }, delayMs);
      return;
    }
    if (this.running) {
      this.queued = true;
      return;
    }
    const current = this.loop();
    this.current = current;
    void current.finally(() => {
      if (this.current === current) this.current = null;
    });
  }

  private async loop(): Promise<void> {
    this.running = true;
    try {
      do {
        this.queued = false;
        const controller = new AbortController();
        this.controller = controller;
        try {
          await this.run(controller.signal);
        } catch (e) {
          if (!isSyncAbort(e)) this.onError?.(e);
        } finally {
          if (this.controller === controller) this.controller = null;
        }
      } while (this.queued && !this.stopped);
    } finally {
      this.running = false;
    }
  }

  /** Cancels the pending timer and active pass but keeps the scheduler usable
   * (for example after a pagehide or a failed unmount request). Resolves when
   * the active pass has finished its cleanup. */
  abort(): Promise<void> {
    this.queued = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.controller?.abort();
    return this.current ?? Promise.resolve();
  }

  stop(): void {
    this.stopped = true;
    void this.abort();
  }
}
