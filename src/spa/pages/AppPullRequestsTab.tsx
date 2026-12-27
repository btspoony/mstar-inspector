import { useEffect, useRef, useState } from "react";
import { LockKeyhole, RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatusBadge,
  cn,
} from "@design-system";
import { ApiError } from "../api";
import { cachedApiJson, normalizeCacheKey } from "../query-cache";
import type { SpaBoot } from "../boot";
import { formatRelativeTime } from "../relative-time";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { PageNotice } from "./PageNotice";
import { PullRequestDetail } from "./PullRequestDetail";
import { ReviewingBadge } from "./ReviewingBadge";
import { verdictTone } from "./pullRequestDetailModel";
import {
  INSIGHTS_REPO_ALL,
  insightsRepoFromSelect,
  insightsRepoOptions,
  insightsRepoSelectValue,
  parsePullRequestList,
  pullRequestRefOf,
  pullRequestStatePill,
  readScopeKey,
  scopedPullRequestsUrl,
  type AppDetailSearch,
  type PullRequestRow,
  type ReadScope,
} from "./data";
/**
 * One list read, stamped with the SCOPE it answers for. The tab instance
 * survives a scope switch (the repository page re-renders it under the same
 * route family), so an unstamped read would paint the previous scope's rows or
 * error under the new one until the new read landed.
 */
export type ListRead = {
  scope: string;
  /** Normalized request URL: a filter change is a different read, not a refresh. */
  url: string;
  rows: PullRequestRow[] | null;
  repos: string[] | null;
  kind: "loading" | "ok" | "error" | "forbidden";
};
/**
 * The read for the ACTIVE scope — the loading face when the stamp names
 * another one. Deriving at render (not resetting in an effect) is what removes
 * the stale frame: an effect runs after paint, so the previous scope's rows
 * would still be the frame the operator saw.
 */
export function currentListRead(read: ListRead, scope: string, url: string): ListRead {
  if (read.scope !== scope) return { scope, url, rows: null, repos: null, kind: "loading" };
  if (read.url === url) return read;
  // Same scope: the rows belong to the request that produced them, but the
  // repository list is the scope's toolbar data and survives a URL change (the
  // effect's `carry` states the same rule for the stored read).
  return { scope, url, rows: null, repos: read.repos, kind: "loading" };
}
/**
 * The Pull requests tab of a repository detail page — the ledger of every PR
 * the SCOPE received (one target, or the whole workspace). Two faces in one
 * tab: the list (`pr` empty)
 * and the in-place detail (a valid `pr` search param). The detail address
 * rides the URL as `pr=owner/repo/number` through the SAME shell-owned
 * search state as the insights filters (the shell's replaceState commit plus
 * its one popstate re-sync), so a deep link, a reload and
 * history back/forward all restore the open PR; the browser Back button
 * stays page-level exactly like every other in-page state in this SPA. A
 * nested path route was rejected: `matchSpaRoute` is shared with the
 * Worker's HTML dispatcher, so a new path family would couple this track
 * to the backend's route gate.
 *
 * Data plane: `GET …/api/targets/:targetId/pull-requests` (one repository) or
 * `GET …/api/pull-requests` (the workspace), and the same family's
 * `…/pull-requests/:owner/:repo/:number` for the detail — the row's owner/repo,
 * never the number alone; one App can see the same number on several repos.
 * The tab owns the list read and the list face;
 * the detail face and its read live in `PullRequestDetail.tsx`. No h1: the
 * tab rides the shell's identity header. Members may open the bare detail
 * route (Pull requests is the default tab) but the list APIs are
 * manager-only, so a 403 renders a permission state linking to the readable
 * Review configuration tab instead of a retryable error.
 */
export function AppPullRequestsTab({
  locale,
  scope,
  search,
  onSearch,
  deploymentMode,
  planId,
  canManage,
  onOpenTopUp,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  search: AppDetailSearch;
  onSearch: (next: AppDetailSearch) => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage?: boolean;
  onOpenTopUp?: (options?: { returnPath?: string }) => void;
}) {
  const scopeKey = readScopeKey(scope);
  const initialUrl = scopedPullRequestsUrl(apiBase(), scope);
  const initialKey = normalizeCacheKey(initialUrl);
  const [read, setRead] = useState<ListRead>(() => {
    const snapshot = parsePullRequestList(cachedApiJson<unknown>(initialUrl).snapshot);
    return snapshot === null
      ? { scope: scopeKey, url: initialKey, rows: null, repos: null, kind: "loading" }
      : { scope: scopeKey, url: initialKey, rows: snapshot.rows, repos: snapshot.repos, kind: "ok" };
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const forceNextRead = useRef(false);
  const latestRead = useRef(read);
  latestRead.current = read;
  const [repoFilter, setRepoFilter] = useState<{ scope: string; value: string }>({
    scope: scopeKey,
    value: "",
  });
  const repoFilterValue = repoFilter.scope === scopeKey ? repoFilter.value : "";
  const requestUrl = scopedPullRequestsUrl(
    apiBase(),
    scope,
    repoFilterValue === "" ? undefined : repoFilterValue,
  );
  const requestKey = normalizeCacheKey(requestUrl);
  const current = currentListRead(read, scopeKey, requestKey);
  const repoOptions = insightsRepoOptions(current.repos ?? [], repoFilterValue);
  const ref = search.pr === "" ? null : pullRequestRefOf(search.pr);
  const detailOpen = ref !== null;
  useEffect(() => {
    if (detailOpen) return;
    let cancelled = false;
    const url = requestUrl;
    const force = forceNextRead.current;
    forceNextRead.current = false;
    const readUrl = normalizeCacheKey(url);
    const carry = (previous: ListRead): Pick<ListRead, "rows" | "repos"> => ({
      // Rows belong to the request that produced them; the repo filter list is
      // the scope's toolbar data and may survive a failed filter read.
      rows: previous.scope === scopeKey && previous.url === readUrl ? previous.rows : null,
      repos: previous.scope === scopeKey ? previous.repos : null,
    });
    const cached = cachedApiJson<unknown>(url, { force });
    const snapshot = cached.snapshot === null ? null : parsePullRequestList(cached.snapshot);
    const prior = currentListRead(latestRead.current, scopeKey, readUrl);
    const warm =
      snapshot ??
      (prior.kind === "ok" && prior.rows !== null
        ? { rows: prior.rows, repos: prior.repos }
        : null);
    setRefreshing(force);
    if (!force) {
      // An explicit refresh keeps the mounted list; only its controls go busy.
      setNotice(null);
      if (snapshot !== null) {
        setRead({ scope: scopeKey, url: readUrl, rows: snapshot.rows, repos: snapshot.repos, kind: "ok" });
      } else {
        setRead((previous) => ({ scope: scopeKey, url: readUrl, ...carry(previous), kind: "loading" }));
      }
    }
    cached.promise
      .then((raw) => {
        if (cancelled) return;
        setRefreshing(false);
        const parsed = parsePullRequestList(raw);
        if (!parsed) {
          if (warm !== null) {
            setRead({ scope: scopeKey, url: readUrl, rows: warm.rows, repos: warm.repos, kind: "ok" });
            setNotice(t(locale, "common.loadFailed"));
          } else {
            setRead((previous) => ({ scope: scopeKey, url: readUrl, ...carry(previous), kind: "error" }));
          }
          return;
        }
        setRead({ scope: scopeKey, url: readUrl, rows: parsed.rows, repos: parsed.repos, kind: "ok" });
        setNotice(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRefreshing(false);
        if (error instanceof ApiError && error.status === 403) {
          // Retrying an always-denied list cannot succeed, and a warm snapshot
          // from an earlier manager session must not paint over the refusal.
          setRead({ scope: scopeKey, url: readUrl, rows: null, repos: null, kind: "forbidden" });
          return;
        }
        if (warm !== null) {
          setRead({ scope: scopeKey, url: readUrl, rows: warm.rows, repos: warm.repos, kind: "ok" });
          setNotice(t(locale, "common.loadFailed"));
        } else {
          setRead((previous) => ({ scope: scopeKey, url: readUrl, ...carry(previous), kind: "error" }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, detailOpen, reloadNonce, repoFilterValue, locale, requestUrl]);
  function openPr(row: PullRequestRow): void {
    onSearch({ ...search, pr: `${row.owner}/${row.repo}/${row.number}` });
  }
  function closePr(): void {
    onSearch({ ...search, pr: "" });
  }
  if (ref !== null) {
    return (
      <PullRequestDetail
        key={`${scopeKey}\u0000${search.pr}`}
        locale={locale}
        scope={scope}
        prKey={search.pr}
        prRef={ref}
        onBack={closePr}
        deploymentMode={deploymentMode}
        planId={planId}
        canManage={canManage}
        onOpenTopUp={onOpenTopUp}
      />
    );
  }
  if (current.kind === "forbidden") {
    const reviewConfigHref = `${apiBase()}/repos/${scope.kind === "target" ? encodeURIComponent(scope.targetId) : "all"}?tab=settings`;
    return (
      <EmptyState
        icon={<LockKeyhole aria-hidden="true" />}
        title={t(locale, "pullRequests.forbiddenTitle")}
        description={t(locale, "pullRequests.forbiddenDescription")}
        action={
          <Button asChild variant="outline" size="sm">
            <a href={reviewConfigHref} onClick={(event) => spaClick(reviewConfigHref, event)}>
              {t(locale, "pullRequests.openReviewConfig")}
            </a>
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-4" aria-busy={current.kind === "loading" || refreshing}>
      {notice === null ? null : <PageNotice kind="error" message={notice} />}
      {current.kind === "loading" && current.rows === null ? (
        <div data-slot="pr-list-skeleton" role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t(locale, "common.loading")}</span>
          <div aria-hidden="true" className="flex flex-col gap-2">
            {Array.from({ length: 4 }, (_, row) => (
              <Skeleton key={row} className="h-10 w-full rounded-md" />
            ))}
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <Select
          value={insightsRepoSelectValue(repoFilterValue)}
          onValueChange={(next) => setRepoFilter({ scope: scopeKey, value: insightsRepoFromSelect(next) })}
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
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t(locale, "pullRequests.refreshAria")}
          disabled={current.kind === "loading" || refreshing}
          onClick={() => {
            forceNextRead.current = true;
            setReloadNonce((nonce) => nonce + 1);
          }}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
      </div>
      {current.kind === "error" ? (
        <ErrorState
          locale={locale}
          onRetry={() => {
            forceNextRead.current = true;
            setReloadNonce((nonce) => nonce + 1);
          }}
        />
      ) : current.rows !== null ? (
        <PullRequestsListView locale={locale} rows={current.rows} onOpen={openPr} />
      ) : null}
    </div>
  );
}
/**
 * The list face — pure `t()` + data rendering, no window/router access, so
 * tests can static-render it. The table is the shared `DataTable`; a row
 * click opens the detail (the PR cell keeps a real button so keyboard
 * users reach the same destination).
 */
export function PullRequestsListView({
  locale,
  rows,
  onOpen,
}: {
  locale: SpaBoot["locale"];
  rows: readonly PullRequestRow[];
  onOpen: (row: PullRequestRow) => void;
}) {
  const columns: DataTableColumn<PullRequestRow>[] = [
    {
      header: t(locale, "pullRequests.columnPr"),
      cell: (row) => (
        <div className="flex max-w-40 sm:max-w-64 items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-(--text-faint) tabular-nums">#{row.number}</span>
          <button
            type="button"
            className="min-w-0 truncate text-left text-sm font-medium text-(--text-primary) hover:underline"
            onClick={(event) => {
              event.stopPropagation();
              onOpen(row);
            }}
          >
            {row.title}
          </button>
        </div>
      ),
      meta: (row) => <span className="font-mono">{row.owner}/{row.repo}</span>,
    },
    {
      header: t(locale, "pullRequests.columnState"),
      className: "hidden sm:table-cell",
      cell: (row) => {
        const pill = pullRequestStatePill(locale, row.state);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
            <ReviewingBadge locale={locale} reviewing={row.reviewing} />
          </div>
        );
      },
    },
    {
      header: t(locale, "pullRequests.columnVerdict"),
      cell: (row) => {
        if (row.latest_review === null || row.latest_review.verdict === "") {
          return (
            <span aria-hidden="true" className="text-(--text-faint)">
              —
            </span>
          );
        }
        const verdict = row.latest_review.verdict;
        const tone = verdictTone(verdict);
        return (
          <span
            className={cn(
              "font-mono text-xs",
              tone === "success"
                ? "text-(--tone-success-fg)"
                : tone === "danger"
                  ? "text-(--tone-danger-fg)"
                  : tone === "warn"
                    ? "text-(--tone-warn-fg)"
                    : "text-(--text-secondary)",
            )}
          >
            {verdict}
          </span>
        );
      },
    },
    {
      header: t(locale, "pullRequests.columnLastSeen"),
      className: "hidden sm:table-cell",
      cell: (row) => (
        <span className="font-mono text-xs text-(--text-muted) tabular-nums" title={row.last_seen_at}>
          {formatRelativeTime(row.last_seen_at, locale)}
        </span>
      ),
    },
    {
      header: t(locale, "pullRequests.columnFailures"),
      align: "right",
      className: "hidden sm:table-cell",
      cell: (row) => (
        <span
          className={cn(
            "font-mono text-xs tabular-nums",
            row.failure_count > 0 ? "text-(--tone-danger-fg)" : "text-(--text-muted)",
          )}
        >
          {row.failure_count}
        </span>
      ),
    },
  ];
  return (
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={(row) => `${row.owner}/${row.repo}/${row.number}`}
      rowProps={(row) => ({
        className: "cursor-pointer",
        onClick: () => onOpen(row),
      })}
      empty={<EmptyState title={t(locale, "pullRequests.emptyTitle")} />}
    />
  );
}
