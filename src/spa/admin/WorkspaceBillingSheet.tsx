import { useDeferredValue, useEffect, useRef, useState } from "react";
import {
  Button,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type StatusTone,
} from "@design-system";
import { Copy, X } from "lucide-react";
import { ADMIN_LIST_Q_MAX } from "../../admin/list-page";
import type { BillingEntryKind, BillingLotSource } from "../../contracts/billing";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { formatCreditMicros, formatSignedCreditMicros } from "../pages/data";
import { PageNotice } from "../pages/PageNotice";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { LongListPagination } from "../components/LongListPagination";
import {
  errorDetail,
  readWorkspaceBilling,
  type WorkspaceBillingInboxOutcome,
  type WorkspaceBillingView,
} from "./api";
import { WorkspaceCreditGrantDialog } from "./WorkspaceCreditGrantDialog";

const PAGE_SIZE = 10;

type BillingRequestFacts = {
  lotsPage: number;
  ledgerPage: number;
  inboxPage: number;
  inboxOutcome: WorkspaceBillingInboxOutcome | null;
  inboxQuery: string;
};

const LOT_SOURCE_KEYS: Record<BillingLotSource, DictionaryKey> = {
  free: "admin.workspaces.billingLotSourceFree",
  subscription: "admin.workspaces.billingLotSourceSubscription",
  comp: "admin.workspaces.billingLotSourceComp",
  top_up: "admin.workspaces.billingLotSourceTopUp",
};

const ENTRY_KIND_KEYS: Record<BillingEntryKind, DictionaryKey> = {
  grant: "admin.workspaces.billingKindGrant",
  consume: "admin.workspaces.billingKindConsume",
  expire: "admin.workspaces.billingKindExpire",
  revoke: "admin.workspaces.billingKindRevoke",
  adjust: "admin.workspaces.billingKindAdjust",
};

const INBOX_OUTCOMES = ["applied", "ignored_stale", "deferred"] as const satisfies readonly WorkspaceBillingInboxOutcome[];

function lotSourceLabel(locale: Locale, source: string): string {
  return Object.hasOwn(LOT_SOURCE_KEYS, source)
    ? t(locale, LOT_SOURCE_KEYS[source as BillingLotSource])
    : source;
}

function entryKindLabel(locale: Locale, kind: string): string {
  return Object.hasOwn(ENTRY_KIND_KEYS, kind)
    ? t(locale, ENTRY_KIND_KEYS[kind as BillingEntryKind])
    : kind;
}

function lotStatus(locale: Locale, lot: { remainingMicros: number; expiresAt: string | null }): { label: string; tone: StatusTone } {
  if (lot.expiresAt !== null && Date.parse(lot.expiresAt) <= Date.now()) {
    return { label: t(locale, "admin.workspaces.billingLotStatusExpired"), tone: "warn" };
  }
  if (lot.remainingMicros <= 0) {
    return { label: t(locale, "admin.workspaces.billingLotStatusDepleted"), tone: "neutral" };
  }
  return { label: t(locale, "admin.workspaces.billingLotStatusActive"), tone: "success" };
}

function subscriptionTone(status: string): StatusTone {
  if (status === "active") return "success";
  if (status === "past_due") return "warn";
  if (status === "canceled" || status === "cancelled") return "danger";
  return "neutral";
}

function inboxOutcomeTone(outcome: string): StatusTone {
  if (outcome === "applied") return "success";
  if (outcome === "deferred") return "warn";
  return "neutral";
}

function deferredStatus(
  locale: Locale,
  row: WorkspaceBillingView["deferred"][number],
): { label: string; tone: StatusTone } {
  if (row.supersededAt !== null) {
    return { label: t(locale, "admin.workspaces.billingDeferredStatusSuperseded"), tone: "neutral" };
  }
  if (row.appliedAt !== null) {
    return { label: t(locale, "admin.workspaces.billingDeferredStatusApplied"), tone: "success" };
  }
  return { label: t(locale, "admin.workspaces.billingDeferredPending"), tone: "warn" };
}

function formatUtcTimestamp(iso: string): string {
  return iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(value);
  } catch {
    // Clipboard permission may be denied; the full value stays visible in title and selectable text.
  }
}

function CopyableId({
  value,
  label,
  prefix,
  full = false,
  singleLine = false,
}: {
  value: string;
  label: string;
  prefix?: string;
  full?: boolean;
  singleLine?: boolean;
}) {
  const display = full || value.length <= 14 ? value : `${value.slice(0, 12)}…`;
  return (
    <span className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground">
      {prefix === undefined ? null : <span>{prefix}</span>}
      <code
        className={
          singleLine
            ? "max-w-56 truncate font-mono whitespace-nowrap"
            : "font-mono break-all"
        }
        title={value}
      >
        {display}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0"
        aria-label={label}
        onClick={() => void copyText(value)}
      >
        <Copy />
      </Button>
    </span>
  );
}

export function WorkspaceBillingSheet({
  locale,
  workspace,
  onClose,
  onGranted,
}: {
  locale: Locale;
  workspace: { id: string; name: string; slug: string };
  onClose: () => void;
  onGranted?: (amountMicros: number) => void;
}) {
  const [tab, setTab] = useState<"lots" | "ledger" | "inbox">("lots");
  const [lotsPage, setLotsPage] = useState(1);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [inboxPage, setInboxPage] = useState(1);
  const [inboxOutcome, setInboxOutcome] = useState<WorkspaceBillingInboxOutcome | null>(null);
  const [inboxQuery, setInboxQuery] = useState("");
  const deferredInboxQuery = useDeferredValue(inboxQuery);
  const [view, setView] = useState<WorkspaceBillingView | null>(null);
  const [loadedRequest, setLoadedRequest] = useState<BillingRequestFacts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; request: BillingRequestFacts } | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [grantOpen, setGrantOpen] = useState(false);
  const [grantNotice, setGrantNotice] = useState<string | null>(null);
  const bannerRetryRef = useRef<HTMLButtonElement>(null);
  const previousTabError = useRef<string | null>(null);
  const priorBannerFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    const request: BillingRequestFacts = {
      lotsPage,
      ledgerPage,
      inboxPage,
      inboxOutcome,
      inboxQuery: deferredInboxQuery,
    };
    readWorkspaceBilling(workspace.id, { ...request, limit: PAGE_SIZE }).then(
      (data) => {
        if (!live) return;
        setView(data);
        setLoadedRequest(request);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!live) return;
        setError({ message: errorDetail(cause), request });
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [workspace.id, lotsPage, ledgerPage, inboxPage, inboxOutcome, deferredInboxQuery, reloadTick]);

  const retry = (): void => setReloadTick((previous) => previous + 1);
  // A same-facts failure applies to the whole loaded response; otherwise only the tab whose facts differ.
  const errorFor = (tabName: "lots" | "ledger" | "inbox"): string | null => {
    if (error === null || loadedRequest === null) return null;
    const sameFacts =
      error.request.lotsPage === loadedRequest.lotsPage &&
      error.request.ledgerPage === loadedRequest.ledgerPage &&
      error.request.inboxPage === loadedRequest.inboxPage &&
      error.request.inboxOutcome === loadedRequest.inboxOutcome &&
      error.request.inboxQuery === loadedRequest.inboxQuery;
    if (sameFacts) return error.message;
    if (tabName === "inbox") {
      return error.request.inboxPage !== loadedRequest.inboxPage ||
        error.request.inboxOutcome !== loadedRequest.inboxOutcome ||
        error.request.inboxQuery !== loadedRequest.inboxQuery
        ? error.message
        : null;
    }
    const pageKey = tabName === "lots" ? "lotsPage" : "ledgerPage";
    return error.request[pageKey] !== loadedRequest[pageKey] ? error.message : null;
  };
  const activeError = errorFor(tab);
  const bannerVisible = view !== null && error !== null;
  useEffect(() => {
    const doc = bannerRetryRef.current?.ownerDocument ?? document;
    if (!bannerVisible) {
      const prior = priorBannerFocus.current;
      priorBannerFocus.current = null;
      const active = doc.activeElement;
      if (
        prior !== null &&
        prior.isConnected &&
        (active === null || active === doc.body || !active.isConnected)
      ) {
        prior.focus();
      }
      previousTabError.current = activeError;
      return;
    }
    if (activeError !== null && previousTabError.current === null) {
      const retryButton = bannerRetryRef.current;
      const active = doc.activeElement;
      const protectedFocus =
        active !== null &&
        active.closest(
          'input, textarea, select, [role="dialog"]:not([data-slot="sheet-content"])',
        ) !== null;
      if (!protectedFocus && retryButton !== null) {
        if (active !== null && active !== retryButton) priorBannerFocus.current = active as HTMLElement;
        retryButton.focus();
      }
    }
    previousTabError.current = activeError;
  }, [activeError, bannerVisible]);
  const none = t(locale, "admin.workspaces.billingNoValue");

  const lotColumns: DataTableColumn<WorkspaceBillingView["lots"][number]>[] = [
    {
      header: t(locale, "admin.workspaces.billingSourceColumn"),
      cell: (lot) => <strong className="text-sm font-medium">{lotSourceLabel(locale, lot.source)}</strong>,
    },
    {
      header: t(locale, "admin.workspaces.billingStatusColumn"),
      cell: (lot) => {
        const status = lotStatus(locale, lot);
        return <StatusBadge tone={status.tone}>{status.label}</StatusBadge>;
      },
    },
    {
      header: t(locale, "admin.workspaces.billingRemainingGrantedColumn"),
      align: "right",
      cell: (lot) => (
        <span className="whitespace-nowrap text-sm tabular-nums">
          <strong>{formatCreditMicros(lot.remainingMicros)}</strong>{" "}
          <span className="text-muted-foreground">/ {formatCreditMicros(lot.grantedMicros)}</span>
        </span>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingExpiresAtColumn"),
      cell: (lot) =>
        lot.expiresAt === null ? (
          <span className="text-muted-foreground">{none}</span>
        ) : (
          <time
            dateTime={lot.expiresAt}
            title={lot.expiresAt}
            className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
          >
            {formatUtcTimestamp(lot.expiresAt)}
          </time>
        ),
    },
    {
      header: t(locale, "admin.workspaces.billingCreatedAtColumn"),
      cell: (lot) => (
        <time
          dateTime={lot.createdAt}
          title={lot.createdAt}
          className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
        >
          {formatUtcTimestamp(lot.createdAt)}
        </time>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingLotIdColumn"),
      cell: (lot) => (
        <CopyableId value={lot.id} label={t(locale, "admin.workspaces.billingCopyLotId")} />
      ),
    },
  ];

  const ledgerColumns: DataTableColumn<WorkspaceBillingView["ledger"][number]>[] = [
    {
      header: t(locale, "admin.workspaces.billingKindColumn"),
      cell: (row) => <strong className="text-sm font-medium">{entryKindLabel(locale, row.kind)}</strong>,
    },
    {
      header: t(locale, "admin.workspaces.billingAmountColumn"),
      align: "right",
      cell: (row) => (
        <span
          className={`whitespace-nowrap text-sm font-medium tabular-nums ${row.amountMicros < 0 ? "" : "text-(--tone-success-fg)"}`}
        >
          {formatSignedCreditMicros(row.amountMicros)}
        </span>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingLotColumn"),
      cell: (row) =>
        row.lotSource === null && row.lotId === null ? (
          <span className="text-muted-foreground">{none}</span>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {row.lotSource === null ? null : (
              <span>{lotSourceLabel(locale, row.lotSource)}</span>
            )}
            {row.lotId === null ? null : (
              <code className="font-mono text-muted-foreground" title={row.lotId}>
                {row.lotId.length <= 14 ? row.lotId : `${row.lotId.slice(0, 10)}…`}
              </code>
            )}
          </div>
        ),
    },
    {
      header: t(locale, "admin.workspaces.billingCreatedAtColumn"),
      cell: (row) => (
        <time
          dateTime={row.createdAt}
          title={row.createdAt}
          className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
        >
          {formatUtcTimestamp(row.createdAt)}
        </time>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingEntryIdColumn"),
      cell: (row) => (
        <CopyableId value={row.id} label={t(locale, "admin.workspaces.billingCopyEntryId")} />
      ),
    },
  ];

  const inboxColumns: DataTableColumn<WorkspaceBillingView["inbox"][number]>[] = [
    {
      header: t(locale, "admin.workspaces.billingEventTypeColumn"),
      cell: (row) => <span className="font-mono text-xs">{row.type}</span>,
    },
    {
      header: t(locale, "admin.workspaces.billingOutcomeColumn"),
      cell: (row) => (
        <StatusBadge tone={inboxOutcomeTone(row.outcome)}>{row.outcome}</StatusBadge>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingSourceSequenceColumn"),
      cell: (row) => (
        <span className="whitespace-nowrap text-xs tabular-nums">
          {`${row.source} · #${row.sequence}`}
        </span>
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingEventIdColumn"),
      cell: (row) => (
        <CopyableId
          value={row.sourceEventId}
          label={t(locale, "admin.workspaces.billingCopyEventId")}
          singleLine
        />
      ),
    },
    {
      header: t(locale, "admin.workspaces.billingReceivedAtColumn"),
      cell: (row) => (
        <time
          dateTime={row.receivedAt}
          title={row.receivedAt}
          className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
        >
          {formatUtcTimestamp(row.receivedAt)}
        </time>
      ),
    },
  ];

  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-modal="true"
        className="w-full max-w-full gap-0 sm:max-w-4xl"
      >
        <SheetHeader className="flex-row flex-wrap items-start justify-between gap-4 border-b border-(--border-default) p-4 sm:flex-nowrap sm:p-6">
          <div className="flex min-w-0 flex-col gap-2">
            <SheetTitle>
              {t(locale, "admin.workspaces.billingDialogTitle", { name: workspace.name })}
            </SheetTitle>
            <SheetDescription>
              {t(locale, "admin.workspaces.billingDialogDescription")}
            </SheetDescription>
            <div className="flex flex-wrap items-center gap-2">
              <code className="rounded-sm border border-(--border-default) px-2 py-0.5 font-mono text-xs">
                slug: {workspace.slug}
              </code>
              <CopyableId
                value={workspace.id}
                label={t(locale, "admin.workspaces.billingCopyId")}
                prefix="id: "
                full
              />
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" onClick={() => setGrantOpen(true)}>
              {t(locale, "admin.workspaces.grantAction")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={t(locale, "admin.workspaces.billingClose")}
              onClick={onClose}
            >
              <X />
            </Button>
          </div>
        </SheetHeader>

        {grantNotice === null ? null : (
          <div className="px-4 pt-4 sm:px-6">
            <PageNotice kind="success" message={grantNotice} />
          </div>
        )}
        {view === null || error === null ? null : (
          <div
            data-slot="billing-refresh-error"
            className="flex shrink-0 flex-col items-start gap-2 px-4 pt-4 sm:px-6"
          >
            <PageNotice
              kind="error"
              message={`${t(locale, "admin.workspaces.billingLoadFailed")} ${error.message}`}
            />
            <Button
              ref={bannerRetryRef}
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={retry}
            >
              {loading
                ? t(locale, "admin.workspaces.billingLoading")
                : t(locale, "admin.workspaces.billingRetry")}
            </Button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          {view === null ? (
            <div className="flex flex-col items-start gap-3">
              {error === null ? (
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.workspaces.billingLoading")}
                </p>
              ) : (
                <>
                  <PageNotice
                    kind="error"
                    message={`${t(locale, "admin.workspaces.billingLoadFailed")} ${error?.message ?? ""}`}
                  />
                  <Button type="button" variant="outline" size="sm" disabled={loading} onClick={retry}>
                    {loading
                      ? t(locale, "admin.workspaces.billingLoading")
                      : t(locale, "admin.workspaces.billingRetry")}
                  </Button>
                </>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <section
                data-slot="billing-summary"
                aria-label={t(locale, "admin.workspaces.billingSummaryRegion")}
                className="grid grid-cols-1 gap-px overflow-hidden rounded-md border border-(--border-default) bg-(--border-default) sm:grid-cols-2 lg:grid-cols-5"
              >
                <div className="flex min-w-0 flex-col gap-1 bg-background p-3">
                  <span className="text-xs text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPlanLabel")}
                  </span>
                  <span className="text-sm font-semibold">{`${view.plan.name} (${view.plan.id})`}</span>
                </div>
                <div className="flex min-w-0 flex-col gap-1 bg-background p-3">
                  <span className="text-xs text-muted-foreground">
                    {t(locale, "admin.workspaces.billingStatusLabel")}
                  </span>
                  <span>
                    <StatusBadge tone={subscriptionTone(view.subscription.status)}>
                      {view.subscription.status}
                    </StatusBadge>
                  </span>
                </div>
                <div className="flex min-w-0 flex-col gap-1 bg-background p-3">
                  <span className="text-xs text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPaymentGraceLabel")}
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={view.subscription.paymentStatus === "current" ? "success" : "neutral"}>
                      {view.subscription.paymentStatus}
                    </StatusBadge>
                    <span className="text-xs font-semibold text-muted-foreground tabular-nums">
                      {view.subscription.graceUntil?.slice(0, 10) ?? none}
                    </span>
                  </span>
                </div>
                <div className="flex min-w-0 flex-col gap-1 bg-background p-3">
                  <span className="text-xs text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPeriodLabel")}
                  </span>
                  <span className="text-sm font-semibold tabular-nums">
                    {view.subscription.currentPeriodStart === null || view.subscription.currentPeriodEnd === null
                      ? none
                      : `${view.subscription.currentPeriodStart.slice(0, 10)} — ${view.subscription.currentPeriodEnd.slice(0, 10)}`}
                  </span>
                </div>
                <div className="flex min-w-0 flex-col gap-1 bg-background p-3">
                  <span className="text-xs text-muted-foreground">
                    {t(locale, "admin.workspaces.billingProjectionLabel")}
                  </span>
                  <span className="text-sm font-semibold tabular-nums">
                    {view.projection === null
                      ? none
                      : `${formatCreditMicros(view.projection.balanceMicros)} / ${formatCreditMicros(view.projection.reservedMicros)} / ${formatCreditMicros(view.projection.includedRemainingMicros)}`}
                  </span>
                </div>
              </section>

              <Tabs
                value={tab}
                onValueChange={(value) =>
                  setTab(value === "ledger" || value === "inbox" ? value : "lots")
                }
                className="min-w-0 gap-4"
              >
                <TabsList
                  variant="line"
                  aria-label={t(locale, "admin.workspaces.billingTabsLabel")}
                  className="max-w-full overflow-x-auto"
                >
                  <TabsTrigger value="lots">
                    {`${t(locale, "admin.workspaces.billingLotsHeading")} (${view.totals.lots})`}
                  </TabsTrigger>
                  <TabsTrigger value="ledger">
                    {`${t(locale, "admin.workspaces.billingLedgerHeading")} (${view.totals.ledger})`}
                  </TabsTrigger>
                  <TabsTrigger value="inbox">
                    {`${t(locale, "admin.workspaces.billingInboxHeading")} (${view.totals.inbox})`}
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="lots" className="min-w-0">
                  <LongListPagination
                    mode="paged"
                    items={view.lots.length === 0 ? [] : [view.lots]}
                    getItemKey={() => "billing-lots-table"}
                    renderItem={(rows) => (
                      <DataTable
                        columns={lotColumns}
                        rows={rows}
                        rowKey={(lot) => lot.id}
                        scrollable
                      />
                    )}
                    loading={loading}
                    navigationDisabled={errorFor("lots") !== null}
                    error={null}
                    onRetry={retry}
                    emptyState={
                      <p className="text-sm text-muted-foreground">
                        {t(locale, "admin.workspaces.billingLotsEmpty")}
                      </p>
                    }
                    ariaLabel={t(locale, "admin.workspaces.billingLotPagerLabel")}
                    loadedCount={view.lots.length}
                    page={errorFor("lots") !== null ? view.pagination.lots.page : lotsPage}
                    pageSize={view.pagination.lots.limit || PAGE_SIZE}
                    total={view.totals.lots}
                    onPageChange={setLotsPage}
                  />
                </TabsContent>
                <TabsContent value="ledger" className="min-w-0">
                  <LongListPagination
                    mode="paged"
                    items={view.ledger.length === 0 ? [] : [view.ledger]}
                    getItemKey={() => "billing-ledger-table"}
                    renderItem={(rows) => (
                      <DataTable
                        columns={ledgerColumns}
                        rows={rows}
                        rowKey={(row) => row.id}
                        scrollable
                      />
                    )}
                    loading={loading}
                    navigationDisabled={errorFor("ledger") !== null}
                    error={null}
                    onRetry={retry}
                    emptyState={
                      <p className="text-sm text-muted-foreground">
                        {t(locale, "admin.workspaces.billingLedgerEmpty")}
                      </p>
                    }
                    ariaLabel={t(locale, "admin.workspaces.billingLedgerPagerLabel")}
                    loadedCount={view.ledger.length}
                    page={errorFor("ledger") !== null ? view.pagination.ledger.page : ledgerPage}
                    pageSize={view.pagination.ledger.limit || PAGE_SIZE}
                    total={view.totals.ledger}
                    onPageChange={setLedgerPage}
                  />
                </TabsContent>
                <TabsContent value="inbox" className="min-w-0">
                  <div className="flex min-w-0 flex-col gap-3">
                    {view.deferred.length === 0 ? null : (
                      <section
                        data-slot="billing-deferred-panel"
                        aria-label={t(locale, "admin.workspaces.billingDeferredHeading")}
                        className="flex flex-col gap-3 rounded-md border border-(--border-default) bg-(--surface-raised) p-3"
                      >
                        <strong className="text-sm font-medium">
                          {`${t(locale, "admin.workspaces.billingDeferredHeading")} (${view.totals.deferred})`}
                        </strong>
                        {view.deferred.length < view.totals.deferred ? (
                          <p className="m-0 text-xs text-muted-foreground">
                            {t(locale, "admin.workspaces.billingDeferredTruncated", {
                              shown: view.deferred.length,
                              total: view.totals.deferred,
                            })}
                          </p>
                        ) : null}
                        <ul className="m-0 flex list-none flex-col gap-2 p-0">
                          {view.deferred.map((row) => {
                            const status = deferredStatus(locale, row);
                            return (
                              <li
                                key={`${row.source}:${row.sourceEventId}`}
                                className="flex flex-wrap items-center justify-between gap-2 text-xs"
                              >
                                <span className="flex min-w-0 flex-wrap items-center gap-2">
                                  <span className="font-medium">{row.source}</span>
                                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                                  <CopyableId
                                    value={row.sourceEventId}
                                    label={t(locale, "admin.workspaces.billingCopyEventId")}
                                    singleLine
                                  />
                                </span>
                                <time
                                  dateTime={row.dueAt}
                                  title={row.dueAt}
                                  className="tabular-nums text-muted-foreground"
                                >
                                  {formatUtcTimestamp(row.dueAt)}
                                </time>
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div
                        role="group"
                        aria-label={t(locale, "admin.workspaces.billingOutcomeFilterLabel")}
                        className="flex flex-wrap items-center gap-1"
                      >
                        {([null, ...INBOX_OUTCOMES] as const).map((value) => (
                          <Button
                            key={value ?? "all"}
                            type="button"
                            size="sm"
                            variant={inboxOutcome === value ? "default" : "outline"}
                            aria-pressed={inboxOutcome === value}
                            onClick={() => {
                              setInboxOutcome(value);
                              setInboxPage(1);
                            }}
                          >
                            {value === null
                              ? t(locale, "admin.workspaces.billingOutcomeAll")
                              : value}
                          </Button>
                        ))}
                      </div>
                      <Input
                        type="search"
                        className="max-w-xs"
                        aria-label={t(locale, "admin.workspaces.billingInboxSearchLabel")}
                        placeholder={t(locale, "admin.workspaces.billingInboxSearchPlaceholder")}
                        maxLength={ADMIN_LIST_Q_MAX}
                        value={inboxQuery}
                        onChange={(event) => {
                          setInboxQuery(event.target.value.slice(0, ADMIN_LIST_Q_MAX));
                          setInboxPage(1);
                        }}
                      />
                    </div>
                    <LongListPagination
                      mode="paged"
                      items={view.inbox.length === 0 ? [] : [view.inbox]}
                      getItemKey={() => "billing-inbox-table"}
                      renderItem={(rows) => (
                        <DataTable
                          columns={inboxColumns}
                          rows={rows}
                          rowKey={(row) => `${row.source}:${row.sourceEventId}`}
                          scrollable
                        />
                      )}
                      loading={loading}
                      navigationDisabled={errorFor("inbox") !== null}
                      error={null}
                      onRetry={retry}
                      emptyState={
                        <p className="text-sm text-muted-foreground">
                          {t(locale, "admin.workspaces.billingInboxEmpty")}
                        </p>
                      }
                      ariaLabel={t(locale, "admin.workspaces.billingInboxPagerLabel")}
                      loadedCount={view.inbox.length}
                      page={errorFor("inbox") !== null ? view.pagination.inbox.page : inboxPage}
                      pageSize={view.pagination.inbox.limit || PAGE_SIZE}
                      total={view.totals.inbox}
                      onPageChange={setInboxPage}
                    />
                  </div>
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      </SheetContent>
      {grantOpen ? (
        <WorkspaceCreditGrantDialog
          locale={locale}
          workspace={{ id: workspace.id, name: workspace.name, slug: workspace.slug }}
          onClose={() => setGrantOpen(false)}
          onGranted={(amountMicros) => {
            setGrantNotice(
              t(locale, "admin.workspaces.billingGrantSaved", {
                name: workspace.name,
                amount: formatSignedCreditMicros(amountMicros),
              }),
            );
            setReloadTick((previous) => previous + 1);
            onGranted?.(amountMicros);
          }}
        />
      ) : null}
    </Sheet>
  );
}
