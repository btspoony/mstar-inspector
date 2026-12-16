import { useCallback, useDeferredValue, useState } from "react";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { LongListPagination } from "../components/LongListPagination";
import { PageHeader } from "../components/PageHeader";
import { EmptyState } from "../components/state/EmptyState";
import { readUsage, useLoaded, type UsageRow } from "./api";
import { ConsolePath, Screen } from "./screen";
import { TableSearch } from "./TableSearch";

export function UsagePage({ locale }: { locale: Locale }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readUsage({ page, q: query }), [page, query]);
  const { state, reload } = useLoaded(read);

  const columns: DataTableColumn<UsageRow>[] = [
    {
      header: t(locale, "admin.usage.workspaceColumn"),
      cell: (row) => (
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium">{row.workspaceName}</span>
          <code className="text-xs text-muted-foreground">{row.workspaceSlug}</code>
        </div>
      ),
    },
    {
      header: t(locale, "admin.usage.sharedColumn"),
      align: "right",
      cell: (row) => <span className="text-sm tabular-nums">{row.sharedReviews}</span>,
    },
    {
      header: t(locale, "admin.usage.ownColumn"),
      align: "right",
      cell: (row) => <span className="text-sm tabular-nums">{row.ownReviews}</span>,
    },
  ];

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.usage")}
        description={state.status === "ready" ? t(locale, "admin.usage.window", { month: state.data.month }) : undefined}
        actions={<ConsolePath page="usage" />}
      />
      <Screen state={state} failed={t(locale, "admin.usage.loadFailed")} onRetry={reload} locale={locale}>
        {(data) => (
          <div className="flex flex-col gap-4">
            <TableSearch
              locale={locale}
              value={search}
              onChange={(value) => {
                setSearch(value);
                setPage(1);
              }}
              shown={data.workspaces.length}
              total={data.pagination.total}
              placeholderKey="admin.search.placeholder"
              pending={deferredSearch !== search || data.pagination.page !== page}
            />
            <LongListPagination
              mode="paged"
              items={data.workspaces.length === 0 ? [] : [data.workspaces]}
              getItemKey={() => "usage-table"}
              renderItem={(rows) => (
                <DataTable columns={columns} rows={rows} rowKey={(row) => row.workspaceId} />
              )}
              loading={data.pagination.page !== page}
              error={null}
              onRetry={reload}
              emptyState={
                query !== "" ? (
                  <EmptyState
                    title={t(locale, "admin.search.emptyTitle")}
                    description={t(locale, "admin.search.emptyDescription")}
                  />
                ) : (
                  <EmptyState
                    title={t(locale, "admin.workspaces.emptyTitle")}
                    description={t(locale, "admin.workspaces.emptyDescription")}
                  />
                )
              }
              ariaLabel={t(locale, "admin.pagination.label")}
              loadedCount={data.workspaces.length}
              page={data.pagination.page}
              pageSize={data.pagination.limit}
              total={data.pagination.total}
              onPageChange={setPage}
            />
          </div>
        )}
      </Screen>
    </section>
  );
}
