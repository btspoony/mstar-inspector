import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { t, type DictionaryKey } from "../../i18n";
import { FlowSection, Skeleton, ToggleGroup, ToggleGroupItem, cn, tabsListVariants, tabsTriggerClasses } from "@design-system";
import { fetchJson } from "../api";
import { readBoot, type SpaBoot } from "../boot";
import { apiBase } from "../workspace-base";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { SearchableCombobox } from "../components/SearchableCombobox";
import {
  INSIGHTS_WINDOWS,
  INSIGHTS_SECTIONS,
  INSIGHTS_REPO_ALL,
  insightsRepoFromSelect,
  insightsRepoOptions,
  insightsTrendPoints,
  parseInsights,
  readScopeKey,
  scopedInsightsSummaryUrl,
  parseTokenUsage,
  scopedTokenUsageUrl,
  type TokenUsagePayload,
  type TokenUsageBucket,
  verdictLine,
  type AppDetailSearch,
  type CalibrationDimensionKey,
  type InsightsCalibration,
  type InsightsSection,
  type FindingsDistributionBucket,
  type InsightsSummary,
  type ReadScope,
} from "./data";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import {
  formatCategoryLabel,
  formatMicrosAsCredits,
  formatRate,
  formatUnverifiableReason,
  parseQualityMetrics,
  topUnverifiableReasons,
  type QualityMetrics,
} from "./insights-quality-data";
import { StackedBarChart, type StackedSeries } from "@/components/charts/StackedBarChart";
import { CHART_FRAME_HEIGHT } from "@/components/charts/chartMetrics";
import { downloadCsv } from "@/components/charts/csv-export";
import type { ChartSlot } from "@/components/charts/chartSlots";
import { MUST_FIX_SEVERITY, type FindingSeverity } from "../../contracts/finding-severity";
import { TrendChart } from "@/components/charts/TrendChart";
import { FeedbackPromotionCandidatesCard } from "./FeedbackPromotionCandidatesCard";

function canManageFromBoot(boot: SpaBoot): boolean {
  const ref = boot.workspaceRef;
  const membership = (boot.memberships ?? []).find((row) => row.id === ref || row.slug === ref);
  return membership === undefined ? true : membership.role === "owner" || membership.role === "admin";
}

/**
 * The 洞察 tab of a repository detail page — one target's review health, or
 * the whole workspace's ("所有仓库"). It rides the helpers kept
 * (`parseInsights`, `INSIGHTS_WINDOWS` segments, repo-select helpers) and the
 * shared charts.
 *
 * Data plane: the scope's summary face — `GET …/api/targets/:targetId/
 * insights/summary` for one repository, `GET …/api/insights/summary` for the
 * whole workspace — with `include=repos` for the repo Select (QC F-001
 * semantics unchanged).
 * Filter state is CONTROLLED by the hosting page shell: the shell derives
 * `{ tab, window, repo, section }` from the location via `parseAppDetailSearch`
 * (the one []-mounted popstate listener lives there), and every in-page
 * edit flows back through `onSearch` → the shell's `replaceState` commit —
 * loop-free by contract (knowledge spa-url-state-resync-popstate). This
 * component therefore owns only the fetch + presentation; the window/repo
 * segments reuse the 7/30/90 semantics and the repo filter is workspace-only
 * (QC1-001: the target id is authoritative, so the target face renders no
 * repo Select and sends no repo query).
 * Toolbar first, then the summary, the severity stacked bar time series
 * from `findings_distribution` (AD-652 face carried over verbatim) and the
 * trend card as the grouped bucket chart at the window's granularity
 * (window-bucketing contract 2026-09-20 — `insightsTrendPoints`: day
 * buckets via `daily_trend` on 7/30-day windows, week buckets via
 * `weekly_trend` zero-filled over the distribution grid on 90 days).
 * QC fix-1 legend filter is unchanged. No
 * h1: the tab rides the shell's identity header (the shell mounts this
 * only for managers — 403s cannot occur for an authorized viewer).
 */
export function AppInsightsTab({
  locale,
  scope,
  search,
  onSearch,
  canManage,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  search: AppDetailSearch;
  onSearch: (next: AppDetailSearch) => void;
  canManage?: boolean;
}) {
  const resolvedCanManage = canManage ?? canManageFromBoot(readBoot());
  const [data, setData] = useState<InsightsSummary | null>(null);
  const [quality, setQuality] = useState<QualityMetrics | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [reloadNonce, setReloadNonce] = useState(0);
  const scopeKey = readScopeKey(scope);
  // Target id is authoritative: the target face has no repo filter, so stale
  // search state never reaches the wire or the selector (QC1-001).
  const repo = scope.kind === "workspace" ? search.repo : "";

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    fetchJson(scopedInsightsSummaryUrl(apiBase(), scope, search.window, repo))
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseInsights(raw);
        if (!parsed) {
          setState("error");
          return;
        }
        setData(parsed);
        setQuality(parseQualityMetrics((raw as { quality_metrics?: unknown } | null)?.quality_metrics));
        setState("ok");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, search.window, repo, reloadNonce]);

  function onWindowChange(next: string): void {
    if (!(INSIGHTS_WINDOWS as readonly string[]).includes(next)) return;
    onSearch({ ...search, window: next as AppDetailSearch["window"] });
  }

  function onRepoChange(next: string): void {
    onSearch({
      ...search,
      repo: insightsRepoFromSelect(next === "" ? INSIGHTS_REPO_ALL : next),
    });
  }

  const repoChoices = insightsRepoOptions(data?.repos ?? [], repo);
  const repoSelectDisabled = state === "ok" && repoChoices.length === 0;
  const activeSection = search.section ?? "trends";

  function onSectionChange(section: InsightsSection): void {
    onSearch({ ...search, section });
  }

  return (
    <div className="flex flex-col gap-4" aria-busy={state === "loading"}>
      <div
        role="region"
        aria-label={t(locale, "insights.toolbarLabel")}
        className="flex flex-wrap items-end justify-between gap-3 border-b border-(--border-subtle)"
      >
        <div
          role="tablist"
          aria-label={t(locale, "insights.sectionLabel")}
          data-variant="line"
          data-orientation="horizontal"
          className={cn(tabsListVariants({ variant: "line" }), "group/tabs max-w-full flex-wrap overflow-x-auto border-b-0")}
        >
          {INSIGHTS_SECTIONS.map((section, index) => {
            const selected = activeSection === section;
            return (
              <button
                key={section}
                id={`insights-tab-${section}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="insights-panel"
                tabIndex={selected ? 0 : -1}
                data-slot="tabs-trigger"
                data-section={section}
                data-state={selected ? "active" : "inactive"}
                onClick={() => onSectionChange(section)}
                onKeyDown={(event) => {
                  let nextIndex: number | null = null;
                  if (event.key === "ArrowRight") nextIndex = (index + 1) % INSIGHTS_SECTIONS.length;
                  else if (event.key === "ArrowLeft")
                    nextIndex = (index - 1 + INSIGHTS_SECTIONS.length) % INSIGHTS_SECTIONS.length;
                  else if (event.key === "Home") nextIndex = 0;
                  else if (event.key === "End") nextIndex = INSIGHTS_SECTIONS.length - 1;
                  if (nextIndex === null) return;
                  event.preventDefault();
                  const nextSection = INSIGHTS_SECTIONS[nextIndex]!;
                  onSectionChange(nextSection);
                  event.currentTarget.ownerDocument.getElementById(`insights-tab-${nextSection}`)?.focus();
                }}
                className={cn(tabsTriggerClasses)}
              >
                {t(locale, `insights.section.${section}`)}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 pb-1.5">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            className="bg-(--surface-recessed)"
            value={search.window}
            onValueChange={onWindowChange}
            aria-label={t(locale, "insights.windowSegment")}
          >
            {INSIGHTS_WINDOWS.map((days) => (
              <ToggleGroupItem key={days} value={days}>
                {t(locale, "insights.daysShort", { count: Number(days) })}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {scope.kind === "workspace" ? (
            <SearchableCombobox
              locale={locale}
              options={repoChoices.map((choice) => ({ value: choice, label: choice }))}
              value={repo}
              onChange={onRepoChange}
              allLabel={t(locale, "insights.filterRepoAll")}
              ariaLabel={t(locale, "insights.filterRepo")}
              placeholder={t(locale, "insights.filterRepoAll")}
              disabled={repoSelectDisabled}
              className="w-56 max-w-full"
            />
          ) : null}
        </div>
      </div>
      <div
        role="tabpanel"
        id="insights-panel"
        aria-labelledby={`insights-tab-${activeSection}`}
        tabIndex={0}
        className="flex flex-col gap-4"
      >
        {activeSection !== "usage" && state === "loading" ? (
          data === null ? (
            <InsightsSkeleton locale={locale} />
          ) : (
            <span role="status" className="sr-only">
              {t(locale, "common.loading")}
            </span>
          )
        ) : null}
        {activeSection !== "usage" && state === "error" && data === null ? (
          <ErrorState locale={locale} onRetry={() => setReloadNonce((nonce) => nonce + 1)} />
        ) : null}
        {activeSection !== "usage" && state === "error" && data !== null ? (
          <p role="alert" className="text-sm text-(--text-muted)">
            {t(locale, "common.loadFailed")}
          </p>
        ) : null}
        {activeSection === "trends" && data !== null ? <InsightsRecordsView locale={locale} data={data} /> : null}
        {activeSection === "quality" ? (
          <>
            {quality !== null ? (
              <QualityMetricsSection locale={locale} metrics={quality} scope={scope} repo={repo} />
            ) : null}
            <FeedbackPromotionCandidatesCard locale={locale} scope={scope} canManage={resolvedCanManage} />
          </>
        ) : null}
        {activeSection === "usage" ? (
          <TokenUsageSection locale={locale} scope={scope} windowDays={search.window} repo={repo} />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The tab's cold face: bars at the summary's two lines and the two chart
 * heights, so the first frame already owns the space the content will fill.
 */
function InsightsSkeleton({ locale }: { locale: SpaBoot["locale"] }) {
  return (
    <div data-slot="insights-skeleton" role="status" className="flex flex-col gap-4">
      <span className="sr-only">{t(locale, "common.loading")}</span>
      <div aria-hidden="true" className="flex flex-col gap-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-64" />
        <Skeleton className="w-full rounded-md" style={{ height: CHART_FRAME_HEIGHT }} />
        <Skeleton className="w-full rounded-md" style={{ height: CHART_FRAME_HEIGHT }} />
      </div>
    </div>
  );
}

/**
 * The token-usage card's fetch owner — the scoped read rides the page's
 * insights window and repo filter (`windowDays`/`repo` are the shell-derived
 * search values, never a second selector), refetches when the scope, window,
 * or repo changes, and keeps its own load/error state so a failed usage read
 * never disturbs the summary. Mounted for both scopes: the target face is
 * window-only; the workspace face also carries the repo filter.
 */
export function TokenUsageSection({
  locale,
  scope,
  windowDays,
  repo,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  windowDays: string;
  repo: string;
}) {
  const [data, setData] = useState<TokenUsagePayload | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const scopeKey = readScopeKey(scope);
  // The wire only carries `repo` on the workspace face; on the target face a
  // repo-select change must not refetch or flash the settled card (QC2 F-001).
  const wireRepo = scope.kind === "workspace" ? repo : "";

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    fetchJson(scopedTokenUsageUrl(apiBase(), scope, windowDays, wireRepo))
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseTokenUsage(raw);
        if (!parsed) {
          setState("error");
          return;
        }
        setData(parsed);
        setState("ok");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, windowDays, wireRepo]);

  const windowLabel =
    data === null
      ? null
      : t(locale, data.window_days === 1 ? "insights.lastDay" : "insights.lastDays", {
          count: data.window_days,
        });
  const pending = state === "loading";

  return (
    <FlowSection
      title={t(locale, "insights.tokenUsage.heading")}
      subtitle={windowLabel === null ? undefined : t(locale, "insights.window", { label: windowLabel })}
    >
      {data === null ? (
        state === "error" ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {t(locale, "common.loadFailed")}
          </p>
        ) : (
          <TokenUsageSkeleton locale={locale} />
        )
      ) : (
        <>
          {pending ? (
            <span role="status" className="sr-only">
              {t(locale, "common.loading")}
            </span>
          ) : null}
          {state === "error" ? (
            <p role="alert" className="text-sm text-muted-foreground">
              {t(locale, "common.loadFailed")}
            </p>
          ) : null}
          <div className="flex flex-col gap-4" aria-busy={pending}>
            <TokenUsageCharts locale={locale} usage={data} />
            <TokenUsageTable locale={locale} usage={data} />
          </div>
        </>
      )}
    </FlowSection>
  );
}

/**
 * The card's cold face — both chart heights plus the summary and table rows,
 * so a window/filter switch never collapses the section to a text line.
 */
function TokenUsageSkeleton({ locale }: { locale: SpaBoot["locale"] }) {
  return (
    <div data-slot="token-usage-skeleton" role="status" className="flex flex-col gap-4">
      <span className="sr-only">{t(locale, "common.loading")}</span>
      <div aria-hidden="true" className="flex flex-col gap-4">
        <Skeleton className="w-full rounded-md" style={{ height: CHART_FRAME_HEIGHT }} />
        <Skeleton className="w-full rounded-md" style={{ height: CHART_FRAME_HEIGHT }} />
        <Skeleton className="h-4 w-64" />
        <Skeleton className="h-24 w-full rounded-md" />
      </div>
    </div>
  );
}

const formatUsd = (value: number): string => `$${value.toFixed(4)}`;

/** Compact hero KPI numeral (740K / 17.6K); small counts (< 1000) stay exact. */
export function formatCompactTokens(value: number): string {
  const rounded = Math.round(value);
  if (Math.abs(rounded) >= 1_000_000) return `${(rounded / 1_000_000).toFixed(2)}M`;
  if (Math.abs(rounded) >= 1000) {
    return `${(rounded / 1000).toFixed(rounded % 1000 === 0 ? 0 : 1)}K`;
  }
  return String(rounded);
}

function ChartCard({
  locale,
  title,
  filename,
  csvRows,
  children,
}: {
  locale: SpaBoot["locale"];
  title: string;
  filename: string;
  csvRows: readonly (readonly (string | number | null | undefined)[])[];
  children: ReactNode;
}) {
  const csvLabel = t(locale, "insights.downloadCsv");
  return (
    <section className="flex min-w-0 flex-col gap-3 border-b border-(--border-subtle) pb-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-(--text-primary)">{title}</h3>
        <button
          type="button"
          data-slot="chart-csv"
          aria-label={csvLabel}
          title={csvLabel}
          onClick={() => downloadCsv(filename, csvRows)}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-xs text-(--text-muted) hover:text-(--text-primary)"
        >
          <Download className="size-4" aria-hidden="true" />
        </button>
      </div>
      {children}
    </section>
  );
}

/**
 * The token and estimated-cost time series over the trend's zero-filled
 * buckets, plus the window/attempt summary and the estimate disclaimer —
 * pure `t()` + data rendering (the InsightsRecordsView idiom), so tests can
 * static-render it from a fixture. Renders nothing when the window recorded
 * no usage; the table below owns the readable empty copy.
 */
export function TokenUsageCharts({
  locale,
  usage,
}: {
  locale: SpaBoot["locale"];
  usage: TokenUsagePayload;
}) {
  const tokenSeries = useMemo<StackedSeries[]>(
    () => [
      { key: "input", label: t(locale, "insights.tokenUsage.input"), slot: 1 },
      { key: "cache_read", label: t(locale, "insights.tokenUsage.cacheRead"), slot: 2 },
      { key: "cache_write", label: t(locale, "insights.tokenUsage.cacheWrite"), slot: 5 },
      { key: "output", label: t(locale, "insights.tokenUsage.output"), slot: 3 },
    ],
    [locale],
  );
  const costSeries = useMemo<StackedSeries[]>(
    () => [{ key: "cost", label: t(locale, "insights.tokenUsage.cost"), slot: 1 }],
    [locale],
  );
  const tokenBuckets = useMemo(
    () =>
      usage.trend.buckets.map((point) => ({
        bucket_start: point.bucket_start,
        granularity: usage.trend.granularity,
        values: {
          input: point.input,
          cache_read: point.cache_read,
          cache_write: point.cache_write,
          output: point.output,
        },
      })),
    [usage],
  );
  const costBuckets = useMemo(
    () =>
      usage.trend.buckets.map((point) => ({
        bucket_start: point.bucket_start,
        granularity: usage.trend.granularity,
        values: { cost: point.cost_usd },
      })),
    [usage],
  );

  if (usage.buckets.length === 0) return null;

  const attempts = usage.attempts;
  const avgTokens = attempts === 0 ? 0 : Math.round(usage.total.total / attempts);
  const avgCost = attempts === 0 ? 0 : usage.total.cost_usd / attempts;
  const kpis = [
    {
      label: t(locale, "insights.tokenUsage.totalTokensKpi"),
      value: formatCompactTokens(usage.total.total),
      title: String(usage.total.total),
      context: t(locale, "insights.tokenUsage.kpiAttemptsContext", { count: attempts }),
    },
    {
      label: t(locale, "insights.tokenUsage.totalCostKpi"),
      value: `$${usage.total.cost_usd.toFixed(2)}`,
      title: String(usage.total.cost_usd),
      context: null,
    },
    {
      label: t(locale, "insights.tokenUsage.avgTokensKpi"),
      value: formatCompactTokens(avgTokens),
      title: String(attempts === 0 ? 0 : usage.total.total / attempts),
      context: null,
    },
    {
      label: t(locale, "insights.tokenUsage.avgCostKpi"),
      value: `$${avgCost.toFixed(2)}`,
      title: String(avgCost),
      context: null,
    },
  ];
  const dateHeader = t(locale, "insights.tokenUsage.date");
  const tokenCsvRows = [
    [
      dateHeader,
      ...tokenSeries.map((series) => series.label),
      t(locale, "insights.tokenUsage.total"),
    ],
    ...usage.trend.buckets.map((point) => [
      point.bucket_start,
      point.input,
      point.cache_read,
      point.cache_write,
      point.output,
      point.total,
    ]),
  ];
  const costCsvRows = [
    [dateHeader, t(locale, "insights.tokenUsage.cost")],
    ...usage.trend.buckets.map((point) => [point.bucket_start, point.cost_usd]),
  ];

  return (
    <div className="flex flex-col gap-4">
      <div
        data-slot="token-usage-kpis"
        className="grid grid-cols-1 gap-4 border-b border-(--border-subtle) pb-3 sm:grid-cols-2 lg:grid-cols-4"
      >
        {kpis.map((cell) => (
          <div
            key={cell.label}
            data-slot="token-usage-kpi"
            title={cell.title}
            className="flex flex-col items-center gap-1.5 px-(--spacing-4) text-center"
          >
            <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {cell.label}
            </span>
            <span className="font-mono text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) tracking-(--typo-heading-24-tracking) font-(weight:--typo-heading-24-weight) tabular-nums text-(--text-primary)">
              {cell.value}
            </span>
            {cell.context !== null ? (
              <span className="font-mono text-xs text-(--text-muted) tabular-nums">{cell.context}</span>
            ) : null}
          </div>
        ))}
      </div>
      <div data-slot="charts-grid" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ChartCard
          locale={locale}
          title={t(locale, "insights.tokenUsage.tokensHeading")}
          filename="token-usage.csv"
          csvRows={tokenCsvRows}
        >
          <StackedBarChart
            ariaLabel={t(locale, "insights.tokenUsage.tokensHeading")}
            buckets={tokenBuckets}
            series={tokenSeries}
            axisWidth={64}
          />
        </ChartCard>
        <ChartCard
          locale={locale}
          title={t(locale, "insights.tokenUsage.costHeading")}
          filename="token-cost.csv"
          csvRows={costCsvRows}
        >
          <StackedBarChart
            ariaLabel={t(locale, "insights.tokenUsage.costHeading")}
            buckets={costBuckets}
            series={costSeries}
            formatValue={formatUsd}
            axisWidth={64}
          />
        </ChartCard>
      </div>
      <p className="font-sans text-xs text-(--text-muted)">{t(locale, "insights.tokenUsage.estimateNote")}</p>
    </div>
  );
}

/**
 * One row per (provider, model) bucket plus a total line, in the shared
 * DataTable — no chart. Exported (like InsightsRecordsView) so tests can
 * render it from a fixture without a fetch.
 */
export function TokenUsageTable({
  locale,
  usage,
}: {
  locale: SpaBoot["locale"];
  usage: TokenUsagePayload;
}) {
  if (usage.buckets.length === 0) {
    return <p className="text-sm text-(--text-muted)">{t(locale, "insights.tokenUsage.empty")}</p>;
  }
  const columns: DataTableColumn<TokenUsageBucket>[] = [
    { header: t(locale, "insights.tokenUsage.provider"), cell: (row) => <span className="text-(--text-secondary)">{row.provider}</span> },
    { header: t(locale, "insights.tokenUsage.model"), cell: (row) => <span className="font-mono text-xs text-(--text-primary)">{row.model}</span> },
    { header: t(locale, "insights.tokenUsage.requests"), cell: (row) => row.requests, align: "right" },
    { header: t(locale, "insights.tokenUsage.input"), cell: (row) => row.input, align: "right" },
    { header: t(locale, "insights.tokenUsage.cacheRead"), cell: (row) => row.cache_read, align: "right" },
    { header: t(locale, "insights.tokenUsage.cacheWrite"), cell: (row) => row.cache_write, align: "right" },
    { header: t(locale, "insights.tokenUsage.output"), cell: (row) => row.output, align: "right" },
    { header: t(locale, "insights.tokenUsage.total"), cell: (row) => row.total, align: "right" },
    { header: t(locale, "insights.tokenUsage.cost"), cell: (row) => `$${row.cost_usd.toFixed(4)}`, align: "right" },
  ];
  return (
    <div className="flex flex-col gap-3">
      <DataTable columns={columns} rows={usage.buckets} rowKey={(row) => `${row.provider}/${row.model}`} />
      <p className="font-mono text-xs text-(--text-muted) tabular-nums">
        {t(locale, "insights.tokenUsage.totalSummary", {
          tokens: usage.total.total,
          cost: usage.total.cost_usd.toFixed(4),
        })}
      </p>
    </div>
  );
}

/**
 * AD-561: severity → the D14 closed chart vocabulary, as slots — the page owns
 * the semantics, the chart owns the faces. Red/amber keep their hue families
 * (must-fix=4, should-fix=3); nit takes the blue family (5), the neutral
 * data-series tone the old gray-700 filled (gray is not in the palette), and
 * may-fix takes the purple family (6), the slot the three-class stack left
 * free. The API zero-fills exactly these four merge-class keys per bucket, so
 * unknown severity keys never enter the series. Labels are localized per locale.
 */
export const SEVERITY_SLOTS: Record<FindingSeverity, ChartSlot> = {
  "must-fix": 4,
  "should-fix": 3,
  "may-fix": 6,
  nit: 5,
};

const SEVERITY_LABEL_KEYS = {
  "must-fix": "insights.severityMustFix",
  "should-fix": "insights.severityShouldFix",
  "may-fix": "insights.severityMayFix",
  nit: "insights.severityNit",
} as const;

const severitySeriesFor = (locale: SpaBoot["locale"]): StackedSeries[] =>
  (Object.keys(SEVERITY_SLOTS) as FindingSeverity[]).map((key) => ({
    key,
    label: t(locale, SEVERITY_LABEL_KEYS[key]),
    slot: SEVERITY_SLOTS[key],
  }));

function seriesWithFindings(
  series: readonly StackedSeries[],
  buckets: readonly FindingsDistributionBucket[],
): StackedSeries[] {
  return series.filter((s) => buckets.some((bucket) => (bucket.by_severity[s.key] ?? 0) > 0));
}

/**
 * The insights body — pure `t()` + data rendering, no window/router access,
 * so tests can static-render it (the AppInfoSection idiom). One content plane
 * divided by hairlines: the window's review health, the severity chart and
 * the trend. The chart series stay the closed six-slot vocabulary (fill =
 * `--chart-{n}`, legend swatch = `--chart-{n}`).
 */
export function InsightsRecordsView({ locale, data }: { locale: SpaBoot["locale"]; data: InsightsSummary }) {
  const windowLabel = t(locale, data.window_days === 1 ? "insights.lastDay" : "insights.lastDays", {
    count: data.window_days,
  });
  const repoLabel = data.repo ? ` · ${t(locale, "insights.repo", { repo: data.repo })}` : "";
  const empty = data.reviews_total === 0;
  const trendPoints = useMemo(() => insightsTrendPoints(data), [data]);
  const trendTotals = trendPoints.reduce(
    (totals, row) => ({ reviews: totals.reviews + row.reviews, findings: totals.findings + row.findings }),
    { reviews: 0, findings: 0 },
  );
  const trendSummary = t(locale, "insights.trendSummary", {
    reviews: t(locale, trendTotals.reviews === 1 ? "insights.review" : "insights.reviews", {
      count: trendTotals.reviews,
    }),
    findings: t(locale, trendTotals.findings === 1 ? "insights.finding" : "insights.findings", {
      count: trendTotals.findings,
    }),
  });
  const distribution = data.findings_distribution;
  const distributionBuckets = useMemo(
    () =>
      distribution.map((bucket) => ({
        bucket_start: bucket.bucket_start,
        granularity: bucket.granularity,
        values: bucket.by_severity,
      })),
    [distribution],
  );
  const allSeveritySeries = useMemo(() => severitySeriesFor(locale), [locale]);
  const distributionSeries = useMemo(
    () => seriesWithFindings(allSeveritySeries, distribution),
    [allSeveritySeries, distribution],
  );
  const findingsTotal = data.findings_by_severity.reduce((sum, row) => sum + row.count, 0);
  const mustFixCount = data.findings_by_severity.find((row) => row.severity === MUST_FIX_SEVERITY)?.count ?? 0;
  const kpis = [
    { label: t(locale, "insights.seriesReviews"), value: data.reviews_total, danger: false },
    { label: t(locale, "insights.seriesFindings"), value: findingsTotal, danger: false },
    { label: t(locale, "insights.severityMustFix"), value: mustFixCount, danger: mustFixCount > 0 },
  ];
  const trendChartPoints = useMemo(
    () =>
      trendPoints.map((row) => ({
        week: row.bucket_start,
        reviews: row.reviews,
        findings: row.findings,
      })),
    [trendPoints],
  );
  const trendSeriesLabels = useMemo(
    () => ({
      reviews: t(locale, "insights.seriesReviews"),
      findings: t(locale, "insights.seriesFindings"),
    }),
    [locale],
  );

  if (empty) {
    return (
      <EmptyState title={t(locale, "insights.emptyTitle")} />
    );
  }

  const dateHeader = t(locale, "insights.tokenUsage.date");
  const severityCsvRows = [
    [dateHeader, ...allSeveritySeries.map((series) => series.label)],
    ...distributionBuckets.map((bucket) => [
      bucket.bucket_start,
      ...allSeveritySeries.map((series) => bucket.values[series.key] ?? 0),
    ]),
  ];
  const trendCsvRows = [
    [dateHeader, trendSeriesLabels.reviews, trendSeriesLabels.findings],
    ...trendChartPoints.map((point) => [point.week, point.reviews, point.findings]),
  ];

  return (
    <div className="flex flex-col">
      <FlowSection
        title={t(locale, "insights.heading")}
        subtitle={t(locale, "insights.window", { label: `${windowLabel}${repoLabel}` })}
      >
        <div
          data-slot="insights-kpi-strip"
          className="grid grid-cols-1 border-b border-(--border-subtle) sm:grid-cols-3"
        >
          {kpis.map((cell, index) => (
            <div
              key={cell.label}
              data-slot="insights-kpi"
              className={`flex flex-col items-center gap-1.5 border-t border-(--border-subtle) px-(--spacing-4) py-3 text-center sm:border-t-0${
                index > 0 ? " sm:border-l" : ""
              }`}
            >
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {cell.label}
              </span>
              <span
                className={`font-mono text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) tracking-(--typo-heading-24-tracking) font-(weight:--typo-heading-24-weight) tabular-nums ${
                  cell.danger ? "text-(--tone-danger-fg)" : "text-(--text-primary)"
                }`}
              >
                {cell.value}
              </span>
            </div>
          ))}
        </div>
        <p className="font-mono text-xs text-(--text-muted) tabular-nums">
          {t(locale, "insights.verdicts", { line: verdictLine(data, locale) })}
        </p>
        {data.calibration === undefined ? null : (
          <CalibrationSummary locale={locale} calibration={data.calibration} />
        )}
      </FlowSection>
      <div
        data-slot="charts-grid"
        className="grid grid-cols-1 gap-4 border-b border-(--border-subtle) py-4 lg:grid-cols-2"
      >
        <ChartCard
          locale={locale}
          title={t(locale, "insights.findingsBySeverity")}
          filename="severity-distribution.csv"
          csvRows={severityCsvRows}
        >
          {data.findings_by_severity.length === 0 ? (
            <p className="text-sm text-(--text-muted)">{t(locale, "insights.noFindings")}</p>
          ) : (
            <StackedBarChart
              ariaLabel={t(locale, "insights.findingsBySeverity")}
              buckets={distributionBuckets}
              series={distributionSeries}
            />
          )}
        </ChartCard>
        <ChartCard
          locale={locale}
          title={t(locale, "insights.trend")}
          filename="insights-trend.csv"
          csvRows={trendCsvRows}
        >
          {trendPoints.length === 0 ? (
            <p className="text-sm text-(--text-muted)">{t(locale, "insights.noReviews")}</p>
          ) : (
            <div className="flex flex-col gap-3">
              <p className="font-mono text-xs text-(--text-muted) tabular-nums">{trendSummary}</p>
              <TrendChart
                ariaLabel={t(locale, "insights.trend")}
                seriesLabels={trendSeriesLabels}
                points={trendChartPoints}
              />
            </div>
          )}
        </ChartCard>
      </div>
    </div>
  );
}

const CALIBRATION_DIMENSION_LABELS: ReadonlyArray<{
  key: CalibrationDimensionKey;
  labelKey: DictionaryKey;
}> = [
  { key: "correctness", labelKey: "pullRequests.dimensionCorrectness" },
  { key: "security_contracts", labelKey: "pullRequests.dimensionSecurityContracts" },
  { key: "spec_alignment", labelKey: "pullRequests.dimensionSpecAlignment" },
  { key: "verification_hygiene", labelKey: "pullRequests.dimensionVerificationHygiene" },
];

/** Optional Scoring V2 calibration strip — mounted only when the wire carries a valid `calibration`. */
export function CalibrationSummary({
  locale,
  calibration,
}: {
  locale: SpaBoot["locale"];
  calibration: InsightsCalibration;
}) {
  const ratioPct = (ratio: number): string => `${(ratio * 100).toFixed(0)}%`;
  const cells = [
    calibration.avg_score_pct != null
      ? { label: t(locale, "insights.calibration.avgScore"), value: String(calibration.avg_score_pct) }
      : null,
    calibration.avg_confidence_pct != null
      ? { label: t(locale, "insights.calibration.avgConfidence"), value: ratioPct(calibration.avg_confidence_pct / 100) }
      : null,
    calibration.high_confidence_share != null
      ? {
          label: t(locale, "insights.calibration.highConfidenceShare"),
          value: ratioPct(calibration.high_confidence_share),
        }
      : null,
  ].filter((cell): cell is { label: string; value: string } => cell !== null);
  const statuses = calibration.by_calibration_status;
  const statusPills =
    statuses === undefined
      ? []
      : [
          statuses.beta > 0
            ? {
                status: "beta",
                text: `${t(locale, "pullRequests.calibrationBeta")} · ${statuses.beta}`,
              }
            : null,
          statuses.calibrated > 0
            ? {
                status: "calibrated",
                text: `${t(locale, "pullRequests.calibrationCalibrated")} · ${statuses.calibrated}`,
              }
            : null,
        ].filter((pill): pill is { status: string; text: string } => pill !== null);

  return (
    <section
      data-slot="insights-calibration"
      aria-label={t(locale, "insights.calibration.heading")}
      className="mt-3 flex flex-col gap-3 border-t border-(--border-subtle) pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-(--text-muted)">{t(locale, "insights.calibration.heading")}</h3>
        {statusPills.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-1.5">
            {statusPills.map((pill) => (
              <span
                key={pill.status}
                data-slot="calibration-status"
                data-status={pill.status}
                className="inline-flex items-center rounded-full border border-(--border-subtle) bg-(--surface-recessed) px-2 py-0.5 font-mono text-xs text-(--text-secondary) tabular-nums"
              >
                {pill.text}
              </span>
            ))}
          </div>
        )}
      </div>
      {cells.length === 0 ? null : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {cells.map((cell) => (
            <div key={cell.label} data-slot="insights-calibration-kpi" className="flex flex-col gap-1">
              <span className="text-xs text-(--text-muted)">{cell.label}</span>
              <strong className="font-mono text-lg font-semibold tabular-nums text-(--text-primary)">
                {cell.value}
              </strong>
            </div>
          ))}
        </div>
      )}
      {calibration.dimensions === undefined ? null : (
        <div
          data-slot="insights-calibration-dimensions"
          className="grid grid-cols-2 gap-3 border-t border-(--border-subtle) pt-3 sm:grid-cols-4"
        >
          {CALIBRATION_DIMENSION_LABELS.map(({ key, labelKey }) => {
            const dim = calibration.dimensions?.[key];
            if (dim === undefined) return null;
            const value = dim.applicable_count > 0 && dim.avg_score !== null ? String(dim.avg_score) : "N/A";
            return (
              <div key={key} data-slot="calibration-dimension" data-dimension={key} className="flex flex-col gap-1">
                <span className="text-xs text-(--text-muted)">{t(locale, labelKey)}</span>
                <strong
                  data-slot="calibration-dimension-value"
                  className="font-mono text-sm font-semibold tabular-nums text-(--text-primary)"
                >
                  {value}
                </strong>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * Truthful quality metrics (`quality_metrics`) on the same hairline plane as
 * `InsightsRecordsView`. Mounted only when the independent parse succeeded;
 * pure `t()` + `DataTable` so tests can static-render a fixture directly.
 */
export function QualityMetricsSection({
  locale,
  metrics,
  scope,
  repo = "",
}: {
  locale: SpaBoot["locale"];
  metrics: QualityMetrics;
  scope?: ReadScope;
  repo?: string;
}) {
  const showRepo = scope?.kind === "workspace" && repo === "";
  const reasons = topUnverifiableReasons(metrics.unverifiable_by_reason);
  const recheckTotal =
    metrics.verified_fix_count + metrics.non_fix_dismissal_count + metrics.unverifiable_count;
  const kpis: Array<{ label: string; value: string | number; context: string; detail: string | null }> = [
    {
      label: t(locale, "insights.quality.addressedRate"),
      value: formatRate(metrics.addressed_rate),
      context: t(locale, "insights.quality.addressedContext", {
        addressed: metrics.addressed_count,
        total: metrics.total_findings,
      }),
      detail: null,
    },
    {
      label: t(locale, "insights.quality.dismissalRate"),
      value: formatRate(metrics.dismissal_rate),
      context: t(locale, "insights.quality.dismissalContext", { count: metrics.dismissed_count }),
      detail: null,
    },
    {
      label: t(locale, "insights.quality.recheckTruthfulness"),
      value: formatRate(recheckTotal === 0 ? null : metrics.verified_fix_count / recheckTotal),
      context: t(locale, "insights.quality.recheckContext", {
        verified: metrics.verified_fix_count,
        nonFix: metrics.non_fix_dismissal_count,
        unverifiable: metrics.unverifiable_count,
      }),
      detail:
        reasons.length === 0
          ? t(locale, "insights.quality.noUnverifiable")
          : t(locale, "insights.quality.topReasons", {
              reasons: reasons.map((row) => `${formatUnverifiableReason(locale, row.reason)} (${row.count})`).join(" · "),
            }),
    },
    {
      label: t(locale, "insights.quality.costPerAddressed"),
      value: formatMicrosAsCredits(metrics.cost_per_addressed_finding_micros),
      context: t(locale, "insights.quality.totalCostContext", {
        cost: formatMicrosAsCredits(metrics.total_credit_micros),
      }),
      detail: null,
    },
  ];
  const feedbackSummary = metrics.feedback_summary;
  if (feedbackSummary !== undefined) {
    kpis.push({
      label: t(locale, "insights.quality.precision"),
      value: formatRate(feedbackSummary.precision_rate),
      context: t(locale, "insights.quality.precisionContext", {
        helpful: feedbackSummary.helpful_count,
        falsePositive: feedbackSummary.false_positive_count,
        noisy: feedbackSummary.noisy_style_count,
        intentional: feedbackSummary.intentional_count,
      }),
      detail: null,
    });
  }
  const categoryColumns: DataTableColumn<QualityMetrics["top_categories"][number]>[] = [
    { header: t(locale, "insights.quality.category"), cell: (row) => formatCategoryLabel(locale, row.category) },
    { header: t(locale, "insights.quality.findingsCount"), cell: (row) => row.count, align: "right" },
  ];
  const hotspotRepoColumn: DataTableColumn<QualityMetrics["hotspot_files"][number]> = {
    header: t(locale, "insights.quality.repo"),
    cell: (row) => <span className="font-mono text-xs text-(--text-muted)">{row.repo ?? "—"}</span>,
  };
  const hotspotColumns: DataTableColumn<QualityMetrics["hotspot_files"][number]>[] = [
    ...(showRepo ? [hotspotRepoColumn] : []),
    {
      header: t(locale, "insights.quality.file"),
      cell: (row) => <span className="font-mono text-xs text-(--text-primary)">{row.file_path}</span>,
    },
    { header: t(locale, "insights.quality.total"), cell: (row) => row.total, align: "right" },
    { header: t(locale, "insights.quality.addressed"), cell: (row) => row.addressed, align: "right" },
    { header: t(locale, "insights.quality.open"), cell: (row) => row.open, align: "right" },
  ];
  const botColumns: DataTableColumn<QualityMetrics["by_bot"][number]>[] = [
    {
      header: t(locale, "insights.quality.bot"),
      cell: (row) =>
        row.bot_name || row.bot_workspace_name ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-(--text-primary)">{row.bot_name ?? row.bot_id}</span>
            {row.bot_workspace_name ? (
              <span className="text-xs text-(--text-muted)">{row.bot_workspace_name}</span>
            ) : null}
            {row.bot_scope ? <span className="text-xs text-(--text-muted)">{row.bot_scope}</span> : null}
          </div>
        ) : (
          row.bot_id
        ),
    },
    { header: t(locale, "insights.quality.reviews"), cell: (row) => row.reviews, align: "right" },
    { header: t(locale, "insights.quality.addressedFindings"), cell: (row) => row.addressed_findings, align: "right" },
    {
      header: t(locale, "insights.quality.creditsSpent"),
      cell: (row) => formatMicrosAsCredits(row.total_credit_micros),
      align: "right",
    },
    {
      header: t(locale, "insights.quality.costPerAddressedColumn"),
      cell: (row) => formatMicrosAsCredits(row.cost_per_addressed_finding_micros),
      align: "right",
    },
  ];

  return (
    <div data-slot="insights-quality" className="flex flex-col">
      <FlowSection title={t(locale, "insights.quality.heading")} subtitle={t(locale, "insights.quality.subtitle")}>
        <div
          data-slot="insights-quality-kpis"
          className="grid grid-cols-1 gap-4 border-b border-(--border-subtle) pb-4 sm:grid-cols-2 lg:grid-cols-4"
        >
          {kpis.map((cell) => (
            <div key={cell.label} data-slot="insights-quality-kpi" className="flex flex-col items-center gap-1.5 px-(--spacing-4) text-center">
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {cell.label}
              </span>
              <span className="font-mono text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) tracking-(--typo-heading-24-tracking) font-(weight:--typo-heading-24-weight) tabular-nums text-(--text-primary)">
                {cell.value}
              </span>
              <span
                data-slot="insights-quality-kpi-context"
                className="max-w-full text-pretty font-mono text-xs text-(--text-muted) tabular-nums"
              >
                {cell.context.split(" · ").map((part, index) => (
                  <Fragment key={`${part}-${index}`}>
                    {index === 0 ? null : " · "}
                    <span className="whitespace-nowrap">{part}</span>
                  </Fragment>
                ))}
              </span>
              {cell.detail !== null ? <span className="text-xs text-(--text-muted)">{cell.detail}</span> : null}
            </div>
          ))}
        </div>
        <section
          data-slot="insights-quality-categories"
          className="flex flex-col gap-3 border-b border-(--border-subtle) py-3 last:border-b-0 last:pb-0"
        >
          <h3 className="text-sm font-medium text-(--text-primary)">{t(locale, "insights.quality.categoriesHeading")}</h3>
          <DataTable
            columns={categoryColumns}
            rows={metrics.top_categories}
            rowKey={(row) => row.category}
            empty={<p className="text-sm text-(--text-muted)">{t(locale, "insights.quality.emptyCategories")}</p>}
          />
        </section>
        <section
          data-slot="insights-quality-hotspots"
          className="flex flex-col gap-3 border-b border-(--border-subtle) py-3 last:border-b-0 last:pb-0"
        >
          <h3 className="text-sm font-medium text-(--text-primary)">{t(locale, "insights.quality.hotspotsHeading")}</h3>
          <DataTable
            columns={hotspotColumns}
            rows={metrics.hotspot_files}
            rowKey={(row) => `${row.repo ?? ""}:${row.file_path}`}
            empty={<p className="text-sm text-(--text-muted)">{t(locale, "insights.quality.emptyHotspots")}</p>}
          />
        </section>
        <section
          data-slot="insights-quality-bots"
          className="flex flex-col gap-3 border-b border-(--border-subtle) py-3 last:border-b-0 last:pb-0"
        >
          <h3 className="text-sm font-medium text-(--text-primary)">{t(locale, "insights.quality.botsHeading")}</h3>
          <DataTable
            columns={botColumns}
            rows={metrics.by_bot}
            rowKey={(row) => row.bot_id}
            empty={<p className="text-sm text-(--text-muted)">{t(locale, "insights.quality.emptyBots")}</p>}
          />
        </section>
        {feedbackSummary === undefined ? null : (
          <section
            data-slot="insights-quality-false-positive-categories"
            className="flex flex-col gap-3 border-b border-(--border-subtle) py-3 last:border-b-0 last:pb-0"
          >
            <h3 className="text-sm font-medium text-(--text-primary)">
              {t(locale, "insights.quality.falsePositiveHeading")}
            </h3>
            <DataTable
              columns={categoryColumns}
              rows={feedbackSummary.top_false_positive_categories}
              rowKey={(row) => row.category}
              empty={
                <p className="text-sm text-(--text-muted)">
                  {t(locale, "insights.quality.emptyFalsePositiveCategories")}
                </p>
              }
            />
          </section>
        )}
      </FlowSection>
    </div>
  );
}
