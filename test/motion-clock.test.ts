import { describe, expect, it, vi } from "vitest";
import {
  defaultMotionTimer,
  frameIndexAt,
  MOTION,
  MotionClock,
  resolveCadence,
} from "../src/ui/motion.js";

vi.mock("../src/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/**
 * Virtual harness: drives the clock with an explicit `now` and a single
 * pending timer, so frame sequences are exact instead of wall-clock dependent.
 */
function harness() {
  let now = 0;
  let pending: { at: number; id: object; cb: () => void } | null = null;
  const liveTimers = new Set<object>();
  let maxLiveTimers = 0;

  const clock = new MotionClock({
    now: () => now,
    setTimer: (cb, delayMs) => {
      const id = {};
      pending = { at: now + delayMs, id, cb };
      liveTimers.add(id);
      maxLiveTimers = Math.max(maxLiveTimers, liveTimers.size);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      liveTimers.delete(handle as unknown as object);
      if (pending && pending.id === (handle as unknown as object)) pending = null;
    },
  });

  return {
    clock,
    now: () => now,
    hasTimer: () => pending !== null,
    liveTimerCount: () => liveTimers.size,
    maxLiveTimerCount: () => maxLiveTimers,
    /** Advance virtual time, firing every due frame on the way. */
    advance: (ms: number) => {
      const target = now + ms;
      while (pending && pending.at <= target) {
        const step = pending;
        pending = null;
        liveTimers.delete(step.id);
        now = step.at;
        step.cb();
      }
      now = target;
    },
  };
}

describe("MotionClock", () => {
  it("drives every lease from a single timer", () => {
    const h = harness();
    const fast: number[] = [];
    const slow: number[] = [];

    h.clock.lease("fast", MOTION.frame.primary, ({ now }) => fast.push(now));
    h.clock.lease("slow", MOTION.cadence.active, ({ now }) => slow.push(now));

    expect(h.hasTimer()).toBe(true);
    expect(h.clock.size).toBe(2);

    h.advance(MOTION.frame.primary);
    expect(fast).toEqual([MOTION.frame.primary]);
    expect(slow).toEqual([]);

    h.advance(MOTION.cadence.active - MOTION.frame.primary);
    expect(slow).toEqual([MOTION.cadence.active]);
    expect(fast.length).toBeGreaterThan(1);

    // Re-arming clears the old timer first — a second outstanding timer would
    // mean a leaked handle, not a shared clock.
    expect(h.maxLiveTimerCount()).toBe(1);
  });

  it("stops its timer when the last lease is released", () => {
    const h = harness();
    const release = h.clock.lease("only", MOTION.frame.primary, () => {});

    expect(h.clock.running).toBe(true);
    expect(h.hasTimer()).toBe(true);

    release();

    expect(h.clock.running).toBe(false);
    expect(h.hasTimer()).toBe(false);

    const frames: number[] = [];
    h.clock.lease("late", MOTION.frame.primary, ({ now }) => frames.push(now));
    h.advance(MOTION.frame.primary * 3);
    expect(frames.length).toBe(3);
  });

  it("drops leases whose consumer died", () => {
    const h = harness();
    let alive = true;
    h.clock.lease("mortal", MOTION.frame.primary, () => {
      alive = false;
    }, { isAlive: () => alive });

    h.advance(MOTION.frame.primary);

    expect(h.clock.size).toBe(0);
    expect(h.hasTimer()).toBe(false);
  });

  it("drops a lease whose consumer is dead before the first frame", () => {
    const h = harness();
    let fired = false;
    h.clock.lease("stillborn", MOTION.frame.primary, () => {
      fired = true;
    }, { isAlive: () => false });

    h.advance(MOTION.frame.primary * 2);

    expect(fired).toBe(false);
    expect(h.clock.size).toBe(0);
    expect(h.hasTimer()).toBe(false);
  });

  it("drops a lease whose isAlive throws instead of killing the pump", () => {
    const h = harness();
    const healthy: number[] = [];
    h.clock.lease("sick", MOTION.frame.primary, () => {}, {
      isAlive: () => {
        throw new Error("liveness probe failed");
      },
    });
    h.clock.lease("healthy", MOTION.frame.primary, ({ now }) => healthy.push(now));

    h.advance(MOTION.frame.primary);

    expect(healthy).toEqual([MOTION.frame.primary]);
    expect(h.clock.has("sick")).toBe(false);
    expect(h.clock.has("healthy")).toBe(true);
  });

  it("does not release a re-leased key when an older owner calls release", () => {
    const h = harness();
    const first = h.clock.lease("shared", MOTION.frame.primary, () => {});
    const secondFrames: number[] = [];
    h.clock.lease("shared", MOTION.frame.primary, ({ now }) => secondFrames.push(now));

    first();
    expect(h.clock.has("shared")).toBe(true);

    h.advance(MOTION.frame.primary);
    expect(secondFrames).toEqual([MOTION.frame.primary]);
  });

  it("skips a collected lease that was cancelled and re-leased during the same frame", () => {
    const h = harness();
    const bFrames: number[] = [];
    let once = true;
    h.clock.lease("a", 50, () => {
      if (!once) return;
      once = false;
      h.clock.cancel("b");
      h.clock.lease("b", 200, ({ now }) => bFrames.push(now));
    });
    h.clock.lease("b", 50, ({ now }) => bFrames.push(now));

    h.advance(50);
    // B was collected as due, but A cancelled and re-leased it: the stale
    // entry must not fire, and the new lease keeps its own deadline.
    expect(bFrames).toEqual([]);

    h.advance(200);
    expect(bFrames).toEqual([250]);
  });

  it("honours a cadence change another callback made to a collected lease", () => {
    const h = harness();
    const bFrames: number[] = [];
    let once = true;
    h.clock.lease("a", 50, () => {
      if (!once) return;
      once = false;
      h.clock.setCadence("b", 200);
    });
    h.clock.lease("b", 50, ({ now }) => bFrames.push(now));

    h.advance(50);
    expect(bFrames).toEqual([]);

    h.advance(200);
    expect(bFrames).toEqual([250]);
  });

  it("applies a cadence change made during a frame to the next period", () => {
    const h = harness();
    const frames: number[] = [];
    let first = true;
    h.clock.lease("adaptive", 50, ({ now }) => {
      frames.push(now);
      if (first) {
        first = false;
        h.clock.setCadence("adaptive", 200);
      }
    });

    h.advance(50);
    expect(frames).toEqual([50]);

    h.advance(199);
    expect(frames).toEqual([50]);

    h.advance(1);
    expect(frames).toEqual([50, 250]);
  });

  it("survives a consumer that throws and keeps the rest animating", () => {
    const h = harness();
    const healthy: number[] = [];

    h.clock.lease("broken", MOTION.frame.primary, () => {
      throw new Error("boom");
    });
    h.clock.lease("healthy", MOTION.frame.primary, ({ now }) => healthy.push(now));

    h.advance(MOTION.frame.primary);

    expect(healthy.length).toBe(1);
    expect(h.clock.has("broken")).toBe(false);
    expect(h.clock.has("healthy")).toBe(true);
  });

  it("reports the shortest cadence and the frame count", () => {
    const h = harness();
    h.clock.lease("a", MOTION.cadence.active, () => {});
    h.clock.lease("b", MOTION.frame.primary, () => {});

    expect(h.clock.cadenceMs).toBe(MOTION.frame.primary);

    h.advance(MOTION.frame.primary);
    expect(h.clock.frameCount).toBe(1);
  });
});

describe("time-based phase", () => {
  it("derives the frame from elapsed time, not from how many ticks fired", () => {
    const anchor = 1_000;

    // Same timestamp reached through wildly different tick patterns.
    expect(frameIndexAt(anchor, anchor + 400)).toBe(5);
    expect(frameIndexAt(anchor, anchor + 400)).toBe(5);
    expect(frameIndexAt(anchor, anchor + 401)).toBe(5);
    expect(frameIndexAt(anchor, anchor + 480)).toBe(6);
  });

  it("advances at most one frame per cadence window", () => {
    const anchor = 0;
    let previous = frameIndexAt(anchor, anchor);

    for (let elapsed = 1; elapsed <= 2_000; elapsed++) {
      const frame = frameIndexAt(anchor, elapsed);
      expect(frame - previous).toBeLessThanOrEqual(1);
      expect(frame).toBeGreaterThanOrEqual(previous);
      previous = frame;
    }
  });

  it("wraps a phase into the glyph sequence length", () => {
    const frames = 10;
    const anchor = 0;
    for (let elapsed = 0; elapsed <= 1_000; elapsed += MOTION.frame.primary) {
      const index = frameIndexAt(anchor, elapsed, MOTION.frame.primary, frames);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(frames);
    }
    expect(frameIndexAt(0, MOTION.frame.primary * 10, MOTION.frame.primary, 10)).toBe(0);
  });

  it("clamps pre-anchor timestamps to the first frame", () => {
    expect(frameIndexAt(500, 0)).toBe(0);
  });
});

describe("cadence policy", () => {
  it("scales the dashboard cadence with load", () => {
    expect(resolveCadence("dashboard", { agentCount: 120, hasActive: true })).toBe(MOTION.cadence.turbo);
    expect(resolveCadence("dashboard", { agentCount: 60, hasActive: true })).toBe(MOTION.cadence.highLoad);
    expect(resolveCadence("dashboard", { agentCount: 3, hasActive: true })).toBe(MOTION.cadence.active);
    expect(resolveCadence("dashboard", { agentCount: 3, hasActive: false })).toBe(MOTION.cadence.idle);
  });

  it("honours the configured idle period", () => {
    expect(resolveCadence("dashboard", { agentCount: 0, hasActive: false, idleMs: 1500 })).toBe(1500);
  });

  it("keeps the widget on its own two speeds", () => {
    expect(resolveCadence("widget", { agentCount: 500, hasActive: true })).toBe(MOTION.cadence.widgetActive);
    expect(resolveCadence("widget", { agentCount: 500, hasActive: false })).toBe(MOTION.cadence.widgetIdle);
  });
});

describe("frame timer", () => {
  it("does not keep the host process alive", () => {
    // A leaked lease must park a timer, never block host exit: the default
    // frame timer is unreferenced.
    const timer = defaultMotionTimer(() => {}, MOTION.cadence.idle);
    expect(typeof timer.unref).toBe("function");
    clearTimeout(timer);
  });
});
