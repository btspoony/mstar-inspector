import { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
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
import { t, type Locale } from "../../i18n";
import { postJson } from "../api";
import {
  formatCreditMicros,
  parseBillingHandoff,
  parseBillingReturnFrom,
  type BillingCatalogPack,
  type BillingHandoffResponse,
} from "../pages/data";
import { PageNotice } from "../pages/PageNotice";
import {
  clearTopUpBaselineSnapshot,
  entryBillingPack,
  packSavingsPercent,
  per100CreditsRateLabel,
  sortBillingPacks,
  topUpCheckoutErrorKey,
  writeTopUpBaselineSnapshot,
} from "../pages/workspace-plan-usage-model";
import { useWorkspaceBilling } from "../workspace-billing";
import { apiBase } from "../workspace-base";

function submitHiddenHandoff(handoff: BillingHandoffResponse): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = handoff.handoffUrl;
  form.style.display = "none";
  for (const [name, value] of [
    ["payload", handoff.payload],
    ["signature", handoff.signature],
  ] as const) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

async function postForHandoff(url: string, body: Record<string, unknown>) {
  const response = await postJson(url, body);
  if (response.status < 200 || response.status >= 300) {
    return { ok: false as const, errorBody: response.body };
  }
  const handoff = parseBillingHandoff(response.body);
  if (handoff === null || !handoff.handoffUrl.startsWith("https://")) {
    return { ok: false as const, errorBody: "" };
  }
  return { ok: true as const, handoff };
}

function PackPicker({
  locale,
  packs,
  selectedId,
  onSelect,
}: {
  locale: Locale;
  packs: BillingCatalogPack[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const baseline = entryBillingPack(packs);
  return (
    <div className="flex flex-col gap-(--spacing-2)" role="radiogroup" aria-label={t(locale, "workspace.topUpModalTitle")}>
      {packs.map((pack) => {
        const selected = pack.id === selectedId;
        const savings = baseline === null ? null : packSavingsPercent(pack, baseline);
        const price = `$${(pack.priceCents / 100).toFixed(2)}`;
        return (
          <button
            key={pack.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onSelect(pack.id)}
            className={
              selected
                ? "flex w-full flex-wrap items-center justify-between gap-(--spacing-3) rounded-(--radius-control) border border-(--tone-accent-fg) bg-(--tone-accent-bg) p-(--spacing-3) text-left"
                : "flex w-full flex-wrap items-center justify-between gap-(--spacing-3) rounded-(--radius-control) border border-(--border-default) bg-(--surface-card) p-(--spacing-3) text-left"
            }
          >
            <span className="flex min-w-0 flex-col gap-(--spacing-1)">
              <span className="flex flex-wrap items-center gap-(--spacing-2)">
                <strong className="text-sm font-medium text-(--text-primary)">{pack.name}</strong>
                <span className="tabular-nums text-(length:--typo-label-12-size) text-(--text-muted)">
                  {formatCreditMicros(pack.creditMicros)}
                </span>
                {savings !== null ? (
                  <StatusBadge tone="success" strength="soft">
                    {t(locale, "workspace.topUpSavingsPercent", { percent: savings })}
                  </StatusBadge>
                ) : null}
              </span>
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                {t(locale, "workspace.topUpPer100Rate", { rate: per100CreditsRateLabel(pack) })}
              </span>
            </span>
            <strong className="text-sm font-medium tabular-nums text-(--text-primary)">{price}</strong>
          </button>
        );
      })}
    </div>
  );
}

export function TopUpCreditsModal() {
  const {
    locale,
    billing,
    billingFailed,
    refreshBilling,
    catalog,
    catalogFailed,
    refreshCatalog,
    canManage,
    workspaceRef,
    modalOpen,
    modalReturnPath,
    closeModal,
  } = useWorkspaceBilling();

  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<{ fingerprint: string; intentKey: string } | null>(null);

  useEffect(() => {
    if (modalOpen) {
      setSelectedPackId(null);
      setQuantity(1);
      setError(null);
      setBusy(false);
    }
  }, [modalOpen]);

  const packs = useMemo(() => sortBillingPacks(catalog?.packs ?? []), [catalog?.packs]);
  const selected = packs.find((pack) => pack.id === selectedPackId) ?? packs[0] ?? null;

  const handleOpenChange = (open: boolean) => {
    if (!open && !busy) closeModal();
  };

  const pastDue = billing?.subscription.paymentStatus === "past_due";
  const graceUntil = billing?.subscription.graceUntil ?? null;
  const pastDueBlocked =
    pastDue && (graceUntil === null || graceUntil <= new Date().toISOString());
  const blocked = canManage && pastDueBlocked;
  const billingUnconfigured = billing?.billingConfigured === false;
  const unavailable =
    billingUnconfigured ||
    (catalog !== null && (!catalog.checkoutOpen || packs.length === 0));
  const loading =
    !unavailable &&
    !billingFailed &&
    (billing === null || (catalog === null && !catalogFailed));

  async function manageSubscription(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await postForHandoff(`${apiBase()}/api/billing/subscription/portal`, {
        intentKey: crypto.randomUUID(),
      });
      if (!result.ok) {
        setError(t(locale, "workspace.billingCommandFailed"));
        return;
      }
      submitHiddenHandoff(result.handoff);
    } catch {
      setError(t(locale, "workspace.billingCommandFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function startCheckout(): Promise<void> {
    if (busy || !canManage || pastDueBlocked || billingFailed || unavailable || loading || selected === null) return;
    const safeReturnPath = parseBillingReturnFrom(modalReturnPath, workspaceRef) ?? undefined;
    const fingerprint = `${selected.id}:${quantity}:${safeReturnPath ?? ""}`;
    if (attemptRef.current === null || attemptRef.current.fingerprint !== fingerprint) {
      attemptRef.current = { fingerprint, intentKey: crypto.randomUUID() };
    }
    const { intentKey } = attemptRef.current;
    setBusy(true);
    setError(null);
    try {
      clearTopUpBaselineSnapshot(workspaceRef);
      const freshBilling = await refreshBilling();
      const result = await postForHandoff(`${apiBase()}/api/billing/top-up/checkout`, {
        packId: selected.id,
        quantity,
        intentKey,
        ...(safeReturnPath === undefined ? {} : { returnPath: safeReturnPath }),
      });
      if (!result.ok) {
        setError(t(locale, topUpCheckoutErrorKey(result.errorBody)));
        return;
      }
      const previous = attemptRef.current;
      attemptRef.current = null;
      if (freshBilling !== null) {
        writeTopUpBaselineSnapshot(workspaceRef, freshBilling.credits.balanceMicros);
      }
      try {
        submitHiddenHandoff(result.handoff);
      } catch {
        attemptRef.current = previous;
        setError(t(locale, "workspace.topUpCheckoutFailed"));
      }
    } catch {
      setError(t(locale, "workspace.topUpCheckoutFailed"));
    } finally {
      setBusy(false);
    }
  }

  const totalPrice = selected === null ? "$0.00" : `$${((selected.priceCents * quantity) / 100).toFixed(2)}`;

  return (
    <Dialog open={modalOpen} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t(locale, blocked ? "workspace.topUpBlockedTitle" : "workspace.topUpModalTitle")}</DialogTitle>
          <DialogDescription>
            {t(locale, blocked ? "workspace.topUpPastDueTitle" : "workspace.topUpModalDescription")}
          </DialogDescription>
        </DialogHeader>

        {!canManage ? (
          <p className="m-0 text-sm text-(--text-muted)">{t(locale, "workspace.billingReadOnlyHint")}</p>
        ) : pastDueBlocked ? (
          <PageNotice kind="error" message={t(locale, "workspace.topUpPastDueBody")} />
        ) : billingFailed ? (
          <PageNotice
            kind="warn"
            message={t(locale, "workspace.topUpBillingLoadFailed")}
            action={
              <Button type="button" size="sm" variant="outline" onClick={() => void refreshBilling()}>
                {t(locale, "common.retry")}
              </Button>
            }
          />
        ) : catalogFailed ? (
          <PageNotice
            kind="warn"
            message={t(locale, "workspace.billingCatalogLoadFailed")}
            action={
              <Button type="button" size="sm" variant="outline" onClick={() => void refreshCatalog()}>
                {t(locale, "common.retry")}
              </Button>
            }
          />
        ) : loading ? (
          <p className="m-0 text-sm text-(--text-muted)">{t(locale, "common.loading")}</p>
        ) : unavailable || selected === null ? (
          <PageNotice kind="warn" message={t(locale, "workspace.topUpUnavailable")} />
        ) : (
          <div className="flex flex-col gap-(--spacing-4)">
            <PackPicker
              locale={locale}
              packs={packs}
              selectedId={selected.id}
              onSelect={(id) => {
                setSelectedPackId(id);
                setQuantity(1);
              }}
            />
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
              {t(locale, "workspace.topUpNeverExpires")}
            </p>

            <div className="flex flex-wrap items-center justify-between gap-(--spacing-3)">
              <label htmlFor="top-up-quantity" className="text-sm font-medium text-(--text-primary)">
                {t(locale, "workspace.topUpQuantityLabel")}
              </label>
              <div className="flex items-center gap-(--spacing-2)">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t(locale, "workspace.topUpDecreaseQuantity")}
                  disabled={busy || quantity <= 1}
                  onClick={() => setQuantity((current) => Math.max(1, current - 1))}
                >
                  <Minus aria-hidden="true" />
                </Button>
                <input
                  id="top-up-quantity"
                  type="number"
                  min={1}
                  max={selected.maxQuantity}
                  step={1}
                  value={quantity}
                  aria-label={t(locale, "workspace.topUpQuantityLabel")}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next)) return;
                    setQuantity(Math.min(selected.maxQuantity, Math.max(1, Math.trunc(next))));
                  }}
                  className="w-16 rounded-(--radius-control) border border-(--border-default) bg-(--surface-card) px-(--spacing-2) py-(--spacing-1) text-center text-sm tabular-nums text-(--text-primary)"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t(locale, "workspace.topUpIncreaseQuantity")}
                  disabled={busy || quantity >= selected.maxQuantity}
                  onClick={() => setQuantity((current) => Math.min(selected.maxQuantity, current + 1))}
                >
                  <Plus aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-(--spacing-2) rounded-(--radius-control) bg-(--surface-inset) p-(--spacing-3)">
              <div className="flex items-center justify-between gap-(--spacing-3) text-sm">
                <span className="text-(--text-muted)">{t(locale, "workspace.topUpTotalCredits")}</span>
                <strong className="tabular-nums text-(--text-primary)">
                  {formatCreditMicros(selected.creditMicros * quantity)}
                </strong>
              </div>
              <div className="flex items-center justify-between gap-(--spacing-3) text-sm">
                <span className="text-(--text-muted)">{t(locale, "workspace.topUpTotalUsd")}</span>
                <strong className="tabular-nums text-(--text-primary)">{totalPrice}</strong>
              </div>
            </div>
          </div>
        )}

        {error !== null ? <PageNotice kind="error" message={error} /> : null}

        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => handleOpenChange(false)}>
            {t(locale, "common.cancel")}
          </Button>
          {canManage && pastDueBlocked ? (
            <Button type="button" disabled={busy} onClick={() => void manageSubscription()}>
              {t(locale, "workspace.billingManage")}
            </Button>
          ) : null}
          {canManage && !pastDueBlocked && !billingFailed && !loading && !unavailable && selected !== null ? (
            <Button type="button" disabled={busy} onClick={() => void startCheckout()}>
              {t(locale, "workspace.topUpContinueCheckout", { price: totalPrice })}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
