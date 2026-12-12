/**
 * motion.ts — the repository's motion grammar: design tokens, pure easing,
 * time-based phase, and the single clock every animation cadence leases from.
 *
 * Rules this module exists to enforce:
 *
 * 1. One clock. Components never own `setInterval`/`setTimeout` render loops.
 *    They lease frames from `getMotionClock()` and release them on dispose, so
 *    the process runs exactly one animation timer no matter how many widgets
 *    are mounted.
 * 2. Time-based phase. Every frame index is derived from elapsed wall-clock
 *    time against an anchor, so a late repaint lands on the glyph current for
 *    the timestamp — it skips intermediate frames rather than replaying or
 *    lagging behind — and two renders at the same timestamp are equal.
 * 3. Named tokens. Renderers pick a token (`MOTION.frame.primary`,
 *    `MOTION.cadence.active`) instead of scattering magic millisecond values.
 * 4. Idle costs nothing. With no live leases the clock tears its timer down.
 * 5. Deterministic. Nothing here reads `Math.random()`; every helper is a pure
 *    function of its arguments, so motion is pinnable in tests.
 */

import { logger } from "../logger.js";

/**
 * Design tokens for the terminal motion language. Cadences are millisecond
 * periods; amplitudes are discrete visual steps.
 */
export const MOTION = {
  /** Glyph frame cadence per animation channel (how fast a spinner advances). */
  frame: {
    /** Agent, queue, header and tool channels — smooth braille rotation. */
    primary: 80,
    /** Slower semantic channels: scheduler, handoff, heat and swarm telemetry. */
    channel: 180,
  },

  /** Repaint cadence: how often a component asks the host to redraw. */
  cadence: {
    /** 100+ agents — status transitions dominate. */
    turbo: 100,
    /** 50-99 agents — balanced for medium-large lists. */
    highLoad: 150,
    /** Dashboard with running/queued agents. */
    active: 200,
    /** Compact widget with running/queued agents. */
    widgetActive: 160,
    /** Dashboard idle poll. */
    idle: 750,
    /** Widget idle poll. */
    widgetIdle: 1000,
  },

  /** Frame budgets and animation durations. */
  budget: {
    /** Hard cap on render requests (~60 fps). */
    microtaskGap: 16,
    /**
     * Minimum gap between motion-only repaints while work is active. Surfaces
     * sample glyph frames at the cadence paints actually land — the smallest
     * tick multiple ≥ this gap — so each paint advances exactly one glyph:
     * too long and the spinner reads as stepping, too short and short-cycle
     * styles alias to a single frozen frame.
     */
    dashboardPaint: 160,
    /** Minimum gap between motion-only repaints in the compact widget. */
    widgetPaint: 160,
    /** How long a finished agent's success emphasis settles before dimming. */
    settle: 640,
  },

  /** Finite animation lifetimes. */
  duration: {
    /** Ambient header breathing period. */
    breathe: 2000,
    /** Status message lifetime before it clears. */
    flash: 3000,
    /** Tail of a status message lifetime spent fading out. */
    flashFade: 600,
    /** Spinner showcase style rotation period. */
    showcase: 2500,
  },

  /** Discrete amplitudes. */
  amplitude: {
    /** Sub-cell divisions per terminal cell (eighth blocks). */
    subCell: 8,
    /** Discrete tones in the ambient header breath. */
    breatheTones: 2,
  },
} as const;

export type MotionTokens = typeof MOTION;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function positiveModulo(value: number, divisor: number): number {
  if (!Number.isFinite(value) || divisor <= 0) return 0;
  return ((value % divisor) + divisor) % divisor;
}

// ════════════════════════════════════════════════════════════════════════════
// Pure easing helpers
// ════════════════════════════════════════════════════════════════════════════

/** Symmetric sine ease-in-out. Input and output are clamped to [0, 1]. */
export function easeSine(t: number): number {
  return (1 - Math.cos(Math.PI * clamp01(t))) / 2;
}

/** Cubic ease-in-out. Input and output are clamped to [0, 1]. */
export function easeCubic(t: number): number {
  const x = clamp01(t);
  if (x < 0.5) return 4 * x * x * x;
  const y = -2 * x + 2;
  return 1 - (y * y * y) / 2;
}

/** Expo ease-in-out. Input and output are clamped to [0, 1]. */
export function easeExpo(t: number): number {
  const x = clamp01(t);
  if (x === 0) return 0;
  if (x === 1) return 1;
  if (x < 0.5) return 2 ** (20 * x - 10) / 2;
  return (2 - 2 ** (-20 * x + 10)) / 2;
}

/**
 * Damped-spring step response, normalized to the unit interval.
 *
 * `frequency` is the number of oscillations the spring is allowed to ring over
 * the interval and `damping` is the damping ratio (0 = undamped, 1 = at
 * critical damping). The response is not monotone by design: it overshoots,
 * which is what makes a settle read as physical rather than arithmetic.
 */
export function spring(
  t: number,
  options: { frequency?: number; damping?: number } = {}
): number {
  const x = clamp01(t);
  if (x === 0) return 0;
  if (x === 1) return 1;
  const frequency = options.frequency ?? 1.5;
  const damping = options.damping ?? 0.7;
  if (frequency <= 0) return 1;
  const omega = 2 * Math.PI * frequency;
  const zeta = damping <= 0 ? 0.0001 : Math.min(damping, 0.99);
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  const decay = Math.exp(-zeta * omega * x);
  return (
    1 -
    decay *
      (Math.cos(omegaD * x) + ((zeta * omega) / omegaD) * Math.sin(omegaD * x))
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Time-based phase
// ════════════════════════════════════════════════════════════════════════════

/**
 * Continuous phase in [0, 1) for a repeating animation.
 *
 * Phase is derived from elapsed time, never from a tick counter, so a frame
 * that arrives late lands further along rather than being skipped.
 */
export function phaseAt(elapsedMs: number, periodMs: number): number {
  if (periodMs <= 0) return 0;
  return positiveModulo(elapsedMs, periodMs) / periodMs;
}

/**
 * Frame index for a discrete glyph sequence at a point in time.
 *
 * `anchor` is the wall-clock instant the animation started; `frameMs` is the
 * per-frame cadence. `count` wraps the result into the glyph sequence length.
 */
export function frameIndexAt(
  anchorMs: number,
  nowMs: number,
  frameMs: number = MOTION.frame.primary,
  count?: number
): number {
  const safeFrame = Math.max(1, frameMs);
  const index = Math.floor((nowMs - anchorMs) / safeFrame);
  if (count !== undefined && count > 0) return positiveModulo(index, count);
  return Math.max(index, 0);
}

/** Ambient breath level in [0, 1]: rest → peak → rest over one full period. */
export function pulseLevel(
  elapsedMs: number,
  periodMs: number = MOTION.duration.breathe
): number {
  return (1 - Math.cos(2 * Math.PI * phaseAt(elapsedMs, periodMs))) / 2;
}

/** Discrete tone index for the ambient breath (0 = calm, tones-1 = peak). */
export function breatheTone(
  elapsedMs: number,
  periodMs: number = MOTION.duration.breathe,
  tones: number = MOTION.amplitude.breatheTones
): number {
  const safeTones = Math.max(1, Math.floor(tones));
  const level = pulseLevel(elapsedMs, periodMs);
  return Math.min(safeTones - 1, Math.floor(level * safeTones));
}

/**
 * Settle progress for a finished row: 0 at completion, rising to 1 once the
 * row has cooled (a spring, so it arrives with a little weight).
 */
export function settleLevel(
  elapsedMs: number,
  durationMs: number = MOTION.budget.settle
): number {
  if (durationMs <= 0) return 0;
  return spring(clamp01(elapsedMs / durationMs));
}

/** Fade level for a finite flash: 1 while fresh, decaying to 0 at the end. */
export function flashLevel(
  elapsedMs: number,
  lifetimeMs: number = MOTION.duration.flash,
  fadeMs: number = MOTION.duration.flashFade
): number {
  if (elapsedMs <= 0) return 1;
  if (elapsedMs >= lifetimeMs) return 0;
  const fade = Math.min(Math.max(0, fadeMs), lifetimeMs);
  if (fade === 0) return 1;
  const fadeStart = lifetimeMs - fade;
  if (elapsedMs <= fadeStart) return 1;
  return 1 - easeCubic((elapsedMs - fadeStart) / fade);
}

/**
 * Paces motion-only repaints: `due()` returns true at most once per period.
 *
 * This replaces per-widget frame counters (`frame % 3 === 0`) with a stable
 * time budget that does not care how often the tick fired.
 */
export class FramePacer {
  /** `-Infinity` means "never painted", so the first check is always due. */
  private lastPaintAt = Number.NEGATIVE_INFINITY;

  constructor(readonly periodMs: number) {}

  /** True when a paint is due at `now`; records the paint and returns true. */
  due(now: number): boolean {
    if (now - this.lastPaintAt < this.periodMs) return false;
    this.lastPaintAt = now;
    return true;
  }

  /** True when a paint is due at `now`, without recording it. */
  isDue(now: number): boolean {
    return now - this.lastPaintAt >= this.periodMs;
  }

  /** Forget the last paint so the next check is due immediately. */
  reset(): void {
    this.lastPaintAt = Number.NEGATIVE_INFINITY;
  }

  get lastPaint(): number {
    return this.lastPaintAt;
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Cadence policy
// ════════════════════════════════════════════════════════════════════════════

export type CadenceRole = "dashboard" | "widget";

export interface CadenceInput {
  /** Agents currently in the manager (drives load-based cadence). */
  agentCount: number;
  /** Whether anything is running or queued. */
  hasActive: boolean;
  /** Idle period override (framework setting). */
  idleMs?: number;
}

/**
 * One cadence policy for every surface: load first, activity second, idle last.
 *
 * Components ask this function instead of carrying their own threshold table,
 * so the dashboard and the two widgets cannot drift apart on frame rates.
 */
export function resolveCadence(role: CadenceRole, input: CadenceInput): number {
  if (role === "dashboard") {
    if (input.agentCount >= 100) return MOTION.cadence.turbo;
    if (input.agentCount >= 50) return MOTION.cadence.highLoad;
  }
  if (input.hasActive) {
    return role === "dashboard"
      ? MOTION.cadence.active
      : MOTION.cadence.widgetActive;
  }
  if (input.idleMs !== undefined) return Math.max(1, input.idleMs);
  return role === "dashboard" ? MOTION.cadence.idle : MOTION.cadence.widgetIdle;
}

// ════════════════════════════════════════════════════════════════════════════
// The one clock
// ════════════════════════════════════════════════════════════════════════════

export type MotionTimer = ReturnType<typeof setTimeout>;

/**
 * Default frame timer. Unreferenced on purpose: an animation frame must never
 * be the reason the process stays alive, so a lease that outlives its surface
 * parks a timer instead of blocking host exit. Tests inject their own
 * scheduler, which is also how the unref-ability here is pinned.
 */
export function defaultMotionTimer(
  callback: () => void,
  delayMs: number
): MotionTimer {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return handle;
}

export interface MotionClockOptions {
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => MotionTimer;
  clearTimer?: (handle: MotionTimer) => void;
}

/** What a leased consumer receives on every due frame. */
export interface MotionFrame {
  /** Wall-clock instant of the frame. */
  readonly now: number;
  /** Monotonic frame counter for the clock as a whole. */
  readonly tick: number;
}

export interface MotionLeaseOptions {
  /** Lease is dropped (and its timer released) once this returns false. */
  isAlive?: () => boolean;
}

export interface MotionLease {
  /** Millisecond period between frames for this consumer. */
  cadenceMs: number;
  onFrame: (frame: MotionFrame) => void;
  isAlive?: () => boolean;
  nextDue: number;
}

/**
 * A single scheduler shared by every animated surface.
 *
 * Consumers lease a cadence and a callback; the clock keeps one timer armed for
 * the soonest due lease, invokes every due lease per frame, and drops leases
 * whose `isAlive` returns false. When the last lease goes, the timer is cleared
 * and the process is animation-free.
 */
export class MotionClock {
  private readonly leases = new Map<string, MotionLease>();
  private timer: MotionTimer | undefined;
  private tick = 0;
  private readonly nowFn: () => number;
  private readonly setTimer: (
    callback: () => void,
    delayMs: number
  ) => MotionTimer;
  private readonly clearTimerFn: (handle: MotionTimer) => void;

  constructor(options: MotionClockOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? defaultMotionTimer;
    this.clearTimerFn =
      options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  /**
   * Lease a cadence. Returns a release function; leasing the same key again
   * updates the existing lease instead of stacking a second one.
   */
  lease(
    key: string,
    cadenceMs: number,
    onFrame: (frame: MotionFrame) => void,
    options: MotionLeaseOptions = {}
  ): () => void {
    const safeCadence = Math.max(1, Math.floor(cadenceMs));
    // Always a fresh entry: the release below is bound to this object, so a
    // stale release after a re-lease cannot cancel the new owner's lease.
    // Replacing the entry (rather than mutating it) keeps that identity tight;
    // Map keeps the key's original iteration position.
    const entry: MotionLease = {
      cadenceMs: safeCadence,
      onFrame,
      isAlive: options.isAlive,
      nextDue: this.nowFn() + safeCadence,
    };
    this.leases.set(key, entry);
    this.arm();
    // Bound to this lease entry: if the key is re-leased by a new owner, a
    // stale release must not cancel the new owner's lease.
    return () => {
      if (this.leases.get(key) !== entry) return;
      this.leases.delete(key);
      this.arm();
    };
  }

  /** Change a live lease's cadence (restarting its period from now). */
  setCadence(key: string, cadenceMs: number): boolean {
    const lease = this.leases.get(key);
    if (!lease) return false;
    lease.cadenceMs = Math.max(1, Math.floor(cadenceMs));
    lease.nextDue = this.nowFn() + lease.cadenceMs;
    this.arm();
    return true;
  }

  /** Whether a key currently holds a lease. */
  has(key: string): boolean {
    return this.leases.has(key);
  }

  /** Release one lease. */
  cancel(key: string): void {
    this.leases.delete(key);
    this.arm();
  }

  /** Release every lease and stop the timer. */
  cancelAll(): void {
    this.leases.clear();
    this.arm();
  }

  /** True while at least one lease is held and the timer is armed. */
  get running(): boolean {
    return this.timer !== undefined;
  }

  /** Number of live leases. */
  get size(): number {
    return this.leases.size;
  }

  /** Shortest cadence among live leases, or 0 when idle. */
  get cadenceMs(): number {
    let shortest = 0;
    for (const lease of this.leases.values()) {
      if (shortest === 0 || lease.cadenceMs < shortest)
        shortest = lease.cadenceMs;
    }
    return shortest;
  }

  /** Frames delivered since construction (exposed for metrics and tests). */
  get frameCount(): number {
    return this.tick;
  }

  private arm(): void {
    if (this.timer !== undefined) {
      this.clearTimerFn(this.timer);
      this.timer = undefined;
    }
    if (this.leases.size === 0) return;

    let due = Number.POSITIVE_INFINITY;
    for (const lease of this.leases.values()) {
      if (lease.nextDue < due) due = lease.nextDue;
    }
    const delay = Math.max(0, due - this.nowFn());
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      this.pump();
    }, delay);
  }

  /** A throwing `isAlive` kills the lease, never the pump. */
  private leaseAlive(lease: MotionLease): boolean {
    try {
      return !lease.isAlive || lease.isAlive();
    } catch {
      return false;
    }
  }

  private pump(): void {
    const now = this.nowFn();
    this.tick++;

    const due: MotionLease[] = [];
    const dueKeys: string[] = [];
    for (const [key, lease] of this.leases) {
      if (!this.leaseAlive(lease)) {
        // A reentrant isAlive may have re-leased the key — drop the dead
        // entry only, never its replacement.
        if (this.leases.get(key) === lease) this.leases.delete(key);
        continue;
      }
      if (lease.nextDue <= now) {
        due.push(lease);
        dueKeys.push(key);
      }
    }

    for (let i = 0; i < due.length; i++) {
      const key = dueKeys[i];
      const lease = due[i];
      // A callback earlier in this batch may have cancelled, re-leased or
      // rescheduled this key — re-check identity and deadline before firing.
      if (this.leases.get(key) !== lease) continue;
      if (lease.nextDue > now) continue;
      lease.nextDue = now + lease.cadenceMs;
      try {
        lease.onFrame({ now, tick: this.tick });
      } catch (error) {
        // A broken consumer must not take the fleet's animation down.
        logger.warn("motion:frame-failed", {
          key,
          error: error instanceof Error ? error.message : String(error),
        });
        // The callback may have re-leased its key before throwing — delete
        // only when this entry still owns it.
        if (this.leases.get(key) === lease) this.leases.delete(key);
        continue;
      }
      if (this.leases.get(key) === lease && !this.leaseAlive(lease)) {
        this.leases.delete(key);
      }
    }

    this.arm();
  }
}

let sharedClock: MotionClock | undefined;

/** The process-wide motion clock. All animated components lease from this. */
export function getMotionClock(): MotionClock {
  if (!sharedClock) sharedClock = new MotionClock();
  return sharedClock;
}

/**
 * Replace the shared clock (tests only). Pass `undefined` to restore the lazy
 * default. The previous clock is stopped so no stray timer survives.
 */
export function setMotionClock(
  clock: MotionClock | undefined
): MotionClock | undefined {
  const previous = sharedClock;
  previous?.cancelAll();
  sharedClock = clock;
  return previous;
}
