import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
} from "@design-system";
import { cachedApiJson } from "../query-cache";
import type { SpaBoot } from "../boot";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { LongListPagination } from "../components/LongListPagination";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PageNotice } from "./PageNotice";
import { deliveryOutcomeLabel } from "../delivery-outcome";
import { formatRelativeTime } from "../relative-time";
import { apiBase } from "../workspace-base";
import {
  DELIVERY_PAGE_SIZE,
  appDeliveriesUrl,
  parseDeliveryPage,
  type DeliveryFilters,
  type DeliveryStatusPage,
  type DeliveryStatusRow,
} from "./data";


/** The window segments the tab offers, in whole days; "all" is the whole history. */
const DELIVERY_WINDOWS = ["1", "7", "30", "90"] as const;

const EMPTY_FILTERS: DeliveryFilters = { repo: "", since: "", type: "" };

const ALL = "all";

/** The last-verified line the credentials panel used to carry, now this tab's.
 * The ADR bans a 24h rejection figure on every surface, so the line is the
 * webhook stamp alone. */
type DeliverySummaryLine = {
  last_webhook_at: string | null;
};

/** The repo/type filter vocabulary read once from the facet-bearing payload. */
type DeliveryFacets = { repos: string[]; types: string[] };

/**
 * A page read with `include_facets=0` carries empty repo/type lists; the
 * facets the tab already read stay its filter vocabulary.
 */
export function withDeliveryFacets(
  page: DeliveryStatusPage,
  facets: DeliveryFacets | null,
): DeliveryStatusPage {
  if (facets === null) return page;
  return {
    ...page,
    repos: page.repos.length > 0 ? page.repos : facets.repos,
    types: page.types.length > 0 ? page.types : facets.types,
  };
}

export function AppDeliveryTab({
  locale,
  appId,
  summary,
}: {
  locale: SpaBoot["locale"];
  appId: string;
  summary: DeliverySummaryLine;
}) {
  const [filters, setFilters] = useState<DeliveryFilters>(EMPTY_FILTERS);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<DeliveryStatusPage | null>(() =>
    parseDeliveryPage(
      cachedApiJson<unknown>(appDeliveriesUrl(apiBase(), appId, EMPTY_FILTERS, 0)).snapshot,
    ),
  );
  const [state, setState] = useState<"loading" | "ok" | "error">(
    page === null ? "loading" : "ok",
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const forceNextRead = useRef(false);
  const refreshFacets = useRef(false);
  const latestPage = useRef<DeliveryStatusPage | null>(page);
  latestPage.current = page;
  // Tab-owned facet vocabulary: read once from the first payload that
  // carried it, then reused while later pages ask for rows only. An explicit
  // refresh reads it again so new repositories/types become selectable.
  const facets = useRef<DeliveryFacets | null>(
    page === null ? null : { repos: page.repos, types: page.types },
  );

  useEffect(() => {
    let cancelled = false;
    const force = forceNextRead.current;
    forceNextRead.current = false;
    const freshFacets = refreshFacets.current;
    refreshFacets.current = false;
    // The default first page owns the facet-bearing read, so a warm remount
    // asks the same address its initializer seeded instead of a cold twin.
    const firstPage =
      offset === 0 && filters.repo === "" && filters.since === "" && filters.type === "";
    const includeFacets = freshFacets || facets.current === null || firstPage;
    const url = appDeliveriesUrl(apiBase(), appId, filters, offset, includeFacets);
    const cached = cachedApiJson<unknown>(url, { force });
    const settle = (parsed: DeliveryStatusPage): DeliveryStatusPage => {
      if (includeFacets) {
        // A facet read replaces the vocabulary verbatim, empty lists included.
        facets.current = { repos: parsed.repos, types: parsed.types };
        return parsed;
      }
      return withDeliveryFacets(parsed, facets.current);
    };
    const isOverrange = (parsed: DeliveryStatusPage): boolean =>
      parsed.rows.length === 0 && parsed.total > 0 && offset >= parsed.total;
    const lastValidOffset = (parsed: DeliveryStatusPage): number | null => {
      if (!isOverrange(parsed)) return null;
      const last = Math.floor((parsed.total - 1) / DELIVERY_PAGE_SIZE) * DELIVERY_PAGE_SIZE;
      return last === offset ? null : last;
    };
    const parsedSnapshotCandidate =
      cached.snapshot === null ? null : parseDeliveryPage(cached.snapshot);
    const snapshotOverrange =
      parsedSnapshotCandidate !== null && isOverrange(parsedSnapshotCandidate);
    const read =
      snapshotOverrange && !force ? cachedApiJson<unknown>(url, { force: true }) : cached;
    const parsedSnapshot = snapshotOverrange ? null : parsedSnapshotCandidate;
    const snapshot = parsedSnapshot === null ? null : settle(parsedSnapshot);
    const warm = snapshot ?? (!snapshotOverrange && force ? latestPage.current : null);
    setRefreshing(force);
    if (!force || snapshotOverrange) setNotice(null);
    if (snapshotOverrange) setState("loading");
    else if (!force) {
      if (snapshot === null) setState("loading");
      else {
        setPage(snapshot);
        setState("ok");
      }
    }
    read.promise
      .then((raw) => {
        if (cancelled) return;
        setRefreshing(false);
        const parsed = parseDeliveryPage(raw);
        if (parsed === null) {
          if (warm === null) setState("error");
          else {
            setPage(warm);
            setState("ok");
            setNotice(t(locale, "common.loadFailed"));
          }
          return;
        }
        const recoveryOffset = lastValidOffset(parsed);
        if (recoveryOffset !== null) {
          settle(parsed);
          forceNextRead.current = true;
          setNotice(null);
          setState("loading");
          setOffset(recoveryOffset);
          return;
        }
        setPage(settle(parsed));
        setState("ok");
        setNotice(null);
      })
      .catch(() => {
        if (cancelled) return;
        setRefreshing(false);
        if (warm === null) setState("error");
        else {
          setPage(warm);
          setState("ok");
          setNotice(t(locale, "common.loadFailed"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [appId, filters, offset, reloadNonce, locale]);

  function reload(): void {
    forceNextRead.current = true;
    refreshFacets.current = true;
    setReloadNonce((nonce) => nonce + 1);
  }

  function applyFilter(next: Partial<DeliveryFilters>): void {
    setFilters((previous) => ({ ...previous, ...next }));
    setOffset(0);
  }

  const busy = state === "loading" || refreshing;
  return (
    <div aria-busy={busy}>
      {notice === null ? null : <PageNotice kind="error" message={notice} />}
      {state === "error" ? (
        <ErrorState locale={locale} onRetry={reload} />
      ) : (
        <DeliveryStatusView
          locale={locale}
          summary={summary}
          page={page}
          filters={filters}
          offset={offset}
          loading={busy}
          onFilter={applyFilter}
          onPage={setOffset}
          onReload={reload}
        />
      )}
    </div>
  );
}

/**
 * The tab's face — pure `t()` + data rendering, no window/router access. The
 * filter row rides every read state: an errored or first read must not strand
 * the operator without the controls that fix it.
 */
export function DeliveryStatusView({
  locale,
  summary,
  page,
  filters,
  offset,
  loading,
  onFilter,
  onPage,
  onReload,
}: {
  locale: SpaBoot["locale"];
  summary: DeliverySummaryLine;
  page: DeliveryStatusPage | null;
  filters: DeliveryFilters;
  offset: number;
  loading: boolean;
  onFilter: (next: Partial<DeliveryFilters>) => void;
  onPage: (offset: number) => void;
  onReload: () => void;
}) {
  const columns: DataTableColumn<DeliveryStatusRow>[] = [
    {
      header: t(locale, "appDetail.delivery.columnRepo"),
      cell: (row) =>
        row.repository_full_name !== null ? (
          <span className="font-mono text-xs text-(--text-primary)">{row.repository_full_name}</span>
        ) : (
          <span className="text-(--text-muted)">{t(locale, "appDetail.delivery.unknownRepo")}</span>
        ),
    },
    {
      header: t(locale, "appDetail.delivery.columnType"),
      cell: (row) =>
        row.event_name !== null ? (
          <span className="font-mono text-xs text-(--text-secondary)">{row.event_name}</span>
        ) : (
          <span className="text-(--text-muted)">{t(locale, "appDetail.delivery.unknownType")}</span>
        ),
    },
    {
      header: t(locale, "appDetail.delivery.columnTime"),
      cell: (row) => (
        <span className="font-mono text-xs text-(--text-muted) tabular-nums" title={row.created_at}>
          {formatRelativeTime(row.created_at, locale)}
        </span>
      ),
    },
    {
      header: t(locale, "appDetail.delivery.columnOutcome"),
      cell: (row) => (
        <StatusBadge
          strength="soft"
          tone={row.outcome === "rejected" ? "danger" : row.outcome === "ok" ? "success" : "neutral"}
        >
          {deliveryOutcomeLabel(row.outcome, locale)}
        </StatusBadge>
      ),
    },
    {
      header: t(locale, "appDetail.delivery.columnReason"),
      cell: (row) =>
        row.reason === null ? null : <span className="text-xs text-(--text-muted)">{row.reason}</span>,
    },
  ];

  const repoOptions = page?.repos ?? [];
  const typeOptions = page?.types ?? [];
  const resolved = page !== null;
  const total = page?.total ?? 0;
  const emptyState = (
    <EmptyState title={t(locale, "appDetail.delivery.emptyTitle")} />
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium text-(--text-primary)">
            {t(locale, "appDetail.tabDelivery")}
          </p>
          <p className="text-xs text-(--text-muted)">{t(locale, "appDetail.delivery.copy")}</p>
          <p className="text-xs text-(--text-muted) tabular-nums">
            {t(locale, "settings.lastWebhook", {
              time: formatRelativeTime(summary.last_webhook_at, locale),
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
        <Select
          value={filters.repo === "" ? ALL : filters.repo}
          onValueChange={(next) => onFilter({ repo: next === ALL ? "" : next })}
        >
          <SelectTrigger
            className="min-w-48"
            size="sm"
            aria-label={t(locale, "appDetail.delivery.filterRepo")}
          >
            <SelectValue placeholder={t(locale, "appDetail.delivery.filterAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t(locale, "appDetail.delivery.filterAll")}</SelectItem>
            {repoOptions.map((repo) => (
              <SelectItem key={repo} value={repo}>
                {repo}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={filters.since === "" ? ALL : filters.since}
          onValueChange={(next) => onFilter({ since: next === ALL ? "" : next })}
        >
          <SelectTrigger
            className="min-w-36"
            size="sm"
            aria-label={t(locale, "appDetail.delivery.filterWindow")}
          >
            <SelectValue placeholder={t(locale, "appDetail.delivery.filterWindowAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t(locale, "appDetail.delivery.filterWindowAll")}</SelectItem>
            {DELIVERY_WINDOWS.map((days) => (
              <SelectItem key={days} value={days}>
                {t(locale, "insights.daysShort", { count: Number(days) })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={filters.type === "" ? ALL : filters.type}
          onValueChange={(next) => onFilter({ type: next === ALL ? "" : next })}
        >
          <SelectTrigger
            className="min-w-44"
            size="sm"
            aria-label={t(locale, "appDetail.delivery.filterType")}
          >
            <SelectValue placeholder={t(locale, "appDetail.delivery.filterAll")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t(locale, "appDetail.delivery.filterAll")}</SelectItem>
            {typeOptions.map((type) => (
              <SelectItem key={type} value={type}>
                {type}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {resolved ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t(locale, "appDetail.delivery.refreshAria")}
            disabled={loading}
            onClick={onReload}
          >
            <RefreshCw aria-hidden="true" />
          </Button>
        ) : null}
          {loading && !resolved ? (
            <span role="status" className="text-sm text-(--text-muted)">
              {t(locale, "common.loading")}
            </span>
          ) : null}
        </div>
      </div>
      {resolved ? (
        <LongListPagination
          mode="paged"
          items={page.rows.length === 0 ? [] : [page.rows]}
          getItemKey={() => "delivery-table"}
          renderItem={(rows) => (
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(row) =>
                `${row.created_at}-${row.event_name ?? ""}-${row.repository_full_name ?? ""}`
              }
            />
          )}
          loading={loading}
          error={null}
          onRetry={onReload}
          emptyState={emptyState}
          ariaLabel={t(locale, "common.longList.navLabel")}
          loadedCount={page.rows.length}
          page={Math.floor(offset / DELIVERY_PAGE_SIZE) + 1}
          pageSize={DELIVERY_PAGE_SIZE}
          total={total}
          onPageChange={(next) => onPage((next - 1) * DELIVERY_PAGE_SIZE)}
        />
      ) : null}
    </div>
  );
}
