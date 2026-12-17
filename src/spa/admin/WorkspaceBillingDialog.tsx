import { useEffect, useRef, useState, type SubmitEvent } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { formatCreditMicros, formatSignedCreditMicros } from "../pages/data";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  createCreditGrant,
  readWorkspaceBilling,
  type WorkspaceBillingView,
} from "./api";

/** Credits text (up to 6 decimal places) to integer micro-Credits, or null. */
function creditsToMicros(raw: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(raw.trim());
  if (match === null) return null;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(micros) && micros > 0 ? micros : null;
}

/**
 * Read-only billing troubleshooting for one workspace plus the audited comp
 * grant form. The view never asserts or edits billing state on the client.
 */
export function WorkspaceBillingDialog({
  locale,
  workspaceId,
  workspaceName,
  onClose,
}: {
  locale: Locale;
  workspaceId: string;
  workspaceName: string;
  onClose: () => void;
}) {
  const [view, setView] = useState<WorkspaceBillingView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [amount, setAmount] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const grantIntent = useRef<{ key: string; facts: string } | null>(null);

  useEffect(() => {
    let live = true;
    setLoadFailed(false);
    readWorkspaceBilling(workspaceId).then(
      (data) => {
        if (live) setView(data);
      },
      () => {
        if (live) {
          setView(null);
          setLoadFailed(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [workspaceId, reloadTick]);

  async function submitGrant(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const amountMicros = creditsToMicros(amount);
    if (amountMicros === null || reason.trim() === "") {
      setNotice({ kind: "error", message: t(locale, "admin.workspaces.billingGrantInvalid") });
      return;
    }
    setBusy(true);
    setNotice(null);
    const facts = JSON.stringify([amountMicros, expiresOn, reason.trim()]);
    const intentKey =
      grantIntent.current?.facts === facts ? grantIntent.current.key : crypto.randomUUID();
    grantIntent.current = { key: intentKey, facts };
    try {
      await createCreditGrant(workspaceId, {
        amountMicros,
        ...(expiresOn === "" ? {} : { expiresAt: `${expiresOn}T23:59:59.000Z` }),
        reason: reason.trim(),
        intentKey,
      });
      grantIntent.current = null;
      setNotice({ kind: "success", message: t(locale, "admin.workspaces.billingGrantSaved") });
      setAmount("");
      setExpiresOn("");
      setReason("");
      setReloadTick((previous) => previous + 1);
    } catch (error) {
      const generic = t(locale, "admin.workspaces.billingGrantFailed");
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

  const none = t(locale, "admin.workspaces.billingNoValue");
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent showCloseButton={false}>
        <div className="flex max-h-[80vh] flex-col gap-4 overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {t(locale, "admin.workspaces.billingDialogTitle", { name: workspaceName })}
            </DialogTitle>
            <DialogDescription>
              {t(locale, "admin.workspaces.billingDialogDescription")}
            </DialogDescription>
          </DialogHeader>
          {loadFailed ? (
            <div className="flex flex-col gap-2">
              <PageNotice kind="error" message={t(locale, "admin.workspaces.billingLoadFailed")} />
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadTick((previous) => previous + 1)}
                >
                  {t(locale, "admin.workspaces.billingRetry")}
                </Button>
              </div>
            </div>
          ) : view === null ? (
            <p className="text-sm text-muted-foreground">
              {t(locale, "admin.workspaces.billingLoading")}
            </p>
          ) : (
            <>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">
                  {t(locale, "admin.workspaces.billingSummaryHeading")}
                </h3>
                <dl className="grid grid-cols-[minmax(0,12rem)_1fr] gap-x-3 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPlanLabel")}
                  </dt>
                  <dd>{`${view.plan.name} (${view.plan.id})`}</dd>
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingStatusLabel")}
                  </dt>
                  <dd>{view.subscription.status}</dd>
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPaymentLabel")}
                  </dt>
                  <dd>{view.subscription.paymentStatus}</dd>
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingPeriodLabel")}
                  </dt>
                  <dd>
                    {view.subscription.currentPeriodStart === null ||
                    view.subscription.currentPeriodEnd === null
                      ? none
                      : `${view.subscription.currentPeriodStart.slice(0, 10)} — ${view.subscription.currentPeriodEnd.slice(0, 10)}`}
                  </dd>
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingGraceLabel")}
                  </dt>
                  <dd>{view.subscription.graceUntil?.slice(0, 10) ?? none}</dd>
                  <dt className="text-muted-foreground">
                    {t(locale, "admin.workspaces.billingCreditsLabel")}
                  </dt>
                  <dd className="tabular-nums">
                    {view.projection === null
                      ? none
                      : formatCreditMicros(view.projection.balanceMicros)}
                  </dd>
                </dl>
              </section>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">
                  {t(locale, "admin.workspaces.billingLotsHeading")}
                </h3>
                {view.lots.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t(locale, "admin.workspaces.billingLotsEmpty")}
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs tabular-nums">
                    {view.lots.map((lot) => (
                      <li key={lot.id}>
                        {`${lot.source} · ${formatCreditMicros(lot.remainingMicros)} / ${formatCreditMicros(lot.grantedMicros)} · ${lot.expiresAt ?? none} · ${lot.createdAt}`}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">
                  {t(locale, "admin.workspaces.billingLedgerHeading")}
                </h3>
                {view.ledger.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t(locale, "admin.workspaces.billingLedgerEmpty")}
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs tabular-nums">
                    {view.ledger.map((row) => (
                      <li key={row.id}>
                        {`${row.kind} · ${formatSignedCreditMicros(row.amountMicros)} · ${row.lotSource ?? none} · ${row.createdAt}`}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">
                  {t(locale, "admin.workspaces.billingInboxHeading")}
                </h3>
                {view.inbox.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t(locale, "admin.workspaces.billingInboxEmpty")}
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
                    {view.inbox.map((row) => (
                      <li key={`${row.source}:${row.sourceEventId}`}>
                        {`${row.type} · ${row.outcome} · ${row.source}/${row.sourceEventId} · ${row.receivedAt}`}
                      </li>
                    ))}
                  </ul>
                )}
                {view.deferred.length > 0 ? (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-muted-foreground">
                    {view.deferred.map((row) => (
                      <li key={`${row.source}:${row.sourceEventId}`}>
                        {`${t(locale, "admin.workspaces.billingDeferredHeading")} · ${row.source}/${row.sourceEventId} · ${row.dueAt} · ${row.appliedAt ?? row.supersededAt ?? t(locale, "admin.workspaces.billingDeferredPending")}`}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
              <section className="flex flex-col gap-2 border-t border-(--border-subtle) pt-4">
                <h3 className="text-sm font-semibold">
                  {t(locale, "admin.workspaces.billingGrantHeading")}
                </h3>
                <p className="m-0 text-sm text-muted-foreground">
                  {t(locale, "admin.workspaces.billingGrantDescription")}
                </p>
                <form className="flex flex-col gap-3" onSubmit={(event) => void submitGrant(event)}>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      {t(locale, "admin.workspaces.billingGrantAmountLabel")}
                    </span>
                    <Input
                      name="amountCredits"
                      value={amount}
                      inputMode="decimal"
                      autoComplete="off"
                      onChange={(event) => setAmount(event.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      {t(locale, "admin.workspaces.billingGrantExpiryLabel")}
                    </span>
                    <Input
                      name="expiresOn"
                      type="date"
                      value={expiresOn}
                      onChange={(event) => setExpiresOn(event.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      {t(locale, "admin.workspaces.billingGrantReasonLabel")}
                    </span>
                    <Input
                      name="reason"
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </label>
                  {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
                  <div className="flex justify-end">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t(locale, "admin.workspaces.billingGrantSubmit")}
                    </Button>
                  </div>
                </form>
              </section>
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              {t(locale, "admin.workspaces.billingClose")}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
