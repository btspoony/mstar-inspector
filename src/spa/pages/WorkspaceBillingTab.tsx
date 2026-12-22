import { useEffect, useRef, useState } from "react";
import { Button, StatusBadge, type StatusTone } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { fetchJson } from "../api";
import type { SpaBoot } from "../boot";
import { GroupCard, GroupCardBody, GroupCardHeader } from "../components/GroupCard";
import { LongListPagination } from "../components/LongListPagination";
import { apiBase } from "../workspace-base";
import {
  formatCreditMicros,
  formatSignedCreditMicros,
  parseBillingLedgerPage,
  parseBillingLotsPage,
  parseBillingRead,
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
  const [pendingFreeGrant, setPendingFreeGrant] = useState<BillingRead["pendingFreeGrant"]>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const pendingGeneration = useRef(0);

  async function loadPendingGrant(): Promise<void> {
    const mine = ++pendingGeneration.current;
    setBannerError(null);
    try {
      const data = await fetchJson(`${apiBase()}/api/billing`);
      const parsed = parseBillingRead(data);
      if (parsed === null) throw new Error("invalid billing read");
      if (mine !== pendingGeneration.current) return;
      setPendingFreeGrant(parsed.pendingFreeGrant);
    } catch {
      if (mine === pendingGeneration.current) setBannerError(t(locale, "common.loadFailed"));
    }
  }

  useEffect(() => {
    void loadPendingGrant();
    return () => {
      pendingGeneration.current += 1;
    };
  }, []);

  return (
    <div data-slot="workspace-billing-tab" className="flex flex-col gap-(--spacing-4)">
      {bannerError !== null ? (
        <div
          data-slot="billing-banner"
          role="alert"
          className="flex flex-wrap items-center gap-(--spacing-3) rounded-sm border border-(--tone-danger-border) bg-(--tone-danger-bg) px-4 py-3 text-sm text-(--text-primary)"
        >
          <span className="min-w-0 flex-1">{bannerError}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void loadPendingGrant()}>
            {t(locale, "common.retry")}
          </Button>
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
            className="flex flex-wrap items-center gap-(--spacing-1)"
          >
            {LOTS_FILTERS.map((value) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant={filter === value ? "secondary" : "ghost"}
                aria-pressed={filter === value}
                data-filter={value}
                onClick={() => {
                  if (filter === value) return;
                  setItems([]);
                  setNextCursor(null);
                  setFilter(value);
                }}
              >
                {t(locale, FILTER_COPY[value])}
              </Button>
            ))}
          </div>
        }
      />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-3)">
          {pendingFreeGrant !== null ? (
            <div
              data-slot="pending-free-grant"
              className="flex flex-wrap items-baseline gap-(--spacing-3) rounded-sm border border-(--border-default) bg-(--surface-inset) px-3 py-(--spacing-3)"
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
                  className="flex flex-wrap items-center gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                >
                  <span
                    className="min-w-0 max-w-full truncate text-sm text-(--text-primary)"
                    title={sourceLabel}
                  >
                    {sourceLabel}
                  </span>
                  <StatusBadge tone={statusFace.tone}>{t(locale, statusFace.copy)}</StatusBadge>
                  <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                    {`${t(locale, "workspace.billingLotExpires")} ${expiry}`}
                  </span>
                  <span className="ml-auto text-right text-sm tabular-nums text-(--text-primary)">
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
                className="flex flex-wrap items-baseline gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
              >
                <span className="min-w-0 flex-1 truncate text-sm text-(--text-primary)" title={typeLabel}>
                  {typeLabel}
                </span>
                <time
                  dateTime={row.createdAt}
                  className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)"
                >
                  {formatAbsoluteUtc(row.createdAt)}
                </time>
                <span className="w-28 text-right text-sm font-medium tabular-nums text-(--text-primary)">
                  <span aria-hidden="true">{signedAmount}</span>
                  <span className="sr-only">{signedLabel}</span>
                </span>
                {lotLabel !== null ? (
                  <span
                    data-slot="ledger-lot-source"
                    className="basis-full truncate text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                    title={lotLabel}
                  >
                    {t(locale, "workspace.billingLedgerLotSource", { source: lotLabel })}
                  </span>
                ) : null}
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
