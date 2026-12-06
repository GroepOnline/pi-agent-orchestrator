/**
 * agent-dashboard.ts — Rich interactive TUI dashboard for subagent management.
 *
 * Performance architecture (v2):
 * - Adaptive refresh: 200ms when agents are running, 750ms when idle.
 * - Spinner animation: advanced on every timer tick, not just user input.
 * - Dirty flag: tracks structural changes (agent IDs, statuses) to skip
 *   expensive state recomputation when only the spinner ticked.
 * - Memoized theme/box chars: cached until UI style changes.
 * - Coalesced debounce: multiple rapid spawn requests batched with 16ms cap.
 * - Agent snapshot: lightweight structural hash for change detection.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { getDashboardKeybindings, getDashboardRefreshInterval, getUiStyle } from "../agent-registry.js";
import type { SubagentScheduler } from "../schedule.js";
import type { AgentRecord } from "../types.js";
import { AdaptiveTick } from "./adaptive-tick.js";
import {
  buildDashboardBodyLines,
  type DashboardRenderState,
  renderDashboardDetailPanel,
  renderDashboardEmpty,
  renderDashboardFooter,
  renderDashboardHeader,
  renderDashboardHelp,
  renderDashboardPerf,
} from "./agent-dashboard-renderer.js";
import { getAgentTopEntries, renderTopTable, type SortKey, sortEntries } from "./agent-top-renderer.js";
import { renderTreeFooter, renderTreeView } from "./agent-tree-renderer.js";
import type { AgentActivity } from "./agent-ui-types.js";
import { renderSchedulesSection } from "./dashboard/schedules-section.js";
import {
  type DashboardAction,
  isDashboardNavigationKey,
  matchDashboardKey,
} from "./dashboard-keybindings.js";
import { getWidgetMetrics } from "./global-registry.js";
import {
  FramePacer,
  flashLevel,
  frameIndexAt,
  getMotionClock,
  MOTION,
  resolveCadence,
} from "./motion.js";
import { RenderMetrics, type RenderMetricsSnapshot } from "./render-metrics.js";
import { RenderScheduler } from "./render-scheduler.js";
import { buildSnapshotHash } from "./snapshot-hash.js";
import {
  type BoxChars,
  borderLine,
  type DashboardTheme,
  framedRow,
  getBoxChars,
  getThemeColors,
} from "./theme.js";
import {
  type Component,
  decodePrintableKey,
  type TUI,
} from "./tui-shim.js";

const MIN_VIEWPORT = 8;
export const DASHBOARD_HEIGHT_PCT = 100;

export interface AgentDashboardOptions {
  manager: AgentManager;
  agentActivity: Map<string, AgentActivity>;
  scheduler?: SubagentScheduler;
  onViewConversation?: (record: AgentRecord) => Promise<void>;
  onAbort?: (id: string) => boolean;
  onSteer?: (id: string) => Promise<void>;
  onShowPermissions?: (record: AgentRecord) => Promise<void>;
  onSwarmAction?: (action: string, agentIds: string[]) => Promise<void>;
}

export class AgentDashboard implements Component {
  private scrollOffset = 0;
  private selectedIndex = 0;
  private closed = false;
  private agents: AgentRecord[] = [];
  /** Wall-clock anchor for time-based motion phase (never a frame counter). */
  private readonly motionAnchor = Date.now();
  /** Minimum gap between motion-only repaints. */
  private readonly paintPacer = new FramePacer(MOTION.budget.dashboardPaint);
  /** Shared debounce/rate-limit policy for host redraws. */
  private readonly renderScheduler: RenderScheduler;
  private bodyLineCount = 0;
  private bodyFocusLineByAgentId = new Map<string, number>();

  /** Multi-select support */
  private selectedIds = new Set<string>();
  private showHelp = false;
  private showPerf = false;
  /** Which metrics view to show: dashboard or widget. */
  private perfView: "dashboard" | "widget" = "dashboard";
  private inCommandMode = false;
  private commandBuffer = "";
  private topViewMode = false;
  private topSortKey: SortKey = "tokens";
  private topSortAsc = false;
  private topPage = 0;
  private topPageSize = 12;
  private showSchedules = false;
  private showTree = false;
  /** Scroll offset for scrollable overlays (help, tree, schedules, perf). */
  private subViewScrollOffset = 0;
  /** Adaptive repaint cadence, leased from the shared motion clock. */
  private readonly tick: AdaptiveTick;

  // ── Performance: debounce & rate limiting ──


  // ── Performance: memoized theme ──

  /** Cached theme colors — recomputed only when UI style changes. */
  private cachedTheme: DashboardTheme | null = null;

  /** Cached box chars — recomputed only when UI style changes. */
  private cachedBoxChars: BoxChars | null = null;

  /** Last known UI style for cache invalidation. */
  private lastUiStyle: string | null = null;

  // ── Performance: dirty detection ──

  /**
   * Lightweight structural snapshot: numeric hash of agent IDs + statuses.
   * Uses FNV-1a inspired hashing for O(1) comparison instead of O(N) string equality.
   */
  private agentSnapshotHash = 0;

  // ── Performance: body line cache ──

  /**
   * Cached body lines — only rebuilt when dirty flag is set.
   * Prevents expensive rebuildDashboardBodyLines() on spinner-only ticks.
   */
  private cachedBodyLines: string[] = [];
  private cachedBodyFocusMap = new Map<string, number>();
  private cachedBodyLineCount = 0;
  private cachedSpinnerFrame = -1;
  private cachedInnerW = 0;

  /**
   * True when the snapshot changed during the last refreshAgents() call.
   * Reset after each render. Used to decide whether full recompute is needed.
   */
  private dirty = true;

  // ── Performance: render timing metrics ──

  /** Render timing tracker for monitoring dashboard render() performance. */
  private renderMetrics = new RenderMetrics("dashboard-render", 50);

  /** Timestamp of first spawned agent (for time-to-first-visible). */
  private firstSpawnedAt = 0;

  constructor(
    private readonly tui: TUI,
    private readonly options: AgentDashboardOptions,
    private readonly done: (result: undefined) => void,
  ) {
    this.renderScheduler = new RenderScheduler({
      requestFrame: () => this.tui.requestRender?.(),
      isClosed: () => this.closed,
      onRequest: () => this.renderMetrics.recordRequested(),
    });
    this.tick = new AdaptiveTick(
      () => !this.closed,
      () => this.refreshTick(),
      MOTION.cadence.idle,
    );
    this.refreshAgents();
    this.startRefreshTimer();
  }

  /**
   * Time-derived glyph frame, sampled at the cadence paints actually land
   * (smallest tick multiple ≥ the paint budget) so each paced repaint
   * advances exactly one glyph — sampling faster would skip whole cycles
   * (four-frame styles would freeze on one glyph).
   */
  private currentFrame(now = Date.now()): number {
    // Paints land only on tick boundaries, at most once per paint budget: the
    // real gap is the smallest tick multiple ≥ the budget. Sampling at that
    // period keeps "one glyph per paint" — sampling at the raw budget
    // under-samples under slower ticks and skips glyph frames.
    const tickMs = Math.max(1, this.tick.currentIntervalMs);
    const paintMs = Math.ceil(MOTION.budget.dashboardPaint / tickMs) * tickMs;
    return frameIndexAt(this.motionAnchor, now, paintMs);
  }

  // ════════════════════════════════════════════════════════════════
  // Adaptive Refresh Timer
  // ════════════════════════════════════════════════════════════════

  /**
   * Cadence for the current state, from the shared `resolveCadence()` policy:
   * 100+ agents → turbo, 50-99 → high load, work in flight → active, else the
   * configured idle period.
   */
  private computeRefreshInterval(): number {
    return resolveCadence("dashboard", {
      agentCount: this.agents.length,
      hasActive: this.hasRunningAgents(),
      idleMs: getDashboardRefreshInterval(),
    });
  }

  /**
   * Start (or restart) the adaptive refresh loop. Frames are leased from the
   * shared motion clock, so the dashboard never owns a timer of its own.
   */
  private startRefreshTimer(): void {
    this.tick.ensure(this.computeRefreshInterval());
  }

  /** One adaptive tick: advance motion phase, refresh state, maybe repaint. */
  private refreshTick(): void {
    if (this.closed) return;

    // Motion phase follows the clock, not the number of ticks that fired;
    // render() derives it from the same anchor.
    this.refreshAgents();

    // Redraw on structural change; motion paints are also gated on active
    // work so an idle dashboard does not repaint every poll. Sub-views with
    // wall-clock content (top-view ages, schedule countdowns/spinners) keep
    // paced paints while they are on screen — otherwise they freeze at idle.
    const wantsMotionPaint =
      this.hasRunningAgents() ||
      (this.topViewMode && this.agents.length > 0
        && !this.showHelp && !this.showPerf && !this.showTree) ||
      (this.showSchedules && Boolean(this.options.scheduler?.isActive()));
    if (this.dirty || (wantsMotionPaint && this.paintPacer.due(Date.now()))) {
      this.requestRender();
    }

    // Re-arm with the cadence the new state deserves.
    const interval = this.computeRefreshInterval();
    if (this.tick.currentIntervalMs !== interval) this.tick.reschedule(interval);
  }

  private hasRunningAgents(): boolean {
    return this.agents.some((a) => a.status === "running" || a.status === "queued");
  }

  // ════════════════════════════════════════════════════════════════
  // Debounced & Rate-Limited Render Requests
  // ════════════════════════════════════════════════════════════════

  /**
   * Coalesced render request. The debounce/rate-limit policy lives in
   * `RenderScheduler` so the dashboard and the conversation viewer cannot
   * drift apart on frame budgets.
   */
  private requestRender(): void {
    this.renderScheduler.request();
  }

  // ════════════════════════════════════════════════════════════════
  // Lifecycle
  // ════════════════════════════════════════════════════════════════

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.tick.stop();
    this.renderScheduler.dispose();
    this.stopStatusFlash();
    this.done(undefined);
  }

  // ════════════════════════════════════════════════════════════════
  // State Management
  // ════════════════════════════════════════════════════════════════

  /**
   * Refresh agent list and detect structural changes.
   * Sets `this.dirty` when agent IDs or statuses changed.
   */
  private refreshAgents(): void {
    this.agents = this.options.manager.listAgents();

    // Build lightweight numeric structural snapshot.
    const snapshotHash = buildSnapshotHash(this.agents);

    if (snapshotHash !== this.agentSnapshotHash) {
      this.agentSnapshotHash = snapshotHash;
      this.dirty = true;

      // Clamp selection when agents were removed.
      if (this.selectedIndex >= this.agents.length) {
        this.selectedIndex = Math.max(0, this.agents.length - 1);
      }

      // Purge selected IDs that no longer exist.
      // Build Set via for loop (avoids intermediate .map() array allocation).
      const currentIds = new Set<string>();
      for (let i = 0; i < this.agents.length; i++) {
        currentIds.add(this.agents[i].id);
      }
      for (const id of this.selectedIds) {
        if (!currentIds.has(id)) this.selectedIds.delete(id);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════
  // Memoized Theme
  // ════════════════════════════════════════════════════════════════

  /** Get theme colors, recomputing only when UI style changes. */
  private getTheme(): DashboardTheme {
    const currentStyle = getUiStyle();
    if (this.cachedTheme && this.lastUiStyle === currentStyle) {
      return this.cachedTheme;
    }
    this.cachedTheme = getThemeColors();
    this.lastUiStyle = currentStyle;
    return this.cachedTheme;
  }

  /** Get box characters, recomputing only when UI style changes. */
  private getBox(): BoxChars {
    const currentStyle = getUiStyle();
    if (this.cachedBoxChars && this.lastUiStyle === currentStyle) {
      return this.cachedBoxChars;
    }
    this.cachedBoxChars = getBoxChars();
    return this.cachedBoxChars;
  }

  // ════════════════════════════════════════════════════════════════
  // Command Mode
  // ════════════════════════════════════════════════════════════════

  private getWidgetMetrics(): RenderMetricsSnapshot | undefined {
    const wm = getWidgetMetrics();
    if (wm?.getSnapshot) {
      try { return wm.getSnapshot(); } catch { /* ignore */ }
    }
    return undefined;
  }

  private executeCommand(buffer: string): void {
    const cmd = buffer.toLowerCase().trim();
    if (cmd === "/perf") {
      this.showPerf = !this.showPerf;
      if (this.showPerf) {
        this.perfView = "dashboard";
        this.showHelp = false;
        this.subViewScrollOffset = 0;
      }
    } else if (cmd === "/perf widget") {
      this.showPerf = true;
      this.perfView = "widget";
      this.showHelp = false;
      this.subViewScrollOffset = 0;
    } else if (cmd === "/perf dashboard") {
      this.showPerf = true;
      this.perfView = "dashboard";
      this.showHelp = false;
      this.subViewScrollOffset = 0;
    } else if (cmd === "/perf reset") {
      if (this.perfView === "widget") {
        // Widget metrics are owned by the AgentWidget instance; this
        // dashboard cannot reach into it. Show the perf panel so the
        // keystroke isn't silently swallowed — the user sees the panel
        // appear and can take action in the editor.
        this.showPerf = true;
      } else {
        this.renderMetrics.reset();
        // Clear the first-spawn baseline so the next session can re-arm
        // timeToFirstVisibleMs from the actual first agent arrival.
        this.firstSpawnedAt = 0;
      }
    }
  }

  // ════════════════════════════════════════════════════════════════
  // Input Handling
  // ════════════════════════════════════════════════════════════════

  // ── Status message (temporary, shown in footer, fades out) ──
  private statusMessage = "";
  private statusMessageAt = 0;
  private releaseStatusFlash: (() => void) | undefined;

  /** Current opacity of the status flash, 1 → 0 over its lifetime. */
  private statusLevel(now = Date.now()): number {
    if (!this.statusMessage) return 0;
    return flashLevel(now - this.statusMessageAt);
  }

  private stopStatusFlash(): void {
    this.releaseStatusFlash?.();
    this.releaseStatusFlash = undefined;
  }

  /**
   * Show a temporary status message. The fade runs on leased motion-clock
   * frames — no owned timer — and the lease is released when it expires.
   */
  private showStatus(msg: string): void {
    this.statusMessage = msg;
    this.statusMessageAt = Date.now();
    this.dirty = true;
    this.requestRender();
    this.stopStatusFlash();
    // Lease only the fade tail: the message holds full brightness until then,
    // so earlier repaints would redraw an identical frame. Repaint at a
    // quarter of the fade so the dim step lands on time, then release the
    // lease and clear the text.
    this.releaseStatusFlash = getMotionClock().lease(
      `dashboard-status:${this.statusMessageAt}`,
      Math.max(1, Math.round(MOTION.duration.flashFade / 4)),
      () => {
        if (this.closed) return;
        const elapsed = Date.now() - this.statusMessageAt;
        if (elapsed >= MOTION.duration.flash) {
          this.statusMessage = "";
          this.stopStatusFlash();
        }
        if (elapsed < MOTION.duration.flash - MOTION.duration.flashFade) return;
        this.dirty = true;
        this.requestRender();
      },
      { isAlive: () => !this.closed },
    );
  }

  handleInput(data: string): void {
    const rec = this.agents[this.selectedIndex];
    const viewportHeight = this.getViewportHeight();
    const maxScroll = Math.max(0, this.bodyLineCount - viewportHeight);
    const keys = getDashboardKeybindings();
    const key = (action: DashboardAction): boolean => matchDashboardKey(data, action, keys);

    // ── Command mode ───────────────────────────────────────────────
    if (this.inCommandMode) {
      if (key("commandCancel")) {
        this.inCommandMode = false;
        this.commandBuffer = "";
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("commandSubmit")) {
        this.executeCommand(this.commandBuffer);
        this.inCommandMode = false;
        this.commandBuffer = "";
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("commandBackspace")) {
        this.commandBuffer = this.commandBuffer.slice(0, -1);
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Shift+letter → map to uppercase (canonical form used in some tests)
      if (data.startsWith("shift+") && data.length === 7) {
        this.commandBuffer += data.charAt(6).toUpperCase();
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Single character → append to buffer (legacy terminals)
      if (data.length === 1 && !data.includes("+")) {
        this.commandBuffer += data;
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Kitty CSI-u / modifyOtherKeys printable (host sends raw sequences)
      const printable = decodePrintableKey(data);
      if (printable !== undefined && printable.length > 0) {
        this.commandBuffer += printable;
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Unknown key while in command mode → cancel and fall through
      this.inCommandMode = false;
      this.commandBuffer = "";
    }

    // ── Toggle perf view if it's showing (q/esc close perf, not dashboard) ──
    if (this.showPerf) {
      if (key("closePerf")) {
        this.showPerf = false;
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Allow / to enter command mode even when perf is showing
      if (key("commandMode") && !this.inCommandMode) {
        this.inCommandMode = true;
        this.commandBuffer = "/";
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (!isDashboardNavigationKey(data, keys)) {
        this.dirty = true;
        this.requestRender();
        return;
      }
      // Safe navigation keys fall through to the normal handler below.
    }

    // ── Enter command mode from normal mode ──
    if (key("commandMode") && !this.inCommandMode) {
      this.inCommandMode = true;
      this.commandBuffer = "/";
      this.dirty = true;
      this.requestRender();
      return;
    }

    if (key("escapeKey")) {
      if (this.showHelp || this.showTree || this.showSchedules) {
        this.showHelp = false;
        this.showTree = false;
        this.showSchedules = false;
        this.subViewScrollOffset = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      this.close();
      return;
    }

    if (key("quitKey")) {
      if (this.showHelp || this.showTree || this.showSchedules) {
        this.showHelp = false;
        this.showTree = false;
        this.showSchedules = false;
        this.subViewScrollOffset = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (this.topViewMode) {
        this.topViewMode = false;
        this.dirty = true;
        this.requestRender();
        return;
      }
      this.close();
      return;
    }

    // ── Overlay scroll navigation ─────────────────────────────────
    // When an overlay (help/tree/schedules) is active, navigation keys scroll
    // the overlay instead of moving the underlying agent selection.
    const isSubViewActive = this.showHelp || this.showTree || this.showSchedules;
    if (isSubViewActive) {
      const vh = this.getViewportHeight();
      if (key("moveUp")) {
        this.subViewScrollOffset = Math.max(0, this.subViewScrollOffset - 1);
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("moveDown")) {
        this.subViewScrollOffset += 1;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("pageUp")) {
        this.subViewScrollOffset = Math.max(0, this.subViewScrollOffset - vh);
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("pageDown")) {
        this.subViewScrollOffset += vh;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("home")) {
        this.subViewScrollOffset = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("end")) {
        this.subViewScrollOffset = 9999;
        this.dirty = true;
        this.requestRender();
        return;
      }
    }

    // Navigation — vim + arrows
    if (key("moveUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.dirty = true;
    } else if (key("moveDown")) {
      if (this.agents.length === 0) return;
      this.selectedIndex = Math.min(this.agents.length - 1, this.selectedIndex + 1);
      this.dirty = true;
    } else if (key("pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.getViewportHeight());
      this.scrollOffset = Math.max(0, this.scrollOffset - this.getViewportHeight());
      this.dirty = true;
    } else if (key("pageDown")) {
      if (this.agents.length === 0) return;
      this.selectedIndex = Math.min(this.agents.length - 1, this.selectedIndex + viewportHeight);
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.dirty = true;
    } else if (key("home")) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.dirty = true;
    } else if (key("end")) {
      if (this.agents.length === 0) return;
      this.selectedIndex = this.agents.length - 1;
      this.scrollOffset = maxScroll;
      this.dirty = true;
    }

    // ── Top view mode sort/page keys ──────────────────────────────
    if (this.topViewMode) {
      if (key("sortDuration")) {
        if (this.topSortKey === "duration") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "duration"; this.topSortAsc = false; }
        this.topPage = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("sortTools")) {
        if (this.topSortKey === "toolUses") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "toolUses"; this.topSortAsc = false; }
        this.topPage = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("sortLastSeen")) {
        if (this.topSortKey === "lastSeen") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "lastSeen"; this.topSortAsc = false; }
        this.topPage = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("sortName")) {
        if (this.topSortKey === "name") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "name"; this.topSortAsc = false; }
        this.topPage = 0;
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("pageLeft")) {
        this.topPage = Math.max(0, this.topPage - 1);
        this.dirty = true;
        this.requestRender();
        return;
      }
      if (key("pageRight")) {
        const entries = sortEntries(getAgentTopEntries(this.agents, this.options.agentActivity), this.topSortKey, this.topSortAsc);
        const totalPages = Math.max(1, Math.ceil(entries.length / this.getViewportHeight()));
        this.topPage = Math.min(totalPages - 1, this.topPage + 1);
        this.dirty = true;
        this.requestRender();
        return;
      }
      // t, r, and other keys fall through to the action handlers below
      // which check this.topViewMode inline.
    }

    // Actions
    if (key("openConversation")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      if (rec && this.options.onViewConversation) {
        this.close();
        void this.options.onViewConversation(rec);
        return;
      }
    } else if (key("toggleSelect")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      if (rec) {
        if (this.selectedIds.has(rec.id)) {
          this.selectedIds.delete(rec.id);
        } else {
          this.selectedIds.add(rec.id);
        }
        this.dirty = true;
        this.requestRender();
      }
    } else if (key("kill")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      const idsToKill = this.selectedIds.size > 0
        ? Array.from(this.selectedIds)
        : rec ? [rec.id] : [];

      let anyAborted = false;
      for (const id of idsToKill) {
        const aborted = this.options.onAbort
          ? this.options.onAbort(id)
          : this.options.manager.abort(id);
        if (aborted) anyAborted = true;
      }
      if (anyAborted) {
        this.selectedIds.clear();
        this.refreshAgents();
        this.requestRender();
      }
    } else if (key("steer")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      if (rec) {
        if (this.options.onSteer) {
          this.close();
          void this.options.onSteer(rec.id);
          return;
        }
        this.showStatus("Steer is not available in this context.");
      }
    } else if (key("permissions")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      if (rec) {
        if (this.options.onShowPermissions) {
          this.close();
          void this.options.onShowPermissions(rec);
          return;
        }
        this.showStatus("Permissions view is not available in this context.");
      }
    } else if (key("refresh")) {
      if (this.topViewMode) {
        // In top view: sort by turns
        if (this.topSortKey === "turns") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "turns"; this.topSortAsc = false; }
        this.topPage = 0;
      } else {
        this.refreshAgents();
      }
      this.dirty = true;
      this.requestRender();
    } else if (key("help")) {
      this.showHelp = !this.showHelp;
      if (this.showHelp) this.subViewScrollOffset = 0;
      this.dirty = true;
      this.requestRender();
    } else if (key("topView")) {
      if (this.topViewMode) {
        // In top view: sort by tokens (pressing t again toggles direction)
        if (this.topSortKey === "tokens") this.topSortAsc = !this.topSortAsc;
        else { this.topSortKey = "tokens"; this.topSortAsc = false; }
        this.topPage = 0;
      } else {
        this.topViewMode = !this.topViewMode;
        if (this.topViewMode) { this.topPage = 0; this.showSchedules = false; this.showTree = false; }
      }
      this.dirty = true;
      this.requestRender();
    } else if (key("schedules")) {
      if (this.options.scheduler?.isActive()) {
        this.showSchedules = !this.showSchedules;
        if (this.showSchedules) { this.topViewMode = false; this.showHelp = false; this.showPerf = false; this.showTree = false; this.subViewScrollOffset = 0; }
        this.dirty = true;
        this.requestRender();
      }
    } else if (key("tree")) {
      this.showTree = !this.showTree;
      if (this.showTree) { this.topViewMode = false; this.showSchedules = false; this.showHelp = false; this.showPerf = false; this.subViewScrollOffset = 0; }
      this.dirty = true;
      this.requestRender();
    } else if (key("swarm")) {
      if (isSubViewActive) { this.dirty = true; this.requestRender(); return; }
      const targets = this.selectedIds.size > 0
        ? (() => {
            const arr = [];
            for (let i = 0; i < this.agents.length; i++) {
              if (this.selectedIds.has(this.agents[i].id)) arr.push(this.agents[i]);
            }
            return arr;
          })()
        : rec ? [rec] : [];

      if (targets.length > 0) {
        if (this.options.onSwarmAction) {
          this.close();
          void this.options.onSwarmAction("create", targets.map((t) => t.id));
          return;
        }
        this.showStatus("Swarm actions are not available in this context.");
      }
    }

    // Spinner: advance on user input for responsive feel.
    this.keepSelectedBodyLineVisible();
  }

  // ════════════════════════════════════════════════════════════════
  // Layout Helpers
  // ════════════════════════════════════════════════════════════════

  private getViewportHeight(): number {
    const rows = this.tui.terminal.rows;
    const maxRows = Math.floor((rows * DASHBOARD_HEIGHT_PCT) / 100);
    return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
  }

  /**
   * Dynamically compute chrome lines based on terminal height.
   * Small terminals get proportionally less chrome; large terminals get more.
   * - Very small (< 30 rows): 10 lines (minimal chrome)
   * - Small (30-50 rows): 13 lines
   * - Normal (50-80 rows): 16 lines
   * - Large (> 80 rows): 19 lines
   */
  private chromeLines(): number {
    const rows = this.tui.terminal.rows;
    if (rows < 30) return 10;
    if (rows < 50) return 13;
    if (rows < 80) return 16;
    return 19;
  }

  private keepSelectedBodyLineVisible(): void {
    const selected = this.agents[this.selectedIndex];
    if (!selected) { this.scrollOffset = 0; return; }
    const line = this.bodyFocusLineByAgentId.get(selected.id);
    if (line === undefined) return;

    const vh = this.getViewportHeight();
    const maxScroll = Math.max(0, this.bodyLineCount - vh);
    if (line < this.scrollOffset) {
      this.scrollOffset = line;
    } else if (line >= this.scrollOffset + vh) {
      this.scrollOffset = line - vh + 1;
    }
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
  }

  // ════════════════════════════════════════════════════════════════
  // Render
  // ════════════════════════════════════════════════════════════════

  private renderState(now: number): DashboardRenderState {
    return {
      agents: this.agents,
      selectedIndex: this.selectedIndex,
      selectedIds: this.selectedIds,
      frame: this.currentFrame(now),
      elapsedMs: Math.max(0, now - this.motionAnchor),
      agentActivity: this.options.agentActivity,
    };
  }

  render(width: number): string[] {
    const renderStart = performance.now();

    // Track first spawn timestamp for time-to-first-visible.
    const hasSpawned = this.agents.length > 0;
    if (hasSpawned && this.firstSpawnedAt === 0) {
      this.firstSpawnedAt = Date.now();
      this.renderMetrics.setFirstSpawnTimestamp(this.firstSpawnedAt);
    }

    // Use memoized theme/box chars (only recomputed on UI style change).
    const th = this.getTheme();
    const box = this.getBox();

    // Robust width handling
    const terminalCols =
      this.tui?.terminal?.columns ??
      process.stdout?.columns ??
      120;

    const requestedWidth = width || terminalCols;
    const safeWidth = Math.max(60, Math.min(requestedWidth, terminalCols - 2));
    const innerW = Math.max(1, safeWidth - 4);

    const state = this.renderState(Date.now());
    const { frame } = state;
    const lines = renderDashboardHeader(safeWidth, th, box, state, this.options.manager);

    if (this.showTree) {
      const overlayLines = [
        ...renderTreeView(innerW, th, box, this.agents),
        ...renderTreeFooter(innerW, th, box),
      ];
      const vh = this.getViewportHeight();
      const maxScroll = Math.max(0, overlayLines.length - vh);
      this.subViewScrollOffset = Math.min(this.subViewScrollOffset, maxScroll);
      const visible = overlayLines.slice(this.subViewScrollOffset, this.subViewScrollOffset + vh);
      for (const line of visible) lines.push(line);
      for (let i = visible.length; i < vh; i++) lines.push(framedRow("", innerW, th, box));
    } else if (this.showSchedules && this.options.scheduler?.isActive()) {
      const overlayLines = renderSchedulesSection(innerW, th, box, this.options.scheduler);
      const vh = this.getViewportHeight();
      const maxScroll = Math.max(0, overlayLines.length - vh);
      this.subViewScrollOffset = Math.min(this.subViewScrollOffset, maxScroll);
      const visible = overlayLines.slice(this.subViewScrollOffset, this.subViewScrollOffset + vh);
      for (const line of visible) lines.push(line);
      for (let i = visible.length; i < vh; i++) lines.push(framedRow("", innerW, th, box));
    } else if (this.showHelp) {
      const overlayLines = renderDashboardHelp(innerW, th, box);
      const vh = this.getViewportHeight();
      const maxScroll = Math.max(0, overlayLines.length - vh);
      this.subViewScrollOffset = Math.min(this.subViewScrollOffset, maxScroll);
      const visible = overlayLines.slice(this.subViewScrollOffset, this.subViewScrollOffset + vh);
      for (const line of visible) lines.push(line);
      for (let i = visible.length; i < vh; i++) lines.push(framedRow("", innerW, th, box));
    } else if (this.showPerf) {
      let overlayLines: string[];
      if (this.perfView === "widget") {
        const widgetMetrics = this.getWidgetMetrics();
        if (widgetMetrics) {
          overlayLines = renderDashboardPerf(innerW, th, box, widgetMetrics, "widget");
        } else {
          overlayLines = renderDashboardPerf(innerW, th, box, this.renderMetrics.snapshot(), "widget");
        }
      } else {
        overlayLines = renderDashboardPerf(innerW, th, box, this.renderMetrics.snapshot(), "dashboard");
      }
      const vh = this.getViewportHeight();
      const maxScroll = Math.max(0, overlayLines.length - vh);
      this.subViewScrollOffset = Math.min(this.subViewScrollOffset, maxScroll);
      const visible = overlayLines.slice(this.subViewScrollOffset, this.subViewScrollOffset + vh);
      for (const line of visible) lines.push(line);
      for (let i = visible.length; i < vh; i++) lines.push(framedRow("", innerW, th, box));
    } else if (this.agents.length === 0) {
      lines.push(...renderDashboardEmpty(innerW, th, box));
    } else if (this.topViewMode) {
      // Top view: render the agent stats table instead of the list
      const vh = this.getViewportHeight();
      this.topPageSize = Math.max(5, vh);
      const entries = sortEntries(getAgentTopEntries(this.agents, this.options.agentActivity), this.topSortKey, this.topSortAsc);
      lines.push(...renderTopTable(entries, this.topSortKey, this.topSortAsc, this.topPage, this.topPageSize, th, safeWidth, "t: back to list"));
    } else {
      // Body cache: rebuild when dirty OR when spinner changed (running agents need animation).
      const needsSpinnerRebuild = this.hasRunningAgents() && this.cachedSpinnerFrame !== frame;
      const needsResizeRebuild = this.cachedInnerW !== innerW;
      if (this.dirty || this.cachedBodyLines.length === 0 || needsSpinnerRebuild || needsResizeRebuild) {
        const body = buildDashboardBodyLines(innerW, th, box, state);
        this.cachedBodyLines = body.lines;
        this.cachedBodyFocusMap = body.focusLineByAgentId;
        this.cachedBodyLineCount = body.lines.length;
        this.cachedSpinnerFrame = frame;
        this.cachedInnerW = innerW;
      }
      this.bodyFocusLineByAgentId = this.cachedBodyFocusMap;
      this.bodyLineCount = this.cachedBodyLineCount;
      this.keepSelectedBodyLineVisible();

      const vh = this.getViewportHeight();
      const maxScroll = Math.max(0, this.cachedBodyLineCount - vh);
      this.scrollOffset = Math.min(this.scrollOffset, maxScroll);

      const start = Math.min(this.scrollOffset, maxScroll);
      const visible = this.cachedBodyLines.slice(start, start + vh);

      for (const line of visible) lines.push(framedRow(line, innerW, th, box));
      for (let i = visible.length; i < vh; i++) lines.push(framedRow("", innerW, th, box));
    }

    // Show command input line when in command mode.
    if (this.inCommandMode) {
      const cursor = " ".repeat(Math.max(0, innerW - 2 - this.commandBuffer.length - 2));
      const cmdLine = `${th.accent}${this.commandBuffer}${cursor}${th.dim}▌${th.reset}`;
      lines.push(...renderDashboardDetailPanel(safeWidth, th, box, state, this.options.manager));
      lines.push(borderLine(safeWidth, th, box, "mid"));
      lines.push(framedRow(`${th.title}cmd${th.reset}  ${cmdLine}`, innerW, th, box));
      lines.push(framedRow(`${th.dim}Enter to run · Esc to cancel${th.reset}`, innerW, th, box));
      lines.push(...renderDashboardFooter(safeWidth, th, box, this.options.agentActivity));
    } else {
      lines.push(...renderDashboardDetailPanel(safeWidth, th, box, state, this.options.manager));
      // Show temporary status message in the footer.
      // Status flash brightness is time-derived: it switches from highlight
      // to dim at the fade midpoint instead of switching off after a stray
      // timer fires.
      const level = this.statusLevel();
      if (level > 0) {
        const color = level > 0.5 ? th.highlight : th.dim;
        lines.push(framedRow(`${color}⚠ ${this.statusMessage}${th.reset}`, innerW, th, box));
      }
      lines.push(...renderDashboardFooter(safeWidth, th, box, this.options.agentActivity));
    }

    // Reset dirty flag after a full render.
    this.dirty = false;

    // Record render timing with active agent context.
    let activeAgents = 0;
    for (let i = 0; i < this.agents.length; i++) {
      if (this.agents[i].status === "running" || this.agents[i].status === "queued") activeAgents++;
    }
    this.renderMetrics.record(performance.now() - renderStart, activeAgents);

    return lines;
  }

  /** Get render performance metrics snapshot. */
  getRenderMetrics() {
    return this.renderMetrics.snapshot();
  }

  invalidate(): void {
    // Invalidate theme cache when the framework calls this (e.g. style change).
    this.cachedTheme = null;
    this.cachedBoxChars = null;
    this.lastUiStyle = null;
    this.dirty = true;
  }

  dispose(): void {
    this.tick.stop();
    this.renderScheduler.dispose();
    this.stopStatusFlash();
    this.closed = true;
  }
}

/**
 * Launch the interactive agent dashboard as an overlay.
 */
export async function showAgentDashboard(
  ctx: ExtensionCommandContext,
  manager: AgentManager,
  agentActivity: Map<string, AgentActivity>,
  scheduler?: SubagentScheduler,
  onViewConversation?: (record: AgentRecord) => Promise<void>,
  onAbort?: (id: string) => boolean,
  onSteer?: (id: string) => Promise<void>,
  onShowPermissions?: (record: AgentRecord) => Promise<void>,
  onSwarmAction?: (action: string, agentIds: string[]) => Promise<void>,
): Promise<void> {
  await ctx.ui.custom<undefined>(
    (tui, _theme, _keybindings, done) => {
      return new AgentDashboard(
        tui as import("./tui-shim.js").TUI,
        { manager, agentActivity, scheduler, onViewConversation, onAbort, onSteer, onShowPermissions, onSwarmAction },
        done,
      );
    },
    {
      overlay: true,
      overlayOptions: {
        anchor: "top-left",
        width: "100%",
        maxHeight: "100%",
      },
    },
  );
}
