import { useEffect, useRef, useState } from "react";
import { Button, FlowSection, StatusBadge, type StatusTone } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { fetchJson, postJson } from "../api";
import { ErrorState } from "../components/state/ErrorState";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { apiBase } from "../workspace-base";
import {
  formatCreditMicros,
  formatSignedCreditMicros,
  parseBillingRead,
  parseSubscriptionActionUrl,
  type BillingLedgerRow,
  type BillingLotRow,
  type BillingRead,
} from "./data";
import { LoadingNotice, NoticeRegion, PageNotice, type OpNotice } from "./PageNotice";

/** The two commands the card can send; each keeps one intent key across retries. */
type BillingAction = "portal" | "cancel";

const STATUS_FACE: Record<BillingRead["subscription"]["status"], { tone: StatusTone; copy: DictionaryKey }> = {
  active: { tone: "success", copy: "workspace.billingStatusActive" },
  canceled: { tone: "warn", copy: "workspace.billingStatusCanceled" },
  expired: { tone: "danger", copy: "workspace.billingStatusExpired" },
  refunded: { tone: "danger", copy: "workspace.billingStatusRefunded" },
};

const LOT_SOURCE_COPY: Record<BillingLotRow["source"], DictionaryKey> = {
  free: "workspace.billingLotSourceFree",
  subscription: "workspace.billingLotSourceSubscription",
  comp: "workspace.billingLotSourceComp",
  top_up: "workspace.billingLotSourceTopUp",
};

const LEDGER_KIND_COPY: Record<BillingLedgerRow["kind"], DictionaryKey> = {
  grant: "workspace.billingLedgerKindGrant",
  consume: "workspace.billingLedgerKindConsume",
  expire: "workspace.billingLedgerKindExpire",
  revoke: "workspace.billingLedgerKindRevoke",
  adjust: "workspace.billingLedgerKindAdjust",
};

/** A stored instant as its UTC day; the card never prints a time of day. */
const day = (stamp: string | null): string | null => (stamp === null ? null : stamp.slice(0, 10));

/**
 * The tenant's Credits and subscription card.
 *
 * One `GET /api/billing` read supplies every amount and subscription fact. The
 * commands send only an intent key; neither changes what this card renders, so
 * a failed command cannot leave a subscription state the server does not hold.
 * A self-hosted deployment has no billing surface at all.
 */
export function WorkspaceBillingCard({
  locale,
  deploymentMode,
  canManage,
}: {
  locale: Locale;
  deploymentMode?: "self-hosted" | "saas";
  canManage: boolean;
}) {
  const [read, setRead] = useState<BillingRead | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<BillingAction | null>(null);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  // Cleared on success, so a retry after a lost answer replays one command and
  // the next deliberate action is a new one.
  const intentKeys = useRef(new Map<BillingAction, string>());
  // A portal hand-off leaves the document; the return is the only moment the
  // provider's subscription change becomes readable here.
  const portalReturn = useRef(false);

  useEffect(() => {
    // Self-hosted deployments have no billing surface, so this card starts no read.
    if (deploymentMode === "self-hosted") return;
    let live = true;
    // A retry starts a fresh read: drop the previous failure so the card shows
    // the loading face instead of keeping the stale error until it resolves.
    setFailed(false);
    fetchJson(`${apiBase()}/api/billing`).then(
      (data) => {
        if (!live) return;
        const parsed = parseBillingRead(data);
        if (parsed === null) setFailed(true);
        else {
          setFailed(false);
          setRead(parsed);
        }
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt, deploymentMode]);

  useEffect(() => {
    if (deploymentMode === "self-hosted") return;
    // bfcache restore does not remount, so the effect above never reruns; the
    // gateway may have changed the subscription while this page was parked.
    const refreshAfterPortal = () => {
      if (!portalReturn.current) return;
      portalReturn.current = false;
      setAttempt((previous) => previous + 1);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshAfterPortal();
    };
    window.addEventListener("pageshow", refreshAfterPortal);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pageshow", refreshAfterPortal);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [deploymentMode]);

  if (deploymentMode === "self-hosted") return null;

  async function send(action: BillingAction): Promise<void> {
    if (busy !== null) return;
    const intentKey = intentKeys.current.get(action) ?? crypto.randomUUID();
    intentKeys.current.set(action, intentKey);
    setBusy(action);
    setNotice(null);
    const failedCopy = t(locale, "workspace.billingCommandFailed");
    const fail = () => setNotice({ kind: "error", message: failedCopy });
    try {
      const { status, body } = await postJson(
        `${apiBase()}/api/billing/subscription/${action}`,
        action === "cancel" ? { atPeriodEnd: true, intentKey } : { intentKey },
      );
      if (status < 200 || status >= 300) {
        const pending = status === 409 && body.includes("billing_command_in_progress");
        setNotice({
          kind: pending ? "warn" : "error",
          message: t(locale, pending ? "workspace.billingCommandPending" : "workspace.billingCommandFailed"),
        });
        return;
      }
      if (action === "portal") {
        // The key survives a 2xx that carries no usable link, or a navigation
        // the browser refuses: from the user's side the action has not happened.
        const url = parseSubscriptionActionUrl(body);
        if (url === null) {
          fail();
          return;
        }
        portalReturn.current = true;
        intentKeys.current.delete(action);
        try {
          window.location.assign(url);
        } catch {
          portalReturn.current = false;
          intentKeys.current.set(action, intentKey);
          fail();
        }
        return;
      }
      intentKeys.current.delete(action);
      setNotice({ kind: "success", message: t(locale, "workspace.billingCommandSent") });
      // Re-read rather than assume: the state moves only with the provider event.
      setAttempt((previous) => previous + 1);
    } catch {
      fail();
    } finally {
      setBusy(null);
    }
  }

  const subscription = read?.subscription ?? null;
  const periodStart = day(subscription?.currentPeriodStart ?? null);
  const periodEnd = day(subscription?.currentPeriodEnd ?? null);
  const graceUntil = day(subscription?.graceUntil ?? null);

  const lotColumns: DataTableColumn<BillingLotRow>[] = [
    { header: t(locale, "workspace.billingLotSource"), cell: (row) => t(locale, LOT_SOURCE_COPY[row.source]) },
    {
      header: t(locale, "workspace.billingLotRemaining"),
      align: "right",
      cell: (row) =>
        t(locale, "workspace.billingLotAmounts", {
          remaining: formatCreditMicros(row.remainingMicros),
          granted: formatCreditMicros(row.grantedMicros),
        }),
    },
    {
      header: t(locale, "workspace.billingLotExpires"),
      cell: (row) => day(row.expiresAt) ?? t(locale, "workspace.billingLotNever"),
    },
  ];

  const ledgerColumns: DataTableColumn<BillingLedgerRow>[] = [
    { header: t(locale, "workspace.billingLedgerKind"), cell: (row) => t(locale, LEDGER_KIND_COPY[row.kind]) },
    {
      header: t(locale, "workspace.billingLedgerAmount"),
      align: "right",
      cell: (row) => <span className="tabular-nums">{formatSignedCreditMicros(row.amountMicros)}</span>,
    },
    {
      header: t(locale, "workspace.billingLedgerDate"),
      cell: (row) => <span className="tabular-nums">{day(row.createdAt)}</span>,
    },
  ];

  return (
    <FlowSection title={t(locale, "workspace.billingHeading")} subtitle={read?.plan.name}>
      {failed ? (
        <div className="flex flex-col gap-4">
          {/* The command outcome survives a read fault: the notice states what
              the server accepted, which this failed read neither changed nor
              disproved. Retrying re-reads only — never resends that command —
              and it drops the previous read so the stale subscription cannot
              re-enable a paid command before the new answer lands. */}
          <NoticeRegion notice={notice} />
          <ErrorState
            locale={locale}
            onRetry={() => {
              setRead(null);
              setAttempt((previous) => previous + 1);
            }}
          />
        </div>
      ) : read === null || subscription === null ? (
        <div className="flex flex-col gap-4">
          {/* A retry is in flight: the acceptance notice stays readable while
              no command is offered, because the previous read is gone. */}
          <NoticeRegion notice={notice} />
          <LoadingNotice locale={locale} />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {subscription.paymentStatus === "past_due" ? (
            <PageNotice
              kind="warn"
              message={
                graceUntil === null
                  ? t(locale, "workspace.billingPastDueNoDate")
                  : t(locale, "workspace.billingPastDue", { date: graceUntil })
              }
            />
          ) : null}
          {subscription.cancelAtPeriodEnd ? (
            <PageNotice
              kind="warn"
              message={
                periodEnd === null
                  ? t(locale, "workspace.billingCancelsNoDate")
                  : t(locale, "workspace.billingCancelsAt", { date: periodEnd })
              }
            />
          ) : null}
          <dl className="flex flex-col gap-3 text-sm">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingStatus")}</dt>
              <dd>
                <StatusBadge tone={STATUS_FACE[subscription.status].tone}>
                  {t(locale, STATUS_FACE[subscription.status].copy)}
                </StatusBadge>
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingPeriod")}</dt>
              <dd className="tabular-nums">
                {periodStart === null || periodEnd === null
                  ? t(locale, "workspace.billingPeriodNone")
                  : t(locale, "workspace.billingPeriodValue", { start: periodStart, end: periodEnd })}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingCreditsAvailable")}</dt>
              <dd className="font-medium tabular-nums">
                {formatCreditMicros(
                  Math.max(0, read.credits.balanceMicros - read.credits.reservedMicros),
                )}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingCreditsBalance")}</dt>
              <dd className="tabular-nums">{formatCreditMicros(read.credits.balanceMicros)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingCreditsIncluded")}</dt>
              <dd className="tabular-nums">{formatCreditMicros(read.credits.includedRemainingMicros)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t(locale, "workspace.billingCreditsReserved")}</dt>
              <dd className="tabular-nums">{formatCreditMicros(read.credits.reservedMicros)}</dd>
            </div>
          </dl>
          {canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void send("portal")}
              >
                {t(locale, "workspace.billingManage")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null || subscription.cancelAtPeriodEnd}
                onClick={() => void send("cancel")}
              >
                {t(locale, "workspace.billingCancel")}
              </Button>
            </div>
          ) : null}
          <NoticeRegion notice={notice} />
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">{t(locale, "workspace.billingLotsHeading")}</p>
            <DataTable
              columns={lotColumns}
              rows={read.lots}
              rowKey={(row) => row.id}
              empty={<p className="text-xs text-muted-foreground">{t(locale, "workspace.billingLotsEmpty")}</p>}
            />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">{t(locale, "workspace.billingLedgerHeading")}</p>
            <DataTable
              columns={ledgerColumns}
              rows={read.ledger}
              rowKey={(row) => row.id}
              empty={<p className="text-xs text-muted-foreground">{t(locale, "workspace.billingLedgerEmpty")}</p>}
            />
          </div>
        </div>
      )}
    </FlowSection>
  );
}
