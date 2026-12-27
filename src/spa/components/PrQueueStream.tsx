import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatusBadge,
  cn,
} from "@design-system";
import { EmptyState } from "./state/EmptyState";
import { formatRelativeTime } from "../relative-time";
import { ReviewingBadge } from "../pages/ReviewingBadge";
import { isShortcutSuppressed } from "../shortcuts";
import { verdictTone } from "../pages/pullRequestDetailModel";
import {
  INSIGHTS_REPO_ALL,
  insightsRepoFromSelect,
  insightsRepoOptions,
  insightsRepoSelectValue,
  pullRequestStatePill,
  type PullRequestRow,
} from "../pages/data";

export type PrQueueGroupId = "reviewing" | "attention" | "ready";
export type PrQueueStateFilter = "all" | PrQueueGroupId;

const GROUP_ORDER: readonly PrQueueGroupId[] = ["reviewing", "attention", "ready"];
const STATE_FILTERS: readonly PrQueueStateFilter[] = ["all", "reviewing", "attention", "ready"];

const FILTER_LABEL_KEY = {
  all: "pullRequests.filterStateAll",
  reviewing: "pullRequests.filterStateReviewing",
  attention: "pullRequests.filterStateAttention",
  ready: "pullRequests.filterStateReady",
} as const;

const GROUP_LABEL_KEY = {
  reviewing: "pullRequests.groupReviewing",
  attention: "pullRequests.groupNeedsAttention",
  ready: "pullRequests.groupReady",
} as const;

export function prQueueGroupOf(row: PullRequestRow): PrQueueGroupId {
  if (row.reviewing.state === "live") return "reviewing";
  const verdict = (row.latest_review?.verdict ?? "").toLowerCase();
  if (
    verdict.includes("blocked") ||
    verdict.includes("needs fixes") ||
    verdict.includes("needs-fixes") ||
    row.failure_count > 0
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

const QUEUE_COLUMN_WIDTH = {
  state: "xl:w-16",
  reviewing: "xl:w-40",
  round: "xl:w-12",
  severity: "xl:w-40",
  verdict: "xl:w-28",
  lastSeen: "xl:w-24",
  failures: "xl:w-12",
} as const;

const QUEUE_HEADER_COLUMNS = [
  { key: "state", labelKey: "pullRequests.columnState" },
  { key: "reviewing", labelKey: "pullRequests.columnReviewing" },
  { key: "round", labelKey: "pullRequests.columnRound" },
  { key: "severity", labelKey: "pullRequests.filterSeverity" },
  { key: "verdict", labelKey: "pullRequests.columnVerdict" },
  { key: "lastSeen", labelKey: "pullRequests.columnLastSeen" },
  { key: "failures", labelKey: "pullRequests.columnFailures" },
] as const;

function verdictClass(verdict: string): string {
  const tone = verdictTone(verdict);
  if (tone === "success") return "text-(--tone-success-fg)";
  if (tone === "danger") return "text-(--tone-danger-fg)";
  if (tone === "warn") return "text-(--tone-warn-fg)";
  return "text-(--text-secondary)";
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

  const counts: Record<PrQueueStateFilter, number> = {
    all: rows.length,
    reviewing: rows.filter((row) => prQueueGroupOf(row) === "reviewing").length,
    attention: rows.filter((row) => prQueueGroupOf(row) === "attention").length,
    ready: rows.filter((row) => prQueueGroupOf(row) === "ready").length,
  };
  const normalizedQuery = query.trim().toLowerCase();
  const visibleRows = rows.filter((row) => {
    if (stateFilter !== "all" && prQueueGroupOf(row) !== stateFilter) return false;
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

  const repoOptions = insightsRepoOptions(
    [...repos, ...rows.map((row) => `${row.owner}/${row.repo}`)],
    repoFilter,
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
                <span className="font-mono text-xs text-(--text-faint) tabular-nums">{counts[id]}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {suppressResults ? null : (
            <>
              <span className="hidden text-xs text-(--text-faint) xl:inline">
                {t(locale, "pullRequests.kbdHint")}
              </span>
              <Input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(locale, "pullRequests.searchPlaceholder")}
                aria-label={t(locale, "pullRequests.searchPlaceholder")}
                className="w-72 max-w-full"
              />
            </>
          )}
          <Select
            value={insightsRepoSelectValue(repoFilter)}
            onValueChange={(next) => onRepoFilterChange(insightsRepoFromSelect(next))}
          >
            <SelectTrigger
              className="min-w-48"
              size="sm"
              aria-label={t(locale, "pullRequests.filterRepo")}
            >
              <SelectValue placeholder={t(locale, "pullRequests.filterRepoAll")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={INSIGHTS_REPO_ALL}>
                {t(locale, "pullRequests.filterRepoAll")}
              </SelectItem>
              {repoOptions.map((repo) => (
                <SelectItem key={repo} value={repo}>
                  {repo}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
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

      {suppressResults ? null : (
        <>
      <div
        data-slot="queue-column-header"
        className="hidden min-w-0 items-center gap-3 px-2 text-xs whitespace-nowrap text-(--text-faint) xl:flex"
      >
        <span data-column="pr" className="min-w-0 flex-1 truncate">{t(locale, "pullRequests.columnPr")}</span>
        <div className="flex shrink-0 items-center gap-3">
          {QUEUE_HEADER_COLUMNS.map((col) => (
            <span
              key={col.key}
              data-column={col.key}
              title={t(locale, col.labelKey)}
              className={cn(
                "block shrink-0 truncate",
                QUEUE_COLUMN_WIDTH[col.key],
                col.key === "failures" ? "text-right" : "text-left",
              )}
            >
              {t(locale, col.labelKey)}
            </span>
          ))}
        </div>
      </div>

      {loading && rows.length === 0 ? (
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
              <div className="flex items-center gap-2 border-b border-(--border-subtle) px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-(--text-muted)">
                <span>{groupLabel}</span>
                <span className="font-mono font-normal tabular-nums text-(--text-faint)">
                  {group.rows.length}
                </span>
              </div>
              <div role="rowgroup" aria-label={groupLabel} className="flex min-w-0 flex-col">
                {group.rows.map((row) => {
                  const key = rowKey(row);
                  const isActive = key === effectiveActiveKey;
                  const isReviewing = row.reviewing.state === "live";
                  const pill = pullRequestStatePill(locale, row.state);
                  const verdict = row.latest_review?.verdict ?? "";
                  const round = row.latest_review?.round ?? null;
                  const severity = row.latest_review?.severity_counts ?? null;
                  const severityParts: Array<{ key: string; label: string; title: string; value: number }> = [];
                  if (severity !== null) {
                    if (typeof severity.must_fix === "number") {
                      severityParts.push({
                        key: "must_fix",
                        label: "must",
                        title: t(locale, "pullRequests.severityMustFix"),
                        value: severity.must_fix,
                      });
                    }
                    if (typeof severity.should_fix === "number") {
                      severityParts.push({
                        key: "should_fix",
                        label: "should",
                        title: t(locale, "pullRequests.severityShouldFix"),
                        value: severity.should_fix,
                      });
                    }
                    if (typeof severity.nit === "number") {
                      severityParts.push({
                        key: "nit",
                        label: "nit",
                        title: t(locale, "pullRequests.severityNit"),
                        value: severity.nit,
                      });
                    }
                  }
                  return (
                    <div
                      key={key}
                      id={`pr-queue-row-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`}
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
                        "flex min-w-0 cursor-pointer flex-col gap-y-1.5 border-b border-(--border-subtle) px-2 py-2 transition-colors duration-(--duration-fast) ease-(--ease-in-out) hover:bg-(--surface-raised) xl:flex-row xl:flex-nowrap xl:items-center xl:gap-3",
                        isActive ? "bg-(--surface-raised)" : "",
                      )}
                    >
                      <div
                        data-slot="queue-line-1"
                        data-column="pr"
                        className="flex min-w-0 flex-nowrap items-center gap-2 xl:flex-1"
                      >
                        <span
                          aria-hidden="true"
                          data-slot={isReviewing ? "queue-rail" : undefined}
                          className={cn(
                            "w-0.5 shrink-0 self-stretch rounded-full",
                            isReviewing
                              ? "animate-pulse bg-(--tone-accent-fg) motion-reduce:animate-none"
                              : "bg-transparent",
                          )}
                        />
                        <span
                          aria-hidden="true"
                          data-slot={isReviewing ? "queue-breathing-dot" : undefined}
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            isReviewing
                              ? "animate-pulse bg-(--tone-accent-fg) motion-reduce:animate-none"
                              : "bg-(--tone-neutral-solid)",
                          )}
                        />
                        <span className="shrink-0 font-mono text-xs whitespace-nowrap text-(--text-muted) tabular-nums">
                          {`${row.owner}/${row.repo}`}
                        </span>
                        <span className="shrink-0 font-mono text-xs whitespace-nowrap text-(--text-faint) tabular-nums">
                          {`#${row.number}`}
                        </span>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpen(row);
                          }}
                          className="min-w-0 flex-1 truncate text-left text-sm font-medium text-(--text-primary) hover:underline"
                        >
                          {row.title}
                        </button>
                      </div>
                      <div
                        data-slot="queue-line-2"
                        className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden text-xs xl:ml-auto xl:shrink-0 xl:gap-3 xl:overflow-visible"
                      >
                        <span data-column="state" className={cn("flex shrink-0 items-center whitespace-nowrap", QUEUE_COLUMN_WIDTH.state)}>
                          <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
                        </span>
                        {row.reviewing.state === "unknown" ? (
                          <span
                            data-slot="queue-reviewing-unknown"
                            title={t(locale, "pullRequests.reviewingUnknownHint")}
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded-(--radius-pill) border border-(--tone-neutral-border) font-mono text-xs leading-none text-(--tone-neutral-fg) xl:hidden"
                          >
                            <span aria-hidden="true">?</span>
                            <span className="sr-only">{t(locale, "pullRequests.reviewingUnknown")}</span>
                          </span>
                        ) : null}
                        <span data-column="reviewing" className={cn("hidden shrink-0 items-center overflow-hidden whitespace-nowrap xl:inline-flex", QUEUE_COLUMN_WIDTH.reviewing)}>
                          <ReviewingBadge locale={locale} reviewing={row.reviewing} />
                        </span>
                        <span data-column="round" className={cn("hidden shrink-0 font-mono text-xs whitespace-nowrap text-(--text-secondary) tabular-nums xl:block", QUEUE_COLUMN_WIDTH.round)}>
                          {round !== null ? (
                            <span data-slot="queue-round">{`R${round}`}</span>
                          ) : (
                            <span aria-hidden="true" className="text-(--text-faint)">
                              —
                            </span>
                          )}
                        </span>
                        <span data-column="severity" className={cn("flex shrink-0 items-center whitespace-nowrap", QUEUE_COLUMN_WIDTH.severity)}>
                          {severityParts.length > 0 ? (
                            <span
                              data-slot="queue-severity"
                              className="flex items-center gap-1.5 font-mono text-xs whitespace-nowrap tabular-nums xl:gap-2"
                            >
                              {severityParts.map((part) => (
                                <span
                                  key={part.key}
                                  title={part.title}
                                  className={cn(
                                    "whitespace-nowrap",
                                    part.key === "must_fix"
                                      ? "text-(--tone-danger-fg)"
                                      : part.key === "should_fix"
                                        ? "text-(--tone-warn-fg)"
                                        : "text-(--text-muted)",
                                  )}
                                >
                                  {`${part.label} ${part.value}`}
                                </span>
                              ))}
                            </span>
                          ) : (
                            <span aria-hidden="true" className="font-mono text-xs text-(--text-faint)">
                              —
                            </span>
                          )}
                        </span>
                        <span
                          data-slot="queue-verdict"
                          data-column="verdict"
                          className={cn(
                            "hidden shrink-0 truncate font-mono text-xs whitespace-nowrap xl:block",
                            QUEUE_COLUMN_WIDTH.verdict,
                            verdictClass(verdict),
                          )}
                        >
                          {verdict === "" ? (
                            <span aria-hidden="true" className="text-(--text-faint)">
                              —
                            </span>
                          ) : (
                            verdict
                          )}
                        </span>
                        <span
                          data-column="lastSeen"
                          className={cn("hidden shrink-0 font-mono text-xs whitespace-nowrap text-(--text-muted) tabular-nums xl:block", QUEUE_COLUMN_WIDTH.lastSeen)}
                          title={row.last_seen_at}
                        >
                          {formatRelativeTime(row.last_seen_at, locale)}
                        </span>
                        <span
                          data-slot="queue-failures"
                          data-column="failures"
                          title={t(locale, "pullRequests.columnFailures")}
                          className={cn(
                            "shrink-0 text-right font-mono text-xs whitespace-nowrap tabular-nums",
                            QUEUE_COLUMN_WIDTH.failures,
                            row.failure_count > 0 ? "text-(--tone-danger-fg)" : "text-(--text-muted)",
                          )}
                        >
                          {row.failure_count}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })
      )}
        </>
      )}
    </div>
  );
}
