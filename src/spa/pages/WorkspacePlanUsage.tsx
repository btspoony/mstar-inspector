import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  StatusBadge,
  type StatusTone,
} from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { fetchJson, postJson } from "../api";
import type { SpaBoot } from "../boot";
import { GroupCard, GroupCardBody, GroupCardHeader } from "../components/GroupCard";
import { LongListPagination } from "../components/LongListPagination";
import { ErrorState } from "../components/state/ErrorState";
import { apiBase } from "../workspace-base";
import {
  formatCreditMicros,
  formatSignedCreditMicros,
  parseBillingCatalog,
  parseBillingHandoff,
  parseBillingLedgerPage,
  parseBillingRead,
  parseReviewUsage,
  type BillingCatalogPlan,
  type BillingHandoffResponse,
  type BillingLedgerPageRow,
  type BillingLotRow,
  type BillingRead,
  type ReviewUsage,
} from "./data";
import { LoadingNotice, NoticeRegion, PageNotice, type OpNotice } from "./PageNotice";
import {
  deriveAllowanceSummary,
  deriveBillingActions,
  derivePlanUsageView,
  deriveUsageBreakdown,
  nextUtcMonthStart,
  type AllowanceSummary,
  type CommercialView,
} from "./workspace-plan-usage-model";

type BillingAction = "portal" | "cancel" | "checkout";

const BILLING_RETURN_NOTICES = new Map<string, { kind: "success" | "error"; key: DictionaryKey }>([
  ["checkout_complete", { kind: "success", key: "workspace.billingReturnCheckoutComplete" }],
  ["portal_return", { kind: "success", key: "workspace.billingReturnPortalReturn" }],
  ["cancel_scheduled", { kind: "success", key: "workspace.billingReturnCancelScheduled" }],
  ["error", { kind: "error", key: "workspace.billingReturnError" }],
]);

function billingReturnNotice(locale: Locale): OpNotice | null {
  const billing = new URLSearchParams(window.location.search).get("billing");
  if (billing === null) return null;
  const entry = BILLING_RETURN_NOTICES.get(billing);
  if (entry === undefined) return null;
  return { kind: entry.kind, message: t(locale, entry.key) };
}

function rewriteReturnQuery(keep: readonly string[]): void {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  const rebuilt = new URLSearchParams();
  for (const [key, value] of params) {
    if (keep.includes(key)) rebuilt.append(key, value);
  }
  const query = rebuilt.toString();
  const nextSearch = query === "" ? "" : `?${query}`;
  if (nextSearch === search) return;
  window.history.replaceState(window.history.state, "", `${pathname}${nextSearch}${hash}`);
}

function stripBillingReturnQuery(): void {
  rewriteReturnQuery([]);
}

function stripForeignReturnQuery(): void {
  rewriteReturnQuery(["billing", "code"]);
}

function submitBillingHandoff(handoff: BillingHandoffResponse): void {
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

const STATUS_FACE: Record<BillingRead["subscription"]["status"], { tone: StatusTone; copy: DictionaryKey }> = {
  active: { tone: "success", copy: "workspace.billingStatusActive" },
  canceled: { tone: "warn", copy: "workspace.billingStatusCanceled" },
  expired: { tone: "danger", copy: "workspace.billingStatusExpired" },
  refunded: { tone: "danger", copy: "workspace.billingStatusRefunded" },
};

const SHARED_STATUS_COPY: Record<
  ReviewUsage["sharedBot"],
  { statusKey: DictionaryKey; hintKey: DictionaryKey }
> = {
  available: { statusKey: "workspace.usageAvailable", hintKey: "workspace.usageAvailable" },
  "not-in-plan": {
    statusKey: "workspace.usageNotInPlan",
    hintKey: "workspace.usageNotInPlanHint",
  },
  "not-designated": {
    statusKey: "workspace.usageNotDesignated",
    hintKey: "workspace.usageNotDesignatedHint",
  },
};

const LOT_SOURCE_COPY: Record<BillingLotRow["source"], DictionaryKey> = {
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

export function WorkspacePlanUsage({
  locale,
  deploymentMode,
  canManage,
}: {
  locale: Locale;
  deploymentMode?: SpaBoot["deploymentMode"];
  canManage: boolean;
}) {
  const [usage, setUsage] = useState<ReviewUsage | null>(null);
  const [usageFailed, setUsageFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [initialNotice] = useState<OpNotice | null>(() => billingReturnNotice(locale));

  useEffect(() => {
    if (deploymentMode === "self-hosted") {
      stripBillingReturnQuery();
      return;
    }
    stripForeignReturnQuery();
    if (initialNotice === null) stripBillingReturnQuery();
  }, [initialNotice, deploymentMode]);

  useEffect(() => {
    let live = true;
    setUsageFailed(false);
    fetchJson(`${apiBase()}/api/settings/review-usage`).then(
      (data) => {
        if (!live) return;
        const parsed = parseReviewUsage(data);
        if (parsed === null) setUsageFailed(true);
        else setUsage(parsed);
      },
      () => {
        if (live) setUsageFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  if (usageFailed) {
    return (
      <ErrorState
        locale={locale}
        onRetry={() => {
          setUsage(null);
          setUsageFailed(false);
          setAttempt((previous) => previous + 1);
        }}
      />
    );
  }
  if (usage === null) return <LoadingNotice locale={locale} />;
  if (deploymentMode === "self-hosted") return <SelfHostedUsage locale={locale} usage={usage} />;
  return (
    <SaasPlanUsage
      locale={locale}
      usage={usage}
      canManage={canManage}
      initialNotice={initialNotice}
    />
  );
}

function SelfHostedUsage({ locale, usage }: { locale: Locale; usage: ReviewUsage }) {
  return (
    <div data-slot="plan-usage" className="flex flex-col gap-(--spacing-4)">
      <GroupCard data-slot="plan-usage-self-hosted">
        <GroupCardHeader
          title={t(locale, "workspace.usageHeading")}
          summary={t(locale, "workspace.usageWindow", { month: usage.month })}
        />
        <GroupCardBody>
          <div className="flex items-baseline gap-(--spacing-3)">
            <span className="text-sm text-(--text-muted)">
              {t(locale, "workspace.usageOwnReviews")}
            </span>
            <span className="ml-auto text-sm font-medium tabular-nums text-(--text-primary)">
              {usage.ownReviews}
            </span>
          </div>
        </GroupCardBody>
      </GroupCard>
    </div>
  );
}

function SaasPlanUsage({
  locale,
  usage,
  canManage,
  initialNotice,
}: {
  locale: Locale;
  usage: ReviewUsage;
  canManage: boolean;
  initialNotice: OpNotice | null;
}) {
  const [billing, setBilling] = useState<BillingRead | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<BillingAction | null>(null);
  const [notice, setNotice] = useState<OpNotice | null>(initialNotice);
  const [catalog, setCatalog] = useState<BillingCatalogPlan[]>([]);
  const [checkoutOpen, setCheckoutOpen] = useState(true);
  const billingConfigured = billing?.billingConfigured;
  const intentKeys = useRef(new Map<string, string>());

  useEffect(() => {
    if (initialNotice !== null) stripBillingReturnQuery();
  }, [initialNotice]);

  useEffect(() => {
    if (billingConfigured === undefined) return;
    if (!billingConfigured) {
      setCatalog([]);
      setCheckoutOpen(false);
      return;
    }
    let live = true;
    fetchJson(`${apiBase()}/api/billing/catalog`).then(
      (data) => {
        if (!live) return;
        setCatalog(parseBillingCatalog(data) ?? []);
        setCheckoutOpen((data as { checkoutOpen?: unknown } | null)?.checkoutOpen !== false);
      },
      () => {
        if (live) setCatalog([]);
      },
    );
    return () => {
      live = false;
    };
  }, [billingConfigured]);

  useEffect(() => {
    let live = true;
    setReadFailed(false);
    fetchJson(`${apiBase()}/api/billing`).then(
      (data) => {
        if (!live) return;
        const parsed = parseBillingRead(data);
        if (parsed === null) setReadFailed(true);
        else setBilling(parsed);
      },
      () => {
        if (live) setReadFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  async function send(action: BillingAction, planId?: string): Promise<void> {
    if (busy !== null) return;
    const key = action === "checkout" ? `checkout:${planId ?? ""}` : action;
    const intentKey = intentKeys.current.get(key) ?? crypto.randomUUID();
    intentKeys.current.set(key, intentKey);
    setBusy(action);
    setNotice(null);
    const failedCopy = t(locale, "workspace.billingCommandFailed");
    const fail = () => setNotice({ kind: "error", message: failedCopy });
    const payload =
      action === "cancel"
        ? { atPeriodEnd: true, intentKey }
        : action === "checkout"
          ? { planId, intentKey }
          : { intentKey };
    try {
      const { status, body } = await postJson(
        `${apiBase()}/api/billing/subscription/${action}`,
        payload,
      );
      if (status < 200 || status >= 300) {
        fail();
        return;
      }
      const handoff = parseBillingHandoff(body);
      if (handoff === null || !handoff.handoffUrl.startsWith("https://")) {
        fail();
        return;
      }
      intentKeys.current.delete(key);
      try {
        submitBillingHandoff(handoff);
      } catch {
        intentKeys.current.set(key, intentKey);
        fail();
      }
    } catch {
      fail();
    } finally {
      setBusy(null);
    }
  }

  if (readFailed) {
    return (
      <div className="flex flex-col gap-(--spacing-4)">
        <NoticeRegion notice={notice} />
        <ErrorState
          locale={locale}
          onRetry={() => {
            setBilling(null);
            setReadFailed(false);
            setAttempt((previous) => previous + 1);
          }}
        />
      </div>
    );
  }
  if (billing === null) {
    return (
      <div className="flex flex-col gap-(--spacing-4)">
        <NoticeRegion notice={notice} />
        <LoadingNotice locale={locale} />
      </div>
    );
  }

  const view = derivePlanUsageView({ deploymentMode: "saas", usage, billing });
  const subscription = billing.subscription;
  const periodStart = day(subscription.currentPeriodStart);
  const periodEnd = day(subscription.currentPeriodEnd);
  const graceUntil = day(subscription.graceUntil);

  if (view.kind === "self-hosted") return null;
  if (view.kind === "unlimited") {
    return (
      <div data-slot="plan-usage" className="flex flex-col gap-(--spacing-4)">
        <PlanHero
          locale={locale}
          planName={view.planName}
          status={subscription.status}
          subtitle={t(locale, "workspace.planUsageNoLimit")}
        />
        <UsageBreakdownCard locale={locale} usage={usage} view={view} />
      </div>
    );
  }

  const allowance = deriveAllowanceSummary(usage, billing);
  const metered = view.kind === "metered";
  const actions = deriveBillingActions({ view, subscription, catalog, canManage, checkoutOpen });
  const checkout = actions.checkout;
  const heroSubtitle =
    view.kind === "free"
      ? t(locale, "workspace.planUsageResetOn", { date: nextUtcMonthStart(usage.month) })
      : periodStart === null || periodEnd === null
        ? t(locale, "workspace.billingPeriodNone")
        : t(locale, "workspace.billingPeriodValue", { start: periodStart, end: periodEnd });

  return (
    <div data-slot="plan-usage" className="flex flex-col gap-(--spacing-4)">
      <PlanHero
        locale={locale}
        planName={view.planName}
        status={subscription.status}
        subtitle={heroSubtitle}
        actions={
          actions.portal ? (
            <div className="flex items-center gap-(--spacing-2)">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void send("portal")}
              >
                {t(locale, "workspace.billingManage")}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t(locale, "workspace.planUsageMoreActions")}
                    disabled={busy !== null}
                  >
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={busy !== null || !actions.cancel}
                    onSelect={() => void send("cancel")}
                  >
                    {t(locale, "workspace.billingCancel")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : checkout !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void send("checkout", checkout.planId)}
            >
              {t(locale, "workspace.billingSubscribeAction", {
                plan: checkout.planName,
                price: `$${(checkout.priceCents / 100).toFixed(2)}`,
              })}
            </Button>
          ) : undefined
        }
      />
      <NoticeRegion notice={notice} />
      {metered || allowance.exhausted || allowance.warning ? (
        <div className="flex flex-col gap-(--spacing-3)">
          {metered && subscription.paymentStatus === "past_due" ? (
            <PageNotice
              kind="warn"
              message={
                graceUntil === null
                  ? t(locale, "workspace.billingPastDueNoDate")
                  : t(locale, "workspace.billingPastDue", { date: graceUntil })
              }
            />
          ) : null}
          {metered && subscription.cancelAtPeriodEnd ? (
            <PageNotice
              kind="warn"
              message={
                periodEnd === null
                  ? t(locale, "workspace.billingCancelsNoDate")
                  : t(locale, "workspace.billingCancelsAt", { date: periodEnd })
              }
            />
          ) : null}
          {allowance.exhausted ? (
            <PageNotice kind="error" message={t(locale, "workspace.planUsageExhausted")} />
          ) : null}
          {allowance.warning && !allowance.exhausted ? (
            <PageNotice kind="warn" message={t(locale, "workspace.planUsageLowBalance")} />
          ) : null}
        </div>
      ) : null}
      <AllowanceCard locale={locale} allowance={allowance} />
      <UsageBreakdownCard locale={locale} usage={usage} view={view} />
      <RecordsCard locale={locale} billing={billing} />
    </div>
  );
}

function PlanHero({
  locale,
  planName,
  status,
  subtitle,
  actions,
}: {
  locale: Locale;
  planName: string;
  status: BillingRead["subscription"]["status"];
  subtitle: string;
  actions?: ReactNode;
}) {
  const face = STATUS_FACE[status];
  return (
    <GroupCard data-slot="plan-usage-hero">
      <GroupCardHeader
        title={planName}
        badge={
          <StatusBadge tone={face.tone} strength="soft">
            {t(locale, face.copy)}
          </StatusBadge>
        }
        summary={subtitle}
        actions={actions}
      />
    </GroupCard>
  );
}

function AllowanceCard({ locale, allowance }: { locale: Locale; allowance: AllowanceSummary }) {
  const heading = t(locale, "workspace.planUsageAllowanceHeading");
  const totalPercent = Math.round((allowance.usedFraction + allowance.reservedFraction) * 100);
  return (
    <GroupCard data-slot="plan-usage-allowance">
      <GroupCardHeader
        title={heading}
        actions={
          <strong className="whitespace-nowrap text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) font-(weight:--typo-heading-24-weight) tabular-nums text-(--text-primary)">
            {formatCreditMicros(allowance.availableMicros)}
          </strong>
        }
      />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-3)">
          <div
            role="progressbar"
            aria-label={heading}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={totalPercent}
            className="flex h-(--spacing-2) w-full overflow-hidden rounded-(--radius-pill) bg-(--surface-inset)"
          >
            {allowance.usedFraction > 0 ? (
              <span
                className="h-full bg-(--tone-accent-solid)"
                style={{ width: `${Math.round(allowance.usedFraction * 100)}%` }}
              />
            ) : null}
            {allowance.reservedFraction > 0 ? (
              <span
                className="h-full bg-(--tone-warn-solid)"
                style={{ width: `${Math.round(allowance.reservedFraction * 100)}%` }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-(--spacing-3)">
            <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) tabular-nums text-(--text-muted)">
              {t(locale, "workspace.planUsageUsedOfTotal", {
                used: creditNumber(allowance.usedMicros),
                total: creditNumber(allowance.totalMicros),
              })}
            </span>
            {allowance.reservedMicros > 0 ? (
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {t(locale, "workspace.planUsageReservedNote", {
                  amount: formatCreditMicros(allowance.reservedMicros),
                })}
              </span>
            ) : null}
          </div>
          {allowance.showComposition ? (
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) tabular-nums text-(--text-muted)">
              {t(locale, "workspace.planUsageComposition", {
                included: formatCreditMicros(allowance.includedMicros),
                extra: formatCreditMicros(allowance.extraMicros),
              })}
            </p>
          ) : null}
        </div>
      </GroupCardBody>
    </GroupCard>
  );
}

function UsageBreakdownCard({
  locale,
  usage,
  view,
}: {
  locale: Locale;
  usage: ReviewUsage;
  view: CommercialView;
}) {
  const model = deriveUsageBreakdown(view, usage);
  const sharedCopy = SHARED_STATUS_COPY[model.shared.status];
  return (
    <GroupCard data-slot="plan-usage-breakdown">
      <GroupCardHeader
        title={t(locale, "workspace.planUsageBreakdownHeading")}
        actions={model.showTooltip ? <AccountingTooltip locale={locale} /> : undefined}
      />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-3)">
          <div className="flex flex-col gap-(--spacing-1)">
            <div className="flex flex-wrap items-baseline gap-(--spacing-3)">
              <span className="text-sm font-medium text-(--text-primary)">
                {t(locale, "workspace.planUsageSharedLabel")}
              </span>
              <StatusBadge tone={model.shared.available ? "success" : "neutral"} strength="quiet">
                {t(locale, sharedCopy.statusKey)}
              </StatusBadge>
              <span className="ml-auto flex items-baseline gap-(--spacing-3) tabular-nums">
                {model.shared.count !== null ? (
                  <span className="text-sm text-(--text-muted)">
                    {t(locale, "workspace.planUsageReviewCount", { count: model.shared.count })}
                  </span>
                ) : null}
                {model.shared.creditsMicros !== null ? (
                  <strong className="text-sm text-(--text-primary)">
                    {formatCreditMicros(model.shared.creditsMicros)}
                  </strong>
                ) : null}
              </span>
            </div>
            {model.shared.showHint ? (
              <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {t(locale, sharedCopy.hintKey)}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline gap-(--spacing-3)">
            <span className="text-sm font-medium text-(--text-primary)">
              {t(locale, "workspace.planUsageOwnLabel")}
            </span>
            <span className="ml-auto flex items-baseline gap-(--spacing-3) tabular-nums">
              <span className="text-sm text-(--text-muted)">
                {t(locale, "workspace.planUsageReviewCount", { count: model.own.count })}
              </span>
              {model.own.creditsMicros !== null ? (
                <strong className="text-sm text-(--text-primary)">
                  {formatCreditMicros(model.own.creditsMicros)}
                </strong>
              ) : null}
            </span>
          </div>
        </div>
      </GroupCardBody>
    </GroupCard>
  );
}

function AccountingTooltip({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipId = useId();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onClick);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("click", onClick);
    };
  }, [open]);

  return (
    <div
      ref={wrapRef}
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (document.activeElement !== triggerRef.current) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="cursor-pointer border-0 bg-transparent p-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted) underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
        aria-describedby={open ? tooltipId : undefined}
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        {t(locale, "workspace.planUsageAccountingButton")}
      </button>
      {open ? (
        <div
          id={tooltipId}
          role="tooltip"
          className="absolute top-full right-0 z-10 mt-(--spacing-2) w-[min(20rem,75vw)] rounded-(--radius-control) border border-(--border-default) bg-(--surface-overlay) p-(--spacing-3) text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-primary) shadow-(--shadow-pop)"
        >
          {t(locale, "workspace.planUsageAccountingTooltip")}
        </div>
      ) : null}
    </div>
  );
}

function RecordsCard({ locale, billing }: { locale: Locale; billing: BillingRead }) {
  const pending = billing.pendingFreeGrant;
  return (
    <GroupCard data-slot="plan-usage-records">
      <GroupCardHeader title={t(locale, "workspace.planUsageRecordsHeading")} />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-4)">
          <div className="flex flex-col gap-(--spacing-2)">
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {t(locale, "workspace.billingLotsHeading")}
            </p>
            {billing.lots.length === 0 && pending === null ? (
              <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
                {t(locale, "workspace.billingLotsEmpty")}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col p-0">
                {pending !== null ? (
                  <li
                    data-slot="pending-free-grant"
                    className="flex flex-col gap-(--spacing-1) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                  >
                    <div className="flex flex-wrap items-baseline gap-(--spacing-3)">
                      <span className="text-sm text-(--text-primary)">
                        {t(locale, "workspace.billingPendingFreeGrant")}
                      </span>
                      <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                        {formatCreditMicros(pending.amountMicros)}
                      </span>
                      <span className="ml-auto text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                        {`${t(locale, "workspace.billingLotExpires")} ${day(pending.expiresAt) ?? pending.expiresAt}`}
                      </span>
                    </div>
                    <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                      {t(locale, "workspace.billingPendingFreeGrantHint")}
                    </p>
                  </li>
                ) : null}
                {billing.lots.map((lot) => (
                  <li
                    key={lot.id}
                    className="flex flex-wrap items-baseline gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                  >
                    <span className="text-sm text-(--text-primary)">
                      {t(locale, LOT_SOURCE_COPY[lot.source])}
                    </span>
                    <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                      {t(locale, "workspace.billingLotAmounts", {
                        remaining: creditNumber(lot.remainingMicros),
                        granted: creditNumber(lot.grantedMicros),
                      })}
                    </span>
                    <span className="ml-auto text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                      {`${t(locale, "workspace.billingLotExpires")} ${day(lot.expiresAt) ?? t(locale, "workspace.billingLotNever")}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex flex-col gap-(--spacing-2)">
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {t(locale, "workspace.billingLedgerHeading")}
            </p>
            <LedgerList locale={locale} />
          </div>
        </div>
      </GroupCardBody>
    </GroupCard>
  );
}

function LedgerList({ locale }: { locale: Locale }) {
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
      const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const data = await fetchJson(`${apiBase()}/api/billing/ledger${query}`);
      const parsed = parseBillingLedgerPage(data);
      if (parsed === null) throw new Error("invalid ledger page");
      if (mine !== generation.current) return;
      setItems((previous) => (append ? [...previous, ...parsed.items] : parsed.items));
      setNextCursor(parsed.nextCursor);
    } catch {
      if (mine !== generation.current) return;
      setError(t(locale, "common.loadFailed"));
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
            <span
              className="min-w-0 flex-1 truncate text-sm text-(--text-primary)"
              title={typeLabel}
            >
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
                className="basis-full truncate text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                title={lotLabel}
              >
                {lotLabel}
              </span>
            ) : null}
          </div>
        );
      }}
      loading={loading}
      loadingMore={loadingMore}
      hasMore={nextCursor !== null}
      onLoadMore={() => {
        if (loading || loadingMore || nextCursor === null) return;
        void fetchPage(nextCursor, true);
      }}
      error={error}
      onRetry={() => {
        const retry = retryRef.current;
        if (retry !== null) void fetchPage(retry.cursor, retry.append);
      }}
      emptyState={
        <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
          {t(locale, "workspace.billingLedgerEmpty")}
        </p>
      }
      ariaLabel={t(locale, "common.longList.navLabel")}
    />
  );
}
