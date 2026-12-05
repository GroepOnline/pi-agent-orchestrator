/**
 * render-scheduler.ts — one debounce/rate-limit policy for every surface that
 * asks the host to redraw.
 *
 * The dashboard and the conversation viewer used to carry byte-identical copies
 * of the same three-phase debounce (rate-limit check → coalesce timer →
 * microtask). They now share this scheduler, so the repaint budget lives in one
 * place and is driven by the same `MOTION.budget` token.
 *
 * Phases:
 *   1. Rate limit — a render inside the gap window is deferred, not dropped.
 *   2. Coalesce — a single `setTimeout` covers the rest of the window, so a
 *      burst of events produces one trailing render.
 *   3. Microtask — the common path renders after the current synchronous burst
 *      (the closest thing a terminal TUI has to `requestAnimationFrame`).
 */

import { MOTION } from "./motion.js";

export interface RenderSchedulerOptions {
  /** Ask the host TUI to redraw. */
  requestFrame: () => void;
  /** Minimum gap between real renders. Defaults to `MOTION.budget.microtaskGap`. */
  minGapMs?: number;
  /** Stop scheduling once this returns true (component disposed). */
  isClosed?: () => boolean;
  /** Called for every request, before debounce filtering (metrics). */
  onRequest?: () => void;
  /** Called when a render is actually dispatched (metrics). */
  onRender?: (at: number) => void;
  /** Injectable clock for tests. */
  now?: () => number;
}

export class RenderScheduler {
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private renderPending = false;
  private lastRenderTime = 0;
  private disposed = false;

  private readonly requestFrame: () => void;
  private readonly minGapMs: number;
  private readonly isClosed: (() => boolean) | undefined;
  private readonly onRequest: (() => void) | undefined;
  private readonly onRender: ((at: number) => void) | undefined;
  private readonly nowFn: () => number;

  constructor(options: RenderSchedulerOptions) {
    this.requestFrame = options.requestFrame;
    this.minGapMs = Math.max(1, options.minGapMs ?? MOTION.budget.microtaskGap);
    this.isClosed = options.isClosed;
    this.onRequest = options.onRequest;
    this.onRender = options.onRender;
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Timestamp of the last dispatched render (0 before the first one). */
  get lastRenderAt(): number {
    return this.lastRenderTime;
  }

  /** True while a microtask render is queued. */
  get hasPendingRender(): boolean {
    return this.renderPending;
  }

  /** True while a coalesce timer is armed. */
  get isCoalescing(): boolean {
    return this.coalesceTimer !== null;
  }

  /** Request a render, coalescing bursts and honouring the rate limit. */
  request(): void {
    if (this.disposed || this.isClosed?.()) return;

    this.onRequest?.();
    this.dispatch();
  }

  /**
   * The rate-limit gate, shared by `request()` and the coalesce timer. Kept
   * private so a deferred render is not counted again by `onRequest`.
   */
  private dispatch(): void {
    if (this.disposed || this.isClosed?.()) return;

    const now = this.nowFn();
    const elapsed = now - this.lastRenderTime;

    if (this.lastRenderTime > 0 && elapsed < this.minGapMs) {
      if (!this.coalesceTimer && !this.renderPending) {
        this.coalesceTimer = setTimeout(() => {
          this.coalesceTimer = null;
          // Re-enter the gate, not a forced render: a render that already ran
          // after this timer was armed defers the trailing one further.
          this.dispatch();
        }, this.minGapMs - elapsed);
      }
      return;
    }

    if (this.renderPending) return;

    this.renderPending = true;
    queueMicrotask(() => {
      this.renderPending = false;
      if (this.disposed || this.isClosed?.()) return;
      const at = this.nowFn();
      this.lastRenderTime = at;
      this.onRender?.(at);
      this.requestFrame();
    });
  }

  /** Drop any queued render and stop accepting new ones. */
  dispose(): void {
    this.disposed = true;
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.renderPending = false;
  }
}
