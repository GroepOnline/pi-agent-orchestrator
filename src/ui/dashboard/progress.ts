import { MOTION } from "../motion.js";
import type { DashboardTheme } from "../theme.js";

const BLOCK_FULL = "█";
const BLOCK_LIGHT = "░";
const PARTIAL_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;

/** One cell of an eighth-block meter: a whole cell plus its sub-cell remainder. */
export interface SubCellFill {
  full: number;
  partial: number;
}

/**
 * Split a ratio into whole cells plus an eighth-block remainder.
 *
 * One row of glyphs is coarse: rounding to whole cells makes a progress bar
 * step in jumps. Eighth blocks give each cell eight sub-steps, so the fill
 * reads as continuous while still occupying exactly `width` cells.
 */
export function subCellFill(value: number, max: number, width: number): SubCellFill {
  if (max <= 0 || width <= 0) return { full: 0, partial: 0 };
  const ratio = Math.min(1, Math.max(0, value / max));
  const divisions = Math.max(1, MOTION.amplitude.subCell);
  const subCells = Math.round(ratio * width * divisions);
  const full = Math.floor(subCells / divisions);
  const remainder = subCells - full * divisions;
  if (remainder === 0) return { full: Math.min(width, full), partial: 0 };
  if (full >= width) return { full: width, partial: 0 };
  return { full, partial: remainder };
}

/**
 * Render a sub-cell meter as plain glyphs (no colour), always exactly `width`
 * terminal cells wide.
 */
export function renderSubCellMeter(
  value: number,
  max: number,
  width: number,
  glyphs: { fill?: string; empty?: string } = {},
): string {
  if (max <= 0 || width <= 0) return "";
  const fillGlyph = glyphs.fill ?? BLOCK_FULL;
  const emptyGlyph = glyphs.empty ?? BLOCK_LIGHT;
  const { full, partial } = subCellFill(value, max, width);
  const partialGlyph = partial > 0 ? (PARTIAL_BLOCKS[partial] ?? "") : "";
  const filledWidth = full + (partialGlyph ? 1 : 0);
  return `${fillGlyph.repeat(full)}${partialGlyph}${emptyGlyph.repeat(Math.max(0, width - filledWidth))}`;
}

/**
 * Render a Unicode eighth-block progress bar.
 * Color-coded: green < 70%, gold 70-85%, red > 85%.
 */
export function renderProgressBar(
  value: number,
  max: number,
  width: number,
  th: DashboardTheme,
): string {
  if (max <= 0 || width <= 0) return "";
  const pct = Math.min(1, Math.max(0, value / max));
  const color = pct >= 0.85 ? th.error : pct >= 0.7 ? th.highlight : th.accent;
  const { full, partial } = subCellFill(value, max, width);
  const partialGlyph = partial > 0 ? (PARTIAL_BLOCKS[partial] ?? "") : "";
  const filled = `${BLOCK_FULL.repeat(full)}${partialGlyph}`;
  const empty = BLOCK_LIGHT.repeat(Math.max(0, width - full - (partialGlyph ? 1 : 0)));
  return `${color}${filled}${th.reset}${th.dim}${empty}${th.reset}`;
}

/**
 * Render a compact turn progress with bar.
 * Example output: ⟳5≤10 ████▍░░░
 */
export function renderTurnProgress(
  turnCount: number,
  maxTurns: number | null | undefined,
  barWidth: number,
  th: DashboardTheme,
): string {
  if (maxTurns == null || maxTurns <= 0) {
    return `${th.dim}⟳${turnCount}${th.reset}`;
  }
  const pct = Math.min(1, turnCount / maxTurns);
  const bar = renderProgressBar(turnCount, maxTurns, barWidth, th);
  const color = pct >= 0.85 ? th.error : pct >= 0.7 ? th.highlight : th.dim;
  return `${color}⟳${turnCount}≤${maxTurns}${th.reset} ${bar}`;
}
