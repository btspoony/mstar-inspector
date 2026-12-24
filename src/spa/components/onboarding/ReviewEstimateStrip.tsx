import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@design-system";
import { t, type Locale } from "../../../i18n";
import type { ReviewEstimates } from "../../pages/data";
import { creditPerReview, estimateTierRows } from "../../pages/onboarding-model";

type TierKey = "quick" | "standard" | "deep";

export function estimateTierLabel(locale: Locale, tier: TierKey): string {
  if (tier === "quick") return t(locale, "onboarding.tierQuick");
  if (tier === "standard") return t(locale, "onboarding.tierStandard");
  return t(locale, "onboarding.tierDeep");
}

export type ReviewEstimateStripProps = {
  locale: Locale;
  estimates: ReviewEstimates | null;
};

export function ReviewEstimateStrip({ locale, estimates }: ReviewEstimateStripProps) {
  if (estimates === null) return null;
  const rows = estimateTierRows(estimates);
  const rate = String(Number((estimates.byokRateBps / 100).toFixed(2)));

  return (
    <div
      data-slot="review-estimate-strip"
      data-variant="full"
      className="flex flex-col gap-4 rounded-xl border border-(--border-subtle) bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t(locale, "onboarding.compareStandardTitle")}</h3>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-sm border border-(--border-subtle) bg-(--surface-inset) p-3">
          <div className="text-xs font-medium text-muted-foreground">{t(locale, "onboarding.sharedColumn")}</div>
          <div className="mt-1 text-lg font-semibold">
            {t(locale, "onboarding.standardReviewsSummary", { count: estimates.shared.standard.reviews })}
          </div>
          <div className="text-xs text-muted-foreground">
            {t(locale, "onboarding.creditsPerReview", {
              cost: creditPerReview(estimates.shared.standard.costMicros),
            })}
          </div>
        </div>
        <div className="rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) p-3">
          <div className="text-xs font-medium text-(--tone-accent-fg)">
            {t(locale, "onboarding.byokColumnWithRate", { rate })}
          </div>
          <div className="mt-1 text-lg font-semibold">
            {t(locale, "onboarding.standardReviewsSummary", { count: estimates.byok.standard.reviews })}
          </div>
          <div className="text-xs text-muted-foreground">
            {t(locale, "onboarding.creditsPerReview", {
              cost: creditPerReview(estimates.byok.standard.costMicros),
            })}
          </div>
        </div>
      </div>
      <details data-slot="plan-estimate-breakdown">
        <summary className="cursor-pointer text-sm font-medium">
          {t(locale, "onboarding.planBreakdownSummary")}
        </summary>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t(locale, "onboarding.tierColumn")}</TableHead>
                <TableHead>{t(locale, "onboarding.sharedReviewsColumn")}</TableHead>
                <TableHead>{t(locale, "onboarding.byokReviewsColumn")}</TableHead>
                <TableHead>{t(locale, "onboarding.sharedCostColumn")}</TableHead>
                <TableHead>{t(locale, "onboarding.byokCostColumnWithRate", { rate })}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.tier} data-tier={row.tier}>
                  <TableCell className="font-medium">{estimateTierLabel(locale, row.tier)}</TableCell>
                  <TableCell>{row.shared.reviews}</TableCell>
                  <TableCell>{row.byok.reviews}</TableCell>
                  <TableCell>{t(locale, "onboarding.creditsPerReview", { cost: creditPerReview(row.shared.costMicros) })}</TableCell>
                  <TableCell>{t(locale, "onboarding.creditsPerReview", { cost: creditPerReview(row.byok.costMicros) })}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </details>
    </div>
  );
}
