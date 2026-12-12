/**
 * agent-top-widget.ts — Persistent AGENT TOP strip above the editor.
 *
 * Registers a Pi `setWidget` above the editor and only paints while agents are
 * running/queued (plus a short linger for finished ones). The session chat
 * stays fully usable underneath.
 *
 * The adaptive tick stays alive whenever a UI context is bound so settings
 * toggles are picked up on the next tick without a registry-level refresh hook.
 */

import type { AgentManager } from "../agent-manager.js";
import { isShowAgentTopWidget } from "../agent-registry.js";
import type { AgentRecord } from "../types.js";
import { AdaptiveTick } from "./adaptive-tick.js";
import {
  getAgentTopEntries,
  renderTopTable,
  type SortKey,
  sortEntries,
} from "./agent-top-renderer.js";
import type { AgentActivity, UICtx } from "./agent-ui-types.js";
import { ERROR_STATUSES } from "./agent-widget-renderer.js";
import { MOTION, resolveCadence } from "./motion.js";
import { buildSnapshotHash } from "./snapshot-hash.js";
import { getThemeColors } from "./theme.js";
import type { TUI } from "./tui-shim.js";

const WIDGET_KEY = "agent-top";
/** Max agent rows in the above-editor strip (keeps the session readable). */
const WIDGET_PAGE_SIZE = 5;
const ERROR_LINGER_TURNS = 2;
/** Fixed default sort for the strip (interactive re-sort lives in dashboard `t`). */
const SORT_KEY: SortKey = "tokens";
const SORT_ASC = false;

export class AgentTopWidget {
  private closed = false;
  private uiCtx: UICtx | undefined;
  private widgetRegistered = false;
  private tui: TUI | undefined;
  private dirty = true;
  private snapshotHash = 0;
  private finishedTurnAge = new Map<string, number>();
  private readonly tick: AdaptiveTick;

  constructor(
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
  ) {
    this.tick = new AdaptiveTick(
      () => Boolean(this.uiCtx) && !this.closed,
      () => this.update(),
      MOTION.cadence.widgetActive,
    );
  }

  setUICtx(ctx: UICtx): void {
    if (ctx !== this.uiCtx) {
      if (this.uiCtx) {
        this.uiCtx.setWidget(WIDGET_KEY, undefined);
      }
      this.uiCtx = ctx;
      this.widgetRegistered = false;
      this.tui = undefined;
      this.dirty = true;
    }
  }

  ensureTimer(): void {
    this.tick.ensure(MOTION.cadence.widgetActive);
  }

  onTurnStart(): void {
    for (const [id, age] of this.finishedTurnAge) {
      this.finishedTurnAge.set(id, age + 1);
    }
    this.dirty = true;
    this.update();
  }

  markFinished(agentId: string): void {
    if (!this.finishedTurnAge.has(agentId)) {
      this.finishedTurnAge.set(agentId, 0);
    }
  }

  /** Immediate redraw (e.g. menu toggle). Prefer this over registry callbacks. */
  forceRefresh(): void {
    this.dirty = true;
    this.update();
  }

  private shouldShowFinished(agentId: string, status: string): boolean {
    const age = this.finishedTurnAge.get(agentId) ?? 0;
    const maxAge = ERROR_STATUSES.has(status) ? ERROR_LINGER_TURNS : 1;
    return age < maxAge;
  }

  private visibleAgents(all: AgentRecord[]): AgentRecord[] {
    const out: AgentRecord[] = [];
    for (let i = 0; i < all.length; i++) {
      const agent = all[i];
      if (agent.status === "running" || agent.status === "queued") {
        out.push(agent);
        continue;
      }
      if (agent.completedAt && this.shouldShowFinished(agent.id, agent.status)) {
        out.push(agent);
      }
    }
    return out;
  }

  private clearWidget(): void {
    if (this.widgetRegistered && this.uiCtx) {
      this.uiCtx.setWidget(WIDGET_KEY, undefined);
    }
    this.widgetRegistered = false;
    this.tui = undefined;
  }

  update(): void {
    if (this.closed || !this.uiCtx) return;

    if (!isShowAgentTopWidget()) {
      // Keep the idle tick alive while UI is bound so toggles are observed
      // without a cross-layer refresh handler in agent-registry.
      this.tick.setIntervalMs(MOTION.cadence.widgetIdle);
      this.tick.ensure();
      this.clearWidget();
      return;
    }

    const allAgents = this.manager.listAgents();
    const agents = this.visibleAgents(allAgents);
    const hasActive = agents.some((a) => a.status === "running" || a.status === "queued");

    const ids = new Set(allAgents.map((a) => a.id));
    for (const [id] of this.finishedTurnAge) {
      if (!ids.has(id)) this.finishedTurnAge.delete(id);
    }

    // One cadence decision per update — setting the interval twice per call
    // would re-arm the lease twice and starve the tick.
    this.tick.setIntervalMs(
      agents.length === 0
        ? MOTION.cadence.widgetIdle
        : resolveCadence("widget", { agentCount: allAgents.length, hasActive }),
    );
    this.tick.ensure();

    if (agents.length === 0) {
      this.clearWidget();
      return;
    }

    const nextHash = buildSnapshotHash(agents);
    if (nextHash !== this.snapshotHash) {
      this.snapshotHash = nextHash;
      this.dirty = true;
    }

    // Animate while active even if structure is unchanged.
    if (!this.dirty && hasActive) this.dirty = true;

    if (!this.dirty && this.widgetRegistered) return;

    if (this.widgetRegistered) {
      this.tui?.requestRender();
      this.dirty = false;
      return;
    }

    this.uiCtx.setWidget(WIDGET_KEY, (tui, _theme) => {
      this.tui = tui;
      return {
        render: () => this.render(tui.terminal.columns),
        invalidate: () => {
          this.widgetRegistered = false;
          this.tui = undefined;
          this.dirty = true;
        },
      };
    }, { placement: "aboveEditor" });
    this.widgetRegistered = true;
    this.dirty = false;
  }

  private render(columns: number): string[] {
    const agents = this.visibleAgents(this.manager.listAgents());
    const entries = sortEntries(
      getAgentTopEntries(agents, this.agentActivity),
      SORT_KEY,
      SORT_ASC,
    );
    return renderTopTable(
      entries,
      SORT_KEY,
      SORT_ASC,
      0,
      WIDGET_PAGE_SIZE,
      getThemeColors(),
      Math.max(40, columns),
      { mode: "widget" },
    );
  }

  dispose(): void {
    this.closed = true;
    this.tick.stop();
    this.clearWidget();
  }
}
