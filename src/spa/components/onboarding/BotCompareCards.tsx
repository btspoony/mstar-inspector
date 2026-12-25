import { Button, cn } from "@design-system";
import type { KeyboardEvent } from "react";
import { t, type Locale } from "../../../i18n";
import type { ReviewEstimates, SharedBotEligibility } from "../../pages/data";
import { effectiveMultiplier } from "../../pages/credits";
import {
  creditPerReview,
  estimateTierRows,
  resolveSpendableCreditsDisplay,
  reviewMultiple,
  type BotChoice,
} from "../../pages/onboarding-model";
import { useOptionalWorkspaceBilling } from "../../workspace-billing";
import { estimateTierLabel } from "./ReviewEstimateStrip";

export type BotCompareCardsProps = {
  locale: Locale;
  base: string;
  eligibility: SharedBotEligibility;
  estimates: ReviewEstimates | null;
  spendableCreditMicros?: number | null;
  selected: BotChoice;
  onSelect: (choice: BotChoice) => void;
  readOnly: boolean;
  existingByokBot?: { id: string; name: string } | null;
  existingByokSelected?: boolean;
  existingByokShowNewForm?: boolean;
  sharedBotName?: string;
  sharedBotMultiplier?: number | null;
  onUseExistingByok?: () => void;
  onToggleExistingByokNew?: () => void;
  onUpgrade?: () => void;
  onReverify?: () => void;
  /** Only Free plans show the shared-Credits depletion hint. Fail-closed: defaults to false. */
  showFreeHint?: boolean;
  /** Self-hosted renders the own-Bot card only — never a shared card, estimates or Free hint. */
  selfHosted?: boolean;
};

export function ExistingByokRow({
  locale,
  bot,
  readOnly,
  onUse,
  selected,
  onToggleNew,
  showNewForm,
}: {
  locale: Locale;
  bot: { id: string; name: string };
  readOnly: boolean;
  onUse?: () => void;
  selected?: boolean;
  onToggleNew?: () => void;
  showNewForm?: boolean;
}) {
  return (
    <div
      data-slot="existing-byok-row"
      className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-(--border-subtle) bg-(--surface-inset) p-3 text-xs"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone="accent">{t(locale, "onboarding.readyLabel")}</Pill>
        <strong className="font-medium">{bot.name}</strong>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={selected ? "default" : "outline"}
          data-slot="use-existing-byok"
          disabled={readOnly}
          onClick={() => {
            if (!readOnly) onUse?.();
          }}
        >
          {selected ? t(locale, "onboarding.selectedLabel") : t(locale, "onboarding.useExistingByok")}
        </Button>
        {onToggleNew !== undefined ? (
          <Button
            type="button"
            size="sm"
            variant="link"
            data-slot="toggle-new-byok-form"
            disabled={readOnly}
            onClick={() => {
              if (!readOnly) onToggleNew();
            }}
          >
            {showNewForm ? t(locale, "onboarding.hideNewByok") : t(locale, "onboarding.createNewByok")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function CardEstimateBox({
  locale,
  estimates,
  credits,
  kind,
}: {
  locale: Locale;
  estimates: ReviewEstimates;
  credits: string;
  kind: "shared" | "byok";
}) {
  const standard = estimates[kind].standard;
  const cost = creditPerReview(standard.costMicros);
  const rate = String(Number((estimates.byokRateBps / 100).toFixed(2)));
  return (
    <div
      data-slot="review-estimate-strip"
      data-variant="card"
      className="flex flex-col gap-2 rounded-sm border border-(--border-subtle) bg-(--surface-inset) p-3 text-sm"
    >
      <strong className="text-lg font-semibold text-foreground">
        {t(locale, "onboarding.standardReviewsSummary", { count: standard.reviews })}
      </strong>
      <span className="text-xs text-muted-foreground">
        {t(locale, kind === "byok" ? "onboarding.estimateBoxSubByok" : "onboarding.estimateBoxSub", {
          credits,
          cost,
          rate,
        })}
      </span>
      <details className="text-xs" onClick={(event) => event.stopPropagation()}>
        <summary className="cursor-pointer font-medium text-(--tone-accent-fg)">
          {t(locale, "onboarding.breakdownSummary")}
        </summary>
        <ul className="mt-2 flex flex-col gap-1">
          {estimateTierRows(estimates).map((row) => (
            <li key={row.tier} data-tier={row.tier} className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{estimateTierLabel(locale, row.tier)}</span>
              <span>
                {t(locale, "onboarding.reviewsCount", { count: row[kind].reviews })} ·{" "}
                {t(locale, "onboarding.creditsPerReview", { cost: creditPerReview(row[kind].costMicros) })}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function cardClass(active: boolean, disabled: boolean): string {
  return cn(
    "flex flex-col gap-3 rounded-xl p-4 transition-colors outline-none focus-visible:border-(--tone-accent-solid)",
    active
      ? "border border-(--tone-accent-solid) bg-(--tone-accent-bg)"
      : "border border-(--border-subtle) bg-card",
    disabled ? "cursor-not-allowed" : "cursor-pointer",
  );
}

function activateOnKey(event: KeyboardEvent<HTMLDivElement>, disabled: boolean, action: () => void) {
  if (disabled) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

function Pill({
  tone,
  children,
}: {
  tone: "accent" | "warn" | "danger" | "neutral";
  children: React.ReactNode;
}) {
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex items-center rounded-sm px-2 py-0.5 text-xs font-medium",
        tone === "accent"
          ? "border border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--tone-accent-fg)"
          : tone === "warn"
            ? "border border-(--tone-warn-border) bg-(--tone-warn-bg) text-(--tone-warn-fg)"
            : tone === "danger"
              ? "border border-(--tone-danger-border) bg-(--tone-danger-bg) text-(--tone-danger-fg)"
              : "border border-(--border-subtle) bg-(--surface-inset) text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

export function BotCompareCards({
  locale,
  eligibility,
  estimates,
  spendableCreditMicros = null,
  selected,
  onSelect,
  readOnly,
  existingByokBot,
  existingByokSelected,
  existingByokShowNewForm,
  sharedBotName,
  sharedBotMultiplier,
  onUseExistingByok,
  onToggleExistingByokNew,
  onUpgrade,
  onReverify,
  showFreeHint = false,
  selfHosted = false,
}: BotCompareCardsProps) {
  const billing = useOptionalWorkspaceBilling();
  const billingBalanceMicros =
    billing?.billing?.credits !== undefined
      ? Math.max(0, billing.billing.credits.balanceMicros - billing.billing.credits.reservedMicros)
      : null;
  const creditsDisplay =
    !selfHosted && estimates !== null
      ? resolveSpendableCreditsDisplay({
          spendableCreditMicros,
          billingBalanceMicros,
          estimates,
        })
      : null;
  const sharedLocked = !eligibility.allowed;
  const sharedDisabled = readOnly || sharedLocked;
  const advantage = !selfHosted && estimates !== null ? reviewMultiple(estimates).advantage : null;
  const currentAge = eligibility.currentAccountAgeDays ?? 0;
  const remainingDays = eligibility.remainingDays ?? "—";

  return (
    <div
      role="radiogroup"
      aria-label={t(locale, "onboarding.botChoiceLabel")}
      className={cn("grid gap-4", selfHosted ? "grid-cols-1" : "md:grid-cols-2")}
    >
      {!selfHosted ? (
      <div
        data-slot="shared-card"
        className={cardClass(selected === "shared" && !sharedLocked, sharedDisabled)}
      >
        <div
          role="radio"
          data-choice="shared"
          aria-checked={selected === "shared"}
          aria-disabled={sharedDisabled}
          tabIndex={sharedDisabled ? -1 : 0}
          onClick={() => {
            if (!sharedDisabled) onSelect("shared");
          }}
          onKeyDown={(event) => activateOnKey(event, sharedDisabled, () => onSelect("shared"))}
          className="flex flex-col gap-3 outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
        >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{sharedBotName ?? t(locale, "onboarding.sharedBotTitle")}</h3>
          {eligibility.allowed ? (
            <Pill tone="accent">{t(locale, "onboarding.sharedRecommended")}</Pill>
          ) : eligibility.reason === "account_too_new" ? (
            <Pill tone="danger">
              {t(locale, "onboarding.accountTooNewBadge", { minDays: eligibility.minGithubAgeDays })}
            </Pill>
          ) : eligibility.reason === "account_age_unverified" ? (
            <Pill tone="warn">{t(locale, "onboarding.accountAgeUnverifiedBadge")}</Pill>
          ) : eligibility.reason === "disabled_by_platform" ? (
            <Pill tone="neutral">{t(locale, "onboarding.pausedByPlatformBadge")}</Pill>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          {sharedBotMultiplier !== null && sharedBotMultiplier !== undefined ? (
            <>
              <span data-slot="shared-multiplier" className="tabular-nums">
                ×{effectiveMultiplier("shared", sharedBotMultiplier)}
              </span>
              {" · "}
            </>
          ) : null}
          {t(locale, "onboarding.sharedBotSubtitle")}
        </p>

        {!selfHosted && estimates !== null && creditsDisplay !== null ? (
          <CardEstimateBox locale={locale} estimates={estimates} credits={creditsDisplay} kind="shared" />
        ) : null}
        {showFreeHint && eligibility.allowed && estimates !== null && creditsDisplay !== null ? (
          <div
            data-slot="free-honest-hint"
            className="rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) p-3 text-xs text-(--tone-warn-fg)"
          >
            {t(locale, "onboarding.freeSharedCreditsHint", {
              credits: creditsDisplay,
              shared: estimates.shared.standard.reviews,
            })}
          </div>
        ) : null}

        </div>
        {!eligibility.allowed ? (
          <div
            data-slot="shared-lock-callout"
            className="flex flex-col items-start gap-2 rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) p-3 text-xs text-(--tone-warn-fg)"
          >
            {eligibility.reason === "account_too_new" ? (
              <>
                <p>
                  {t(locale, "onboarding.accountTooNewReason", {
                    minDays: eligibility.minGithubAgeDays,
                    currentDays: currentAge,
                    remainingDays,
                  })}
                </p>
                <Button
                  type="button"
                  size="sm"
                  data-slot="upgrade-pro"
                  disabled={readOnly}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!readOnly) onUpgrade?.();
                  }}
                >
                  {t(locale, "onboarding.upgradePro")}
                </Button>
              </>
            ) : eligibility.reason === "account_age_unverified" ? (
              <>
                <p>{t(locale, "onboarding.accountAgeUnverifiedReason")}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={readOnly}
                  onClick={() => {
                    if (!readOnly) onReverify?.();
                  }}
                >
                  {t(locale, "onboarding.reverifyGithub")}
                </Button>
              </>
            ) : eligibility.reason === "disabled_by_platform" ? (
              <p>{t(locale, "onboarding.disabledByPlatformReason")}</p>
            ) : (
              <p>{t(locale, "onboarding.sharedLockedGeneric")}</p>
            )}
          </div>
        ) : null}
      </div>
      ) : null}

      <div
        data-slot={selfHosted ? "own-bot-card-frame" : "byok-card"}
        className={cardClass(selected === "byok", readOnly)}
      >
        <div
          role="radio"
          data-choice="byok"
          data-bot="byok"
          data-slot={selfHosted ? "own-bot-card" : undefined}
          aria-checked={selected === "byok"}
          aria-disabled={readOnly}
          tabIndex={readOnly ? -1 : 0}
          onClick={() => {
            if (!readOnly) onSelect("byok");
          }}
          onKeyDown={(event) => activateOnKey(event, readOnly, () => onSelect("byok"))}
          className="flex flex-col gap-3 outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {t(locale, selfHosted ? "onboarding.byokBotTitleSelfHosted" : "onboarding.byokBotTitle")}
            </h3>
            {advantage !== null ? (
              <span
                data-slot="byok-advantage-badge"
                className="inline-flex items-center rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) px-2 py-0.5 text-xs font-medium text-(--tone-accent-fg)"
              >
                {t(locale, "onboarding.advantageBadge", { multiple: Number(advantage.toFixed(2)) })}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{t(locale, "onboarding.byokBotSubtitle")}</p>

          {!selfHosted && estimates !== null && creditsDisplay !== null ? (
            <CardEstimateBox locale={locale} estimates={estimates} credits={creditsDisplay} kind="byok" />
          ) : null}
        </div>

        {selected === "byok" && existingByokBot ? (
          <ExistingByokRow
            locale={locale}
            bot={existingByokBot}
            readOnly={readOnly}
            onUse={onUseExistingByok}
            selected={existingByokSelected}
            showNewForm={existingByokShowNewForm}
            onToggleNew={onToggleExistingByokNew}
          />
        ) : null}
      </div>
    </div>
  );
}
