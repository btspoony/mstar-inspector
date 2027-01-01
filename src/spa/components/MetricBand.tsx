import type { CSSProperties, ReactNode } from "react";

export type Metric = {
  key: ReactNode;
  value: ReactNode;
  tone?: "danger";
};

export function MetricBand({ metrics }: { metrics: readonly Metric[] }) {
  if (metrics.length === 0) return null;

  return (
    <div
      data-slot="metric-band"
      className="mb-(--spacing-4) grid overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card)"
      style={{ gridTemplateColumns: `repeat(${metrics.length}, minmax(0, 1fr))` } as CSSProperties}
    >
      {metrics.map((metric, index) => (
        <div
          key={index}
          data-slot="metric"
          className="flex min-w-0 flex-col items-center justify-center gap-1 border-b border-(--border-subtle) px-(--spacing-4) py-(--spacing-3) text-center last:border-b-0 sm:border-r sm:border-b-0 sm:border-(--border-subtle) sm:last:border-r-0"
        >
          <span
            data-slot="metric-key"
            className="text-(length:--typo-meta-12-size) leading-(--typo-meta-12-line) tracking-(--typo-meta-12-tracking) font-medium uppercase text-(--text-faint) [overflow-wrap:anywhere]"
          >
            {metric.key}
          </span>
          <span
            data-slot="metric-value"
            data-tone={metric.tone}
            className={`font-display font-semibold text-(length:--typo-numeral-28-size) leading-(--typo-numeral-28-line) tracking-(--typo-numeral-28-tracking) tabular-nums${
              metric.tone === "danger" ? " text-(--tone-danger-fg)" : ""
            }`}
          >
            {metric.value}
          </span>
        </div>
      ))}
    </div>
  );
}
