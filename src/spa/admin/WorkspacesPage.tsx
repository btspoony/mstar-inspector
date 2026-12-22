import { memo, useCallback, useDeferredValue, useState, type SubmitEvent } from "react";
import {
  Button,
  CardContent,
  CardHeader,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@design-system";
import { Copy } from "lucide-react";
import { t, type DictionaryKey } from "../../i18n";
import type { Locale } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { LongListPagination } from "../components/LongListPagination";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { EmptyState } from "../components/state/EmptyState";
import { formatSignedCreditMicros } from "../pages/data";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  readWorkspaces,
  setOfficialWorkspace,
  setPlan,
  setWorkspaceSlug,
  useLoaded,
  type WorkspaceRow,
} from "./api";
import { ConsolePath, Screen } from "./screen";
import { TableSearch } from "./TableSearch";
import { WorkspacePicker } from "./WorkspacePicker";
import { WorkspaceBillingSheet } from "./WorkspaceBillingSheet";
import { WorkspaceCreditGrantDialog } from "./WorkspaceCreditGrantDialog";

const PLAN_IDS = ["free", "pro", "unlimited"] as const;

const PLAN_LABEL_KEYS: Record<(typeof PLAN_IDS)[number], DictionaryKey> = {
  free: "admin.workspaces.planFree",
  pro: "admin.workspaces.planPro",
  unlimited: "admin.workspaces.planUnlimited",
};

function planLabel(locale: Locale, planId: string, fallback: string = planId): string {
  const key = (PLAN_LABEL_KEYS as Record<string, DictionaryKey>)[planId];
  return key ? t(locale, key) : fallback;
}

function planOptions(row: WorkspaceRow, locale: Locale): readonly { id: string; name: string }[] {
  return [
    { id: row.planId, name: planLabel(locale, row.planId, row.planName) },
    ...PLAN_IDS.filter((planId) => planId !== row.planId).map((planId) => ({
      id: planId,
      name: planLabel(locale, planId),
    })),
  ];
}

function seatHeadroom(row: WorkspaceRow): string {
  return row.includedMembers === null ? "—" : `${row.memberCount} / ${row.includedMembers}`;
}

async function copyWorkspaceId(value: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(value);
  } catch {
    // Clipboard permission may be denied; the full value stays in the row tooltip.
  }
}

function workspacesEmptyState(locale: Locale, query: string) {
  return query !== "" ? (
    <EmptyState
      title={t(locale, "admin.search.emptyTitle")}
      description={t(locale, "admin.search.emptyDescription")}
    />
  ) : (
    <EmptyState
      title={t(locale, "admin.workspaces.emptyTitle")}
      description={t(locale, "admin.workspaces.emptyDescription")}
    />
  );
}

function OfficialWorkspaceCard({
  locale,
  officialWorkspaceId,
  officialWorkspaceName,
  onSaved,
}: {
  locale: Locale;
  officialWorkspaceId: string | null;
  officialWorkspaceName: string | null;
  onSaved: (workspaceId: string | null, name: string | null) => void;
}) {
  const [draft, setDraft] = useState<WorkspaceRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  const current = officialWorkspaceId;
  // The server resolves the designation's name, so one outside the table's
  // current page still renders its name rather than its raw id.
  const currentName = current === null ? null : (officialWorkspaceName ?? current);
  // No designation stays unselected; nothing is written until the operator picks.
  const selection = draft?.id ?? current ?? "";

  async function commit(workspaceId: string | null, name: string | null): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      const stored = await setOfficialWorkspace(workspaceId);
      onSaved(stored, stored === null ? null : name);
      setDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, stored === null ? "admin.workspaces.officialCleared" : "admin.workspaces.officialSaved"),
      });
    } catch (error) {
      const generic = t(locale, "admin.workspaces.officialSaveFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SectionCard tier="secondary">
      <CardHeader>
        <SectionCardTitle>{t(locale, "admin.workspaces.officialTitle")}</SectionCardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">
          {t(locale, "admin.workspaces.officialDescription")}
        </p>
        {notice ? (
          <div className="mt-4">
            <PageNotice kind={notice.kind} message={notice.message} />
          </div>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{t(locale, "admin.workspaces.officialCurrent")}</span>
          <strong data-official-workspace={current ?? "none"}>
            {currentName ?? t(locale, "admin.workspaces.officialNone")}
          </strong>
          {current === null ? null : <code className="text-xs text-muted-foreground">{current}</code>}
        </div>
        {/* The picker searches and pages on its own: the designation never
            depends on the table's page or active query. It stays OUTSIDE the
            form — a search box inside it would submit this platform-wide write
            on Enter. */}
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium" htmlFor="official-workspace">
              {t(locale, "admin.workspaces.officialSelectLabel")}
            </label>
            <WorkspacePicker
              locale={locale}
              id="official-workspace"
              ariaLabelKey="admin.workspaces.officialSelectAria"
              placeholderKey="admin.workspaces.officialSelectPlaceholder"
              value={selection}
              selectedLabel={draft?.name ?? currentName}
              onChange={setDraft}
            />
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (draft === null || draft.id === current) return;
              void commit(draft.id, draft.name);
            }}
          >
            <Button type="submit" disabled={busy || draft === null || draft.id === current}>
              {t(locale, "admin.workspaces.officialSave")}
            </Button>
          </form>
        </div>
        {/* Clearing reads the stored designation, never the filtered page. */}
        <Button
          type="button"
          variant="outline"
          className="mt-4"
          disabled={busy || current === null}
          onClick={() => void commit(null, null)}
        >
          {t(locale, "admin.workspaces.officialClear")}
        </Button>
      </CardContent>
    </SectionCard>
  );
}

/**
 * The page's expensive subtree: one Radix plan selector per row. Memoized so an
 * urgent search keystroke (whose deferred query has not committed yet) skips it
 * entirely; the table only re-renders when the deferred rows, page state, or a
 * stable callback actually change. Exported so the render-isolation test can
 * mount it directly.
 */
export const WorkspacesTable = memo(function WorkspacesTable({
  locale,
  rows,
  query,
  busy,
  onPlanChange,
  onEditSlug,
  onOpenBilling,
  onOpenGrant,
}: {
  locale: Locale;
  rows: readonly WorkspaceRow[];
  query: string;
  busy: boolean;
  onPlanChange: (row: WorkspaceRow, planId: string) => void;
  onEditSlug: (row: WorkspaceRow) => void;
  onOpenBilling?: (row: WorkspaceRow) => void;
  onOpenGrant: (row: WorkspaceRow) => void;
}) {
  const columns: DataTableColumn<WorkspaceRow>[] = [
    {
      header: t(locale, "admin.workspaces.workspaceColumn"),
      cell: (row) => (
        <div className="flex flex-col gap-1">
          <div data-slot="workspace-identity" className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{row.name}</span>
            <span
              data-slot="workspace-slug-tag"
              className="inline-flex max-w-60 items-center gap-1 rounded-md border border-(--border-subtle) bg-(--surface-inset) py-0.5 pl-2 pr-1 font-mono text-xs text-muted-foreground"
              title={`slug: ${row.slug}\nid: ${row.id}`}
            >
              <code className="truncate">{row.slug}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-5 shrink-0"
                aria-label={t(locale, "admin.workspaces.copyWorkspaceId", { id: row.id })}
                onClick={() => void copyWorkspaceId(row.id)}
              >
                <Copy />
              </Button>
            </span>
          </div>
          <div data-slot="workspace-actions" className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              aria-label={t(locale, "admin.workspaces.slugAria", { name: row.name })}
              onClick={() => onEditSlug(row)}
            >
              {t(locale, "admin.workspaces.slugAction")}
            </Button>
            {onOpenBilling !== undefined ? (
              <>
                <span aria-hidden="true" className="select-none text-xs text-muted-foreground">·</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  aria-label={t(locale, "admin.workspaces.billingAria", { name: row.name })}
                  onClick={() => onOpenBilling(row)}
                >
                  {t(locale, "admin.workspaces.billingAction")}
                </Button>
              </>
            ) : null}
            <span aria-hidden="true" className="select-none text-xs text-muted-foreground">·</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              aria-label={t(locale, "admin.workspaces.grantAria", { name: row.name })}
              onClick={() => onOpenGrant(row)}
            >
              {t(locale, "admin.workspaces.grantAction")}
            </Button>
          </div>
        </div>
      ),
    },
    { header: t(locale, "admin.workspaces.ownerColumn"), cell: (row) => <span className="text-sm">{row.ownerLogin ?? "—"}</span> },
    {
      header: t(locale, "admin.workspaces.membersColumn"),
      cell: (row) => (
        <div className="flex flex-col gap-0.5">
          <span className="text-sm">{row.memberCount}</span>
          {row.pendingInviteCount > 0 ? (
            <span className="text-xs text-muted-foreground">
              {t(locale, "admin.workspaces.pendingInvites", { count: row.pendingInviteCount })}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      header: t(locale, "admin.workspaces.seatsColumn"),
      align: "right",
      cell: (row) => <span className="text-sm tabular-nums">{seatHeadroom(row)}</span>,
    },
    {
      header: t(locale, "admin.workspaces.planColumn"),
      cell: (row) => (
        <Select
          value={row.planId}
          disabled={busy}
          onValueChange={(planId) => onPlanChange(row, planId)}
        >
          <SelectTrigger size="sm" aria-label={t(locale, "admin.workspaces.planAria", { name: row.name })}>
            <SelectValue>{planLabel(locale, row.planId, row.planName)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {planOptions(row, locale).map((plan) => (
              <SelectItem key={plan.id} value={plan.id}>
                {plan.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ),
    },
    { header: t(locale, "admin.workspaces.createdColumn"), cell: (row) => <span className="text-sm">{row.createdAt.slice(0, 10)}</span> },
  ];

  return (
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      empty={workspacesEmptyState(locale, query)}
    />
  );
});

export function WorkspacesPage({ locale }: { locale: Locale }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  // Radix-backed plan selectors make every row expensive; the input stays
  // immediate while the server query follows the settled keystroke.
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readWorkspaces({ page, q: query }), [page, query]);
  const { state, reload, update } = useLoaded(read);
  const [busy, setBusy] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [slugTarget, setSlugTarget] = useState<WorkspaceRow | null>(null);
  const [slugDraft, setSlugDraft] = useState("");
  const [slugRefusal, setSlugRefusal] = useState<string | null>(null);
  const [billingTarget, setBillingTarget] = useState<WorkspaceRow | null>(null);
  const [grantTarget, setGrantTarget] = useState<WorkspaceRow | null>(null);
  const [grantNotice, setGrantNotice] = useState<string | null>(null);

  const changePlan = useCallback(
    async (target: WorkspaceRow, planId: string): Promise<void> => {
      if (planId === target.planId) return;
      const previousId = target.planId;
      const previousName = target.planName;
      setBusy(target.id);
      setRefusal(null);
      const apply = (id: string, name: string) =>
        update((data) => ({
          ...data,
          workspaces: data.workspaces.map((item) =>
            item.id === target.id ? { ...item, planId: id, planName: name } : item,
          ),
        }));
      apply(planId, planLabel(locale, planId));
      try {
        await setPlan(target.id, planId);
        reload();
      } catch (error) {
        apply(previousId, previousName);
        const generic = t(locale, "admin.workspaces.planChangeFailed", { name: target.name });
        setRefusal(
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        );
      } finally {
        setBusy(null);
      }
    },
    [locale, update, reload],
  );

  const editSlug = useCallback((row: WorkspaceRow): void => {
    setSlugTarget(row);
    setSlugDraft(row.slug);
    setSlugRefusal(null);
  }, []);

  const openBilling = useCallback((row: WorkspaceRow): void => {
    setBillingTarget(row);
  }, []);

  const closeBilling = useCallback((): void => {
    setBillingTarget(null);
  }, []);

  const billingGranted = useCallback(
    (amountMicros: number): void => {
      if (billingTarget !== null) {
        setGrantNotice(
          t(locale, "admin.workspaces.billingGrantSaved", {
            name: billingTarget.name,
            amount: formatSignedCreditMicros(amountMicros),
          }),
        );
      }
      reload();
    },
    [locale, reload, billingTarget],
  );

  const openGrant = useCallback((row: WorkspaceRow): void => {
    setGrantNotice(null);
    setGrantTarget(row);
  }, []);

  async function submitSlug(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = slugTarget;
    if (!target) return;
    setBusy(target.id);
    setSlugRefusal(null);
    try {
      await setWorkspaceSlug(target.id, slugDraft.trim());
      // The slug is a search predicate: refetch the server-owned rows and total
      // so a row that no longer matches the active query leaves the page. A
      // rename can also empty the current page, so restart on a valid one.
      setSlugTarget(null);
      setPage(1);
      reload();
    } catch (error) {
      const generic = t(locale, "admin.workspaces.slugChangeFailed", { name: target.name });
      setSlugRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.workspaces")}
        description={t(locale, "admin.workspaces.description")}
        actions={<ConsolePath page="workspaces" />}
      />
      <Screen state={state} failed={t(locale, "admin.workspaces.loadFailed")} onRetry={reload} locale={locale}>
        {(loaded) => (
          <div className="flex flex-col gap-4">
            <OfficialWorkspaceCard
              locale={locale}
              officialWorkspaceId={loaded.officialWorkspaceId}
              officialWorkspaceName={loaded.officialWorkspaceName}
              onSaved={(stored, name) =>
                update((data) => ({ ...data, officialWorkspaceId: stored, officialWorkspaceName: name }))
              }
            />
            <TableSearch
              locale={locale}
              value={search}
              onChange={(value) => {
                setSearch(value);
                setPage(1);
              }}
              shown={loaded.workspaces.length}
              total={loaded.pagination.total}
              placeholderKey="admin.search.placeholder"
              pending={deferredSearch !== search || loaded.pagination.page !== page}
            />
            {refusal ? <PageNotice kind="error" message={refusal} /> : null}
            {grantNotice !== null ? <PageNotice kind="success" message={grantNotice} /> : null}
            <LongListPagination
              mode="paged"
              items={loaded.workspaces.length === 0 ? [] : [loaded.workspaces]}
              getItemKey={() => "workspaces-table"}
              renderItem={(rows) => (
                <WorkspacesTable
                  locale={locale}
                  rows={rows}
                  query={query}
                  busy={busy !== null}
                  onPlanChange={changePlan}
                  onEditSlug={editSlug}
                  onOpenBilling={openBilling}
                  onOpenGrant={openGrant}
                />
              )}
              loading={loaded.pagination.page !== page}
              error={null}
              onRetry={reload}
              emptyState={workspacesEmptyState(locale, query)}
              ariaLabel={t(locale, "admin.pagination.label")}
              loadedCount={loaded.workspaces.length}
              page={loaded.pagination.page}
              pageSize={loaded.pagination.limit}
              total={loaded.pagination.total}
              onPageChange={setPage}
            />
          </div>
        )}
      </Screen>
      <Dialog
        open={slugTarget !== null}
        onOpenChange={(open) => (open ? undefined : setSlugTarget(null))}
      >
        {slugTarget ? (
          <DialogContent showCloseButton={false}>
            <form className="flex flex-col gap-4" onSubmit={(event) => void submitSlug(event)}>
              <DialogHeader>
                <DialogTitle>
                  {t(locale, "admin.workspaces.slugDialogTitle", { name: slugTarget.name })}
                </DialogTitle>
                <DialogDescription>{t(locale, "admin.workspaces.slugDialogDescription")}</DialogDescription>
              </DialogHeader>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">{t(locale, "admin.workspaces.slugLabel")}</span>
                <Input
                  value={slugDraft}
                  onChange={(event) => setSlugDraft(event.target.value)}
                  autoFocus
                />
              </label>
              {slugRefusal ? <PageNotice kind="error" message={slugRefusal} /> : null}
              <DialogFooter>
                <Button type="button" variant="outline" size="sm" onClick={() => setSlugTarget(null)}>
                  {t(locale, "admin.workspaces.cancelAction")}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    busy !== null ||
                    slugDraft.trim().length === 0 ||
                    slugDraft.trim() === slugTarget.slug
                  }
                >
                  {t(locale, "admin.workspaces.slugSave")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        ) : null}
      </Dialog>
      {billingTarget !== null ? (
        <WorkspaceBillingSheet
          key={billingTarget.id}
          locale={locale}
          workspace={{ id: billingTarget.id, name: billingTarget.name, slug: billingTarget.slug }}
          onClose={closeBilling}
          onGranted={billingGranted}
        />
      ) : null}
      {grantTarget !== null ? (
        <WorkspaceCreditGrantDialog
          key={grantTarget.id}
          locale={locale}
          workspace={{ id: grantTarget.id, name: grantTarget.name, slug: grantTarget.slug }}
          onClose={() => setGrantTarget(null)}
          onGranted={(amountMicros) => {
            setGrantNotice(
              t(locale, "admin.workspaces.billingGrantSaved", {
                name: grantTarget.name,
                amount: formatSignedCreditMicros(amountMicros),
              }),
            );
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
