import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenderScheduler } from "../src/ui/render-scheduler.js";

/**
 * Injected `now` drives the rate-limit math; fake timers drive the coalesce
 * timer and the microtask queue, so every phase is exact.
 */
function setup(minGapMs = 20) {
  let now = 1_000;
  const renders: number[] = [];
  const requests: number[] = [];
  const renderedAts: number[] = [];
  const scheduler = new RenderScheduler({
    requestFrame: () => renders.push(now),
    minGapMs,
    now: () => now,
    onRequest: () => requests.push(now),
    onRender: (at) => renderedAts.push(at),
  });
  return {
    scheduler,
    renders,
    requests,
    renderedAts,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("RenderScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "queueMicrotask"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a burst of requests into one microtask render", () => {
    const s = setup();
    s.scheduler.request();
    s.scheduler.request();
    s.scheduler.request();

    expect(s.renders).toHaveLength(0);
    vi.advanceTimersByTime(0);
    expect(s.renders).toEqual([1_000]);
    expect(s.requests).toHaveLength(3);
  });

  it("defers a request inside the rate-limit gap to one trailing render", () => {
    const s = setup();
    s.scheduler.request();
    vi.advanceTimersByTime(0);
    expect(s.renders).toEqual([1_000]);

    s.advance(10);
    s.scheduler.request();
    expect(s.scheduler.isCoalescing).toBe(true);

    // Injected `now` moves independently of fake timers: land the clock at the
    // gap's end before letting the armed coalesce timer fire.
    s.advance(10);
    vi.advanceTimersByTime(10);
    expect(s.renders).toEqual([1_000, 1_020]);
    // The deferred dispatch re-enters the gate privately — it must not be
    // counted as a second caller request.
    expect(s.requests).toHaveLength(2);
  });

  it("does not double-render when a real render lands inside the coalesce window", () => {
    const s = setup();
    s.scheduler.request();
    vi.advanceTimersByTime(0);

    s.advance(10);
    s.scheduler.request(); // arms the coalesce timer for the remaining 10ms

    s.advance(15); // now = 1025, past the gap — this request renders directly
    s.scheduler.request();
    vi.advanceTimersByTime(0);
    expect(s.renders).toEqual([1_000, 1_025]);

    // The stale timer fires now that the intervening render already happened:
    // it must defer again instead of rendering in the same tick.
    s.advance(10); // now = 1035
    vi.advanceTimersByTime(10);
    expect(s.renders).toEqual([1_000, 1_025]);

    // The deferred trailing render still lands once the gap elapses.
    s.advance(10); // now = 1045
    vi.advanceTimersByTime(10);
    expect(s.renders).toEqual([1_000, 1_025, 1_045]);
  });

  it("stops accepting work after dispose and drops the pending coalesce", () => {
    const s = setup();
    s.scheduler.request();
    vi.advanceTimersByTime(0);

    s.advance(10);
    s.scheduler.request();
    expect(s.scheduler.isCoalescing).toBe(true);

    s.scheduler.dispose();
    expect(s.scheduler.isCoalescing).toBe(false);

    s.scheduler.request();
    vi.advanceTimersByTime(50);
    expect(s.renders).toEqual([1_000]);
    expect(s.requests).toHaveLength(2);
  });

  it("ignores requests once the owner is closed", () => {
    const s = setup();
    let closed = false;
    const scheduler = new RenderScheduler({
      requestFrame: () => s.renders.push(0),
      isClosed: () => closed,
    });
    // Queued while open, closed before the flush: the microtask re-checks
    // isClosed before painting, so this request must never render.
    scheduler.request();
    closed = true;
    vi.advanceTimersByTime(0);
    expect(s.renders).toHaveLength(0);

    // The early request() guard drops new work while closed.
    scheduler.request();
    vi.advanceTimersByTime(0);
    expect(s.renders).toHaveLength(0);
  });
});
