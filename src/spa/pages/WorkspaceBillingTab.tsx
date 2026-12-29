import { useEffect, useRef, useState } from "react";
import { Button, StatusBadge, type StatusTone } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { fetchJson } from "../api";
import type { SpaBoot } from "../boot";
import { GroupCard, GroupCardBody, GroupCardHeader } from "../components/GroupCard";
import { LongListPagination } from "../components/LongListPagination";
import { apiBase } from "../workspace-base";
import {
  useOptionalWorkspaceBilling,
  useWorkspaceBillingResources,
} from "../workspace-billing";
import { PageNotice } from "./PageNotice";
import {
  formatCreditMicros,
  formatSignedCreditMicros,
  parseBillingLedgerPage,
  parseBillingLotsPage,
  type BillingLedgerPageRow,
  type BillingLotPageRow,
  type BillingLotPageStatus,
  type BillingRead,
} from "./data";

const LOTS_PAGE_SIZE = 25;
const LEDGER_PAGE_SIZE = 50;

type LotsFilter = "all" | "active" | "inactive";

const LOTS_FILTERS: readonly LotsFilter[] = ["all", "active", "inactive"];

const FILTER_COPY: Record<LotsFilter, DictionaryKey> = {
  all: "workspace.billingLotsFilterAll",
  active: "workspace.billingLotsFilterActive",
  inactive: "workspace.billingLotsFilterInactive",
};

const LOT_STATUS_FACE: Record<BillingLotPageStatus, { tone: StatusTone; copy: DictionaryKey }> = {
  active: { tone: "success", copy: "workspace.billingLotStatusActive" },
  depleted: { tone: "neutral", copy: "workspace.billingLotStatusDepleted" },
  expired: { tone: "warn", copy: "workspace.billingLotStatusExpired" },
};

const LOT_SOURCE_COPY: Record<BillingLotPageRow["source"], DictionaryKey> = {
  free: "workspace.billingLotSourceFree",
  subscription: "workspace.billingLotSourceSubscription",
  comp: "workspace.billingLotSourceComp",
  top_up: "workspace.billingLotSourceTopUp",
};

const LEDGER_KIND_COPY: Record<BillingLedgerPageRow["kind"], DictionaryKey> = {
  grant: "workspace.billingLedgerKindGrant",
  consume: "workspace.billingLedgerKindConsume",
  expire: "workspace.billingLedgerKindExpire",
  revoke: "workspace.billingLedgerKindRevoke",
  adjust: "workspace.billingLedgerKindAdjust",
};

const day = (stamp: string | null): string | null => (stamp === null ? null : stamp.slice(0, 10));

const creditNumber = (micros: number): string => formatCreditMicros(micros).replace(/ Credits$/, "");

function formatAbsoluteUtc(stamp: string): string {
  const normalized = stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return stamp;
  return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

type BillingTabProps = {
  locale: Locale;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
};

export function WorkspaceBillingTab(props: BillingTabProps) {
  if (props.deploymentMode === "self-hosted" || props.planId == null || props.planId === "unlimited") {
    return null;
  }
  return <WorkspaceBillingContent locale={props.locale} />;
}

function WorkspaceBillingContent({ locale }: { locale: Locale }) {
  const shared = useOptionalWorkspaceBilling();
  const basePath = apiBase();
  const local = useWorkspaceBillingResources({
    scopeKey: `tab|${basePath}`,
    basePath,
    usageEnabled: false,
    billingEnabled: shared === null,
  });
  const billingResources = shared ?? local;
  const pendingFreeGrant = billingResources.billing?.pendingFreeGrant ?? null;
  const bannerError = billingResources.billingFailed ? t(locale, "common.loadFailed") : null;

  return (
    <div data-slot="workspace-billing-tab" className="flex flex-col gap-(--spacing-4)">
      {bannerError !== null ? (
        <div data-slot="billing-banner">
          <PageNotice
            kind="error"
            message={bannerError}
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void billingResources.refreshBilling()}
              >
                {t(locale, "common.retry")}
              </Button>
            }
          />
        </div>
      ) : null}
      <LotsGroupCard locale={locale} pendingFreeGrant={pendingFreeGrant} />
      <LedgerGroupCard locale={locale} />
    </div>
  );
}

function LotsGroupCard({
  locale,
  pendingFreeGrant,
}: {
  locale: Locale;
  pendingFreeGrant: BillingRead["pendingFreeGrant"];
}) {
  const [filter, setFilter] = useState<LotsFilter>("all");
  const [items, setItems] = useState<BillingLotPageRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retryRef = useRef<{ cursor: string | null; append: boolean; filter: LotsFilter } | null>(null);
  const generation = useRef(0);

  async function fetchPage(cursor: string | null, append: boolean, status: LotsFilter): Promise<void> {
    const mine = ++generation.current;
    retryRef.current = { cursor, append, filter: status };
    setError(null);
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const params = new URLSearchParams({ limit: String(LOTS_PAGE_SIZE) });
      if (status !== "all") params.set("status", status);
      if (cursor !== null) params.set("cursor", cursor);
      const data = await fetchJson(`${apiBase()}/api/billing/lots?${params.toString()}`);
      const parsed = parseBillingLotsPage(data);
      if (parsed === null) throw new Error("invalid lots page");
      if (mine !== generation.current) return;
      setItems((previous) => (append ? [...previous, ...parsed.items] : parsed.items));
      setNextCursor(parsed.nextCursor);
    } catch {
      if (mine === generation.current) setError(t(locale, "common.loadFailed"));
    } finally {
      if (mine === generation.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    void fetchPage(null, false, filter);
    return () => {
      generation.current += 1;
    };
  }, [filter]);

  return (
    <GroupCard aria-label={t(locale, "workspace.billingLotsHeading")}>
      <GroupCardHeader
        title={t(locale, "workspace.billingLotsHeading")}
        actions={
          <div
            role="group"
            aria-label={t(locale, "workspace.billingLotsFilterLabel")}
            className="inline-flex flex-wrap items-center overflow-hidden rounded-md border border-(--border-default) bg-(--surface-recessed)"
          >
            {LOTS_FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                data-filter={value}
                className="border-r border-(--border-subtle) px-2.5 py-1 text-xs text-(--text-muted) last:border-r-0 aria-pressed:bg-(--surface-raised) aria-pressed:font-medium aria-pressed:text-(--text-primary) hover:text-(--text-primary)"
                onClick={() => {
                  if (filter === value) return;
                  setItems([]);
                  setNextCursor(null);
                  setError(null);
                  setLoading(true);
                  setLoadingMore(false);
                  setFilter(value);
                }}
              >
                {t(locale, FILTER_COPY[value])}
              </button>
            ))}
          </div>
        }
      />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-3)">
          {pendingFreeGrant !== null ? (
            <div
              data-slot="pending-free-grant"
              className="flex flex-wrap items-baseline gap-(--spacing-3) rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-(--spacing-3)"
            >
              <span className="text-sm text-(--text-primary)">
                {t(locale, "workspace.billingPendingFreeGrant")}
              </span>
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                {`${t(locale, "workspace.billingLotExpires")} ${day(pendingFreeGrant.expiresAt) ?? pendingFreeGrant.expiresAt}`}
              </span>
              <span className="ml-auto text-sm font-medium tabular-nums text-(--text-primary)">
                {formatCreditMicros(pendingFreeGrant.amountMicros)}
              </span>
            </div>
          ) : null}
          {items.length > 0 ? (
            <div className="hidden grid-cols-12 items-center gap-2 border-b border-(--border-subtle) pb-2 text-xs font-medium text-(--text-faint) sm:grid">
              <span className="col-span-4">{t(locale, "workspace.billingColumnSource")}</span>
              <span className="col-span-2">{t(locale, "workspace.billingColumnStatus")}</span>
              <span className="col-span-3">{t(locale, "workspace.billingColumnExpires")}</span>
              <span className="col-span-3 text-right">{t(locale, "workspace.billingColumnAmount")}</span>
            </div>
          ) : null}
          <LongListPagination<BillingLotPageRow>
            mode="load-more"
            items={items}
            getItemKey={(lot) => lot.id}
            renderItem={(lot) => {
              const sourceLabel = t(locale, LOT_SOURCE_COPY[lot.source]);
              const statusFace = LOT_STATUS_FACE[lot.status];
              const expiry = day(lot.expiresAt) ?? t(locale, "workspace.billingLotNever");
              return (
                <div
                  data-slot="lot-row"
                  className="grid grid-cols-12 items-center gap-2 border-b border-(--border-subtle) py-2.5 last:border-b-0"
                >
                  <span
                    className="col-span-6 min-w-0 truncate text-xs font-medium text-(--text-primary) sm:col-span-4"
                    title={sourceLabel}
                  >
                    {sourceLabel}
                  </span>
                  <span className="col-span-6 flex justify-start sm:col-span-2">
                    <StatusBadge tone={statusFace.tone} strength="soft">
                      {t(locale, statusFace.copy)}
                    </StatusBadge>
                  </span>
                  <span className="col-span-6 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted) sm:col-span-3">
                    {`${t(locale, "workspace.billingLotExpires")} ${expiry}`}
                  </span>
                  <span className="col-span-6 text-right text-xs tabular-nums text-(--text-primary) sm:col-span-3">
                    {t(locale, "workspace.billingLotAmounts", {
                      remaining: creditNumber(lot.remainingMicros),
                      granted: creditNumber(lot.grantedMicros),
                    })}
                  </span>
                </div>
              );
            }}
            loading={loading}
            loadingMore={loadingMore}
            hasMore={nextCursor !== null}
            onLoadMore={() => {
              if (loading || loadingMore || error !== null || nextCursor === null) return;
              void fetchPage(nextCursor, true, filter);
            }}
            error={error}
            onRetry={() => {
              const retry = retryRef.current;
              void fetchPage(retry?.cursor ?? null, retry?.append ?? false, retry?.filter ?? filter);
            }}
            emptyState={
              <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
                {t(locale, "workspace.billingLotsEmpty")}
              </p>
            }
            ariaLabel={t(locale, "workspace.billingLotsNavLabel")}
          />
        </div>
      </GroupCardBody>
    </GroupCard>
  );
}

function LedgerGroupCard({ locale }: { locale: Locale }) {
  const [items, setItems] = useState<BillingLedgerPageRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retryRef = useRef<{ cursor: string | null; append: boolean } | null>(null);
  const generation = useRef(0);

  async function fetchPage(cursor: string | null, append: boolean): Promise<void> {
    const mine = ++generation.current;
    retryRef.current = { cursor, append };
    setError(null);
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const params = new URLSearchParams({ limit: String(LEDGER_PAGE_SIZE) });
      if (cursor !== null) params.set("cursor", cursor);
      const data = await fetchJson(`${apiBase()}/api/billing/ledger?${params.toString()}`);
      const parsed = parseBillingLedgerPage(data);
      if (parsed === null) throw new Error("invalid ledger page");
      if (mine !== generation.current) return;
      setItems((previous) => (append ? [...previous, ...parsed.items] : parsed.items));
      setNextCursor(parsed.nextCursor);
    } catch {
      if (mine === generation.current) setError(t(locale, "common.loadFailed"));
    } finally {
      if (mine === generation.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    void fetchPage(null, false);
    return () => {
      generation.current += 1;
    };
  }, []);

  return (
    <GroupCard aria-label={t(locale, "workspace.billingLedgerHeading")}>
      <GroupCardHeader title={t(locale, "workspace.billingLedgerHeading")} />
      <GroupCardBody>
        {items.length > 0 ? (
          <div className="hidden grid-cols-12 items-center gap-2 border-b border-(--border-subtle) pb-2 text-xs font-medium text-(--text-faint) sm:grid">
            <span className="col-span-4">{t(locale, "workspace.billingColumnType")}</span>
            <span className="col-span-5">{t(locale, "workspace.billingColumnTime")}</span>
            <span className="col-span-3 text-right">{t(locale, "workspace.billingColumnAmount")}</span>
          </div>
        ) : null}
        <LongListPagination<BillingLedgerPageRow>
          mode="load-more"
          items={items}
          getItemKey={(row) => row.id}
          renderItem={(row) => {
            const typeLabel = t(locale, LEDGER_KIND_COPY[row.kind]);
            const lotLabel =
              row.lotSource === null ? null : t(locale, LOT_SOURCE_COPY[row.lotSource]);
            const signedLabel = formatSignedCreditMicros(row.amountMicros);
            const signedAmount = signedLabel.slice(0, -" Credits".length);
            return (
              <div
                data-slot="ledger-row"
                className="grid grid-cols-12 items-center gap-x-2 gap-y-1 border-b border-(--border-subtle) py-2.5 last:border-b-0"
              >
                <div className="col-span-7 flex min-w-0 flex-col gap-0.5 sm:col-span-4">
                  <span className="truncate text-xs font-medium text-(--text-primary)" title={typeLabel}>
                    {typeLabel}
                  </span>
                  {lotLabel !== null ? (
                    <span
                      data-slot="ledger-lot-source"
                      className="truncate text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                      title={lotLabel}
                    >
                      {t(locale, "workspace.billingLedgerLotSource", { source: lotLabel })}
                    </span>
                  ) : null}
                </div>
                <time
                  dateTime={row.createdAt}
                  className="col-span-5 text-right text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted) sm:col-span-5 sm:text-left"
                >
                  {formatAbsoluteUtc(row.createdAt)}
                </time>
                <span
                  className={`col-span-12 text-right text-xs font-medium tabular-nums sm:col-span-3 ${
                    row.amountMicros > 0 ? "text-(--tone-success-fg)" : "text-(--text-primary)"
                  }`}
                >
                  <span aria-hidden="true">{signedAmount}</span>
                  <span className="sr-only">{signedLabel}</span>
                </span>
              </div>
            );
          }}
          loading={loading}
          loadingMore={loadingMore}
          hasMore={nextCursor !== null}
          onLoadMore={() => {
            if (loading || loadingMore || error !== null || nextCursor === null) return;
            void fetchPage(nextCursor, true);
          }}
          error={error}
          onRetry={() => {
            const retry = retryRef.current;
            void fetchPage(retry?.cursor ?? null, retry?.append ?? false);
          }}
          emptyState={
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
              {t(locale, "workspace.billingLedgerEmpty")}
            </p>
          }
          ariaLabel={t(locale, "workspace.billingLedgerNavLabel")}
        />
      </GroupCardBody>
    </GroupCard>
  );
}
