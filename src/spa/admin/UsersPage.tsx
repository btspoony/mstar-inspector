import { useCallback, useDeferredValue, useState } from "react";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  StatusBadge,
} from "@design-system";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { LongListPagination } from "../components/LongListPagination";
import { PageHeader } from "../components/PageHeader";
import { EmptyState } from "../components/state/EmptyState";
import { PageNotice } from "../pages/PageNotice";
import { AdminWriteError, deleteUser, readUsers, useLoaded, type UserRow } from "./api";
import { ConsolePath, Screen } from "./screen";
import { TableSearch } from "./TableSearch";

export function UsersPage({ locale }: { locale: Locale }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readUsers({ page, q: query }), [page, query]);
  const { state, reload } = useLoaded(read);
  const [pending, setPending] = useState<UserRow | null>(null);
  const [busyLogin, setBusyLogin] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  async function remove(row: UserRow): Promise<void> {
    setBusyLogin(row.login);
    setRefusal(null);
    try {
      await deleteUser(row.login);
      reload();
    } catch (error) {
      const generic = t(locale, "admin.users.deleteFailed", { login: row.login });
      setRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setBusyLogin(null);
    }
  }

  const columns: DataTableColumn<UserRow>[] = [
    { header: t(locale, "admin.users.githubColumn"), cell: (row) => <code className="text-sm">{row.login}</code> },
    {
      header: t(locale, "admin.users.firstSeenColumn"),
      cell: (row) => <span className="text-sm">{row.createdAt.slice(0, 10)}</span>,
    },
    {
      header: t(locale, "admin.users.workspacesColumn"),
      cell: (row) => <span className="text-sm">{row.workspaceCount}</span>,
    },
    {
      header: t(locale, "admin.users.identityColumn"),
      cell: (row) => (
        <div className="flex flex-wrap items-center gap-2">
          {row.isOperator ? (
            <StatusBadge tone="accent">{t(locale, "admin.users.identityOperator")}</StatusBadge>
          ) : null}
          {row.activeGrantCount > 0 ? (
            <StatusBadge tone="neutral">
              {t(locale, "admin.users.identitySupport", { count: row.activeGrantCount })}
            </StatusBadge>
          ) : null}
          {!row.isOperator && row.activeGrantCount === 0 ? (
            <StatusBadge tone="neutral">{t(locale, "admin.users.identityUser")}</StatusBadge>
          ) : null}
        </div>
      ),
    },
    {
      header: "",
      cell: (row) => (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busyLogin === row.login}
          onClick={() => {
            setRefusal(null);
            setPending(row);
          }}
        >
          {t(locale, "admin.users.deleteAction")}
        </Button>
      ),
    },
  ];

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.users")}
        description={t(locale, "admin.users.description")}
        actions={<ConsolePath page="users" />}
      />
      <Screen state={state} failed={t(locale, "admin.users.loadFailed")} onRetry={reload} locale={locale}>
        {(data) => (
          <div className="flex flex-col gap-4">
            <TableSearch
              locale={locale}
              value={search}
              onChange={(value) => {
                setSearch(value);
                setPage(1);
              }}
              shown={data.users.length}
              total={data.pagination.total}
              placeholderKey="admin.search.placeholder"
              pending={deferredSearch !== search || data.pagination.page !== page}
            />
            {refusal ? <PageNotice kind="error" message={refusal} /> : null}
            <LongListPagination
              mode="paged"
              items={data.users.length === 0 ? [] : [data.users]}
              getItemKey={() => "users-table"}
              renderItem={(rows) => (
                <DataTable columns={columns} rows={rows} rowKey={(row) => row.login} />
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
                    title={t(locale, "admin.users.emptyTitle")}
                    description={t(locale, "admin.users.emptyDescription")}
                  />
                )
              }
              ariaLabel={t(locale, "admin.pagination.label")}
              loadedCount={data.users.length}
              page={data.pagination.page}
              pageSize={data.pagination.limit}
              total={data.pagination.total}
              onPageChange={setPage}
            />
          </div>
        )}
      </Screen>
      <Dialog open={pending !== null} onOpenChange={(open) => (open ? undefined : setPending(null))}>
        {pending ? (
          <DialogContent role="alertdialog" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{t(locale, "admin.users.deleteConfirmTitle", { login: pending.login })}</DialogTitle>
              <DialogDescription>{t(locale, "admin.users.deleteConfirmDescription")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setPending(null)}>
                {t(locale, "admin.users.cancelAction")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={busyLogin !== null}
                onClick={() => {
                  const row = pending;
                  setPending(null);
                  void remove(row);
                }}
              >
                {t(locale, "admin.users.confirmDeleteAction")}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}
