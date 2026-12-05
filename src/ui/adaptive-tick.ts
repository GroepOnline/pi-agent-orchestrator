/**
 * adaptive-tick.ts — Adaptive repaint cadence for the live widgets.
 *
 * The tick no longer owns a timer. It leases frames from the shared
 * `MotionClock`, so the dashboard, the widget and the AGENT TOP strip share one
 * process-wide animation timer instead of three independent `setTimeout`
 * loops. Leasing is ref-counted by the clock: when the last widget disposes the
 * clock drops its timer and the process goes animation-free.
 *
 * Cadence still adapts (fast while work is active, slow while idle) — the
 * consumer calls `setIntervalMs()` and the clock re-arms with the new period.
 */

import { getMotionClock, type MotionClock } from "./motion.js";

let tickCount = 0;

export class AdaptiveTick {
  private readonly key: string;
  private release: (() => void) | undefined;
  private intervalMs: number;

  constructor(
    private readonly isAlive: () => boolean,
    private readonly onTick: () => void,
    initialIntervalMs: number,
    private readonly clock: MotionClock = getMotionClock(),
  ) {
    this.intervalMs = initialIntervalMs;
    this.key = `adaptive-tick:${++tickCount}`;
  }

  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  setIntervalMs(ms: number): void {
    const next = Math.max(1, Math.floor(ms));
    if (next === this.intervalMs) return;
    this.intervalMs = next;
    if (this.release) this.clock.setCadence(this.key, next);
  }

  get running(): boolean {
    return this.release !== undefined;
  }

  ensure(intervalMs?: number): void {
    if (intervalMs !== undefined) this.setIntervalMs(intervalMs);
    // A release whose lease was dropped by the clock (isAlive turned false) is
    // stale — fall through and lease again instead of trusting the handle.
    if (this.release && this.clock.has(this.key)) return;
    this.release = this.clock.lease(
      this.key,
      this.intervalMs,
      () => this.onTick(),
      { isAlive: this.isAlive },
    );
  }

  /** Restart the period from now with the given interval (or the current one). */
  reschedule(intervalMs?: number): void {
    const cadenceChanged =
      intervalMs !== undefined && Math.max(1, Math.floor(intervalMs)) !== this.intervalMs;
    if (intervalMs !== undefined) this.setIntervalMs(intervalMs);
    if (!this.release || !this.clock.has(this.key)) {
      this.ensure();
      return;
    }
    // setIntervalMs already re-armed when the cadence changed; an unchanged
    // (or absent) interval still means "restart the same period from now".
    if (!cadenceChanged) this.clock.setCadence(this.key, this.intervalMs);
  }

  stop(): void {
    if (!this.release) return;
    this.release();
    this.release = undefined;
  }
}
