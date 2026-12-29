import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { StatusBadge, cn } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { PullRequestLatestReview, PullRequestScoreFactor } from "../pages/data";
import {
  parseCapsList,
  reviewAttribution,
  verdictTone,
} from "../pages/pullRequestDetailModel";

export const GATE_FLOOR_SCORE = 80;

const SHEEN_BACKGROUND =
  "radial-gradient(600px 150px at 16% 0%, color-mix(in srgb, var(--tone-accent-fg) 12%, transparent), transparent 72%), radial-gradient(380px 120px at 88% 0%, color-mix(in srgb, var(--brand-mark-gold) 9%, transparent), transparent 70%)";

const SCALE_TICKS = [0, 25, 50, 80, 100] as const;

const DIMENSION_ITEMS: ReadonlyArray<{ key: string; labelKey: DictionaryKey }> = [
  { key: "correctness", labelKey: "pullRequests.dimensionCorrectness" },
  { key: "security_contracts", labelKey: "pullRequests.dimensionSecurityContracts" },
  { key: "spec_alignment", labelKey: "pullRequests.dimensionSpecAlignment" },
  { key: "verification_hygiene", labelKey: "pullRequests.dimensionVerificationHygiene" },
];

const FACTOR_LABEL_KEYS: Record<string, DictionaryKey> = {
  "must-fix-finding": "pullRequests.factorLabels.mustFixFinding",
  "should-fix-finding": "pullRequests.factorLabels.shouldFixFinding",
  "may-fix-finding": "pullRequests.factorLabels.mayFixFinding",
  "nit-finding": "pullRequests.factorLabels.nitFinding",
  "revalidation-leftover": "pullRequests.factorLabels.revalidationLeftover",
  "unmet-ac-unsafe": "pullRequests.factorLabels.unmetAcUnsafe",
  "unmet-ac-safe": "pullRequests.factorLabels.unmetAcSafe",
  "unmet-ac-non-code": "pullRequests.factorLabels.unmetAcNonCode",
  "ci-failing": "pullRequests.factorLabels.ciFailing",
  "ci-pending": "pullRequests.factorLabels.ciPending",
  "ci-missing": "pullRequests.factorLabels.ciMissing",
  "oversized-change": "pullRequests.factorLabels.oversizedChange",
  "large-change": "pullRequests.factorLabels.largeChange",
  "test-defect": "pullRequests.factorLabels.testDefect",
};

const CAP_LABEL_KEYS: Record<string, DictionaryKey> = {
  "incomplete-verdict": "pullRequests.capLabels.incompleteVerdict",
  "partial-seat-coverage": "pullRequests.capLabels.partialSeatCoverage",
  "truncated-scopes": "pullRequests.capLabels.truncatedScopes",
  "context-incomplete": "pullRequests.capLabels.contextIncomplete",
  "quick-depth": "pullRequests.capLabels.quickDepth",
  "high-risk-unverified": "pullRequests.capLabels.highRiskUnverified",
};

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

function factorShortText(locale: Locale, factor: PullRequestScoreFactor): string | null {
  if (typeof factor === "string") {
    const code = factor.trim();
    if (code === "") return null;
    const key = FACTOR_LABEL_KEYS[code];
    return key === undefined ? code : t(locale, key);
  }
  if (typeof factor !== "object" || factor === null) return null;
  const record = factor as Record<string, unknown>;
  const codeCandidate = [record.code, record.key, record.id, record.type].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  const code = codeCandidate?.trim() ?? "";
  if (code !== "" && FACTOR_LABEL_KEYS[code] !== undefined) return t(locale, FACTOR_LABEL_KEYS[code]!);
  const textCandidate = [record.label, record.text, record.summary, record.message, record.title].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (textCandidate !== undefined) return textCandidate.trim();
  return code === "" ? null : code;
}

function reviewCapsRaw(review: PullRequestLatestReview): unknown {
  const direct = parseCapsList(review.caps);
  if (direct.length > 0) return direct;
  const tallyRaw = (review as unknown as Record<string, unknown>).tally;
  let tally: unknown = tallyRaw;
  if (typeof tallyRaw === "string") {
    try {
      tally = JSON.parse(tallyRaw);
    } catch {
      return null;
    }
  }
  if (typeof tally === "object" && tally !== null && "caps" in tally) {
    return (tally as Record<string, unknown>).caps;
  }
  return null;
}

function scoreBand(score: number, gate: number): {
  text: string;
  fill: string;
} {
  if (score >= gate) {
    return { text: "text-(--tone-success-fg)", fill: "bg-(--chart-2)" };
  }
  if (score >= 60) {
    return { text: "text-(--tone-warn-fg)", fill: "bg-(--chart-3)" };
  }
  return { text: "text-(--tone-danger-fg)", fill: "bg-(--chart-4)" };
}

function dimensionBarClass(score: number, na: boolean, gate: number): string {
  if (na) return "bg-(--text-faint)";
  if (score >= gate) return "bg-(--chart-2)";
  if (score >= 60) return "bg-(--chart-5)";
  if (score >= 40) return "bg-(--chart-3)";
  return "bg-(--chart-4)";
}

/**
 * PR detail hero gate strip (p1 `.gt` + Dawn Brass dual radial sheen) followed
 * by the standalone `.pn` Scoring V2 4-dimension scorecard. Single-score row:
 * confidence, calibration and sufficiency caps live in the collapsible panel's
 * bottom metadata row. Never invents scores or synthesizes round switches.
 */
export function ScoreGateBar({
  locale,
  review,
  gateMinScore,
}: {
  locale: Locale;
  review: PullRequestLatestReview | null;
  gateMinScore?: number | null;
}) {
  const [dimensionsOpen, setDimensionsOpen] = useState(true);
  const panelId = useId();
  const gate =
    typeof gateMinScore === "number" &&
    Number.isFinite(gateMinScore) &&
    gateMinScore >= 0 &&
    gateMinScore <= 100
      ? gateMinScore
      : GATE_FLOOR_SCORE;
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
        style={{ backgroundImage: SHEEN_BACKGROUND }}
        className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-(--radius-container) border border-(--border-default) bg-(--surface-card) px-4 py-3"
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
  const band = scoreBand(score, gate);
  const passed = score >= gate;
  const confidence = confidenceLabel(locale, review);
  const dimensions = review.dimensions ?? null;
  const dimensionItems =
    dimensions === null ? [] : DIMENSION_ITEMS.filter((item) => dimensions[item.key] !== undefined);
  const calibration =
    review.calibration_status === "beta"
      ? t(locale, "pullRequests.calibrationBeta")
      : review.calibration_status === "calibrated"
        ? t(locale, "pullRequests.calibrationCalibrated")
        : typeof review.calibration_status === "string" && review.calibration_status.trim() !== ""
          ? review.calibration_status
          : null;
  const capLabels = parseCapsList(reviewCapsRaw(review)).map((code) =>
    CAP_LABEL_KEYS[code] === undefined ? code : t(locale, CAP_LABEL_KEYS[code]!),
  );
  const hasMeta = confidence !== null || calibration !== null || capLabels.length > 0;

  return (
    <div className="flex flex-col gap-3.5">
      <section
        data-slot="score-gate-bar"
        aria-label={t(locale, "pullRequests.scoreLabel")}
        style={{ backgroundImage: SHEEN_BACKGROUND }}
        className="rounded-(--radius-container) border border-(--border-default) bg-(--surface-card) px-4 py-4 sm:px-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-2">
            <span
              data-slot="score-gate-value"
              className={cn("font-mono text-4xl font-bold leading-none tabular-nums", band.text)}
            >
              {score}
            </span>
            <span className="font-mono text-sm text-(--text-faint)">/ 100</span>
            <StatusBadge tone={passed ? "success" : "warn"}>
              {t(locale, passed ? "pullRequests.gateAbove" : "pullRequests.gateBelow", { score: gate })}
            </StatusBadge>
            {verdict === "" ? null : (
              <StatusBadge tone={verdictTone(verdict)}>{verdictLabel}</StatusBadge>
            )}
          </div>
          {review.round === null || review.round === undefined ? null : (
            <span className="font-mono text-xs text-(--text-muted)">
              {t(locale, "pullRequests.reviewRound", { round: review.round })}
            </span>
          )}
        </div>

        <div className="relative mt-3 pt-5">
          <span
            aria-hidden="true"
            data-slot="score-gate-floor-label"
            className={cn(
              "absolute top-0 whitespace-nowrap font-mono text-xs font-medium text-(--text-secondary)",
              gate <= 5 ? "translate-x-0" : gate >= 95 ? "-translate-x-full" : "-translate-x-1/2",
            )}
            style={{ left: `${gate}%` }}
          >
            {t(locale, "pullRequests.gateFloor", { score: gate })}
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
              className="absolute -top-1.5 -bottom-1.5 w-0.5 -translate-x-1/2 bg-(--text-primary)"
              style={{ left: `${gate}%` }}
            />
          </div>
          <div
            aria-hidden="true"
            data-slot="score-gate-ticks"
            className="relative mt-2 h-4 font-mono text-xs text-(--text-faint) tabular-nums"
          >
            {SCALE_TICKS.map((tick) => (
              <span
                key={tick}
                data-slot="score-gate-tick"
                data-value={tick}
                className={cn(
                  "absolute top-0",
                  tick === 0 ? "" : tick === 100 ? "-translate-x-full" : "-translate-x-1/2",
                )}
                style={{ left: `${tick}%` }}
              >
                {tick}
              </span>
            ))}
          </div>
        </div>
      </section>

      {dimensionItems.length === 0 && !hasMeta ? null : (
        <section
          data-slot="score-dimensions"
          className="overflow-hidden rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card)"
        >
          <button
            type="button"
            data-slot="score-dimensions-toggle"
            aria-expanded={dimensionsOpen}
            aria-controls={panelId}
            onClick={() => setDimensionsOpen((open) => !open)}
            className={cn(
              "flex w-full items-center justify-between px-4 py-3 text-sm font-medium text-(--text-primary)",
              dimensionsOpen && "border-b border-(--border-subtle)",
            )}
          >
            <span>{t(locale, "pullRequests.scoringScorecard")}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn("size-4 text-(--text-muted) transition-transform", !dimensionsOpen && "-rotate-90")}
            />
          </button>
          <div id={panelId} hidden={!dimensionsOpen} className={cn(!dimensionsOpen && "hidden")}>
            <div className="grid grid-cols-1 gap-2.5 p-3.5 sm:grid-cols-2 lg:grid-cols-4">
              {dimensionItems.map((item) => {
                const dimension = dimensions?.[item.key];
                if (dimension === undefined) return null;
                const na = dimension.score === null || dimension.applicable === false;
                const value = dimension.score ?? 0;
                const factors = (dimension.factors ?? [])
                  .map((factor) => factorShortText(locale, factor))
                  .filter((text): text is string => text !== null && text !== "");
                return (
                  <div
                    key={item.key}
                    data-slot="score-dimension"
                    data-dimension={item.key}
                    className="flex flex-col rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-(--text-secondary)">
                      <span className="font-medium">{t(locale, item.labelKey)}</span>
                      {dimension.weight === undefined ? null : (
                        <span className="font-mono tabular-nums text-(--text-faint)">{dimension.weight}%</span>
                      )}
                    </div>
                    <div
                      data-slot="score-dimension-value"
                      className={cn(
                        "my-1.5 font-mono text-base font-semibold tabular-nums",
                        na ? "text-(--text-faint)" : "text-(--text-primary)",
                      )}
                    >
                      {na ? t(locale, "pullRequests.dimensionNA") : dimension.score}
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-(--surface-page)">
                      <div
                        data-slot="score-dimension-fill"
                        className={cn("h-full rounded-full", dimensionBarClass(value, na, gate))}
                        style={{ width: `${na ? 0 : Math.max(0, Math.min(100, value))}%` }}
                      />
                    </div>
                    {factors.length === 0 ? null : (
                      <ul
                        data-slot="score-dimension-factors"
                        className="mt-2 mb-0 flex list-none flex-col gap-0.5 p-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                      >
                        {factors.map((text, index) => (
                          <li key={`${text}-${index}`} className="flex items-start gap-1.5">
                            <span aria-hidden="true" className="text-(--text-faint)">•</span>
                            <span>{text}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
            {hasMeta ? (
              <div
                data-slot="score-dimensions-meta"
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-(--border-subtle) bg-(--surface-recessed) px-4 py-2 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
              >
                {confidence === null ? null : (
                  <span data-slot="score-meta-confidence">
                    <span className="text-(--text-faint)">{t(locale, "pullRequests.confidenceLabel")}: </span>
                    <span className="tabular-nums text-(--text-secondary)">{confidence}</span>
                  </span>
                )}
                {calibration === null ? null : (
                  <span data-slot="score-meta-calibration">
                    <span className="text-(--text-faint)">{t(locale, "pullRequests.calibrationLabel")}: </span>
                    <span className="text-(--text-secondary)">{calibration}</span>
                  </span>
                )}
                {capLabels.length === 0 ? null : (
                  <span data-slot="score-meta-caps">
                    <span className="text-(--text-faint)">{t(locale, "pullRequests.capsLabel")}: </span>
                    <span className="text-(--text-secondary)">{capLabels.join(" · ")}</span>
                  </span>
                )}
              </div>
            ) : null}
          </div>
        </section>
      )}
    </div>
  );
}
