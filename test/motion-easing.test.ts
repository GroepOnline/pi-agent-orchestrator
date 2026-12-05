import { describe, expect, it } from "vitest";
import {
  breatheTone,
  easeCubic,
  easeExpo,
  easeSine,
  FramePacer,
  flashLevel,
  MOTION,
  phaseAt,
  pulseLevel,
  settleLevel,
  spring,
} from "../src/ui/motion.js";

const EASINGS = [
  ["easeSine", easeSine],
  ["easeCubic", easeCubic],
  ["easeExpo", easeExpo],
  ["spring", spring],
] as const;

describe.each(EASINGS)("%s", (_name, ease) => {
  it("is anchored at both ends", () => {
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
  });

  it("clamps input outside the unit interval", () => {
    expect(ease(-5)).toBe(0);
    expect(ease(5)).toBe(1);
  });

  it("stays inside a bounded overshoot band", () => {
    for (let t = 0; t <= 1; t += 0.01) {
      const value = ease(t);
      expect(value).toBeGreaterThanOrEqual(-0.05);
      expect(value).toBeLessThanOrEqual(1.1);
    }
  });

  it("is deterministic", () => {
    expect(ease(0.37)).toBe(ease(0.37));
  });
});

describe("easeSine / easeCubic / easeExpo", () => {
  it("are monotone", () => {
    for (const ease of [easeSine, easeCubic, easeExpo]) {
      let previous = ease(0);
      for (let t = 0.01; t <= 1; t += 0.01) {
        const value = ease(t);
        expect(value).toBeGreaterThanOrEqual(previous - 1e-9);
        previous = value;
      }
    }
  });

  it("easeSine is symmetric around the midpoint", () => {
    expect(easeSine(0.5)).toBeCloseTo(0.5, 10);
    for (let t = 0; t <= 0.5; t += 0.05) {
      expect(easeSine(t) + easeSine(1 - t)).toBeCloseTo(1, 8);
    }
  });
});

describe("spring", () => {
  it("settles to rest at the end of the interval", () => {
    expect(spring(1)).toBe(1);
    expect(spring(0.999)).toBeCloseTo(1, 2);
  });

  it("overshoots before settling, which is what reads as physical", () => {
    const peak = Math.max(...Array.from({ length: 100 }, (_, i) => spring(i / 100)));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(1.1);
  });
});

describe("phaseAt", () => {
  it("wraps continuously and stays in [0, 1)", () => {
    expect(phaseAt(0, 1000)).toBe(0);
    expect(phaseAt(250, 1000)).toBeCloseTo(0.25, 10);
    expect(phaseAt(1250, 1000)).toBeCloseTo(0.25, 10);
    expect(phaseAt(-250, 1000)).toBeCloseTo(0.75, 10);
  });

  it("returns 0 for a non-positive period instead of dividing by zero", () => {
    expect(phaseAt(500, 0)).toBe(0);
  });
});

describe("pulseLevel / breatheTone", () => {
  it("breathes on the configured period", () => {
    expect(pulseLevel(0, 2000)).toBe(0);
    expect(pulseLevel(1000, 2000)).toBeCloseTo(1, 6);
    expect(pulseLevel(2000, 2000)).toBe(0);
  });

  it("maps the breath onto the configured number of tones", () => {
    expect(breatheTone(0, 2000, 2)).toBe(0);
    expect(breatheTone(1000, 2000, 2)).toBe(1);
    expect(breatheTone(1000, 2000, 1)).toBe(0);
  });
});

describe("settleLevel", () => {
  it("starts at zero and rises to full emphasis", () => {
    expect(settleLevel(0)).toBe(0);
    expect(settleLevel(MOTION.budget.settle)).toBe(1);
    expect(settleLevel(MOTION.budget.settle * 2)).toBe(1);
  });

  it("crosses its midpoint inside the settle window", () => {
    expect(settleLevel(MOTION.budget.settle / 2)).toBeGreaterThan(0.5);
  });

  it("returns zero when the window is zero", () => {
    expect(settleLevel(100, 0)).toBe(0);
  });
});

describe("flashLevel", () => {
  it("holds full brightness until the fade tail", () => {
    expect(flashLevel(0)).toBe(1);
    expect(flashLevel(MOTION.duration.flash - MOTION.duration.flashFade)).toBe(1);
  });

  it("decays to zero by the end of its lifetime", () => {
    expect(flashLevel(MOTION.duration.flash)).toBe(0);
    expect(flashLevel(MOTION.duration.flash + 1)).toBe(0);
  });

  it("is monotone across the fade", () => {
    let previous = 1;
    for (let elapsed = 0; elapsed <= MOTION.duration.flash; elapsed += 25) {
      const level = flashLevel(elapsed);
      expect(level).toBeLessThanOrEqual(previous + 1e-9);
      previous = level;
    }
  });
});

describe("FramePacer", () => {
  it("permits one paint per period", () => {
    const pacer = new FramePacer(320);

    expect(pacer.due(1000)).toBe(true);
    expect(pacer.due(1100)).toBe(false);
    expect(pacer.due(1319)).toBe(false);
    expect(pacer.due(1320)).toBe(true);
  });

  it("does not consume a paint when only checking", () => {
    const pacer = new FramePacer(320);

    expect(pacer.isDue(1000)).toBe(true);
    expect(pacer.isDue(1000)).toBe(true);
    expect(pacer.due(1000)).toBe(true);
    expect(pacer.isDue(1100)).toBe(false);
  });

  it("resets so the next check is due immediately", () => {
    const pacer = new FramePacer(320);

    pacer.due(0);
    expect(pacer.due(10)).toBe(false);
    pacer.reset();
    expect(pacer.due(10)).toBe(true);
  });
});
