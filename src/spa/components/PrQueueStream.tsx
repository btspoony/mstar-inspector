import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { t } from "../../i18n";
import type { DictionaryKey, Locale } from "../../i18n";
import { Button, Input, Skeleton, StatusBadge, cn } from "@design-system";
import { EmptyState } from "./state/EmptyState";
import { SearchableCombobox } from "./SearchableCombobox";
import { formatRelativeTime } from "../relative-time";
import { ReviewingBadge } from "../pages/ReviewingBadge";
import { isShortcutSuppressed } from "../shortcuts";
import { verdictTone, type ActivityTone } from "../pages/pullRequestDetailModel";
import { insightsRepoOptions, type PullRequestRow } from "../pages/data";
import { clearQueueView, patchQueueView, readQueueView } from "../pages/pr-queue-state";

export type PrQueueGroupId = "attention" | "reviewing" | "pending" | "ready" | "done";
export type PrQueueStateFilter = "all" | "active" | PrQueueGroupId;

const GROUP_ORDER: readonly PrQueueGroupId[] = ["attention", "reviewing", "pending", "ready", "done"];
const STATE_FILTERS: readonly PrQueueStateFilter[] = [
  "all",
  "active",
  "attention",
  "reviewing",
  "pending",
  "ready",
  "done",
];

const FILTER_LABEL_KEY = {
  all: "pullRequests.filterStateAll",
  active: "pullRequests.filterStateActive",
  attention: "pullRequests.filterStateAttention",
  reviewing: "pullRequests.filterStateReviewing",
  pending: "pullRequests.filterStatePending",
  ready: "pullRequests.filterStateReady",
  done: "pullRequests.filterStateDone",
} as const;

const GROUP_LABEL_KEY = {
  attention: "pullRequests.groupNeedsAttention",
  reviewing: "pullRequests.groupReviewing",
  pending: "pullRequests.groupPending",
  ready: "pullRequests.groupReady",
  done: "pullRequests.groupDone",
} as const;

const BG_PILL_BASE =
  "inline-flex items-center gap-1 rounded-(--radius-pill) border border-(--border-default) px-1.5 py-px text-xs font-medium whitespace-nowrap";
const NEUTRAL_BG_PILL = cn(BG_PILL_BASE, "bg-(--surface-inset) text-(--text-secondary)");

export function prQueueGroupOf(row: PullRequestRow): PrQueueGroupId {
  if (row.state !== "open") return "done";
  if (row.reviewing.state === "live") return "reviewing";
  const review = row.latest_review;
  const verdict = (review?.verdict ?? "").trim().toLowerCase();
  if (
    verdict.includes("blocked") ||
    verdict.includes("needs fixes") ||
    verdict.includes("needs-fixes") ||
    verdict.includes("request_changes") ||
    verdict.includes("fix prompt") ||
    verdict.includes("incomplete") ||
    row.failure_count > 0 ||
    row.reviewing.state === "unknown"
  ) {
    return "attention";
  }
  // P4 fail-closed: missing review or empty verdict is never "ready".
  if (review === null || verdict === "") return "pending";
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

function verdictToneClass(tone: ActivityTone): string {
  switch (tone) {
    case "success":
      return "text-(--tone-success-fg)";
    case "danger":
      return "text-(--tone-danger-fg)";
    case "warn":
      return "text-(--tone-warn-fg)";
    default:
      return "text-(--text-secondary)";
  }
}

function consequenceKey(verdict: string): DictionaryKey {
  switch (verdict.trim().toLowerCase()) {
    case "blocked":
      return "pullRequests.consequenceBlocked";
    case "incomplete":
      return "pullRequests.consequenceIncomplete";
    case "needs fixes":
    case "needs-fixes":
    case "request_changes":
    case "fix prompt":
      return "pullRequests.consequenceNeedsFixes";
    case "ship it":
    case "approve":
    case "pass":
      return "pullRequests.consequencePassed";
    default:
      return "pullRequests.consequencePending";
  }
}

function verdictLabel(locale: Locale, verdict: string): string {
  switch (verdict.trim().toLowerCase()) {
    case "ship it":
      return t(locale, "pullRequests.verdictPassed");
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
        "inline-flex h-6 min-w-9 shrink-0 items-center justify-center rounded-md border border-(--tone-success-border) bg-(--tone-success-bg) px-1.5 font-mono text-xs font-bold text-(--tone-success-fg) tabular-nums",
    };
  }
  if (score >= 60) {
    return {
      tone: "warn",
      className:
        "inline-flex h-6 min-w-9 shrink-0 items-center justify-center rounded-md border border-(--tone-warn-border) bg-(--tone-warn-bg) px-1.5 font-mono text-xs font-bold text-(--tone-warn-fg) tabular-nums",
    };
  }
  return {
    tone: "danger",
    className:
      "inline-flex h-6 min-w-9 shrink-0 items-center justify-center rounded-md border border-(--tone-danger-border) bg-(--tone-danger-bg) px-1.5 font-mono text-xs font-bold text-(--tone-danger-fg) tabular-nums",
  };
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
  hideRepoFilter = false,
  persistKey,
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
  hideRepoFilter?: boolean;
  persistKey?: string;
}) {
  const [stateFilter, setStateFilterState] = useState<PrQueueStateFilter>(() => {
    if (persistKey === undefined) return "all";
    const saved = readQueueView(persistKey).stateFilter;
    return saved !== undefined && STATE_FILTERS.includes(saved) ? saved : "all";
  });
  const [query, setQueryState] = useState<string>(() =>
    persistKey === undefined ? "" : (readQueueView(persistKey).query ?? ""),
  );
  const [activeKey, setActiveKeyState] = useState<string | null>(() =>
    persistKey === undefined ? null : (readQueueView(persistKey).activeKey ?? null),
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRestored = useRef(false);
  const previousPersistKey = useRef(persistKey);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const searchInputRef = useRef<HTMLInputElement>(null);

  const setStateFilter = (next: PrQueueStateFilter): void => {
    setStateFilterState(next);
    if (persistKey !== undefined) patchQueueView(persistKey, { stateFilter: next });
  };
  const setQuery = (next: string): void => {
    setQueryState(next);
    if (persistKey !== undefined) patchQueueView(persistKey, { query: next });
  };
  const setActiveKey = (next: string | null): void => {
    setActiveKeyState(next);
    if (persistKey !== undefined) patchQueueView(persistKey, { activeKey: next });
  };

  useEffect(() => {
    if (previousPersistKey.current === persistKey) return;
    previousPersistKey.current = persistKey;
    clearQueueView();
    setStateFilterState("all");
    setQueryState("");
    setActiveKeyState(null);
  }, [persistKey]);

  useEffect(() => {
    if (persistKey === undefined || scrollRestored.current || rows.length === 0) return;
    scrollRestored.current = true;
    const saved = readQueueView(persistKey).scrollTop;
    if (typeof saved !== "number" || !Number.isFinite(saved) || saved <= 0) return;
    patchQueueView(persistKey, { scrollTop: null });
    const scroller = rootRef.current?.closest<HTMLElement>(".overflow-y-auto") ?? null;
    if (scroller !== null) scroller.scrollTop = saved;
    window.scrollTo(0, saved);
  }, [persistKey, rows.length]);

  const groupCounts: Record<PrQueueGroupId, number> = { attention: 0, reviewing: 0, pending: 0, ready: 0, done: 0 };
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
  // Highlight the active row only while it is still visible: keyboard navigation
  // and row clicks set activeKey, and filtering can drop it.
  // See docs/specs/feature/dashboard-spa-root.md.
  const effectiveActiveKey = activeIndex >= 0 ? activeKey : null;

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
        const targetKey = focusedRowKey ?? effectiveActiveKey;
        if (targetKey === null) return;
        const target = flatRows.find((row) => rowKey(row) === targetKey);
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
    <div ref={rootRef} data-slot="pr-queue-stream" data-overflow-probe className="flex min-w-0 flex-col gap-4 mobile:gap-0">
      <div data-overflow-probe className="flex flex-wrap items-center justify-between gap-2.5 mobile:gap-0">
        {suppressResults ? null : (
          <div
            role="group"
            aria-label={t(locale, "pullRequests.columnState")}
            className="flex flex-wrap items-center gap-1 mobile:w-full mobile:flex-nowrap mobile:overflow-x-auto"
          >
            {STATE_FILTERS.map((id) => (
              <button
                key={id}
                type="button"
                data-filter={id}
                aria-pressed={stateFilter === id}
                onClick={() => setStateFilter(id)}
                className={cn(
                  "orbit-tab inline-flex h-10 shrink-0 items-center gap-1.5 px-2 py-1 text-xs whitespace-nowrap transition-colors duration-(--duration-fast) ease-(--ease-in-out) mobile:min-h-11",
                  stateFilter === id
                    ? "font-medium text-(--text-primary)"
                    : "text-(--text-muted) hover:text-(--text-primary)",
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
        <div className="flex w-full flex-wrap items-center gap-2 mobile:flex-nowrap md:w-auto">
          {suppressResults ? null : (
            <>
              <span className="hidden text-xs text-(--text-faint) 2xl:inline">
                {t(locale, "pullRequests.kbdHint")}
              </span>
              <div className="orbit-field relative min-w-0 flex-1 rounded-full md:flex-none">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-(--text-faint)"
                />
                <Input
                  ref={searchInputRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t(locale, "pullRequests.searchPlaceholder")}
                  aria-label={t(locale, "pullRequests.searchPlaceholder")}
                  className="w-full max-w-full rounded-full border-0 bg-(--surface-recessed) pl-8 text-xs md:w-48 md:text-xs"
                />
              </div>
            </>
          )}
          {hideRepoFilter ? null : (
            <SearchableCombobox
              locale={locale}
              options={repoOptions}
              value={repoFilter}
              onChange={onRepoFilterChange}
              allLabel={t(locale, "pullRequests.filterRepoAll")}
              ariaLabel={t(locale, "pullRequests.filterRepo")}
              placeholder={t(locale, "pullRequests.filterRepoAll")}
              className="orbit-picker w-40 min-w-0 shrink-0 rounded-full [&>[data-slot=searchable-combobox-trigger]]:rounded-full mobile:w-44 md:w-52"
            />
          )}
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
              <Skeleton key={index} className="h-14 w-full rounded-(--radius-control)" />
            ))}
          </div>
        </div>
      ) : groups.length === 0 ? (
        rows.length === 0 && repoFilter === "" && normalizedQuery === "" && stateFilter === "all" ? (
          <EmptyState title={t(locale, "pullRequests.emptyTitle")} />
        ) : (
          <div className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) p-8 text-center text-sm text-(--text-muted)">
            {t(locale, "pullRequests.noMatchTitle")}
          </div>
        )
      ) : (
        groups.map((group) => {
          const groupLabel = t(locale, GROUP_LABEL_KEY[group.id]);
          return (
            <section
              key={group.id}
              data-group={group.id}
              aria-label={groupLabel}
              className="flex min-w-0 flex-col gap-2 mobile:gap-0"
            >
              <div className="flex items-center gap-2 px-0.5 text-xs font-semibold tracking-wide text-(--text-muted) uppercase mobile:py-0 mobile:text-(length:--typo-micro-11-size) mobile:leading-none">
                {group.id === "reviewing" ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--tone-warn-fg) motion-reduce:animate-none"
                  />
                ) : null}
                <span>{groupLabel}</span>
                <span className="font-mono font-normal normal-case tabular-nums text-(--text-faint)">
                  {group.rows.length}
                </span>
              </div>
              <div
                role="grid"
                aria-label={groupLabel}
                className="flex min-w-0 flex-col overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) mobile:border-t-0"
              >
                <div
                  data-slot="queue-column-header"
                  role="row"
                  className="grid min-w-0 grid-cols-[minmax(0,1.38fr)_minmax(210px,1fr)_52px_48px_72px] items-center gap-x-4 border-b border-(--border-subtle) bg-(--surface-raised) px-3.5 py-2 text-xs font-medium whitespace-nowrap text-(--text-muted) mobile:hidden"
                >
                  <span role="columnheader">{t(locale, "pullRequests.columnPr")}</span>
                  <span role="columnheader">{t(locale, "pullRequests.columnVerdict")}</span>
                  <span role="columnheader" className="text-right">
                    {t(locale, "pullRequests.columnRound")}
                  </span>
                  <span role="columnheader" className="text-right">
                    {t(locale, "pullRequests.columnScore")}
                  </span>
                  <span role="columnheader" className="text-right">
                    {t(locale, "pullRequests.columnUpdated")}
                  </span>
                </div>
                <div role="rowgroup" aria-label={groupLabel} className="flex min-w-0 flex-col">
                  {group.rows.map((row) => {
                    const key = rowKey(row);
                    const isActive = key === effectiveActiveKey;
                    const isLive = row.state === "open" && row.reviewing.state === "live";
                    const isUnknown = row.reviewing.state === "unknown";
                    const verdict = row.latest_review?.verdict ?? "";
                    const tone = verdictTone(verdict);
                    const round = row.latest_review?.round ?? null;
                    const score = row.latest_review?.score;
                    const hasScore = typeof score === "number" && Number.isFinite(score);
                    const scorePill = hasScore ? scorePillTone(score) : null;
                    const severity = row.latest_review?.severity_counts ?? null;
                    const severityParts: Array<{
                      key: string;
                      title: string;
                      value: number;
                      dotClass: string;
                    }> = [];
                    if (severity !== null) {
                      if (typeof severity.must_fix === "number" && severity.must_fix > 0) {
                        severityParts.push({
                          key: "must_fix",
                          title: t(locale, "pullRequests.severityMustFix"),
                          value: severity.must_fix,
                          dotClass: "bg-(--chart-4)",
                        });
                      }
                      if (typeof severity.should_fix === "number" && severity.should_fix > 0) {
                        severityParts.push({
                          key: "should_fix",
                          title: t(locale, "pullRequests.severityShouldFix"),
                          value: severity.should_fix,
                          dotClass: "bg-(--chart-3)",
                        });
                      }
                      if (typeof severity.may_fix === "number" && severity.may_fix > 0) {
                        severityParts.push({
                          key: "may_fix",
                          title: t(locale, "pullRequests.severityMayFix"),
                          value: severity.may_fix,
                          dotClass: "bg-(--chart-6)",
                        });
                      }
                      if (typeof severity.nit === "number" && severity.nit > 0) {
                        severityParts.push({
                          key: "nit",
                          title: t(locale, "pullRequests.severityNit"),
                          value: severity.nit,
                          dotClass: "bg-(--chart-5)",
                        });
                      }
                    }
                    const author =
                      typeof row.author_login === "string" && row.author_login.trim() !== ""
                        ? row.author_login.trim()
                        : null;
                    const metaSeparator = (
                      <span aria-hidden="true" className="text-(--text-faint)">
                        ·
                      </span>
                    );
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
                          "grid min-w-0 cursor-pointer grid-cols-[minmax(0,1.38fr)_minmax(210px,1fr)_52px_48px_72px] items-center gap-x-4 gap-y-2 border-b border-(--border-subtle) px-3.5 py-2.5 transition-colors duration-(--duration-fast) ease-(--ease-in-out) last:border-b-0 hover:bg-(--surface-raised) mobile:min-h-11 mobile:grid-cols-[minmax(0,1fr)_auto] mobile:items-start mobile:gap-x-2 mobile:gap-y-1",
                          // orbit-row's ::before hairline would override the ticket-notch top cut.
                          // The transparent 1px border keeps the active row height equal to orbit-row's.
                          isActive ? "orbit-ticket-notch border border-transparent bg-(--surface-raised)" : "orbit-row",
                        )}
                      >
                        <div
                          role="gridcell"
                          data-slot="queue-zone-pr"
                          className="flex min-w-0 flex-col mobile:col-start-1 mobile:row-start-1"
                        >
                          <div
                            data-slot="queue-line-1"
                            className="flex min-w-0 flex-wrap items-center gap-1.5"
                          >
                            <span
                              className={cn(
                                "shrink-0 font-mono text-xs tabular-nums",
                                isActive ? "text-(--brand-mark-gold) font-semibold" : "text-(--text-faint)",
                              )}
                            >
                              {`#${row.number}`}
                            </span>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpen(row);
                              }}
                              className="min-w-0 break-words text-left text-sm font-medium text-(--text-primary) hover:underline mobile:line-clamp-2"
                            >
                              {row.title}
                            </button>
                            {isLive ? (
                              <span
                                data-slot="queue-reverify"
                                className={cn(BG_PILL_BASE, "border-(--tone-warn-border) bg-(--tone-warn-bg) text-(--tone-warn-fg)")}
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--tone-warn-fg) motion-reduce:animate-none"
                                />
                                {t(locale, "pullRequests.reverifyBadge")}
                              </span>
                            ) : null}
                            {row.state === "merged" ? (
                              <span
                                data-slot="queue-merged"
                                className={cn(BG_PILL_BASE, "border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--tone-accent-fg)")}
                              >
                                {t(locale, "pullRequests.mergedBadge")}
                              </span>
                            ) : null}
                            {row.state === "closed" ? (
                              <span
                                data-slot="queue-closed"
                                className={NEUTRAL_BG_PILL}
                              >
                                {t(locale, "pullRequests.state.closed")}
                              </span>
                            ) : null}
                            {isUnknown ? (
                              <span data-slot="queue-inline-reviewing" className="inline-flex min-w-0 max-w-full items-center">
                                <ReviewingBadge locale={locale} reviewing={row.reviewing} />
                              </span>
                            ) : null}
                          </div>
                          <div
                            data-slot="queue-line-2"
                            className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-(--text-muted)"
                          >
                            <span className="min-w-0 break-words">{`${row.owner}/${row.repo}`}</span>
                            {row.head_sha !== "" ? (
                              <>
                                {metaSeparator}
                                <span className="font-mono tabular-nums">{row.head_sha.slice(0, 7)}</span>
                              </>
                            ) : null}
                            {author !== null ? (
                              <>
                                {metaSeparator}
                                <span className="break-all">{`@${author}`}</span>
                              </>
                            ) : null}
                          </div>
                        </div>
                        <div
                          role="gridcell"
                          data-slot="queue-zone-summary"
                          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs mobile:col-span-2 mobile:row-start-2"
                        >
                          <span
                            data-slot="queue-verdict"
                            data-tone={tone}
                            className={cn("inline-flex min-w-0 items-center", verdictToneClass(tone))}
                          >
                            <StatusBadge tone={tone}>{verdictLabel(locale, verdict)}</StatusBadge>
                          </span>
                          {row.failure_count > 0 ? (
                            <span
                              data-slot="queue-failures"
                              title={t(locale, "pullRequests.columnFailures")}
                              className={cn(BG_PILL_BASE, "border-(--tone-danger-border) bg-(--tone-danger-bg) font-mono tabular-nums text-(--tone-danger-fg)")}
                            >
                              {t(locale, "pullRequests.failureCountBadge", { count: row.failure_count })}
                            </span>
                          ) : null}
                          <span data-slot="queue-zone-severity" className="flex min-w-0 items-center">
                            {severityParts.length > 0 ? (
                              <span
                                data-slot="queue-severity"
                                className="flex items-center gap-2 font-mono text-xs whitespace-nowrap tabular-nums text-(--text-secondary)"
                              >
                                {severityParts.map((part) => (
                                  <span
                                    key={part.key}
                                    data-severity={part.key}
                                    title={part.title}
                                    className="inline-flex items-center gap-1"
                                  >
                                    <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", part.dotClass)} />
                                    {part.value}
                                  </span>
                                ))}
                              </span>
                            ) : null}
                          </span>
                          <span
                            data-slot="queue-signal"
                            className="line-clamp-1 w-full min-w-0 text-(--text-secondary) mobile:line-clamp-none mobile:w-auto"
                          >
                            {t(locale, consequenceKey(verdict))}
                          </span>
                        </div>
                        <div
                          role="gridcell"
                          data-slot="queue-zone-round"
                          className="flex min-w-0 items-center justify-end mobile:col-start-1 mobile:row-start-3 mobile:justify-start"
                        >
                          {round !== null ? (
                            <span data-slot="queue-round" className={`${NEUTRAL_BG_PILL} font-mono tabular-nums`}>
                              {`R${round}`}
                            </span>
                          ) : null}
                        </div>
                        <div
                          role="gridcell"
                          data-slot="queue-zone-score"
                          className="flex min-w-0 items-center justify-end mobile:col-start-2 mobile:row-start-3 mobile:justify-self-end"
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
                        </div>
                        <div
                          role="gridcell"
                          data-slot="queue-zone-time"
                          title={row.last_seen_at}
                          className="flex min-w-0 items-center justify-end text-xs whitespace-nowrap tabular-nums text-(--text-faint) mobile:col-start-2 mobile:row-start-1 mobile:justify-self-end"
                        >
                          {formatRelativeTime(row.last_seen_at, locale)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
