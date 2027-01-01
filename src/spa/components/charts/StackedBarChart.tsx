import { Bar as RBar, BarChart as RBarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import "./charts.css";
import { CHART_FRAME_HEIGHT } from "./chartMetrics";
import { chartClasses, type ChartSlot } from "./chartSlots";
import { formatDateLabel } from "./dateLabel";
import { useContainerWidth } from "./useContainerWidth";

/** One closed-vocabulary stacked series: the page-mapped label + chart slot. */
export interface StackedSeries {
  key: string;
  label: string;
  slot: ChartSlot;
}

/**
 * One stacked time bucket: the page maps its own wire rows (findings
 * distribution, token-usage trend) onto this generic face — `values` holds
 * one number per series key. `granularity` is wire-required but the chart
 * face is identical for day and week buckets.
 */
export interface StackedBucket {
  bucket_start: string;
  granularity: "day" | "week";
  values: Record<string, number>;
}

const LEGEND_H = 24;
const CHART_H = CHART_FRAME_HEIGHT - LEGEND_H;
const PAD_TOP = 4;
const PAD_R = 20;
const AXIS_H = 20;
const Y_AXIS_W = 28;
const X_LABEL_MAX_VISIBLE = 8;
/** Rendered width one `M/D` tick label needs at the 10 px tick font, plus breathing room. */
const X_TICK_LABEL_W = 32;
const STACK_ID = "stack";

/**
 * X-axis tick interval (recharts `interval` = skipped ticks between visible
 * labels). Wide-chart face is unchanged: 8 or fewer points show every label,
 * denser series start from every-other. From that base the step widens until
 * the visible labels fit the measured plot width (`width - axisWidth -
 * padRight`) at one `X_TICK_LABEL_W` slot each — so even 8 points thin at a
 * narrow measured width. recharts always keeps tick index 0, so the first
 * date stays visible at any cadence.
 */
export function stackedXAxisInterval(
  pointCount: number,
  width: number,
  axisWidth: number,
  padRight: number,
): number {
  const plotWidth = width - axisWidth - padRight;
  let step = pointCount > X_LABEL_MAX_VISIBLE ? 2 : 1;
  while (step < pointCount && Math.ceil(pointCount / step) * X_TICK_LABEL_W > plotWidth) step += 1;
  return step - 1;
}

export function StackedBarChart({
  buckets,
  series,
  ariaLabel,
  formatValue,
  formatTick,
  allowDecimals,
  axisWidth = Y_AXIS_W,
  hideLegend = false,
}: {
  buckets: readonly StackedBucket[];
  series: readonly StackedSeries[];
  ariaLabel: string;
  /** Optional value formatting for the tooltip and (when `formatTick` is omitted) axis ticks. */
  formatValue?: (value: number) => string;
  /** Compact Y-axis tick formatter (e.g. `20K` or `$0.25`) decoupled from exact tooltip values. */
  formatTick?: (value: number) => string;
  /** Defaults to true when `formatValue` is supplied without a custom `formatTick`. */
  allowDecimals?: boolean;
  /** Y-axis width in px. */
  axisWidth?: number;
  /** Suppress the internal bottom legend when the host card renders it in its header. */
  hideLegend?: boolean;
}) {
  const [containerRef, width] = useContainerWidth();

  if (buckets.length === 0 || series.length === 0) return null;

  const data = buckets.map((bucket) => ({
    bucket_start: bucket.bucket_start,
    ...Object.fromEntries(series.map((s): [string, number] => [s.key, bucket.values[s.key] ?? 0])),
  }));

  const topRadius: [number, number, number, number] = [4, 4, 0, 0];
  const flatRadius: [number, number, number, number] = [0, 0, 0, 0];
  const allowDecimalTicks = allowDecimals ?? (formatValue !== undefined && formatTick === undefined);

  return (
    <div ref={containerRef}>
      <RBarChart
        data={data}
        width={width}
        height={CHART_H}
        margin={{ top: PAD_TOP, right: PAD_R, bottom: 0, left: 0 }}
        className="chart-frame"
        style={{ width: "100%", height: "auto" }}
        role="img"
        {...{ "aria-label": ariaLabel }}
        title={ariaLabel}
      >
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis
          dataKey="bucket_start"
          interval={stackedXAxisInterval(data.length, width, axisWidth, PAD_R)}
          tickFormatter={(bucket: string) => formatDateLabel(bucket)}
          axisLine={false}
          tickLine={false}
          height={AXIS_H}
        />
        <YAxis
          width={axisWidth}
          allowDecimals={allowDecimalTicks}
          tickFormatter={formatTick ?? formatValue}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip
          cursor={{ stroke: "var(--border-strong)", strokeWidth: 1, fill: "transparent", strokeDasharray: "3 3" }}
          labelFormatter={(bucket) => formatDateLabel(String(bucket))}
          formatter={formatValue === undefined ? undefined : (value) => formatValue(Number(value))}
          contentStyle={{
            backgroundColor: "var(--surface-card)",
            border: "1px solid var(--border-default)",
            borderRadius: "6px",
          }}
          labelStyle={{ color: "var(--text-primary)", fontWeight: 500 }}
          itemStyle={{ color: "var(--text-secondary)" }}
        />
        {series.map((s, index) => (
          <RBar
            key={s.key}
            dataKey={s.key}
            name={s.label}
            className={chartClasses(s.slot).fill}
            stackId={STACK_ID}
            radius={index === series.length - 1 ? topRadius : flatRadius}
            isAnimationActive={false}
          />
        ))}
      </RBarChart>
      {hideLegend ? null : (
        <div className="chart-legend">
          {series.map((s) => (
            <span key={s.key} className="chart-legend-item">
              <span
                className={`chart-legend-swatch ${chartClasses(s.slot).swatch}`}
                aria-hidden="true"
              />
              <span className="chart-legend-label">{s.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
