import { useCallback, useDeferredValue, useState, type SubmitEvent } from "react";
import {
  Button,
  CardContent,
  CardHeader,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  createGrant,
  readGrants,
  readWorkspaces,
  revokeGrant,
  useLoaded,
  type GrantRow,
  type WorkspaceRow,
} from "./api";
import { ConsolePath, Screen } from "./screen";
import { Pagination } from "./Pagination";
import { TableSearch } from "./TableSearch";

async function readSupportPage(): Promise<{ grants: GrantRow[]; workspaces: WorkspaceRow[] }> {
  const [grants, page] = await Promise.all([
    readGrants(),
    readWorkspaces({ page: 1, q: "", limit: 200 }),
  ]);
  return { grants, workspaces: page.workspaces };
}

/**
 * The grant form's workspace choice. It searches and pages on the server, so a
 * deployment past the first page is still reachable — a plain `limit=200`
 * first page is not.
 */
function WorkspacePicker({
  locale,
  value,
  onChange,
}: {
  locale: Locale;
  value: string;
  onChange: (workspaceId: string) => void;
}) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readWorkspaces({ page, q: query }), [page, query]);
  const { state, reload } = useLoaded(read);
  const loaded = state.status === "ready" ? state.data : null;
  return (
    <div className="flex flex-col gap-2">
      <TableSearch
        locale={locale}
        value={search}
        onChange={(next) => {
          setSearch(next);
          setPage(1);
        }}
        shown={loaded?.workspaces.length ?? 0}
        total={loaded?.pagination.total ?? 0}
        placeholderKey="admin.search.placeholder"
        pending={deferredSearch !== search || (loaded !== null && loaded.pagination.page !== page)}
      />
      <Select value={value} onValueChange={onChange} disabled={loaded === null}>
        <SelectTrigger id="grant-workspace" aria-label={t(locale, "admin.supportGrants.workspaceLabel")}>
          <SelectValue placeholder={t(locale, "admin.supportGrants.workspacePlaceholder")} />
        </SelectTrigger>
        <SelectContent>
          {loaded?.workspaces.map((row) => (
            <SelectItem key={row.id} value={row.id}>
              {row.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {loaded === null ? null : (
        <Pagination
          locale={locale}
          pagination={loaded.pagination}
          pending={loaded.pagination.page !== page}
          onPage={setPage}
        />
      )}
      {state.status === "error" ? <ErrorState locale={locale} onRetry={reload} /> : null}
    </div>
  );
}


function windowStamp(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

export function SupportGrantsPage({ locale }: { locale: Locale }) {
  const { state, reload, update } = useLoaded(readSupportPage);
  const [workspaceId, setWorkspaceId] = useState("");
  const [operatorLogin, setOperatorLogin] = useState("");
  const [reason, setReason] = useState("");
  const [ttlHours, setTtlHours] = useState("24");
  const [creating, setCreating] = useState(false);
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<string>>(new Set());
  const [refusal, setRefusal] = useState<string | null>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setRefusal(null);
    setCreating(true);
    try {
      await createGrant({
        workspaceId,
        operatorLogin: operatorLogin.trim(),
        reason: reason.trim(),
        ttlHours: Number(ttlHours),
      });
      setOperatorLogin("");
      setReason("");
      reload();
    } catch (error) {
      const generic = t(locale, "admin.supportGrants.createFailed");
      setRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setCreating(false);
    }
  }

  async function revoke(grant: GrantRow) {
    setRevokingIds((previous) => new Set(previous).add(grant.id));
    setRefusal(null);
    try {
      await revokeGrant(grant.id);
      update((page) => ({ ...page, grants: page.grants.filter((item) => item.id !== grant.id) }));
    } catch (error) {
      const generic = t(locale, "admin.supportGrants.revokeFailed");
      setRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setRevokingIds((previous) => {
        const next = new Set(previous);
        next.delete(grant.id);
        return next;
      });
    }
  }

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.supportGrants")}
        description={t(locale, "admin.supportGrants.description")}
        actions={<ConsolePath page="support-grants" />}
      />
      <Screen state={state} failed={t(locale, "admin.supportGrants.loadFailed")} onRetry={reload} locale={locale}>
        {({ grants, workspaces }) => {
          const workspaceName = (id: string) => workspaces.find((row) => row.id === id)?.name ?? id;
          const columns: DataTableColumn<GrantRow>[] = [
            {
              header: t(locale, "admin.supportGrants.operatorColumn"),
              cell: (row) => <code className="text-sm">{row.operator_login}</code>,
            },
            {
              header: t(locale, "admin.supportGrants.workspaceColumn"),
              cell: (row) => <span className="text-sm">{workspaceName(row.workspace_id)}</span>,
            },
            {
              header: t(locale, "admin.supportGrants.reasonColumn"),
              cell: (row) => <span className="text-sm text-muted-foreground">{row.reason}</span>,
            },
            {
              header: t(locale, "admin.supportGrants.expiresColumn"),
              cell: (row) => <span className="text-sm">{windowStamp(row.expires_at)}</span>,
            },
            {
              header: "",
              cell: (row) => (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={revokingIds.has(row.id)}
                  onClick={() => void revoke(row)}
                >
                  {t(locale, "admin.supportGrants.revokeAction")}
                </Button>
              ),
            },
          ];
          return (
            <div className="flex flex-col gap-6">
              {refusal ? <PageNotice kind="error" message={refusal} /> : null}
              <SectionCard tier="secondary">
                <CardHeader>
                  <SectionCardTitle>{t(locale, "admin.supportGrants.newWindowTitle")}</SectionCardTitle>
                </CardHeader>
                <CardContent>
                  <form className="grid gap-4 sm:grid-cols-2" onSubmit={(event) => void submit(event)}>
                    <div className="flex flex-col gap-1.5 text-sm">
                      <span>{t(locale, "admin.supportGrants.workspaceLabel")}</span>
                      <WorkspacePicker locale={locale} value={workspaceId} onChange={setWorkspaceId} />
                    </div>
                    <label className="flex flex-col gap-1.5 text-sm" htmlFor="grant-operator">
                      {t(locale, "admin.supportGrants.operatorLabel")}
                      <Input
                        id="grant-operator"
                        value={operatorLogin}
                        onChange={(event) => setOperatorLogin(event.target.value)}
                        placeholder={t(locale, "admin.supportGrants.operatorPlaceholder")}
                        required
                      />
                    </label>
                    <label className="flex flex-col gap-1.5 text-sm" htmlFor="grant-reason">
                      {t(locale, "admin.supportGrants.reasonLabel")}
                      <Input
                        id="grant-reason"
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                        placeholder={t(locale, "admin.supportGrants.reasonPlaceholder")}
                        required
                      />
                    </label>
                    <label className="flex flex-col gap-1.5 text-sm" htmlFor="grant-ttl">
                      {t(locale, "admin.supportGrants.hoursLabel")}
                      <Input
                        id="grant-ttl"
                        type="number"
                        min="1"
                        value={ttlHours}
                        onChange={(event) => setTtlHours(event.target.value)}
                        required
                      />
                    </label>
                    <div className="sm:col-span-2">
                      <Button type="submit" size="sm" disabled={creating || workspaceId === ""}>
                        {t(locale, "admin.supportGrants.submit")}
                      </Button>
                    </div>
                  </form>
                </CardContent>
              </SectionCard>
              <DataTable
                columns={columns}
                rows={grants}
                rowKey={(row) => row.id}
                empty={
                  <EmptyState
                    title={t(locale, "admin.supportGrants.emptyTitle")}
                    description={t(locale, "admin.supportGrants.emptyDescription")}
                  />
                }
              />
            </div>
          );
        }}
      </Screen>
    </section>
  );
}
