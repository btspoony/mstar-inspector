/**
 * The closed chart vocabulary (D14): six slots, each painted from one fill
 * token. Both the bar fill and the legend swatch read `--chart-{n}` so the
 * legend always matches the bars; `--chart-{n}-mark` stays declared in the
 * token layer for future emphasis or stroke faces.
 *
 * A page maps its semantics onto a slot and nothing else — `ChartSlot` closes
 * the set, so a seventh value is a type error rather than a class no
 * stylesheet answers.
 */
export const CHART_SLOTS = [1, 2, 3, 4, 5, 6] as const;

/** Shared crosshair cursor painted by every interactive chart tooltip. */
export const CROSSHAIR_CURSOR = {
  stroke: "var(--border-strong)",
  strokeWidth: 1,
  fill: "transparent",
  strokeDasharray: "3 3",
} as const;

export type ChartSlot = (typeof CHART_SLOTS)[number];

/** The charts.css classes one slot owns: bar fill, line stroke and legend swatch. */
export function chartClasses(slot: ChartSlot): { fill: string; swatch: string; stroke: string } {
  return {
    fill: `chart-fill-${slot}`,
    swatch: `chart-swatch-${slot}`,
    stroke: `chart-stroke-${slot}`,
  };
}
