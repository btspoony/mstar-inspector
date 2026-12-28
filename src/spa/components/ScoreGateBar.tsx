import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { StatusBadge, cn } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { PullRequestLatestReview } from "../pages/data";
import { reviewAttribution, verdictTone } from "../pages/pullRequestDetailModel";

export const GATE_FLOOR_SCORE = 80;

const DIMENSION_ITEMS: ReadonlyArray<{ key: string; labelKey: DictionaryKey }> = [
  { key: "correctness", labelKey: "pullRequests.dimensionCorrectness" },
  { key: "security_contracts", labelKey: "pullRequests.dimensionSecurityContracts" },
  { key: "spec_alignment", labelKey: "pullRequests.dimensionSpecAlignment" },
  { key: "verification_hygiene", labelKey: "pullRequests.dimensionVerificationHygiene" },
];

function localizedVerdictLabel(locale: Locale, verdict: string): string {
  switch (verdict.trim().toLowerCase()) {
    case "ship it":
      return t(locale, "pullRequests.verdictShipIt");
    case "needs fixes":
    case "needs-fixes":
      return t(locale, "pullRequests.verdictNeedsFixes");
    case "blocked":
      return t(locale, "pullRequests.verdictBlocked");
    case "incomplete":
      return t(locale, "pullRequests.verdictIncomplete");
    default:
      return verdict;
  }
}

function confidenceLabel(locale: Locale, review: PullRequestLatestReview): string | null {
  const pct =
    typeof review.confidence_pct === "number" && Number.isFinite(review.confidence_pct)
      ? review.confidence_pct
      : null;
  const rawTier = typeof review.confidence_tier === "string" ? review.confidence_tier.trim() : "";
  const normalized = rawTier.toLowerCase();
  const tier =
    rawTier === ""
      ? ""
      : normalized === "high"
        ? t(locale, "pullRequests.confidenceTierHigh")
        : normalized === "mid" || normalized === "medium"
          ? t(locale, "pullRequests.confidenceTierMid")
          : normalized === "low"
            ? t(locale, "pullRequests.confidenceTierLow")
            : rawTier;
  if (pct === null && tier === "") return null;
  if (pct === null) return tier;
  return tier === "" ? `${pct}%` : `${tier} · ${pct}%`;
}

function scoreBand(score: number): {
  text: string;
  fill: string;
  badgeTone: "success" | "warn" | "danger";
} {
  if (score >= GATE_FLOOR_SCORE) {
    return { text: "text-(--tone-success-fg)", fill: "bg-(--chart-2)", badgeTone: "success" };
  }
  if (score >= 60) {
    return { text: "text-(--tone-warn-fg)", fill: "bg-(--chart-3)", badgeTone: "warn" };
  }
  return { text: "text-(--tone-danger-fg)", fill: "bg-(--chart-4)", badgeTone: "danger" };
}

/**
 * PR detail hero gate strip: renders the real `latest_review.score` with an 80
 * gate floor marker when the backend provides one, and falls back to a Dawn
 * Brass verdict summary strip for pre-Scoring V2 payloads. Never invents scores
 * and never synthesizes review-round toggles the payload does not carry.
 */
export function ScoreGateBar({
  locale,
  review,
}: {
  locale: Locale;
  review: PullRequestLatestReview | null;
}) {
  const [dimensionsOpen, setDimensionsOpen] = useState(true);
  const panelId = useId();
  const rawScore = review?.score;
  const hasScore =
    typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 100;
  const verdict = review?.verdict ?? "";
  const verdictLabel = verdict === "" ? t(locale, "pullRequests.noVerdict") : localizedVerdictLabel(locale, verdict);

  if (!hasScore || rawScore === undefined || review === null) {
    const attribution = review === null ? "" : reviewAttribution(locale, review);
    return (
      <section
        data-slot="verdict-summary"
        className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-(--border-subtle) bg-(--surface-card) px-4 py-3"
      >
        <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) uppercase text-(--text-faint)">
          {t(locale, "pullRequests.verdictSummary")}
        </span>
        <StatusBadge tone={verdict === "" ? "neutral" : verdictTone(verdict)}>
          {verdictLabel}
        </StatusBadge>
        {attribution === "" ? null : (
          <span className="font-mono text-xs text-(--text-muted)">{attribution}</span>
        )}
      </section>
    );
  }

  const score = rawScore;
  const clamped = Math.max(0, Math.min(100, score));
  const band = scoreBand(score);
  const confidence = confidenceLabel(locale, review);
  const dimensions = review.dimensions ?? null;
  const dimensionItems =
    dimensions === null ? [] : DIMENSION_ITEMS.filter((item) => dimensions[item.key] !== undefined);
  const calibration =
    review.calibration_status === "beta"
      ? t(locale, "pullRequests.calibrationBeta")
      : review.calibration_status === "calibrated"
        ? t(locale, "pullRequests.calibrationCalibrated")
        : null;

  return (
    <section
      data-slot="score-gate-bar"
      aria-label={t(locale, "pullRequests.scoreLabel")}
      className="flex flex-col gap-3 rounded-xl border border-(--border-default) bg-(--surface-card) p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span
            data-slot="score-gate-value"
            className={cn("font-mono text-4xl font-bold leading-none tabular-nums", band.text)}
          >
            {score}
          </span>
          <span className="font-mono text-sm text-(--text-muted)">/ 100</span>
          <StatusBadge tone={score >= GATE_FLOOR_SCORE ? "success" : "warn"}>
            {t(locale, score >= GATE_FLOOR_SCORE ? "pullRequests.gateAbove" : "pullRequests.gateBelow")}
          </StatusBadge>
          {verdict === "" ? null : (
            <StatusBadge tone={verdictTone(verdict)}>{verdictLabel}</StatusBadge>
          )}
        </div>
        {confidence === null && calibration === null ? null : (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {confidence === null ? null : (
              <span
                data-slot="score-confidence"
                title={t(locale, "pullRequests.confidenceLabel")}
                className="inline-flex items-center gap-1 rounded-full border border-(--border-subtle) bg-(--surface-recessed) px-2.5 py-0.5 font-medium text-(--text-secondary) tabular-nums"
              >
                <span className="text-(--text-faint)">{t(locale, "pullRequests.confidenceLabel")}</span>
                {confidence}
              </span>
            )}
            {calibration === null ? null : (
              <span
                data-slot="score-calibration"
                className="inline-flex items-center rounded-full border border-(--border-subtle) px-2 py-0.5 text-(--text-muted)"
              >
                {calibration}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="relative pt-5">
        <span
          aria-hidden="true"
          className="absolute top-0 -translate-x-1/2 whitespace-nowrap font-mono text-xs font-medium text-(--text-secondary)"
          style={{ left: `${GATE_FLOOR_SCORE}%` }}
        >
          {t(locale, "pullRequests.gateFloor")}
        </span>
        <div
          data-slot="score-gate-track"
          role="progressbar"
          aria-label={t(locale, "pullRequests.scoreLabel")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={score}
          className="relative h-2.5 rounded-full border border-(--border-subtle) bg-(--surface-recessed)"
        >
          <div
            data-slot="score-gate-fill"
            className={cn("h-full rounded-full transition-[width]", band.fill)}
            style={{ width: `${clamped}%` }}
          />
          <span
            data-slot="score-gate-floor"
            aria-hidden="true"
            className="absolute -top-1.5 -bottom-1.5 w-0.5 bg-(--text-primary)"
            style={{ left: `${GATE_FLOOR_SCORE}%` }}
          />
        </div>
        <div
          aria-hidden="true"
          className="mt-2 flex justify-between font-mono text-xs text-(--text-faint) tabular-nums"
        >
          <span>0</span>
          <span>25</span>
          <span>50</span>
          <span>80</span>
          <span>100</span>
        </div>
      </div>

      {dimensionItems.length === 0 ? null : (
        <div data-slot="score-dimensions" className="border-t border-(--border-subtle) pt-2">
          <button
            type="button"
            data-slot="score-dimensions-toggle"
            aria-expanded={dimensionsOpen}
            aria-controls={panelId}
            onClick={() => setDimensionsOpen((open) => !open)}
            className="flex w-full items-center justify-between py-2 text-sm font-medium text-(--text-primary)"
          >
            <span>{t(locale, "pullRequests.scoringScorecard")}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn("size-4 text-(--text-muted) transition-transform", !dimensionsOpen && "-rotate-90")}
            />
          </button>
          <div
            id={panelId}
            hidden={!dimensionsOpen}
            className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2 lg:grid-cols-4"
          >
            {dimensionItems.map((item) => {
              const dimension = dimensions?.[item.key];
              if (dimension === undefined) return null;
              const na = dimension.score === null || dimension.applicable === false;
              const value = dimension.score ?? 0;
              return (
                <div
                  key={item.key}
                  data-slot="score-dimension"
                  data-dimension={item.key}
                  className="flex flex-col gap-1.5 rounded-md border border-(--border-subtle) bg-(--surface-recessed) p-3"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-(--text-secondary)">
                    <span className="font-medium">{t(locale, item.labelKey)}</span>
                    {dimension.weight === undefined ? null : (
                      <span className="font-mono tabular-nums text-(--text-faint)">{dimension.weight}%</span>
                    )}
                  </div>
                  <div
                    data-slot="score-dimension-value"
                    className="font-mono text-base font-semibold tabular-nums text-(--text-primary)"
                  >
                    {na ? t(locale, "pullRequests.dimensionNA") : dimension.score}
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-(--surface-page)">
                    <div
                      className="h-full rounded-full bg-(--chart-1)"
                      style={{ width: `${na ? 0 : Math.max(0, Math.min(100, value))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
