import { useEffect, useMemo, useRef, useState } from "react";
import { GitMerge, GitPullRequest, GitPullRequestClosed, RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import { Button, Input, Skeleton, cn } from "@design-system";
import { EmptyState } from "./state/EmptyState";
import { SearchableCombobox } from "./SearchableCombobox";
import { formatRelativeTime } from "../relative-time";
import { ReviewingBadge } from "../pages/ReviewingBadge";
import { isShortcutSuppressed } from "../shortcuts";
import { verdictTone } from "../pages/pullRequestDetailModel";
import {
  insightsRepoOptions,
  pullRequestStatePill,
  type PullRequestRow,
} from "../pages/data";

export type PrQueueGroupId = "reviewing" | "attention" | "ready" | "done";
export type PrQueueStateFilter = "all" | "active" | PrQueueGroupId;

const GROUP_ORDER: readonly PrQueueGroupId[] = ["reviewing", "attention", "ready", "done"];
const STATE_FILTERS: readonly PrQueueStateFilter[] = [
  "all",
  "active",
  "reviewing",
  "attention",
  "ready",
  "done",
];

const FILTER_LABEL_KEY = {
  all: "pullRequests.filterStateAll",
  active: "pullRequests.filterStateActive",
  reviewing: "pullRequests.filterStateReviewing",
  attention: "pullRequests.filterStateAttention",
  ready: "pullRequests.filterStateReady",
  done: "pullRequests.filterStateDone",
} as const;

const GROUP_LABEL_KEY = {
  reviewing: "pullRequests.groupReviewing",
  attention: "pullRequests.groupNeedsAttention",
  ready: "pullRequests.groupReady",
  done: "pullRequests.groupDone",
} as const;

export function prQueueGroupOf(row: PullRequestRow): PrQueueGroupId {
  if (row.state !== "open") return "done";
  if (row.reviewing.state === "live") return "reviewing";
  const verdict = (row.latest_review?.verdict ?? "").toLowerCase();
  if (
    verdict.includes("blocked") ||
    verdict.includes("needs fixes") ||
    verdict.includes("needs-fixes") ||
    row.failure_count > 0 ||
    row.reviewing.state === "unknown"
  ) {
    return "attention";
  }
  return "ready";
}

export function groupPrQueueRows(
  rows: readonly PullRequestRow[],
): Array<{ id: PrQueueGroupId; rows: PullRequestRow[] }> {
  return GROUP_ORDER.map((id) => ({ id, rows: rows.filter((row) => prQueueGroupOf(row) === id) })).filter(
    (group) => group.rows.length > 0,
  );
}

function rowKey(row: PullRequestRow): string {
  return `${row.owner}/${row.repo}/${row.number}`;
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("button, a") !== null;
}

function verdictClass(verdict: string): string {
  const tone = verdictTone(verdict);
  if (tone === "success") return "text-(--tone-success-fg)";
  if (tone === "danger") return "text-(--tone-danger-fg)";
  if (tone === "warn") return "text-(--tone-warn-fg)";
  return "text-(--text-secondary)";
}

function verdictLabel(locale: Locale, verdict: string): string {
  switch (verdict.trim().toLowerCase()) {
    case "ship it":
      return t(locale, "pullRequests.verdictShipIt");
    case "needs fixes":
    case "needs-fixes":
      return t(locale, "pullRequests.verdictNeedsFixes");
    case "blocked":
      return t(locale, "pullRequests.verdictBlocked");
    case "incomplete":
      return t(locale, "pullRequests.verdictIncomplete");
    default:
      return verdict === "" ? "—" : verdict;
  }
}

function scorePillTone(score: number): { tone: "success" | "warn" | "danger"; className: string } {
  if (score >= 80) {
    return {
      tone: "success",
      className:
        "inline-flex min-w-8 shrink-0 items-center justify-center rounded-md border border-(--tone-success-border) bg-(--tone-success-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-success-fg) tabular-nums",
    };
  }
  if (score >= 60) {
    return {
      tone: "warn",
      className:
        "inline-flex min-w-8 shrink-0 items-center justify-center rounded-md border border-(--tone-warn-border) bg-(--tone-warn-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-warn-fg) tabular-nums",
    };
  }
  return {
    tone: "danger",
    className:
      "inline-flex min-w-8 shrink-0 items-center justify-center rounded-md border border-(--tone-danger-border) bg-(--tone-danger-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-danger-fg) tabular-nums",
  };
}

function confidenceLabel(
  locale: Locale,
  review: NonNullable<PullRequestRow["latest_review"]>,
): string | null {
  const pct =
    typeof review.confidence_pct === "number" && Number.isFinite(review.confidence_pct)
      ? review.confidence_pct
      : null;
  const rawTier = typeof review.confidence_tier === "string" ? review.confidence_tier.trim() : "";
  const normalizedTier = rawTier.toLowerCase();
  const tier =
    rawTier === ""
      ? ""
      : normalizedTier === "high"
        ? t(locale, "pullRequests.confidenceTierHigh")
        : normalizedTier === "mid" || normalizedTier === "medium"
          ? t(locale, "pullRequests.confidenceTierMid")
          : normalizedTier === "low"
            ? t(locale, "pullRequests.confidenceTierLow")
            : rawTier;
  if (pct === null && tier === "") return null;
  if (pct === null) return tier;
  return tier === "" ? `${pct}%` : `${tier} · ${pct}%`;
}

export function PrQueueStream({
  locale,
  rows,
  repos,
  repoFilter,
  onRepoFilterChange,
  onOpen,
  onRefresh,
  refreshing,
  loading,
  suppressResults = false,
}: {
  locale: Locale;
  rows: readonly PullRequestRow[];
  repos: readonly string[];
  repoFilter: string;
  onRepoFilterChange: (repo: string) => void;
  onOpen: (row: PullRequestRow) => void;
  onRefresh?: () => void;
  refreshing: boolean;
  loading: boolean;
  suppressResults?: boolean;
}) {
  const [stateFilter, setStateFilter] = useState<PrQueueStateFilter>("all");
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const searchInputRef = useRef<HTMLInputElement>(null);

  const groupCounts: Record<PrQueueGroupId, number> = { reviewing: 0, attention: 0, ready: 0, done: 0 };
  let activeCount = 0;
  for (const row of rows) {
    groupCounts[prQueueGroupOf(row)] += 1;
    if (row.state === "open") activeCount += 1;
  }
  const counts: Record<PrQueueStateFilter, number> = {
    all: rows.length,
    active: activeCount,
    ...groupCounts,
  };
  const normalizedQuery = query.trim().toLowerCase();
  const visibleRows = rows.filter((row) => {
    if (stateFilter === "active" && row.state !== "open") return false;
    if (stateFilter !== "all" && stateFilter !== "active" && prQueueGroupOf(row) !== stateFilter) return false;
    if (normalizedQuery === "") return true;
    return (
      `#${row.number}`.includes(normalizedQuery) ||
      row.title.toLowerCase().includes(normalizedQuery) ||
      `${row.owner}/${row.repo}`.toLowerCase().includes(normalizedQuery)
    );
  });
  const groups = groupPrQueueRows(visibleRows);
  const flatRows = groups.flatMap((group) => group.rows);
  const activeIndex = flatRows.findIndex((row) => rowKey(row) === activeKey);
  const effectiveActiveKey =
    activeIndex >= 0 ? activeKey : flatRows[0] === undefined ? null : rowKey(flatRows[0]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "/") {
        if (isShortcutSuppressed(event.target)) return;
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key !== "j" && event.key !== "k" && event.key !== "Enter") return;
      if (isShortcutSuppressed(event.target)) return;
      if (flatRows.length === 0) return;
      if (event.key === "Enter") {
        if (isButtonTarget(event.target)) return;
        const focusedRowKey =
          event.target instanceof Element
            ? event.target.closest("[data-row-key]")?.getAttribute("data-row-key")
            : null;
        const target =
          flatRows.find((row) => rowKey(row) === (focusedRowKey ?? effectiveActiveKey)) ?? flatRows[0];
        if (target !== undefined) {
          event.preventDefault();
          onOpen(target);
        }
        return;
      }
      event.preventDefault();
      const currentIndex = flatRows.findIndex((row) => rowKey(row) === effectiveActiveKey);
      const nextIndex =
        event.key === "j"
          ? currentIndex < 0
            ? 0
            : Math.min(currentIndex + 1, flatRows.length - 1)
          : currentIndex < 0
            ? 0
            : Math.max(currentIndex - 1, 0);
      const next = flatRows[nextIndex];
      if (next !== undefined) {
        const nextKey = rowKey(next);
        setActiveKey(nextKey);
        rowElements.current.get(nextKey)?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [flatRows, effectiveActiveKey, onOpen]);

  const repoOptions = useMemo(
    () =>
      insightsRepoOptions(
        [...repos, ...rows.map((row) => `${row.owner}/${row.repo}`)],
        repoFilter,
      ).map((repo) => ({ value: repo, label: repo })),
    [repos, rows, repoFilter],
  );

  return (
    <div data-slot="pr-queue-stream" data-overflow-probe className="flex min-w-0 flex-col gap-4">
      <div data-overflow-probe className="flex flex-wrap items-center justify-between gap-3">
        {suppressResults ? null : (
          <div
            role="group"
            aria-label={t(locale, "pullRequests.columnState")}
            className="flex flex-wrap items-center gap-1.5"
          >
            {STATE_FILTERS.map((id) => (
              <button
                key={id}
                type="button"
                data-filter={id}
                aria-pressed={stateFilter === id}
                onClick={() => setStateFilter(id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border border-transparent px-2.5 py-1 text-xs transition-colors duration-(--duration-fast) ease-(--ease-in-out) hover:text-(--text-primary)",
                  stateFilter === id
                    ? "border-(--border-default) bg-(--surface-raised) font-medium text-(--text-primary)"
                    : "text-(--text-muted)",
                )}
              >
                <span>{t(locale, FILTER_LABEL_KEY[id])}</span>
                <span data-slot="filter-count" className="font-mono text-xs text-(--text-faint) tabular-nums">
                  {counts[id]}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {suppressResults ? null : (
            <>
              <span className="hidden text-xs text-(--text-faint) 2xl:inline">
                {t(locale, "pullRequests.kbdHint")}
              </span>
              <Input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(locale, "pullRequests.searchPlaceholder")}
                aria-label={t(locale, "pullRequests.searchPlaceholder")}
                className="w-64 max-w-full"
              />
            </>
          )}
          <SearchableCombobox
            locale={locale}
            options={repoOptions}
            value={repoFilter}
            onChange={onRepoFilterChange}
            allLabel={t(locale, "pullRequests.filterRepoAll")}
            ariaLabel={t(locale, "pullRequests.filterRepo")}
            placeholder={t(locale, "pullRequests.filterRepoAll")}
            className="w-56 max-w-full"
          />
          {onRefresh === undefined ? null : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t(locale, "pullRequests.refreshAria")}
              disabled={loading || refreshing}
              onClick={onRefresh}
            >
              <RefreshCw aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {suppressResults ? null : loading && rows.length === 0 ? (
        <div data-slot="pr-list-skeleton" role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t(locale, "common.loading")}</span>
          <div aria-hidden="true" className="flex flex-col gap-2">
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-10 w-full rounded-md" />
            ))}
          </div>
        </div>
      ) : groups.length === 0 ? (
        <EmptyState title={t(locale, "pullRequests.emptyTitle")} />
      ) : (
        groups.map((group) => {
          const groupLabel = t(locale, GROUP_LABEL_KEY[group.id]);
          return (
            <section
              key={group.id}
              role="table"
              data-group={group.id}
              aria-label={groupLabel}
              className="flex min-w-0 flex-col"
            >
              <div className="flex items-center gap-2 border-b border-(--border-subtle) px-2 py-1.5 text-xs font-semibold text-(--text-muted)">
                <span>{groupLabel}</span>
                <span className="font-mono font-normal tabular-nums text-(--text-faint)">
                  {group.rows.length}
                </span>
              </div>
              <div role="rowgroup" aria-label={groupLabel} className="flex min-w-0 flex-col">
                {group.rows.map((row) => {
                  const key = rowKey(row);
                  const isActive = key === effectiveActiveKey;
                  const isLive = row.reviewing.state === "live";
                  const isUnknown = row.reviewing.state === "unknown";
                  const pill = pullRequestStatePill(locale, row.state);
                  const StateIcon =
                    row.state === "merged"
                      ? GitMerge
                      : row.state === "closed"
                        ? GitPullRequestClosed
                        : GitPullRequest;
                  const verdict = row.latest_review?.verdict ?? "";
                  const round = row.latest_review?.round ?? null;
                  const score = row.latest_review?.score;
                  const hasScore = typeof score === "number" && Number.isFinite(score);
                  const scorePill = hasScore ? scorePillTone(score) : null;
                  const confidenceText =
                    row.latest_review === null ? null : confidenceLabel(locale, row.latest_review);
                  const severity = row.latest_review?.severity_counts ?? null;
                  const severityParts: Array<{
                    key: string;
                    title: string;
                    value: number;
                    textClass: string;
                    dotClass: string;
                  }> = [];
                  if (severity !== null) {
                    if (typeof severity.must_fix === "number" && severity.must_fix > 0) {
                      severityParts.push({
                        key: "must_fix",
                        title: t(locale, "pullRequests.severityMustFix"),
                        value: severity.must_fix,
                        textClass: "text-(--tone-danger-fg)",
                        dotClass: "bg-(--tone-danger-fg)",
                      });
                    }
                    if (typeof severity.should_fix === "number" && severity.should_fix > 0) {
                      severityParts.push({
                        key: "should_fix",
                        title: t(locale, "pullRequests.severityShouldFix"),
                        value: severity.should_fix,
                        textClass: "text-(--tone-warn-fg)",
                        dotClass: "bg-(--tone-warn-fg)",
                      });
                    }
                    if (typeof severity.may_fix === "number" && severity.may_fix > 0) {
                      severityParts.push({
                        key: "may_fix",
                        title: t(locale, "pullRequests.severityMayFix"),
                        value: severity.may_fix,
                        textClass: "text-(--text-secondary)",
                        dotClass: "bg-(--chart-6-mark)",
                      });
                    }
                    if (typeof severity.nit === "number" && severity.nit > 0) {
                      severityParts.push({
                        key: "nit",
                        title: t(locale, "pullRequests.severityNit"),
                        value: severity.nit,
                        textClass: "text-(--text-muted)",
                        dotClass: "border border-(--text-muted)",
                      });
                    }
                  }
                  return (
                    <div
                      key={key}
                      id={`pr-queue-row-${encodeURIComponent(key)}`}
                      ref={(node) => {
                        if (node === null) rowElements.current.delete(key);
                        else rowElements.current.set(key, node);
                      }}
                      role="row"
                      data-row-key={key}
                      data-active={isActive ? "true" : "false"}
                      aria-selected={isActive}
                      data-overflow-probe
                      tabIndex={-1}
                      onClick={() => {
                        setActiveKey(key);
                        onOpen(row);
                      }}
                      className={cn(
                        "flex min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-(--border-subtle) px-2 py-2 transition-colors duration-(--duration-fast) ease-(--ease-in-out) hover:bg-(--surface-raised)",
                        isActive ? "bg-(--surface-raised)" : "",
                      )}
                    >
                      <div
                        data-slot="queue-zone-pr"
                        className="flex min-w-0 w-full items-start gap-2 xl:w-auto xl:flex-1"
                      >
                        <span
                          data-slot="queue-state-icon"
                          title={pill.label}
                          className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center text-(--text-muted)"
                        >
                          <StateIcon aria-hidden="true" className="size-3.5" />
                          <span className="sr-only">{pill.label}</span>
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div
                            data-slot="queue-line-1"
                            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
                          >
                            <span className="min-w-0 break-words font-mono text-xs text-(--text-muted) tabular-nums">
                              {`${row.owner}/${row.repo} #${row.number}`}
                            </span>
                            {isLive || isUnknown ? (
                              <span
                                data-slot="queue-inline-reviewing"
                                className="inline-flex min-w-0 max-w-full items-center gap-1.5"
                              >
                                {isLive ? (
                                  <span
                                    aria-hidden="true"
                                    className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--tone-accent-fg) motion-reduce:animate-none"
                                  />
                                ) : null}
                                <ReviewingBadge locale={locale} reviewing={row.reviewing} />
                              </span>
                            ) : null}
                          </div>
                          <div data-slot="queue-line-2" className="min-w-0 w-full">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpen(row);
                              }}
                              className="block w-full break-words text-left text-sm font-medium text-(--text-primary) hover:underline"
                            >
                              {row.title}
                            </button>
                          </div>
                        </div>
                      </div>
                      <div
                        data-slot="queue-zone-summary"
                        className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs"
                      >
                        {hasScore && scorePill !== null ? (
                          <span
                            data-slot="queue-score"
                            data-tone={scorePill.tone}
                            title={t(locale, "pullRequests.scoreLabel")}
                            className={scorePill.className}
                          >
                            {score}
                          </span>
                        ) : null}
                        {confidenceText !== null ? (
                          <span
                            data-slot="queue-confidence"
                            title={t(locale, "pullRequests.confidenceLabel")}
                            className="inline-flex max-w-full shrink-0 items-center rounded-md border border-(--border-subtle) bg-(--surface-recessed) px-1.5 py-0.5 font-mono text-xs text-(--text-muted) tabular-nums"
                          >
                            {confidenceText}
                          </span>
                        ) : null}
                        <span
                          data-slot="queue-verdict"
                          className={cn("text-xs font-medium", verdictClass(verdict))}
                        >
                          {verdictLabel(locale, verdict)}
                        </span>
                        {round !== null ? (
                          <span data-slot="queue-round" className="shrink-0 font-mono text-xs text-(--text-muted) tabular-nums">
                            {`R${round}`}
                          </span>
                        ) : null}
                        {row.failure_count > 0 ? (
                          <span
                            data-slot="queue-failures"
                            title={t(locale, "pullRequests.columnFailures")}
                            className="shrink-0 whitespace-nowrap font-mono text-xs font-medium text-(--tone-danger-fg)"
                          >
                            {t(locale, "pullRequests.failureCountBadge", { count: row.failure_count })}
                          </span>
                        ) : null}
                      </div>
                      <div data-slot="queue-zone-severity" className="flex min-w-0 shrink-0 items-center">
                        <span data-slot="queue-severity" className="flex items-center gap-2 font-mono text-xs whitespace-nowrap tabular-nums">
                          {severityParts.length > 0 ? (
                            severityParts.map((part) => (
                              <span
                                key={part.key}
                                data-severity={part.key}
                                title={part.title}
                                className={cn("inline-flex items-center gap-1", part.textClass)}
                              >
                                <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", part.dotClass)} />
                                {part.value}
                              </span>
                            ))
                          ) : (
                            <span aria-hidden="true" className="text-(--text-faint)">
                              —
                            </span>
                          )}
                        </span>
                      </div>
                      <span
                        data-slot="queue-zone-time"
                        title={row.last_seen_at}
                        className="ml-auto min-w-0 shrink-0 text-right font-mono text-xs whitespace-nowrap text-(--text-muted) tabular-nums xl:ml-0"
                      >
                        {formatRelativeTime(row.last_seen_at, locale)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
