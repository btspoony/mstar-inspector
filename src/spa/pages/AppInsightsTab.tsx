import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Download } from "lucide-react";
import { t, type DictionaryKey } from "../../i18n";
import { tc } from "../../i18n/insights-config-copy";
import { Skeleton, StatusBadge, cn, tabsListVariants, tabsTriggerClasses } from "@design-system";
import { fetchJson } from "../api";
import { readBoot, type SpaBoot } from "../boot";
import { apiBase } from "../workspace-base";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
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
import type { DataTableColumn } from "../components/DataTable";
import {
  formatCategoryLabel,
  formatFixCycleMs,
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
import { chartClasses, type ChartSlot } from "@/components/charts/chartSlots";
import { MUST_FIX_SEVERITY, type FindingSeverity } from "../../contracts/finding-severity";
import { TrendChart } from "@/components/charts/TrendChart";
import { FeedbackPromotionCandidatesCard } from "./FeedbackPromotionCandidatesCard";

function canManageFromBoot(boot: SpaBoot, workspaceRef?: string | null): boolean {
  const ref = workspaceRef ?? boot.workspaceRef;
  const membership = (boot.memberships ?? []).find((row) => row.id === ref || row.slug === ref);
  return membership === undefined ? false : membership.role === "owner" || membership.role === "admin";
}

/**
 * Quality Insights surface for both the workspace page and a repository's
 * 洞察 tab. Filter state is controlled by the hosting shell (`search` +
 * `onSearch` replaceState commit); this component owns fetch + presentation.
 */
export function AppInsightsTab({
  locale,
  scope,
  search,
  onSearch,
  canManage,
  title,
  subtitle,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  search: AppDetailSearch;
  onSearch: (next: AppDetailSearch) => void;
  canManage?: boolean;
  title?: string;
  subtitle?: string;
}) {
  const pathname = usePathname();
  const workspaceRef = workspaceRefOf(pathname);
  const resolvedCanManage = canManage ?? canManageFromBoot(readBoot(), workspaceRef);
  const [data, setData] = useState<InsightsSummary | null>(null);
  const [quality, setQuality] = useState<QualityMetrics | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [reloadNonce, setReloadNonce] = useState(0);
  const scopeKey = readScopeKey(scope);
  const scopeIdentity = `${workspaceRef ?? ""}|${scopeKey}`;
  const [boundScope, setBoundScope] = useState(scopeIdentity);
  const isTargetScope = scope.kind === "target";
  // Target id is authoritative: the target face has no repo filter (QC1-001).
  const repo = isTargetScope ? "" : search.repo;

  // Clear synchronously before paint on workspace/scope switch; same-scope
  // window/repo refetches keep the settled content mounted.
  if (boundScope !== scopeIdentity) {
    setBoundScope(scopeIdentity);
    setData(null);
    setQuality(null);
    setState("loading");
  }

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    fetchJson(scopedInsightsSummaryUrl(apiBase(pathname), scope, search.window, repo))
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
  }, [scopeKey, workspaceRef, search.window, repo, reloadNonce]);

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

  const filterControls = (
    <>
      <div
        data-slot="insights-window-segment"
        role="group"
        aria-label={t(locale, "insights.windowSegment")}
        className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-(--radius-pill) border border-(--border-subtle) bg-(--surface-recessed) p-0.5"
      >
        {INSIGHTS_WINDOWS.map((days) => {
          const active = search.window === days;
          return (
            <button
              key={days}
              type="button"
              aria-pressed={active}
              onClick={() => onWindowChange(days)}
              className={cn(
                "orbit-segmented-item orbit-capsule inline-flex cursor-pointer items-center justify-center rounded-(--radius-pill) px-2.5 py-1 text-xs font-medium tabular-nums transition-colors",
                active ? "text-(--text-primary)" : "text-(--text-muted) hover:text-(--text-primary)",
              )}
            >
              {t(locale, "insights.daysShort", { count: Number(days) })}
            </button>
          );
        })}
      </div>
      {!isTargetScope ? (
        <SearchableCombobox
          locale={locale}
          options={repoChoices.map((choice) => ({ value: choice, label: choice }))}
          value={repo}
          onChange={onRepoChange}
          allLabel={t(locale, "insights.filterRepoAll")}
          ariaLabel={t(locale, "insights.filterRepo")}
          placeholder={t(locale, "insights.filterRepoAll")}
          disabled={repoSelectDisabled}
          className="w-56 max-w-full mobile:w-auto mobile:min-w-0 mobile:flex-1 [&_[data-slot=searchable-combobox-trigger]]:rounded-(--radius-pill)"
        />
      ) : null}
    </>
  );

  return (
    <div className="flex flex-col gap-4" aria-busy={state === "loading"}>
      <div
        role="region"
        aria-label={t(locale, "insights.toolbarLabel")}
        className="flex flex-col gap-3"
      >
        {title !== undefined ? (
          <div
            data-slot="insights-header"
            className="flex flex-wrap items-start justify-between gap-3"
          >
            <div className="flex min-w-0 flex-col gap-1.5">
              <h1
                data-slot="page-header-title"
                className="font-display font-semibold text-(length:--typo-display-24-size) leading-(--typo-display-24-line) tracking-(--typo-display-24-tracking)"
              >
                {title}
              </h1>
              {subtitle !== undefined ? (
                <p data-slot="page-header-subtitle" className={cn(KPI_META_CLASS, "font-medium")}>
                  {subtitle}
                </p>
              ) : null}
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2 mobile:ml-0 mobile:w-full mobile:flex-nowrap mobile:justify-start">
              {filterControls}
            </div>
          </div>
        ) : null}
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3",
            !isTargetScope && "border-b border-(--border-subtle)",
          )}
        >
          <div
            role="tablist"
            aria-label={t(locale, "insights.sectionLabel")}
            data-variant={isTargetScope ? "segment" : "line"}
            data-orientation="horizontal"
            className={
              isTargetScope
                ? "flex max-w-full flex-wrap items-center gap-0.5 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-0.5"
                : cn(tabsListVariants({ variant: "line" }), "group/tabs max-w-full flex-nowrap overflow-x-auto border-b-0 mobile:gap-0.5")
            }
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
                className={
                  isTargetScope
                    ? cn(
                        "inline-flex items-center justify-center whitespace-nowrap rounded-md px-2.5 py-1 text-sm font-medium transition-colors",
                        selected
                          ? "bg-(--surface-raised) font-semibold text-(--text-primary)"
                          : "text-(--text-muted) hover:text-(--text-primary)",
                      )
                    : cn(tabsTriggerClasses, "shrink-0 whitespace-nowrap mobile:px-2! mobile:text-xs!")
                }
              >
                {t(locale, `insights.section.${section}`)}
              </button>
            );
          })}
          </div>
          {title === undefined ? (
            <div className={cn("flex flex-wrap items-center gap-2", !isTargetScope && "pb-1.5")}>
              {filterControls}
            </div>
          ) : null}
        </div>
      </div>
      <div
        role="tabpanel"
        id="insights-panel"
        aria-labelledby={`insights-tab-${activeSection}`}
        tabIndex={0}
        className="flex flex-col"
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
          <div className="flex flex-col gap-3.5">
            {quality !== null ? (
              <QualityMetricsSection
                locale={locale}
                metrics={quality}
                scope={scope}
                repo={repo}
                queueBase={apiBase(pathname)}
              />
            ) : null}
            <div className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) p-3.5 [&_h2]:text-sm [&_section]:p-0 [&_section]:border-b-0">
              <FeedbackPromotionCandidatesCard locale={locale} scope={scope} canManage={resolvedCanManage} />
            </div>
            {data?.calibration !== undefined ? (
              <CalibrationSummary locale={locale} calibration={data.calibration} />
            ) : null}
          </div>
        ) : null}
        {activeSection === "usage" ? (
          <TokenUsageSection locale={locale} scope={scope} windowDays={search.window} repo={repo} />
        ) : null}
      </div>
    </div>
  );
}

/** Cold face reserving the KPI row plus the two chart heights. */
function InsightsSkeleton({ locale }: { locale: SpaBoot["locale"] }) {
  return (
    <div data-slot="insights-skeleton" role="status" className="flex flex-col gap-3.5">
      <span className="sr-only">{t(locale, "common.loading")}</span>
      <div aria-hidden="true" className="flex flex-col gap-3.5">
        <div className="grid grid-cols-3 gap-3">
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
        </div>
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
          <Skeleton className="w-full rounded-(--radius-control)" style={{ height: CHART_FRAME_HEIGHT }} />
          <Skeleton className="w-full rounded-(--radius-control)" style={{ height: CHART_FRAME_HEIGHT }} />
        </div>
      </div>
    </div>
  );
}

/** Token-usage fetch owner on the shared window/repo filter; keeps settled data mounted on refetch. */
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
  const pathname = usePathname();
  const workspaceRef = workspaceRefOf(pathname);
  const [data, setData] = useState<TokenUsagePayload | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const scopeKey = readScopeKey(scope);
  const scopeIdentity = `${workspaceRef ?? ""}|${scopeKey}`;
  const [boundScope, setBoundScope] = useState(scopeIdentity);
  const wireRepo = scope.kind === "workspace" ? repo : "";

  // Clear synchronously before paint on workspace/scope switch; same-scope
  // window/repo refetches keep the settled content mounted.
  if (boundScope !== scopeIdentity) {
    setBoundScope(scopeIdentity);
    setData(null);
    setState("loading");
  }

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    fetchJson(scopedTokenUsageUrl(apiBase(pathname), scope, windowDays, wireRepo))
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
  }, [scopeKey, workspaceRef, windowDays, wireRepo]);

  const pending = state === "loading";

  return (
    <div className="flex flex-col">
      {data === null ? (
        state === "error" ? (
          <p role="alert" className="text-sm text-(--text-muted)">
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
            <p role="alert" className="mb-3 text-sm text-(--text-muted)">
              {t(locale, "common.loadFailed")}
            </p>
          ) : null}
          <div className="flex flex-col gap-3.5" aria-busy={pending}>
            <TokenUsageCharts locale={locale} usage={data} />
            <TokenUsageTable locale={locale} usage={data} />
          </div>
        </>
      )}
    </div>
  );
}

function TokenUsageSkeleton({ locale }: { locale: SpaBoot["locale"] }) {
  return (
    <div data-slot="token-usage-skeleton" role="status" className="flex flex-col gap-3.5">
      <span className="sr-only">{t(locale, "common.loading")}</span>
      <div aria-hidden="true" className="flex flex-col gap-3.5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
          <Skeleton className="h-20 w-full rounded-(--radius-control)" />
        </div>
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
          <Skeleton className="w-full rounded-(--radius-control)" style={{ height: CHART_FRAME_HEIGHT }} />
          <Skeleton className="w-full rounded-(--radius-control)" style={{ height: CHART_FRAME_HEIGHT }} />
        </div>
      </div>
    </div>
  );
}

const formatUsd = (value: number): string => `$${value.toFixed(4)}`;
const formatCount = (value: number): string => value.toLocaleString("en-US");

/** Compact hero KPI numeral (740K / 17.6K); small counts (< 1000) stay exact. */
export function formatCompactTokens(value: number): string {
  const rounded = Math.round(value);
  if (Math.abs(rounded) >= 1_000_000) return `${(rounded / 1_000_000).toFixed(2)}M`;
  if (Math.abs(rounded) >= 1000) {
    return `${(rounded / 1000).toFixed(rounded % 1000 === 0 ? 0 : 1)}K`;
  }
  return String(rounded);
}

/** Simplified Y-axis token tick (`20K`) while tooltips keep exact counts. */
export function formatTokenAxisTick(value: number): string {
  const rounded = Math.round(value);
  if (Math.abs(rounded) < 10_000) return String(rounded);
  const k = rounded / 1000;
  return `${Math.abs(k) >= 100 || Number.isInteger(k) ? Math.round(k) : Number(k.toFixed(1))}K`;
}

const PANEL_CLASS =
  "rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card)";
const PANEL_PAD_CLASS = `flex h-full min-w-0 flex-col ${PANEL_CLASS} p-3.5`;

const KPI_STRIP_CLASS =
  "grid auto-rows-fr gap-px border-y border-(--border-subtle) bg-(--border-subtle)";
const KPI_CELL_CLASS =
  "flex h-full flex-col items-start justify-center bg-(--surface-page) px-(--spacing-4) py-3 text-start";
const KPI_META_CLASS =
  "typo-meta-12 text-(length:--typo-meta-12-size) leading-(--typo-meta-12-line) tracking-(--typo-meta-12-tracking) text-(--text-muted)";

/** Dawn Brass hairline KPI cell: monochrome, label + numeral value + real delta when supplied, breakdown in hover `title`. */
function KpiCard({
  locale,
  slot,
  label,
  value,
  title,
  ariaLabel,
  delta,
  hideBaseline = false,
}: {
  locale: SpaBoot["locale"];
  slot: string;
  label: string;
  value: string | number;
  title?: string;
  ariaLabel?: string;
  delta?: string;
  hideBaseline?: boolean;
}) {
  return (
    <div data-slot={slot} title={title} aria-label={ariaLabel} className={KPI_CELL_CLASS}>
      <span className={KPI_META_CLASS}>{label}</span>
      <span
        data-slot="metric-value"
        className="typo-numeral-28 mt-1 font-display font-semibold text-(length:--typo-numeral-28-size) leading-(--typo-numeral-28-line) tracking-(--typo-numeral-28-tracking) tabular-nums text-(--text-primary)"
      >
        {value}
      </span>
      {delta === undefined ? null : (
        <div className="mt-0.5 flex flex-wrap items-center justify-start gap-1">
          <span
            data-slot="kpi-delta"
            title={tc(locale, "insights.kpi.vsPrev")}
            className={cn(KPI_META_CLASS, "tabular-nums")}
          >
            {delta}
          </span>
          {hideBaseline ? null : (
            <span
              data-slot="kpi-delta-baseline"
              className={cn(KPI_META_CLASS, "text-(--text-muted)")}
            >
              {tc(locale, "insights.kpi.vsPrev")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function ChartLegend({ items }: { items: readonly { label: string; swatch: string }[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {items.map((item) => (
        <span key={item.label} className="chart-legend-item">
          <span className={`chart-legend-swatch ${item.swatch}`} aria-hidden="true" />
          <span className="chart-legend-label">{item.label}</span>
        </span>
      ))}
    </div>
  );
}

/** `.pn.tw` card table with optional numeric `<tfoot>` and short muted empty state. */
function InsightsCardTable<T>({
  dataSlot,
  title,
  columns,
  rows,
  rowKey,
  empty,
  footerCells,
  footnote,
  warmRowHover = false,
}: {
  dataSlot?: string;
  title?: string;
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  empty: ReactNode;
  footerCells?: readonly ReactNode[];
  footnote?: ReactNode;
  warmRowHover?: boolean;
}) {
  return (
    <section data-slot={dataSlot} className={`overflow-hidden ${PANEL_CLASS}`}>
      {title !== undefined ? (
        <h3 className="px-3.5 pt-3 text-xs font-semibold text-(--text-primary)">{title}</h3>
      ) : null}
      {rows.length === 0 ? (
        <p className="px-3.5 py-3 text-xs text-(--text-muted)">{empty}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-(--border-subtle)">
                {columns.map((column, index) => (
                  <th
                    key={index}
                    scope="col"
                    className={cn(
                      "whitespace-nowrap px-3 py-2 text-left font-medium text-(--text-faint)",
                      column.align === "right" && "text-right tabular-nums",
                      column.className,
                    )}
                  >
                    {column.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={rowKey(row)}
                  className="group border-b border-(--border-subtle) transition-colors last:border-b-0 hover:bg-(--surface-inset)"
                >
                  {columns.map((column, index) => (
                    <td
                      key={index}
                      className={cn(
                        "whitespace-nowrap px-3 text-(--text-secondary)",
                        warmRowHover ? "py-3 mobile:py-2" : "py-2",
                        warmRowHover && index === 0 && "group-hover:text-(--brand-mark-gold)",
                        column.align === "right" && "text-right tabular-nums",
                        column.className,
                      )}
                    >
                      {column.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {footerCells !== undefined ? (
              <tfoot>
                <tr className="border-t border-(--border-subtle) bg-(--surface-recessed) font-semibold text-(--text-primary)">
                  {footerCells.map((cell, index) => (
                    <td
                      key={index}
                      className={cn(
                        "whitespace-nowrap px-3 py-2 tabular-nums",
                        columns[index]?.align === "right" ? "text-right" : "text-left",
                      )}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      )}
      {footnote !== undefined ? (
        <p className="border-t border-(--border-subtle) px-3.5 py-2 text-xs text-(--text-muted)">{footnote}</p>
      ) : null}
    </section>
  );
}

function ChartCard({
  locale,
  title,
  subtitle,
  legend,
  filename,
  csvRows,
  tooltip,
  children,
}: {
  locale: SpaBoot["locale"];
  title: string;
  subtitle?: string;
  legend?: ReactNode;
  filename: string;
  csvRows: readonly (readonly (string | number | null | undefined)[])[];
  tooltip?: string;
  children: ReactNode;
}) {
  const csvLabel = t(locale, "insights.downloadCsv");
  return (
    <section className={PANEL_PAD_CLASS} title={tooltip}>
      <div className="mb-2 flex flex-col gap-1">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="text-xs font-semibold text-(--text-primary)">{title}</h3>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {legend !== undefined ? legend : null}
            <button
              type="button"
              data-slot="chart-csv"
              aria-label={csvLabel}
              title={csvLabel}
              onClick={() => downloadCsv(filename, csvRows)}
              className="orbit-capsule inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-pill) border border-(--border-subtle) px-2 text-xs font-medium text-(--text-muted) hover:bg-(--surface-inset) hover:text-(--text-primary)"
            >
              <Download className="size-3.5" aria-hidden="true" />
              CSV
            </button>
          </div>
        </div>
        {subtitle !== undefined ? (
          <p data-slot="chart-subtitle" className={KPI_META_CLASS}>
            {subtitle}
          </p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** Token and estimated-cost `.kp` KPIs plus symmetric `.pn.pad` charts; totals live in the table. */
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
  const attemptsContext = t(locale, "insights.tokenUsage.kpiAttemptsContext", { count: attempts });
  const kpis = [
    {
      label: t(locale, "insights.tokenUsage.totalTokensKpi"),
      value: formatCompactTokens(usage.total.total),
      title: String(usage.total.total),
      ariaLabel: `${t(locale, "insights.tokenUsage.totalTokensKpi")} · ${attemptsContext}`,
    },
    {
      label: t(locale, "insights.tokenUsage.totalCostKpi"),
      value: `$${usage.total.cost_usd.toFixed(2)}`,
      title: String(usage.total.cost_usd),
      ariaLabel: undefined,
    },
    {
      label: t(locale, "insights.tokenUsage.avgTokensKpi"),
      value: formatCompactTokens(avgTokens),
      title: String(attempts === 0 ? 0 : usage.total.total / attempts),
      ariaLabel: undefined,
    },
    {
      label: t(locale, "insights.tokenUsage.avgCostKpi"),
      value: `$${avgCost.toFixed(2)}`,
      title: String(avgCost),
      ariaLabel: undefined,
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
  const tokenLegendItems = tokenSeries.map((series) => ({
    label: series.label,
    swatch: chartClasses(series.slot).swatch,
  }));
  const costLegendItems = costSeries.map((series) => ({
    label: series.label,
    swatch: chartClasses(series.slot).swatch,
  }));

  return (
    <div className="flex flex-col gap-3.5">
      <div data-slot="token-usage-kpis" className={cn(KPI_STRIP_CLASS, "grid-cols-2 lg:grid-cols-4")}>
        {kpis.map((cell) => (
          <KpiCard
            key={cell.label}
            locale={locale}
            slot="token-usage-kpi"
            label={cell.label}
            value={cell.value}
            title={cell.title}
            ariaLabel={cell.ariaLabel}
            hideBaseline={usage.total.total === 0}
          />
        ))}
      </div>
      <div data-slot="charts-grid" className="grid grid-cols-1 items-stretch gap-3.5 lg:grid-cols-2">
        <ChartCard
          locale={locale}
          title={t(locale, "insights.tokenUsage.tokensHeading")}
          legend={<ChartLegend items={tokenLegendItems} />}
          filename="token-usage.csv"
          csvRows={tokenCsvRows}
        >
          <StackedBarChart
            ariaLabel={t(locale, "insights.tokenUsage.tokensHeading")}
            buckets={tokenBuckets}
            series={tokenSeries}
            formatTick={formatTokenAxisTick}
            formatValue={formatCount}
            allowDecimals={false}
            axisWidth={40}
            hideLegend
          />
        </ChartCard>
        <ChartCard
          locale={locale}
          title={t(locale, "insights.tokenUsage.costHeading")}
          legend={<ChartLegend items={costLegendItems} />}
          filename="token-cost.csv"
          csvRows={costCsvRows}
        >
          <StackedBarChart
            ariaLabel={t(locale, "insights.tokenUsage.costHeading")}
            buckets={costBuckets}
            series={costSeries}
            formatTick={(value: number) => `$${value.toFixed(2)}`}
            formatValue={formatUsd}
            allowDecimals
            axisWidth={40}
            hideLegend
          />
        </ChartCard>
      </div>
    </div>
  );
}

/** Provider/model `.pn.tw` table with thousands-formatted totals `<tfoot>` and estimate footnote. */
export function TokenUsageTable({
  locale,
  usage,
}: {
  locale: SpaBoot["locale"];
  usage: TokenUsagePayload;
}) {
  const columns: DataTableColumn<TokenUsageBucket>[] = [
    { header: t(locale, "insights.tokenUsage.provider"), cell: (row) => row.provider },
    { header: t(locale, "insights.tokenUsage.model"), cell: (row) => <span className="font-mono">{row.model}</span> },
    { header: t(locale, "insights.tokenUsage.requests"), cell: (row) => formatCount(row.requests), align: "right" },
    { header: t(locale, "insights.tokenUsage.input"), cell: (row) => formatCount(row.input), align: "right" },
    { header: t(locale, "insights.tokenUsage.cacheRead"), cell: (row) => formatCount(row.cache_read), align: "right" },
    { header: t(locale, "insights.tokenUsage.cacheWrite"), cell: (row) => formatCount(row.cache_write), align: "right" },
    { header: t(locale, "insights.tokenUsage.output"), cell: (row) => formatCount(row.output), align: "right" },
    { header: t(locale, "insights.tokenUsage.total"), cell: (row) => formatCount(row.total), align: "right" },
    { header: t(locale, "insights.tokenUsage.cost"), cell: (row) => formatUsd(row.cost_usd), align: "right" },
  ];
  const total = usage.total;
  const footerCells =
    usage.buckets.length === 0
      ? undefined
      : [
          t(locale, "insights.tokenUsage.total"),
          "",
          formatCount(total.requests),
          formatCount(total.input),
          formatCount(total.cache_read),
          formatCount(total.cache_write),
          formatCount(total.output),
          formatCount(total.total),
          formatUsd(total.cost_usd),
        ];

  return (
    <InsightsCardTable
      dataSlot="token-usage-table"
      columns={columns}
      rows={usage.buckets}
      rowKey={(row) => `${row.provider}/${row.model}`}
      empty={t(locale, "insights.tokenUsage.empty")}
      footerCells={footerCells}
      footnote={t(locale, "insights.tokenUsage.estimateNote")}
    />
  );
}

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

/** Tab 1 (`trends`): 3 `.kp` cards plus two symmetric `.pn.pad` chart cards. */
export function InsightsRecordsView({ locale, data }: { locale: SpaBoot["locale"]; data: InsightsSummary }) {
  const windowLabel = t(locale, data.window_days === 1 ? "insights.lastDay" : "insights.lastDays", {
    count: data.window_days,
  });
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
  const peakSeverity = data.findings_by_severity.reduce<{ severity: string; count: number } | null>(
    (peak, row) => (peak === null || row.count > peak.count ? row : peak),
    null,
  );
  const peakLabelKey =
    peakSeverity === null
      ? undefined
      : (SEVERITY_LABEL_KEYS as Record<string, DictionaryKey | undefined>)[peakSeverity.severity];
  const peakLabel =
    peakLabelKey === undefined ? (peakSeverity?.severity ?? "—") : t(locale, peakLabelKey);
  const severitySummary = tc(locale, "insights.quality.severitySummary", {
    pct: findingsTotal === 0 ? 0 : Math.round((mustFixCount / findingsTotal) * 100),
    label: peakLabel,
  });
  const kpis = [
    {
      label: t(locale, "insights.seriesReviews"),
      value: data.reviews_total,
      title: t(locale, "insights.window", { label: windowLabel }),
    },
    {
      label: t(locale, "insights.seriesFindings"),
      value: findingsTotal,
      title: verdictLine(data, locale),
    },
    {
      label: t(locale, "insights.severityMustFix"),
      value: mustFixCount,
      title: verdictLine(data, locale),
    },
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
  const severityLegendItems = distributionSeries.map((series) => ({
    label: series.label,
    swatch: chartClasses(series.slot).swatch,
  }));
  const trendLegendItems = [
    { label: trendSeriesLabels.reviews, swatch: chartClasses(5).swatch },
    { label: trendSeriesLabels.findings, swatch: chartClasses(1).swatch },
  ];

  return (
    <div className="flex flex-col gap-3.5">
      <div data-slot="insights-kpi-strip" className={cn(KPI_STRIP_CLASS, "grid-cols-3")}>
        {kpis.map((cell) => (
          <KpiCard
            key={cell.label}
            locale={locale}
            slot="insights-kpi"
            label={cell.label}
            value={cell.value}
            title={cell.title}
          />
        ))}
      </div>
      <div
        data-slot="charts-grid"
        className="grid grid-cols-1 items-stretch gap-3.5 lg:grid-cols-2"
      >
        <ChartCard
          locale={locale}
          title={t(locale, "insights.findingsBySeverity")}
          subtitle={severitySummary}
          legend={
            severityLegendItems.length > 0 ? <ChartLegend items={severityLegendItems} /> : undefined
          }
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
              hideLegend
            />
          )}
        </ChartCard>
        <ChartCard
          locale={locale}
          title={t(locale, "insights.trend")}
          subtitle={trendSummary}
          legend={
            trendPoints.length > 0 ? <ChartLegend items={trendLegendItems} /> : undefined
          }
          filename="insights-trend.csv"
          csvRows={trendCsvRows}
          tooltip={trendSummary}
        >
          {trendPoints.length === 0 ? (
            <p className="text-sm text-(--text-muted)">{t(locale, "insights.noReviews")}</p>
          ) : (
            <TrendChart
              ariaLabel={t(locale, "insights.trend")}
              seriesLabels={trendSeriesLabels}
              points={trendChartPoints}
              hideLegend
            />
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

/** G3 Option A: sunken `.cal` bar on Tab 2 bottom; confidence and 4-dim averages collapsed by default. */
export function CalibrationSummary({
  locale,
  calibration,
}: {
  locale: SpaBoot["locale"];
  calibration: InsightsCalibration;
}) {
  const [open, setOpen] = useState(false);
  const ratioPct = (ratio: number): string => `${(ratio * 100).toFixed(0)}%`;
  const confidenceCells = [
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
            ? { status: "beta", text: `${t(locale, "pullRequests.calibrationBeta")} · ${statuses.beta}` }
            : null,
          statuses.calibrated > 0
            ? { status: "calibrated", text: `${t(locale, "pullRequests.calibrationCalibrated")} · ${statuses.calibrated}` }
            : null,
        ].filter((pill): pill is { status: string; text: string } => pill !== null);
  const detailsId = "insights-calibration-details";

  return (
    <section
      data-slot="insights-calibration"
      aria-label={t(locale, "insights.calibration.heading")}
      className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs text-(--text-muted)">{t(locale, "insights.calibration.avgScore")}</span>
          {calibration.avg_score_pct !== null ? (
            <strong
              data-slot="insights-calibration-kpi"
              className="font-mono text-lg font-semibold tabular-nums text-(--text-primary)"
            >
              {calibration.avg_score_pct}
            </strong>
          ) : (
            <strong className="font-mono text-lg font-semibold text-(--text-muted)">—</strong>
          )}
          {statusPills.map((pill) => (
            <span
              key={pill.status}
              data-slot="calibration-status"
              data-status={pill.status}
              className="inline-flex items-center rounded-(--radius-pill) border border-(--border-subtle) bg-(--surface-card) px-2 py-0.5 font-mono text-xs text-(--text-secondary) tabular-nums"
            >
              {pill.text}
            </span>
          ))}
        </div>
        <button
          type="button"
          data-slot="calibration-details-toggle"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen((prev) => !prev)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-(--radius-control) px-2 py-1 text-xs font-medium text-(--text-muted) hover:bg-(--surface-card) hover:text-(--text-primary)"
        >
          {t(locale, "insights.calibration.details")}
          <ChevronDown
            aria-hidden="true"
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
          />
        </button>
      </div>
      <div
        id={detailsId}
        data-slot="calibration-details"
        hidden={!open}
        className="mt-3 flex flex-col gap-3 border-t border-(--border-subtle) pt-3"
      >
        {confidenceCells.length === 0 ? null : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {confidenceCells.map((cell) => (
              <div key={cell.label} className="flex items-baseline justify-between gap-2 sm:flex-col sm:items-start">
                <span className="text-xs text-(--text-muted)">{cell.label}</span>
                <strong className="font-mono text-sm font-semibold tabular-nums text-(--text-primary)">
                  {cell.value}
                </strong>
              </div>
            ))}
          </div>
        )}
        {calibration.capped_reviews !== undefined ? (
          <p className="font-mono text-xs text-(--text-muted) tabular-nums">
            {t(locale, "insights.calibration.cappedReviews", { count: calibration.capped_reviews })}
          </p>
        ) : null}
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
      </div>
    </section>
  );
}

/** Category horizontal progress bars (p2 monochrome `.hbf` face). */
function CategoryBars({
  locale,
  rows,
}: {
  locale: SpaBoot["locale"];
  rows: readonly { category: string; count: number }[];
}) {
  const maxCount = Math.max(1, ...rows.map((row) => row.count));
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((row) => {
        const label = formatCategoryLabel(locale, row.category);
        const pct = Math.round((row.count / maxCount) * 100);
        return (
          <li key={row.category} className="flex items-center gap-2.5 text-xs" title={`${label}: ${row.count}`}>
            <span className="w-20 shrink-0 truncate text-(--text-secondary)">{label}</span>
            <span className="h-2 flex-1 overflow-hidden rounded-(--radius-pill) bg-(--surface-recessed)">
              <span
                data-slot="category-bar-fill"
                className="block h-full rounded-(--radius-pill) bg-(--chart-1)"
                style={{ width: `${pct}%` }}
              />
            </span>
            <span className="w-8 shrink-0 text-right font-mono text-(--text-muted) tabular-nums">{row.count}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Tab 2 (`quality`): 4 `.kp` cards, `.g2` cards, `.pn.tw` tables, feedback `.pn` and hover details. */
export function QualityMetricsSection({
  locale,
  metrics,
  scope,
  repo = "",
  queueBase,
}: {
  locale: SpaBoot["locale"];
  metrics: QualityMetrics;
  scope?: ReadScope;
  repo?: string;
  queueBase?: string;
}) {
  const showRepo = scope?.kind === "workspace" && repo === "";
  const reasons = topUnverifiableReasons(metrics.unverifiable_by_reason, 20);
  const allReasons = topUnverifiableReasons(metrics.unverifiable_by_reason, Number.MAX_SAFE_INTEGER);
  const reasonTotal = allReasons.reduce((sum, row) => sum + row.count, 0);
  const recheckTotal =
    metrics.verified_fix_count + metrics.non_fix_dismissal_count + metrics.unverifiable_count;
  const recheckRate = recheckTotal === 0 ? null : metrics.verified_fix_count / recheckTotal;
  const recheckContext = t(locale, "insights.quality.recheckContext", {
    verified: metrics.verified_fix_count,
    nonFix: metrics.non_fix_dismissal_count,
    unverifiable: metrics.unverifiable_count,
  });
  const costBreakdown = `${t(locale, "insights.quality.costPerAddressed")}: ${formatMicrosAsCredits(metrics.cost_per_addressed_finding_micros)} · ${t(locale, "insights.quality.totalCostContext", { cost: formatMicrosAsCredits(metrics.total_credit_micros) })}`;
  const topReasonsLine =
    reasons.length === 0
      ? t(locale, "insights.quality.noUnverifiable")
      : reasons.map((row) => `${formatUnverifiableReason(locale, row.reason)} (${row.count})`).join(" · ");

  // Pairwise legacy fallback when the additive backend metrics are absent: addressed / dismissal / truthfulness / cost.
  const legacyFallback = metrics.median_fix_cycle_ms == null && metrics.first_pass_rate == null;
  const kpis = [
    metrics.median_fix_cycle_ms != null
      ? {
          label: t(locale, "insights.quality.medianFixCycle"),
          value: formatFixCycleMs(metrics.median_fix_cycle_ms),
          title: `${formatFixCycleMs(metrics.median_fix_cycle_ms)} (${Math.round(metrics.median_fix_cycle_ms)} ms) · ${costBreakdown}`,
        }
      : {
          label: t(locale, "insights.quality.addressedRate"),
          value: formatRate(metrics.addressed_rate),
          title: `${t(locale, "insights.quality.addressedContext", { addressed: metrics.addressed_count, total: metrics.total_findings })} · ${costBreakdown}`,
        },
    metrics.first_pass_rate != null
      ? {
          label: t(locale, "insights.quality.firstPassRate"),
          value: formatRate(metrics.first_pass_rate),
          title:
            metrics.first_pass_reviews !== undefined
              ? t(locale, "insights.quality.firstPassContext", {
                  passed: metrics.first_pass_passed ?? 0,
                  reviews: metrics.first_pass_reviews,
                })
              : `${t(locale, "insights.quality.firstPassRate")}: ${formatRate(metrics.first_pass_rate)}`,
        }
      : {
          label: t(locale, "insights.quality.dismissalRate"),
          value: formatRate(metrics.dismissal_rate),
          title: t(locale, "insights.quality.dismissalContext", { count: metrics.dismissed_count }),
        },
    {
      label: t(locale, legacyFallback ? "insights.quality.recheckTruthfulness" : "insights.quality.reverifyClosure"),
      value: formatRate(recheckRate),
      title: recheckContext,
    },
    legacyFallback
      ? {
          label: t(locale, "insights.quality.costPerAddressed"),
          value: formatMicrosAsCredits(metrics.cost_per_addressed_finding_micros),
          title: costBreakdown,
        }
      : {
          label: t(locale, "insights.quality.unverifiable"),
          value: metrics.unverifiable_count,
          title:
            reasons.length === 0
              ? t(locale, "insights.quality.noUnverifiable")
              : `${t(locale, "insights.quality.topReasons", { reasons: topReasonsLine })} · ${recheckContext}`,
        },
  ];

  const resolvedQueueBase = queueBase ?? apiBase();
  const hotspotQueueHref = (row: QualityMetrics["hotspot_files"][number]): string => {
    if (scope?.kind === "target") {
      return `${resolvedQueueBase}/repos/${encodeURIComponent(scope.targetId)}?tab=pull-requests`;
    }
    const repoFilter = row.repo ?? repo;
    return repoFilter === ""
      ? `${resolvedQueueBase}/prs`
      : `${resolvedQueueBase}/prs?repo=${encodeURIComponent(repoFilter)}`;
  };
  const hotspotRepoColumn: DataTableColumn<QualityMetrics["hotspot_files"][number]> = {
    header: t(locale, "insights.quality.repo"),
    cell: (row) => (
      <span className="text-(length:--typo-label-13-size) leading-(--typo-label-13-line) tracking-(--typo-label-13-tracking) font-(weight:--typo-label-13-weight)">
        {row.repo ?? "—"}
      </span>
    ),
  };
  const hotspotColumns: DataTableColumn<QualityMetrics["hotspot_files"][number]>[] = [
    ...(showRepo ? [hotspotRepoColumn] : []),
    {
      header: t(locale, "insights.quality.file"),
      cell: (row) => <code className="font-mono">{row.file_path}</code>,
    },
    {
      header: t(locale, "insights.quality.findingsCount"),
      cell: (row) => <span className="font-mono">{row.total}</span>,
      align: "right",
    },
    {
      header: t(locale, "insights.severityMustFix"),
      cell: (row) => (
        <span className="font-mono">{row.must_fix ?? row.open}</span>
      ),
      align: "right",
    },
    {
      header: tc(locale, "insights.quality.action"),
      align: "right",
      cell: (row) => {
        const label = row.repo
          ? tc(locale, "insights.hotspots.openQueue", { repo: row.repo })
          : tc(locale, "insights.hotspots.openQueueAll");
        return (
          <a
            href={hotspotQueueHref(row)}
            aria-label={label}
            title={label}
            className="typo-meta-12 font-mono text-(length:--typo-meta-12-size) leading-(--typo-meta-12-line) tracking-(--typo-meta-12-tracking) text-(--text-muted) underline-offset-2 hover:text-(--text-primary) hover:underline mobile:inline-flex mobile:items-center mobile:min-h-11"
          >
            {`${tc(locale, "insights.hotspots.viewQueue")} →`}
          </a>
        );
      },
    },
  ];
  const botColumns: DataTableColumn<QualityMetrics["by_bot"][number]>[] = [
    {
      header: t(locale, "insights.quality.bot"),
      cell: (row) =>
        row.bot_name || row.bot_workspace_name ? (
          <div className="flex flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 text-(--text-primary)">
              {row.bot_name ?? row.bot_id}
              {row.bot_scope === "shared" ? (
                <StatusBadge tone="accent" strength="soft">
                  {t(locale, "bots.stateShared")}
                </StatusBadge>
              ) : null}
            </span>
            {row.bot_workspace_name ? (
              <span className="text-xs text-(--text-muted)">{row.bot_workspace_name}</span>
            ) : null}
          </div>
        ) : (
          <span className="flex flex-wrap items-center gap-1.5 text-(--text-primary)">
            {row.bot_id}
            {row.bot_scope === "shared" ? (
              <StatusBadge tone="accent" strength="soft">
                {t(locale, "bots.stateShared")}
              </StatusBadge>
            ) : null}
          </span>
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

  const feedbackSummary = metrics.feedback_summary;
  const precisionContext =
    feedbackSummary !== undefined
      ? t(locale, "insights.quality.precisionContext", {
          helpful: feedbackSummary.helpful_count,
          falsePositive: feedbackSummary.false_positive_count,
          noisy: feedbackSummary.noisy_style_count,
          intentional: feedbackSummary.intentional_count,
        })
      : undefined;

  return (
    <div data-slot="insights-quality" className="flex flex-col gap-3.5">
      <div data-slot="insights-quality-kpis" className={cn(KPI_STRIP_CLASS, "grid-cols-2 lg:grid-cols-4")}>
        {kpis.map((cell) => (
          <KpiCard
            key={cell.label}
            locale={locale}
            slot="insights-quality-kpi"
            label={cell.label}
            value={cell.value}
            title={cell.title}
          />
        ))}
      </div>
      <div className="grid grid-cols-1 items-stretch gap-3.5 lg:grid-cols-2">
        <section
          data-slot="insights-quality-categories"
          className={PANEL_PAD_CLASS}
        >
          <h3 className="mb-2.5 text-xs font-semibold text-(--text-primary)">
            {t(locale, "insights.quality.categoriesHeading")}
          </h3>
          {metrics.top_categories.length === 0 ? (
            <p className="text-xs text-(--text-muted)">{t(locale, "insights.quality.emptyCategories")}</p>
          ) : (
            <CategoryBars locale={locale} rows={metrics.top_categories} />
          )}
        </section>
        <section
          data-slot="insights-quality-unverifiable"
          className={PANEL_PAD_CLASS}
        >
          <h3 className="mb-1 text-xs font-semibold text-(--text-primary)">
            {t(locale, "insights.quality.unverifiableHeading")}
          </h3>
          {allReasons.length === 0 ? (
            <p className="text-xs text-(--text-muted)">{t(locale, "insights.quality.noUnverifiable")}</p>
          ) : (
            <>
              <div className="flex flex-col gap-2.5">
                {allReasons.map((row) => {
                  const pct = reasonTotal === 0 ? 0 : Math.round((row.count / reasonTotal) * 100);
                  return (
                    <div key={row.reason} data-slot="unverifiable-reason-row">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="text-(--text-secondary)">
                          {formatUnverifiableReason(locale, row.reason)}
                        </span>
                        <span className="font-mono tabular-nums text-(--text-muted)">{pct}%</span>
                      </div>
                      <span className="mt-1 block h-2 overflow-hidden rounded-(--radius-pill) bg-(--surface-recessed)">
                        <span
                          data-slot="unverifiable-reason-bar"
                          className="block h-full rounded-(--radius-pill) bg-(--tone-warn-fg) opacity-80"
                          style={{ width: `${pct}%` }}
                        />
                      </span>
                    </div>
                  );
                })}
              </div>
              <p className="mt-2 text-xs text-(--text-muted)">
                {t(locale, "insights.quality.topReasons", { reasons: topReasonsLine })}
              </p>
            </>
          )}
        </section>
      </div>
      <InsightsCardTable
        dataSlot="insights-quality-hotspots"
        title={t(locale, "insights.quality.hotspotsHeading")}
        columns={hotspotColumns}
        rows={metrics.hotspot_files}
        rowKey={(row) => `${row.repo ?? ""}:${row.file_path}`}
        empty={t(locale, "insights.quality.emptyHotspots")}
        warmRowHover
      />
      <InsightsCardTable
        dataSlot="insights-quality-bots"
        title={t(locale, "insights.quality.botsHeading")}
        columns={botColumns}
        rows={metrics.by_bot}
        rowKey={(row) => row.bot_id}
        empty={t(locale, "insights.quality.emptyBots")}
      />
      <section
        data-slot="insights-quality-feedback"
        className={`flex flex-col ${PANEL_CLASS} p-3.5`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-(--text-primary)">
              {t(locale, "insights.quality.feedbackHeading")}
            </h3>
            {feedbackSummary !== undefined ? (
              <span
                data-slot="quality-precision-badge"
                title={precisionContext}
                className="inline-flex items-center rounded-(--radius-pill) border border-(--tone-accent-border) bg-(--tone-accent-bg) px-2 py-0.5 text-xs font-medium text-(--tone-accent-fg)"
              >
                {`${t(locale, "insights.quality.precision")} ${formatRate(feedbackSummary.precision_rate)}`}
              </span>
            ) : null}
          </div>
        </div>
        <div data-slot="insights-quality-false-positive-categories" className="mt-2.5">
          {feedbackSummary === undefined ||
          feedbackSummary.total_feedback === 0 ||
          feedbackSummary.top_false_positive_categories.length === 0 ? (
            <p className="text-xs text-(--text-muted)">
              {t(locale, "insights.quality.emptyFalsePositiveCategories")}
            </p>
          ) : (
            <div>
              <h4 className="mb-1 text-xs font-medium text-(--text-muted)">
                {t(locale, "insights.quality.falsePositiveHeading")}
              </h4>
              {feedbackSummary.top_false_positive_categories.map((row) => (
                <div
                  key={row.category}
                  data-slot="false-positive-row"
                  className="flex items-center justify-between gap-2 border-b border-(--border-subtle) py-2 text-xs last:border-b-0"
                >
                  <span className="text-(--text-secondary)">{formatCategoryLabel(locale, row.category)}</span>
                  <span className="font-mono tabular-nums text-(--text-muted)">{row.count}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
