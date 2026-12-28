import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
import { postJson } from "../api";
import type { SpaBoot } from "../boot";
import { GroupCard, GroupCardBody, GroupCardHeader } from "../components/GroupCard";
import { ReviewEstimateStrip } from "../components/onboarding/ReviewEstimateStrip";
import { ErrorState } from "../components/state/ErrorState";
import { workspaceRefOf } from "../routes";
import { apiBase } from "../workspace-base";
import {
  useOptionalWorkspaceBilling,
  useWorkspaceBillingResources,
} from "../workspace-billing";
import {
  formatCreditMicros,
  formatSignedCreditMicros,
  parseBillingHandoff,
  parseBillingReturnFrom,
  type BillingCatalogSnapshot,
  type BillingHandoffResponse,
  type BillingRead,
  type ReviewUsage,
  type SharedBotEligibility,
} from "./data";
import { LoadingNotice, NoticeRegion, PageNotice, type OpNotice } from "./PageNotice";
import {
  billingActionLabels,
  deriveAllowanceSummary,
  deriveBillingActions,
  deriveBillingReturnNotice,
  derivePlanUsageView,
  deriveUsageBreakdown,
  nextUtcMonthStart,
  readTopUpBaselineSnapshot,
  TOP_UP_POLL_INTERVAL_MS,
  TOP_UP_POLL_TIMEOUT_MS,
  topUpReturnPrNumber,
  type AllowanceSummary,
  type CommercialView,
} from "./workspace-plan-usage-model";

type BillingAction = "portal" | "cancel" | "checkout";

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
  rewriteReturnQuery(["tab", "from"]);
}

function stripForeignReturnQuery(): void {
  rewriteReturnQuery(["billing", "code", "tab", "from"]);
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

const day = (stamp: string | null): string | null => (stamp === null ? null : stamp.slice(0, 10));

const creditNumber = (micros: number): string => formatCreditMicros(micros).replace(/ Credits$/, "");

export function WorkspacePlanUsage({
  locale,
  deploymentMode,
  planId,
  canManage,
  workspaceName,
  workspaceRef,
}: {
  locale: Locale;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage: boolean;
  workspaceName?: string;
  workspaceRef?: string | null;
}) {
  const shared = useOptionalWorkspaceBilling();
  const basePath = apiBase();
  const commercial =
    deploymentMode !== "self-hosted" && planId != null && planId !== "unlimited";
  const local = useWorkspaceBillingResources({
    scopeKey: `page|${basePath}|${workspaceRef ?? ""}|${planId ?? ""}|${deploymentMode ?? ""}|${canManage ? 1 : 0}`,
    basePath,
    usageEnabled: shared === null || !shared.usageEnabled,
    billingEnabled: shared === null && commercial,
    waitForUsage: true,
  });
  const useSharedUsage = shared !== null && shared.usageEnabled;
  const usage = useSharedUsage ? shared.usage : local.usage;
  const usageFailed = useSharedUsage ? shared.usageFailed : local.usageFailed;
  const refreshUsage = useSharedUsage ? shared.refreshUsage : local.refreshUsage;
  const sharedReads = shared ?? local;
  const [initialNotice] = useState<OpNotice | null>(() =>
    deriveBillingReturnNotice(
      locale,
      new URLSearchParams(window.location.search).get("billing"),
      workspaceName,
    ),
  );
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [returnCapture] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      pathname: window.location.pathname,
      isTopUpComplete: params.get("billing") === "topup_complete",
      rawFrom: params.get("from"),
    };
  });

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const topUpReturnActive =
    returnCapture.isTopUpComplete && returnCapture.pathname === pathname;
  const currentWorkspaceRef =
    workspaceRefOf(pathname) ??
    (pathname === returnCapture.pathname ? (workspaceRef ?? shared?.workspaceRef ?? null) : null);
  const topUpReturnFrom = topUpReturnActive
    ? parseBillingReturnFrom(returnCapture.rawFrom, currentWorkspaceRef)
    : null;

  useLayoutEffect(() => {
    if (deploymentMode === "self-hosted") {
      stripBillingReturnQuery();
      return;
    }
    stripForeignReturnQuery();
    if (initialNotice === null) stripBillingReturnQuery();
  }, [initialNotice, deploymentMode]);

  if (usageFailed) {
    return (
      <ErrorState
        locale={locale}
        onRetry={() => {
          void refreshUsage();
        }}
      />
    );
  }
  if (usage === null) return <LoadingNotice locale={locale} />;
  if (deploymentMode === "self-hosted" || planId == null) {
    return <SelfHostedUsage locale={locale} usage={usage} />;
  }
  if (planId === "unlimited") {
    const view = derivePlanUsageView({ deploymentMode, planId, usage, billing: null });
    if (view.kind !== "unlimited") return <SelfHostedUsage locale={locale} usage={usage} />;
    return (
      <div data-slot="plan-usage" className="flex flex-col gap-(--spacing-4)">
        <PlanHero
          locale={locale}
          planName={view.planName}
          subtitle={t(locale, "workspace.planUsageNoLimit")}
        />
        <UsageBreakdownCard locale={locale} usage={usage} view={view} />
      </div>
    );
  }
  return (
    <SaasPlanUsage
      locale={locale}
      planId={planId}
      usage={usage}
      billing={sharedReads.billing}
      billingFailed={sharedReads.billingFailed}
      catalogSnapshot={sharedReads.catalog}
      catalogFailed={sharedReads.catalogFailed}
      refreshBilling={sharedReads.refreshBilling}
      refreshCatalog={sharedReads.refreshCatalog}
      canManage={canManage}
      initialNotice={initialNotice}
      workspaceName={workspaceName}
      onOpenTopUp={() => shared?.openModal()}
      topUpReturnActive={topUpReturnActive}
      topUpReturnFrom={topUpReturnFrom}
      returnWorkspaceRef={currentWorkspaceRef}
    />
  );
}

function TopUpReturnNotice({
  locale,
  workspaceRef,
  from,
  balanceMicros,
  refreshBilling,
}: {
  locale: Locale;
  workspaceRef: string | null;
  from: string | null;
  balanceMicros: number | null;
  refreshBilling: () => Promise<BillingRead | null>;
}) {
  const [phase, setPhase] = useState<"polling" | "arrived" | "pending">("polling");
  const [deltaMicros, setDeltaMicros] = useState<number | null>(null);
  const [initialBaseline] = useState(() => readTopUpBaselineSnapshot(workspaceRef));
  const baselineRef = useRef<number | null>(initialBaseline);

  useEffect(() => {
    if (phase === "arrived" || balanceMicros === null) return;
    if (baselineRef.current === null) {
      baselineRef.current = balanceMicros;
      return;
    }
    if (balanceMicros > baselineRef.current) {
      setDeltaMicros(balanceMicros - baselineRef.current);
      setPhase("arrived");
      void refreshBilling();
    }
  }, [balanceMicros, phase, refreshBilling]);

  useEffect(() => {
    if (phase !== "polling") return;
    let cancelled = false;
    let timer: number | undefined;
    let ticks = 0;
    const maxTicks = Math.floor(TOP_UP_POLL_TIMEOUT_MS / TOP_UP_POLL_INTERVAL_MS);

    const runTick = () => {
      if (cancelled) return;
      if (ticks >= maxTicks) {
        setPhase("pending");
        return;
      }
      ticks += 1;
      void refreshBilling().finally(() => {
        if (!cancelled) timer = window.setTimeout(runTick, TOP_UP_POLL_INTERVAL_MS);
      });
    };

    timer = window.setTimeout(runTick, TOP_UP_POLL_INTERVAL_MS);
    const deadline = window.setTimeout(() => {
      if (!cancelled) setPhase("pending");
    }, TOP_UP_POLL_TIMEOUT_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [phase, refreshBilling]);

  const prNumber = from === null ? null : topUpReturnPrNumber(from);
  const action = (
    <span className="flex flex-wrap items-center gap-(--spacing-2)">
      {from !== null ? (
        <Button
          type="button"
          size="sm"
          onClick={() => {
            window.history.pushState(null, "", from);
            window.dispatchEvent(new window.PopStateEvent("popstate"));
          }}
        >
          {prNumber !== null
            ? t(locale, "workspace.topUpReturnToPr", { number: prNumber })
            : t(locale, "workspace.topUpReturnBack")}
        </Button>
      ) : null}
      {phase === "pending" ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void refreshBilling()}
        >
          {t(locale, "workspace.topUpReturnRefresh")}
        </Button>
      ) : null}
    </span>
  );

  const message =
    phase === "arrived"
      ? t(locale, "workspace.topUpReturnArrived", {
          credits: formatSignedCreditMicros(deltaMicros ?? 0),
        })
      : phase === "pending"
        ? t(locale, "workspace.topUpReturnPending")
        : t(locale, "workspace.topUpReturnPolling", {
            seconds: TOP_UP_POLL_TIMEOUT_MS / 1000,
          });

  return (
    <div data-slot="topup-return-notice" data-state={phase}>
      <PageNotice kind={phase === "arrived" ? "success" : "warn"} message={message} action={action} />
    </div>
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
  planId,
  usage,
  billing,
  billingFailed,
  catalogSnapshot,
  catalogFailed,
  refreshBilling,
  refreshCatalog,
  canManage,
  initialNotice,
  workspaceName,
  onOpenTopUp,
  topUpReturnActive,
  topUpReturnFrom,
  returnWorkspaceRef,
}: {
  locale: Locale;
  planId: string;
  usage: ReviewUsage;
  billing: BillingRead | null;
  billingFailed: boolean;
  catalogSnapshot: BillingCatalogSnapshot | null;
  catalogFailed: boolean;
  refreshBilling: () => Promise<BillingRead | null>;
  refreshCatalog: () => Promise<BillingCatalogSnapshot | null>;
  canManage: boolean;
  initialNotice: OpNotice | null;
  workspaceName?: string;
  onOpenTopUp: () => void;
  topUpReturnActive: boolean;
  topUpReturnFrom: string | null;
  returnWorkspaceRef: string | null;
}) {
  const [busy, setBusy] = useState<BillingAction | null>(null);
  const [notice, setNotice] = useState<OpNotice | null>(initialNotice);
  const intentKeys = useRef(new Map<string, string>());

  useEffect(() => {
    if (initialNotice !== null) stripBillingReturnQuery();
  }, [initialNotice]);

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

  if (billingFailed) {
    return (
      <div className="flex flex-col gap-(--spacing-4)">
        <NoticeRegion notice={notice} />
        <ErrorState
          locale={locale}
          onRetry={() => {
            void refreshBilling();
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

  const view = derivePlanUsageView({ deploymentMode: "saas", planId, usage, billing });
  const subscription = billing.subscription;
  const periodStart = day(subscription.currentPeriodStart);
  const periodEnd = day(subscription.currentPeriodEnd);
  const graceUntil = day(subscription.graceUntil);

  if (view.kind !== "free" && view.kind !== "metered") return null;

  const allowance = deriveAllowanceSummary(usage, billing);
  const metered = view.kind === "metered";
  const actions = deriveBillingActions({
    view,
    subscription,
    catalog: catalogSnapshot?.plans ?? [],
    canManage,
    checkoutOpen:
      billing.billingConfigured === false ? false : (catalogSnapshot?.checkoutOpen ?? true),
  });
  const checkout = actions.checkout;
  const labels = billingActionLabels(locale, workspaceName, checkout);
  const advantageMultiple =
    usage.review_estimates != null && usage.review_estimates.shared.standard.reviews > 0
      ? Number(
          (
            usage.review_estimates.byok.standard.reviews / usage.review_estimates.shared.standard.reviews
          ).toFixed(2),
        )
      : null;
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
        pastDue={subscription.paymentStatus === "past_due"}
        eligibility={planId === "free" ? usage.shared_bot_eligibility : undefined}
        subtitle={heroSubtitle}
        actions={
          !canManage ? (
            <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {t(locale, "workspace.billingReadOnlyHint")}
            </span>
          ) : actions.portal ? (
            <div className="flex min-w-0 flex-wrap items-center gap-(--spacing-2)">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto max-w-full min-h-(--control-h-sm) whitespace-normal py-1"
                disabled={busy !== null}
                onClick={() => void send("portal")}
              >
                {labels.manage}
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
                    {labels.cancel}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : checkout !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto max-w-full min-h-(--control-h-sm) whitespace-normal py-1"
              disabled={busy !== null}
              onClick={() => void send("checkout", checkout.planId)}
            >
              {labels.checkout}
            </Button>
          ) : undefined
        }
      />
      {topUpReturnActive ? (
        <TopUpReturnNotice
          locale={locale}
          workspaceRef={returnWorkspaceRef}
          from={topUpReturnFrom}
          balanceMicros={billing.credits.balanceMicros}
          refreshBilling={refreshBilling}
        />
      ) : null}
      <NoticeRegion notice={notice} />
      {catalogFailed ? (
        <PageNotice
          kind="warn"
          message={t(locale, "workspace.billingCatalogLoadFailed")}
          action={
            <Button type="button" size="sm" variant="outline" onClick={() => void refreshCatalog()}>
              {t(locale, "common.retry")}
            </Button>
          }
        />
      ) : null}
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
          {allowance.exhausted || (allowance.warning && !allowance.exhausted) ? (
            <PageNotice
              kind={allowance.exhausted ? "error" : "warn"}
              message={t(
                locale,
                allowance.exhausted ? "workspace.planUsageExhausted" : "workspace.planUsageLowBalance",
              )}
              action={
                canManage ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={allowance.exhausted ? "default" : "outline"}
                    onClick={onOpenTopUp}
                  >
                    {t(locale, "workspace.topUpCta")}
                  </Button>
                ) : (
                  <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
                    {t(locale, "workspace.topUpAdminOnlyHint")}
                  </span>
                )
              }
            />
          ) : null}
        </div>
      ) : null}
      <AllowanceCard
        locale={locale}
        allowance={allowance}
        onOpenTopUp={onOpenTopUp}
        canManage={canManage}
      />
      {usage.review_estimates != null ? (
        <section
          data-slot="plan-usage-estimate"
          aria-label={t(locale, "workspace.planUsageEstimateHeading")}
          className="flex flex-col gap-(--spacing-4) rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
        >
          {advantageMultiple !== null ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-foreground">
                {t(locale, "workspace.planUsageEstimateHeading")}
              </span>
              <span
                data-slot="plan-usage-byok-advantage"
                className="inline-flex items-center rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) px-2 py-0.5 text-xs font-medium text-(--tone-accent-fg)"
              >
                {t(locale, "workspace.planUsageByokAdvantage", { multiple: advantageMultiple })}
              </span>
            </div>
          ) : null}
          <ReviewEstimateStrip locale={locale} estimates={usage.review_estimates} />
        </section>
      ) : null}
      <UsageBreakdownCard locale={locale} usage={usage} view={view} />
      <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
        {t(locale, "workspace.planUsageCompactNote")}
      </p>
    </div>
  );
}

function FreeEligibilityPill({
  locale,
  eligibility,
}: {
  locale: Locale;
  eligibility: SharedBotEligibility;
}) {
  let tone: StatusTone;
  let text: string;
  switch (eligibility.reason) {
    case "eligible":
      tone = "success";
      text = t(locale, "workspace.planUsageEligibilityEligible", { minDays: eligibility.minGithubAgeDays });
      break;
    case "account_too_new":
      tone = "danger";
      text = t(locale, "workspace.planUsageEligibilityTooNew", {
        minDays: eligibility.minGithubAgeDays,
        remainingDays: eligibility.remainingDays ?? "—",
      });
      break;
    case "account_age_unverified":
      tone = "warn";
      text = t(locale, "workspace.planUsageEligibilityUnverified");
      break;
    case "disabled_by_platform":
      tone = "neutral";
      text = t(locale, "workspace.planUsageEligibilityPaused");
      break;
    case "not_in_plan":
      tone = "neutral";
      text = t(locale, "workspace.usageNotInPlan");
      break;
  }
  return (
    <span data-slot="plan-usage-eligibility" className="inline-flex">
      <StatusBadge tone={tone} strength="soft">
        {text}
      </StatusBadge>
    </span>
  );
}

function PlanHero({
  locale,
  planName,
  status,
  pastDue = false,
  eligibility,
  subtitle,
  actions,
}: {
  locale: Locale;
  planName: string;
  status?: BillingRead["subscription"]["status"];
  pastDue?: boolean;
  eligibility?: SharedBotEligibility;
  subtitle: string;
  actions?: ReactNode;
}) {
  const face = status === undefined ? null : STATUS_FACE[status];
  return (
    <GroupCard data-slot="plan-usage-hero">
      <GroupCardHeader
        title={planName}
        badge={
          <>
            {pastDue ? (
              <StatusBadge tone="danger" strength="soft">
                {t(locale, "workspace.billingStatusPastDue")}
              </StatusBadge>
            ) : face !== null ? (
              <StatusBadge tone={face.tone} strength="soft">
                {t(locale, face.copy)}
              </StatusBadge>
            ) : null}
            {eligibility !== undefined ? (
              <FreeEligibilityPill locale={locale} eligibility={eligibility} />
            ) : null}
          </>
        }
        summary={subtitle}
        actions={actions}
      />
    </GroupCard>
  );
}

function AllowanceCard({
  locale,
  allowance,
  onOpenTopUp,
  canManage,
}: {
  locale: Locale;
  allowance: AllowanceSummary;
  onOpenTopUp: () => void;
  canManage: boolean;
}) {
  const heading = t(locale, "workspace.planUsageAllowanceHeading");
  const totalPercent = Math.round((allowance.usedFraction + allowance.reservedFraction) * 100);
  return (
    <GroupCard data-slot="plan-usage-allowance">
      <GroupCardHeader
        title={heading}
        actions={
          <div className="flex w-full flex-wrap items-center justify-between gap-(--spacing-3) sm:w-auto sm:justify-end">
            <strong className="whitespace-nowrap text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) font-(weight:--typo-heading-24-weight) tabular-nums text-(--text-primary)">
              {formatCreditMicros(allowance.availableMicros)}
            </strong>
            {canManage ? (
              <Button
                type="button"
                size="sm"
                variant={allowance.exhausted || allowance.warning ? "default" : "outline"}
                onClick={onOpenTopUp}
              >
                {t(locale, "workspace.topUpCta")}
              </Button>
            ) : null}
          </div>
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
                className="h-full bg-(--tone-accent-fg)"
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
        actions={
          model.showTooltip ? (
            <AccountingTooltip locale={locale} free={view.kind === "free"} />
          ) : undefined
        }
      />
      <GroupCardBody>
        <div className="flex flex-col gap-(--spacing-3)">
          {view.kind === "free" && !model.shared.available ? null : (
          <div data-slot="plan-usage-breakdown-shared" className="flex flex-col gap-(--spacing-1)">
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
          )}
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

function AccountingTooltip({ locale, free }: { locale: Locale; free?: boolean }) {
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
          {t(locale, free ? "workspace.planUsageAccountingTooltipFree" : "workspace.planUsageAccountingTooltip")}
        </div>
      ) : null}
    </div>
  );
}
