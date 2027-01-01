import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import { Button, Input, Skeleton, cn } from "@design-system";
import { EmptyState } from "./state/EmptyState";
import { SearchableCombobox } from "./SearchableCombobox";
import { formatRelativeTime } from "../relative-time";
import { ReviewingBadge } from "../pages/ReviewingBadge";
import { isShortcutSuppressed } from "../shortcuts";
import { verdictTone } from "../pages/pullRequestDetailModel";
import { insightsRepoOptions, type PullRequestRow } from "../pages/data";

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

const BG_PILL_BASE =
  "inline-flex items-center gap-1 rounded-(--radius-pill) border border-(--border-default) px-1.5 py-px text-xs font-medium whitespace-nowrap";
const NEUTRAL_BG_PILL = cn(BG_PILL_BASE, "bg-(--surface-inset) text-(--text-secondary)");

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

function verdictBadgeClass(verdict: string): string {
  const tone = verdictTone(verdict);
  if (tone === "success") {
    return cn(BG_PILL_BASE, "border-(--tone-success-border) bg-(--tone-success-bg) text-(--tone-success-fg)");
  }
  if (tone === "danger") {
    return cn(BG_PILL_BASE, "border-(--tone-danger-border) bg-(--tone-danger-bg) text-(--tone-danger-fg)");
  }
  if (tone === "warn") {
    return cn(BG_PILL_BASE, "border-(--tone-warn-border) bg-(--tone-warn-bg) text-(--tone-warn-fg)");
  }
  return NEUTRAL_BG_PILL;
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
    <div data-slot="pr-queue-stream" data-overflow-probe className="flex min-w-0 flex-col gap-4">
      <div data-overflow-probe className="flex flex-wrap items-center justify-between gap-2.5">
        {suppressResults ? null : (
          <div
            role="group"
            aria-label={t(locale, "pullRequests.columnState")}
            className="flex flex-wrap items-center gap-1"
          >
            {STATE_FILTERS.map((id) => (
              <button
                key={id}
                type="button"
                data-filter={id}
                aria-pressed={stateFilter === id}
                onClick={() => setStateFilter(id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border border-(--border-subtle) px-2 py-1 text-xs whitespace-nowrap transition-colors duration-(--duration-fast) ease-(--ease-in-out)",
                  stateFilter === id
                    ? "border-(--border-strong) bg-(--surface-raised) font-medium text-(--text-primary)"
                    : "text-(--text-muted) hover:border-(--border-default) hover:text-(--text-primary)",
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
              <div className="relative">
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
                  className="w-48 max-w-full bg-(--surface-recessed) pl-8 text-xs md:text-xs"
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
              className="w-52 max-w-full"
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
              className="flex min-w-0 flex-col gap-2"
            >
              <div className="flex items-center gap-2 px-0.5 text-xs font-semibold tracking-wide text-(--text-muted) uppercase">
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
                role="table"
                aria-label={groupLabel}
                className="flex min-w-0 flex-col overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card)"
              >
                <div role="rowgroup" aria-label={groupLabel} className="flex min-w-0 flex-col">
                  {group.rows.map((row) => {
                    const key = rowKey(row);
                    const isActive = key === effectiveActiveKey;
                    const isLive = row.state === "open" && row.reviewing.state === "live";
                    const isUnknown = row.reviewing.state === "unknown";
                    const verdict = row.latest_review?.verdict ?? "";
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
                          "flex min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--border-subtle) px-3.5 py-2.5 transition-colors duration-(--duration-fast) ease-(--ease-in-out) last:border-b-0 hover:bg-(--surface-raised)",
                          isActive ? "bg-(--surface-raised)" : "",
                        )}
                      >
                        <div data-slot="queue-zone-pr" className="flex min-w-0 flex-1 flex-col">
                          <div
                            data-slot="queue-line-1"
                            className="flex min-w-0 flex-wrap items-center gap-1.5"
                          >
                            <span className="shrink-0 font-mono text-xs text-(--text-faint) tabular-nums">
                              {`#${row.number}`}
                            </span>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpen(row);
                              }}
                              className="min-w-0 break-words text-left text-sm font-medium text-(--text-primary) hover:underline"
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
                            {metaSeparator}
                            <span
                              data-slot="queue-zone-time"
                              title={row.last_seen_at}
                              className="min-w-0 tabular-nums"
                            >
                              {formatRelativeTime(row.last_seen_at, locale)}
                            </span>
                          </div>
                        </div>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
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
                            <span
                              data-slot="queue-verdict"
                              className={verdictBadgeClass(verdict)}
                            >
                              {verdictLabel(locale, verdict)}
                            </span>
                            {round !== null ? (
                              <span data-slot="queue-round" className={`${NEUTRAL_BG_PILL} font-mono tabular-nums`}>
                                {`R${round}`}
                              </span>
                            ) : null}
                            {row.failure_count > 0 ? (
                              <span
                                data-slot="queue-failures"
                                title={t(locale, "pullRequests.columnFailures")}
                                className={cn(BG_PILL_BASE, "border-(--tone-danger-border) bg-(--tone-danger-bg) font-mono tabular-nums text-(--tone-danger-fg)")}
                              >
                                {t(locale, "pullRequests.failureCountBadge", { count: row.failure_count })}
                              </span>
                            ) : null}
                          </div>
                          <div data-slot="queue-zone-severity" className="flex min-w-0 items-center">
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
                          </div>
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
