/**
 * Shared colour slots of the charts (Donut, TrendArea, SplitBar). Categories take
 * `--viz-1` … `--viz-5` in a fixed order, never cycled; everything after the fifth
 * folds into one grey "rest" slot. Status tones (`ok`, `crit`) and the neutral
 * `muted` (surface with an outline) are for meaning, not for categories.
 */
export type VizSlot = 1 | 2 | 3 | 4 | 5 | 'rest';
export type VizTone = 'ok' | 'crit' | 'muted';

/** Number of categorical colours before the rest slot. */
export const VIZ_SLOTS = 5;

export interface VizColor {
  /** Categorical slot (1..5 or `rest`). Ignored when `tone` is set. */
  slot?: VizSlot | undefined;
  /** Meaning instead of a category. */
  tone?: VizTone | undefined;
}

/** `hz-viz-3`, `hz-viz-rest`, `hz-viz-ok` …: sets `--hz-viz-c` (and an edge for muted). */
export function vizClass(c: VizColor): string {
  if (c.tone) return `hz-viz-${c.tone}`;
  return `hz-viz-${c.slot ?? 1}`;
}

/** Slot of the n-th category (0-based): 1..5, then `rest`. */
export function vizSlot(index: number): VizSlot {
  return index >= 0 && index < VIZ_SLOTS ? ((index + 1) as VizSlot) : 'rest';
}

/**
 * Keeps the first `max - 1` items and folds the rest into one item (when there are more
 * than `max`), so a chart never needs more than `max` colours.
 */
export function foldRest<T>(items: T[], max: number, fold: (rest: T[]) => T): T[] {
  if (items.length <= max) return items;
  return [...items.slice(0, max - 1), fold(items.slice(max - 1))];
}
