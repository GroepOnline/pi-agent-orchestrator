import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdaptiveTick } from "../src/ui/adaptive-tick.js";
import { getMotionClock, MOTION } from "../src/ui/motion.js";

describe("AdaptiveTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("self-reschedules until stopped", () => {
    const onTick = vi.fn();
    const tick = new AdaptiveTick(() => true, onTick, 100);
    tick.ensure();

    vi.advanceTimersByTime(100);
    expect(onTick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(onTick).toHaveBeenCalledTimes(2);

    tick.stop();
    vi.advanceTimersByTime(500);
    expect(onTick).toHaveBeenCalledTimes(2);
  });

  it("honors interval changes applied during onTick", () => {
    let calls = 0;
    const tick = new AdaptiveTick(() => true, () => {
      calls += 1;
      if (calls === 1) tick.setIntervalMs(200);
    }, 50);
    tick.ensure();
    vi.advanceTimersByTime(50);
    expect(calls).toBe(1);
    // Next auto-schedule uses the updated 200ms cadence.
    vi.advanceTimersByTime(199);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(1);
    expect(calls).toBe(2);
  });

  it("stops rescheduling when isAlive becomes false", () => {
    let alive = true;
    const onTick = vi.fn(() => {
      alive = false;
    });
    const tick = new AdaptiveTick(() => alive, onTick, 10);
    tick.ensure();
    vi.advanceTimersByTime(10);
    expect(onTick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(onTick).toHaveBeenCalledTimes(1);
  });

  it("honors stop() called during onTick", () => {
    const tick = new AdaptiveTick(() => true, () => {
      tick.stop();
    }, 10);
    tick.ensure();
    vi.advanceTimersByTime(10);
    vi.advanceTimersByTime(100);
    expect(tick.running).toBe(false);
  });
});

describe("AdaptiveTick — shared clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("leases every tick from one process-wide timer", () => {
    getMotionClock().cancelAll();
    const onTick = [vi.fn(), vi.fn(), vi.fn()];
    const ticks = [
      new AdaptiveTick(() => true, onTick[0]!, 160),
      new AdaptiveTick(() => true, onTick[1]!, 200),
      new AdaptiveTick(() => true, onTick[2]!, 1000),
    ];

    for (const tick of ticks) tick.ensure();

    expect(ticks.filter((tick) => tick.running).length).toBe(3);
    expect(vi.getTimerCount()).toBe(1);

    // Each lease fires at its own cadence off the shared timer.
    vi.advanceTimersByTime(160);
    expect(onTick[0]).toHaveBeenCalledTimes(1);
    expect(onTick[1]).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(onTick[1]).toHaveBeenCalledTimes(1);
    expect(onTick[2]).not.toHaveBeenCalled();

    // Stopping one tick leaves the others running.
    ticks[0]!.stop();
    vi.advanceTimersByTime(800);
    expect(onTick[2]).toHaveBeenCalledTimes(1);
    expect(onTick[0]).toHaveBeenCalledTimes(1);
    expect(onTick[1]!.mock.calls.length).toBeGreaterThan(1);

    for (const tick of ticks) tick.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the clock when disposed while idle", () => {
    getMotionClock().cancelAll();
    const onTick = vi.fn();
    const tick = new AdaptiveTick(() => true, onTick, MOTION.cadence.widgetIdle);
    tick.ensure();

    vi.advanceTimersByTime(MOTION.cadence.widgetIdle);
    expect(onTick).toHaveBeenCalledTimes(1);

    tick.stop();
    vi.advanceTimersByTime(MOTION.cadence.widgetIdle * 4);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
