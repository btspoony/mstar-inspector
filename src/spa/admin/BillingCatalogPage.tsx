import { useCallback, useEffect, useState, type SubmitEvent } from "react";
import {
  Button,
  CardContent,
  CardHeader,
  Input,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  previewBillingCatalogPublish,
  publishBillingCatalog,
  readBillingCatalogPlans,
  setBillingPlanPrice,
  useLoaded,
  type BillingCatalogPublishResult,
  type BillingPlanControlRow,
} from "./api";
import { ConsolePath, Screen } from "./screen";

/** USD text (up to 2 decimals) to integer cents, or null. */
function usdToCents(raw: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (match === null) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function usdOf(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function priceErrorText(locale: Locale, error: unknown, planName: string): string {
  if (error instanceof AdminWriteError) {
    if (error.message === "billing_plan_frozen") {
      return t(locale, "admin.billingCatalog.errorFrozen");
    }
    if (error.message === "billing_plan_not_sellable") {
      return t(locale, "admin.billingCatalog.errorNotSellable");
    }
    if (error.message === "unknown_plan") {
      return t(locale, "admin.billingCatalog.errorUnknownPlan");
    }
    const generic = t(locale, "admin.billingCatalog.priceFailed", { plan: planName });
    return `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`;
  }
  return t(locale, "admin.billingCatalog.priceFailed", { plan: planName });
}

function catalogErrorText(locale: Locale, error: unknown): string {
  if (error instanceof AdminWriteError) {
    if (error.message === "billing_plan_unpriced") {
      return t(locale, "admin.billingCatalog.errorUnpriced");
    }
    if (error.message === "billing_catalog_preview_stale") {
      return t(locale, "admin.billingCatalog.errorPreviewStale");
    }
    if (error.message === "billing_plan_frozen") {
      return t(locale, "admin.billingCatalog.errorFrozen");
    }
    if (error.message === "billing_plan_not_sellable") {
      return t(locale, "admin.billingCatalog.errorNotSellable");
    }
    if (error.message === "unknown_plan") {
      return t(locale, "admin.billingCatalog.errorUnknownPlan");
    }
    return `${t(locale, "admin.billingCatalog.actionFailed")} ${t(locale, "admin.refusalDetail", { detail: error.message })}`;
  }
  return t(locale, "admin.billingCatalog.actionFailed");
}

function statusOf(row: BillingPlanControlRow): "frozen" | "unpriced" | "configurable" | "notSellable" {
  if (row.includedMembers === null) return "notSellable";
  if (row.frozen) return "frozen";
  if (row.monthlyPriceCents === null) return "unpriced";
  return "configurable";
}

function PlanPriceCard({
  locale,
  row,
  onSaved,
}: {
  locale: Locale;
  row: BillingPlanControlRow;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState(
    row.monthlyPriceCents === null ? "" : (row.monthlyPriceCents / 100).toFixed(2),
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  useEffect(() => {
    setDraft(row.monthlyPriceCents === null ? "" : (row.monthlyPriceCents / 100).toFixed(2));
  }, [row.monthlyPriceCents]);

  const status = statusOf(row);
  const statusKey =
    status === "frozen"
      ? "admin.billingCatalog.statusFrozen"
      : status === "unpriced"
        ? "admin.billingCatalog.statusUnpriced"
        : status === "notSellable"
          ? "admin.billingCatalog.statusNotSellable"
          : "admin.billingCatalog.statusConfigurable";
  const editable = status === "configurable" || status === "unpriced";

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const cents = usdToCents(draft);
    if (cents === null) {
      setNotice({ kind: "error", message: t(locale, "admin.billingCatalog.priceInvalid") });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await setBillingPlanPrice(row.planId, cents);
      setNotice({
        kind: "success",
        message: t(locale, "admin.billingCatalog.priceSaved", {
          plan: row.name,
          price: usdOf(cents),
        }),
      });
      onSaved();
    } catch (error) {
      setNotice({ kind: "error", message: priceErrorText(locale, error, row.name) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-slot="billing-plan-row"
      data-plan-id={row.planId}
      className="flex flex-col gap-2 rounded-(--radius-control) border border-(--border-subtle) p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm">{row.name}</strong>
        <code className="text-xs text-muted-foreground">{row.planId}</code>
        <span className="ml-auto rounded-(--radius-pill) border border-(--border-default) px-2 py-0.5 text-xs">
          {t(locale, statusKey)}
        </span>
      </div>
      <p className="m-0 text-xs text-muted-foreground">
        {row.snapshot === null
          ? t(locale, "admin.billingCatalog.noSnapshot")
          : t(locale, "admin.billingCatalog.snapshotLabel", {
              id: row.snapshot.catalogVersionId,
              date: row.snapshot.effectiveFrom.slice(0, 10),
              price: row.snapshot.priceCents === null ? "—" : usdOf(row.snapshot.priceCents),
            })}
      </p>
      {status === "frozen" ? (
        <p className="m-0 text-xs text-muted-foreground">
          {t(locale, "admin.billingCatalog.frozenHint")}
        </p>
      ) : null}
      {status === "notSellable" ? (
        <p className="m-0 text-xs text-muted-foreground">
          {t(locale, "admin.billingCatalog.notSellableHint")}
        </p>
      ) : null}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void submit(event)}>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium">
            {t(locale, "admin.billingCatalog.priceLabel")}
          </span>
          <Input
            name={`price-${row.planId}`}
            value={draft}
            disabled={!editable || busy}
            inputMode="decimal"
            autoComplete="off"
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <Button type="submit" size="sm" disabled={!editable || busy}>
          {t(locale, "admin.billingCatalog.savePrice")}
        </Button>
      </form>
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
    </div>
  );
}

export function BillingCatalogPage({ locale }: { locale: Locale }) {
  const read = useCallback(() => readBillingCatalogPlans(), []);
  const { state, reload } = useLoaded(read);
  const [preview, setPreview] = useState<BillingCatalogPublishResult | null>(null);
  const [published, setPublished] = useState<BillingCatalogPublishResult | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busyAction, setBusyAction] = useState<"preview" | "publish" | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  async function runPreview(): Promise<void> {
    setBusyAction("preview");
    setNotice(null);
    try {
      setPublished(null);
      setPreview(await previewBillingCatalogPublish());
    } catch (error) {
      setPreview(null);
      setNotice({ kind: "error", message: catalogErrorText(locale, error) });
    } finally {
      setBusyAction(null);
    }
  }

  async function runPublish(): Promise<void> {
    if (!confirmed || preview === null || preview.previewDigest === null) return;
    setBusyAction("publish");
    setNotice(null);
    try {
      const result = await publishBillingCatalog(undefined, preview.previewDigest);
      setPreview(null);
      setPublished(result);
      setConfirmed(false);
      setNotice({ kind: "success", message: t(locale, "admin.billingCatalog.publishSaved") });
      reload();
    } catch (error) {
      if (error instanceof AdminWriteError && error.message === "billing_catalog_preview_stale") {
        setPreview(null);
        setConfirmed(false);
      }
      setNotice({ kind: "error", message: catalogErrorText(locale, error) });
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.billingCatalog")}
        description={t(locale, "admin.billingCatalog.description")}
        actions={<ConsolePath page="billing-catalog" />}
      />
      <Screen
        state={state}
        failed={t(locale, "admin.billingCatalog.loadFailed")}
        onRetry={reload}
        locale={locale}
      >
        {(plans) => {
          const unpriced = plans.filter(
            (row) => row.includedMembers !== null && row.monthlyPriceCents === null,
          );
          return (
            <div className="flex flex-col gap-4">
              {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
              <SectionCard tier="secondary">
                <CardHeader>
                  <SectionCardTitle>
                    {t(locale, "admin.billingCatalog.plansHeading")}
                  </SectionCardTitle>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-col gap-4">
                    {plans.map((row) => (
                      <PlanPriceCard
                        key={row.planId}
                        locale={locale}
                        row={row}
                        onSaved={() => {
                          setPreview(null);
                          setPublished(null);
                          setConfirmed(false);
                          reload();
                        }}
                      />
                    ))}
                  </div>
                </CardContent>
              </SectionCard>
              <SectionCard tier="secondary">
                <CardHeader>
                  <SectionCardTitle>
                    {t(locale, "admin.billingCatalog.previewHeading")}
                  </SectionCardTitle>
                </CardHeader>
                <CardContent>
                  <p className="m-0 text-sm text-muted-foreground">
                    {t(locale, "admin.billingCatalog.previewDescription")}
                  </p>
                  {unpriced.length > 0 ? (
                    <div className="mt-3">
                      <PageNotice
                        kind="warn"
                        message={t(locale, "admin.billingCatalog.unpricedHint", {
                          plans: unpriced.map((row) => row.name).join(", "),
                        })}
                      />
                    </div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyAction !== null}
                      onClick={() => void runPreview()}
                    >
                      {t(locale, "admin.billingCatalog.previewAction")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={!confirmed || preview === null || preview.previewDigest === null || busyAction !== null}
                      onClick={() => void runPublish()}
                    >
                      {t(locale, "admin.billingCatalog.publishAction")}
                    </Button>
                  </div>
                  <label className="mt-3 flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="confirmPublish"
                      checked={confirmed}
                      disabled={busyAction !== null}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />
                    <span>{t(locale, "admin.billingCatalog.confirmLabel")}</span>
                  </label>
                  {preview ? (
                    <ul className="mt-3 m-0 flex list-none flex-col gap-1 p-0 text-xs tabular-nums">
                      {preview.plans.map((plan) => (
                        <li key={plan.planId}>
                          {t(locale, "admin.billingCatalog.previewResult", {
                            plan: plan.name,
                            action:
                              plan.willPublish === true
                                ? t(locale, "admin.billingCatalog.willPublish")
                                : t(locale, "admin.billingCatalog.unchanged"),
                            version: plan.catalogVersionId,
                            price: usdOf(plan.priceCents),
                          })}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {published ? (
                    <ul className="mt-3 m-0 flex list-none flex-col gap-1 p-0 text-xs tabular-nums">
                      {published.plans.map((plan) => (
                        <li key={plan.planId}>
                          {t(locale, "admin.billingCatalog.publishResult", {
                            plan: plan.name,
                            version: plan.catalogVersionId,
                            price: usdOf(plan.priceCents),
                          })}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </CardContent>
              </SectionCard>
            </div>
          );
        }}
      </Screen>
    </section>
  );
}
