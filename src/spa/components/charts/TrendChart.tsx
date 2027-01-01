import { CartesianGrid, Line, LineChart as RLineChart, Tooltip, XAxis, YAxis } from "recharts";
import "./charts.css";
import { CHART_FRAME_HEIGHT } from "./chartMetrics";
import { chartClasses } from "./chartSlots";
import { formatDateLabel } from "./dateLabel";
import { stackedXAxisInterval } from "./StackedBarChart";
import { useContainerWidth } from "./useContainerWidth";

export interface TrendPoint {
  week: string;
  reviews: number;
  findings: number;
}

const LEGEND_H = 24;
const CHART_H = CHART_FRAME_HEIGHT - LEGEND_H;
const PAD_TOP = 4;
const PAD_R = 20;
const AXIS_H = 20;
const Y_AXIS_W = 28;

const REVIEWS = chartClasses(5);
const FINDINGS = chartClasses(1);

export function TrendChart({
  points,
  seriesLabels,
  ariaLabel,
  hideLegend = false,
}: {
  points: TrendPoint[];
  seriesLabels: { reviews: string; findings: string };
  ariaLabel: string;
  hideLegend?: boolean;
}) {
  const [containerRef, width] = useContainerWidth();

  if (points.length === 0) return null;

  return (
    <div ref={containerRef}>
      <RLineChart
        data={points}
        width={width}
        height={CHART_H}
        margin={{ top: PAD_TOP, right: PAD_R, bottom: 0, left: 0 }}
        className="chart-frame"
        style={{ width: "100%", height: "auto" }}
        role="img"
        {...{ "aria-label": ariaLabel, "data-chart": "trend" }}
        title={ariaLabel}
      >
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis
          dataKey="week"
          interval={stackedXAxisInterval(points.length, width, Y_AXIS_W, PAD_R)}
          tickFormatter={(week: string) => formatDateLabel(week)}
          axisLine={false}
          tickLine={false}
          height={AXIS_H}
        />
        <YAxis width={Y_AXIS_W} allowDecimals={false} axisLine={false} tickLine={false} />
        <Tooltip
          cursor={{ stroke: "var(--border-strong)", strokeWidth: 1, fill: "transparent", strokeDasharray: "3 3" }}
          labelFormatter={(week) => formatDateLabel(String(week))}
          contentStyle={{
            backgroundColor: "var(--surface-card)",
            border: "1px solid var(--border-default)",
            borderRadius: "6px",
          }}
          labelStyle={{ color: "var(--text-primary)", fontWeight: 500 }}
          itemStyle={{ color: "var(--text-secondary)" }}
        />
        <Line
          type="monotone"
          dataKey="reviews"
          name={seriesLabels.reviews}
          className={REVIEWS.stroke}
          strokeWidth={2}
          dot={{ r: 3, strokeWidth: 2 }}
          activeDot={{ r: 4 }}
          isAnimationActive={false}
        />
        <Line
          type="monotone"
          dataKey="findings"
          name={seriesLabels.findings}
          className={FINDINGS.stroke}
          strokeWidth={2}
          dot={{ r: 3, strokeWidth: 2 }}
          activeDot={{ r: 4 }}
          isAnimationActive={false}
        />
      </RLineChart>
      {hideLegend ? null : (
        <div className="chart-legend">
          <span className="chart-legend-item">
            <span className={`chart-legend-swatch ${REVIEWS.swatch}`} aria-hidden="true" />
            <span className="chart-legend-label">{seriesLabels.reviews}</span>
          </span>
          <span className="chart-legend-item">
            <span className={`chart-legend-swatch ${FINDINGS.swatch}`} aria-hidden="true" />
            <span className="chart-legend-label">{seriesLabels.findings}</span>
          </span>
        </div>
      )}
    </div>
  );
}
