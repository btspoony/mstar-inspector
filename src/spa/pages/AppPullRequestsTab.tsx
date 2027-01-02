import { useCallback, useEffect, useRef, useState } from "react";
import { LockKeyhole } from "lucide-react";
import { t } from "../../i18n";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PrQueueStream } from "../components/PrQueueStream";
import { Button } from "@design-system";
import { ApiError } from "../api";
import { cachedApiJson, normalizeCacheKey } from "../query-cache";
import type { SpaBoot } from "../boot";
import { PULL_REQUESTS_UPDATED_EVENT } from "../shell";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { PageNotice } from "./PageNotice";
import { clearQueueView, patchQueueView, readQueueView } from "./pr-queue-state";
import { PullRequestDetail } from "./PullRequestDetail";
import {
  parsePullRequestList,
  pullRequestRefOf,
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
  viewScope,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  search: AppDetailSearch;
  onSearch: (next: AppDetailSearch) => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage?: boolean;
  onOpenTopUp?: (options?: { returnPath?: string }) => void;
  /** Workspace route namespace, so a workspace switch resets the queue view. */
  viewScope?: string;
}) {
  const scopeKey = readScopeKey(scope);
  const viewKey = viewScope === undefined ? scopeKey : `${scopeKey}:${viewScope}`;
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
  const [repoFilter, setRepoFilterState] = useState<{ key: string; value: string }>(() => {
    // A URL ?repo= drill-down wins over the persisted queue view.
    if (search.repo !== "") return { key: viewKey, value: search.repo };
    const saved = readQueueView(viewKey).repoFilter;
    return { key: viewKey, value: typeof saved === "string" ? saved : "" };
  });
  const previousViewKey = useRef(viewKey);
  const previousSearchRepo = useRef(search.repo);
  useEffect(() => {
    if (previousSearchRepo.current === search.repo) return;
    previousSearchRepo.current = search.repo;
    // A scope switch resets its own repo below; don't replay the old scope's.
    if (previousViewKey.current !== viewKey) return;
    setRepoFilterState({ key: viewKey, value: search.repo });
    patchQueueView(viewKey, { repoFilter: search.repo });
  }, [search.repo, viewKey]);
  useEffect(() => {
    if (previousViewKey.current === viewKey) return;
    previousViewKey.current = viewKey;
    clearQueueView();
    setRepoFilterState({ key: viewKey, value: "" });
    previousSearchRepo.current = "";
    if (search.repo !== "") onSearch({ ...search, repo: "" });
  }, [viewKey]);
  const repoFilterValue = repoFilter.key === viewKey ? repoFilter.value : "";
  const requestUrl = scopedPullRequestsUrl(
    apiBase(),
    scope,
    repoFilterValue === "" ? undefined : repoFilterValue,
  );
  const requestKey = normalizeCacheKey(requestUrl);
  const current = currentListRead(read, scopeKey, requestKey);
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
        if (force) window.dispatchEvent(new window.Event(PULL_REQUESTS_UPDATED_EVENT));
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
    const scrollPort = document.querySelector<HTMLElement>("#main .overflow-y-auto");
    const scrollTop = scrollPort === null ? window.scrollY : scrollPort.scrollTop;
    patchQueueView(viewKey, { scrollTop });
    onSearch({ ...search, pr: `${row.owner}/${row.repo}/${row.number}` });
  }
  const closePr = useCallback((): void => {
    onSearch({ ...search, pr: "" });
  }, [onSearch, search]);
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
    const reviewConfigHref =
      scope.kind === "target"
        ? `${apiBase()}/repos/${encodeURIComponent(scope.targetId)}?tab=settings`
        : `${apiBase()}/settings?tab=review-policy`;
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
      {current.kind === "error" ? (
        <ErrorState
          locale={locale}
          onRetry={() => {
            forceNextRead.current = true;
            setReloadNonce((nonce) => nonce + 1);
          }}
        />
      ) : null}
      <PrQueueStream
        locale={locale}
        rows={current.rows ?? []}
        repos={current.repos ?? []}
        persistKey={viewKey}
        repoFilter={repoFilterValue}
        onRepoFilterChange={(value) => {
          setRepoFilterState({ key: viewKey, value });
          patchQueueView(viewKey, { repoFilter: value });
          if (search.repo !== value) onSearch({ ...search, repo: value });
        }}
        onOpen={openPr}
        onRefresh={() => {
          forceNextRead.current = true;
          setReloadNonce((nonce) => nonce + 1);
        }}
        refreshing={refreshing}
        loading={current.kind === "loading"}
        suppressResults={current.kind === "error"}
        hideRepoFilter={scope.kind === "target"}
      />
    </div>
  );
}
/**
 * The list face — same props signature as before, delegating to `PrQueueStream`.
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
  const [repoFilter, setRepoFilter] = useState("");
  const visibleRows =
    repoFilter === "" ? rows : rows.filter((row) => `${row.owner}/${row.repo}` === repoFilter);
  return (
    <PrQueueStream
      locale={locale}
      rows={visibleRows}
      repos={rows.map((row) => `${row.owner}/${row.repo}`)}
      repoFilter={repoFilter}
      onRepoFilterChange={setRepoFilter}
      onOpen={onOpen}
      refreshing={false}
      loading={false}
    />
  );
}
