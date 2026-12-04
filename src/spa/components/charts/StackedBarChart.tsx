import { Bar as RBar, BarChart as RBarChart, Tooltip, XAxis, YAxis } from "recharts";
import "./charts.css";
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
const CHART_H = 190 - LEGEND_H;
const PAD_TOP = 4;
const PAD_R = 8;
const AXIS_H = 20;
const Y_AXIS_W = 28;
/** Formatted ticks ("$0.0000") need room the 28px integer axis does not have. */
const Y_AXIS_W_FORMATTED = 56;
const X_LABEL_MAX_VISIBLE = 8;
const STACK_ID = "stack";

export function StackedBarChart({
  buckets,
  series,
  ariaLabel,
  formatValue,
}: {
  buckets: readonly StackedBucket[];
  series: readonly StackedSeries[];
  ariaLabel: string;
  /** Optional value formatting (e.g. USD decimals) for the axis ticks and tooltip. */
  formatValue?: (value: number) => string;
}) {
  const [containerRef, width] = useContainerWidth();

  if (buckets.length === 0 || series.length === 0) return null;

  const data = buckets.map((bucket) => ({
    bucket_start: bucket.bucket_start,
    ...Object.fromEntries(series.map((s): [string, number] => [s.key, bucket.values[s.key] ?? 0])),
  }));

  return (
    <div ref={containerRef}>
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
        <XAxis
          dataKey="bucket_start"
          interval={data.length > X_LABEL_MAX_VISIBLE ? 1 : 0}
          tickFormatter={(bucket: string) => formatDateLabel(bucket)}
          tickLine={false}
          height={AXIS_H}
        />
        <YAxis
          width={formatValue === undefined ? Y_AXIS_W : Y_AXIS_W_FORMATTED}
          allowDecimals={formatValue !== undefined}
          tickFormatter={formatValue}
          tickLine={false}
        />
        <Tooltip
          cursor={false}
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
        {series.map((s) => (
          <RBar
            key={s.key}
            dataKey={s.key}
            name={s.label}
            className={chartClasses(s.slot).fill}
            stackId={STACK_ID}
            isAnimationActive={false}
          />
        ))}
      </RBarChart>
    </div>
  );
}
