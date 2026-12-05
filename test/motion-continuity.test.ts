import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/types.js";
import type { AgentActivity } from "../src/ui/agent-ui-types.js";
import { renderAgentWidget } from "../src/ui/agent-widget-renderer.js";
import { buildDashboardBodyLines, renderDashboardHeader } from "../src/ui/dashboard/index.js";
import { renderProgressBar, subCellFill } from "../src/ui/dashboard/progress.js";
import type { DashboardRenderState } from "../src/ui/dashboard/types.js";
import { frameIndexAt, MOTION } from "../src/ui/motion.js";
import type { BoxChars, DashboardTheme, Theme } from "../src/ui/theme.js";
import { visibleWidth } from "../src/ui/tui-shim.js";

const theme: Theme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

const th: DashboardTheme = {
  border: "\x1b[31m",
  title: "\x1b[1;37m",
  dim: "\x1b[2m",
  muted: "\x1b[37m",
  highlight: "\x1b[1;33m",
  accent: "\x1b[1;36m",
  success: "\x1b[1;32m",
  error: "\x1b[1;31m",
  reset: "\x1b[0m",
  bgCard: "",
  bgSelected: "",
  bgHeader: "",
};

const box: BoxChars = {
  tl: "╭", tr: "╮", bl: "╰", br: "╯",
  l: "│", r: "│", h: "─", ml: "├", mr: "┤",
};

/** Fixed wall-clock anchor so frame math is exact, not test-runtime dependent. */
const ANCHOR = 1_700_000_000_000;

function record(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "alpha",
    type: "Explore",
    description: "map the auth subsystem",
    status: "running",
    toolUses: 3,
    startedAt: ANCHOR - 3_600_000,
    spawnedAt: ANCHOR - 3_600_000,
    lifetimeUsage: { input: 1_000, output: 500, cacheWrite: 100 },
    compactionCount: 0,
    currentLevel: 0,
    totalSpawned: 0,
    ...overrides,
  } as AgentRecord;
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderWidgetFrame(frame: number, agents: AgentRecord[], columns = 100): string[] {
  return renderAgentWidget({
    agents,
    agentActivity: new Map<string, AgentActivity>(),
    frame,
    shouldShowFinished: () => true,
    theme,
    tui: { terminal: { columns } },
  });
}

function differingCells(a: string, b: string): number {
  const left = stripAnsi(a);
  const right = stripAnsi(b);
  let differing = Math.abs(left.length - right.length);
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (left[i] !== right[i]) differing++;
  }
  return differing;
}

function dashboardState(agents: AgentRecord[]): DashboardRenderState {
  return {
    agents,
    selectedIndex: 0,
    selectedIds: new Set<string>(),
    frame: 0,
    agentActivity: new Map<string, AgentActivity>(),
  };
}

describe("motion continuity", () => {
  // Renderers read Date.now() for elapsed time and settle levels; pin it so
  // "same instant" and frame-diff assertions do not depend on wall time.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ANCHOR);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps widget geometry fixed while an agent runs", () => {
    for (const columns of [60, 80, 100, 140]) {
      const agents = [record(), record({ id: "bravo", type: "Plan" })];
      const shapes = new Set<string>();
      const frames = new Set<string>();

      for (let tick = 0; tick < 25; tick++) {
        const frame = frameIndexAt(ANCHOR, ANCHOR + tick * MOTION.frame.primary);
        const lines = renderWidgetFrame(frame, agents, columns);
        shapes.add(lines.map((line) => visibleWidth(line)).join(","));
        frames.add(lines.join("\n"));
      }

      // One row height, one column width: the widget never reflows while moving.
      expect(shapes.size).toBe(1);
      // Motion is real: the glyphs advance across frames.
      expect(frames.size).toBeGreaterThan(1);
    }
  });

  it("advances exactly one glyph per widget repaint period", () => {
    // The widget samples its frame at the paint budget: a slower sampling
    // would skip whole cycles (four-frame styles freeze on one glyph).
    const indices = [0, 1, 2, 3, 4].map((step) =>
      frameIndexAt(ANCHOR, ANCHOR + step * MOTION.budget.widgetPaint, MOTION.budget.widgetPaint),
    );
    expect(indices).toEqual([0, 1, 2, 3, 4]);
  });

  it("bounds how much changes between consecutive frames", () => {
    for (const columns of [60, 80, 100, 140]) {
      const agents = [record(), record({ id: "bravo", type: "Plan" })];
      let previous = renderWidgetFrame(frameIndexAt(ANCHOR, ANCHOR), agents, columns).join("\n");

      for (let tick = 1; tick < 40; tick++) {
        const frame = frameIndexAt(ANCHOR, ANCHOR + tick * MOTION.frame.primary);
        const current = renderWidgetFrame(frame, agents, columns).join("\n");
        // Only single-cell motion glyphs change per frame (agent spinner, the
        // breathing activity gutter, the heat accent) — never reflowed content.
        expect(differingCells(previous, current)).toBeLessThanOrEqual(agents.length * 3);
        // No cascade: a row that changes changes by a cell or two, never by a
        // reflowed layout.
        const before = previous.split("\n");
        const after = current.split("\n");
        for (let index = 0; index < before.length; index++) {
          if (before[index] !== after[index]) {
            expect(differingCells(before[index] ?? "", after[index] ?? "")).toBeLessThanOrEqual(2);
          }
        }
        previous = current;
      }
    }
  });

  it("produces zero visual frames when the fleet is at rest", () => {
    const finishedAt = ANCHOR - 60_000;
    const agents = [
      record({ id: "alpha", status: "completed", completedAt: finishedAt }),
      record({ id: "bravo", type: "Plan", status: "completed", completedAt: finishedAt }),
    ];

    const first = renderWidgetFrame(frameIndexAt(ANCHOR, ANCHOR), agents).join("\n");

    for (let tick = 1; tick < 20; tick++) {
      const frame = frameIndexAt(ANCHOR, ANCHOR + tick * MOTION.frame.primary);
      expect(renderWidgetFrame(frame, agents).join("\n")).toBe(first);
    }
  });

  it("renders the same instant identically on repeat", () => {
    const agents = [record(), record({ id: "bravo", status: "queued" })];
    const frame = frameIndexAt(ANCHOR, ANCHOR + 977);

    expect(renderWidgetFrame(frame, agents).join("\n")).toBe(renderWidgetFrame(frame, agents).join("\n"));
  });

  it("keeps the dashboard header inside 60, 80, 100 and 140 columns", () => {
    const state = dashboardState([
      record(),
      record({ id: "bravo", status: "queued" }),
      record({ id: "charlie", status: "completed", completedAt: ANCHOR - 5_000 }),
    ]);

    for (const width of [60, 80, 100, 140]) {
      let previous = "";
      for (let tick = 0; tick < 12; tick++) {
        const frame = frameIndexAt(ANCHOR, ANCHOR + tick * MOTION.frame.primary);
        const lines = renderDashboardHeader(width, th, box, { ...state, frame });
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        const shape = lines.map((line) => visibleWidth(line)).join(",");
        if (previous) expect(shape).toBe(previous);
        previous = shape;
      }
    }
  });

  it("keeps dashboard body rows aligned while motion advances", () => {
    const bodyShapes = new Set<string>();

    for (let tick = 0; tick < 12; tick++) {
      const frame = frameIndexAt(ANCHOR, ANCHOR + tick * MOTION.frame.primary);
      const body = buildDashboardBodyLines(84, th, box, {
        ...dashboardState([record(), record({ id: "bravo", status: "queued" })]),
        frame,
      });
      bodyShapes.add(body.lines.map((line) => visibleWidth(line)).join(","));
    }

    expect(bodyShapes.size).toBe(1);
  });
});

describe("sub-cell meters", () => {
  it("fills monotonically as the value rises", () => {
    let previous = -1;
    for (let value = 0; value <= 100; value++) {
      const { full, partial } = subCellFill(value, 100, 20);
      const filled = full * MOTION.amplitude.subCell + partial;
      expect(filled).toBeGreaterThanOrEqual(previous);
      previous = filled;
    }
  });

  it("keeps a progress bar exactly as wide as requested at every value", () => {
    for (const width of [5, 10, 20, 40]) {
      for (let value = 0; value <= 100; value += 7) {
        expect(visibleWidth(renderProgressBar(value, 100, width, th))).toBe(width);
      }
    }
  });

  it("resolves below one cell instead of stepping whole cells", () => {
    const glyphs = new Set<string>();
    for (let value = 60; value < 70; value++) {
      glyphs.add(stripAnsi(renderProgressBar(value, 100, 10, th)));
    }
    expect(glyphs.size).toBeGreaterThan(5);
  });
});
