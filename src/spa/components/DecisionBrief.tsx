import type { CSSProperties, ReactNode } from "react";
import { Copy } from "lucide-react";
import { Button, StatusBadge, cn } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { PullRequestCounts, PullRequestLatestReview } from "../pages/data";
import {
  calibrationLabel,
  confidenceIsLow,
  confidenceLabel,
  localizedVerdictLabel,
  p6OverrideActive,
  resolveGate,
  reviewCapsLabels,
  validScore,
  verdictTone,
} from "../pages/pullRequestDetailModel";
import { ScoreGateBar } from "./ScoreGateBar";

function consequenceHeadlineKey(verdict: string): DictionaryKey {
  switch (verdict.trim().toLowerCase()) {
    case "blocked":
      return "pullRequests.consequenceBlocked";
    case "incomplete":
      return "pullRequests.consequenceIncomplete";
    case "needs fixes":
    case "needs-fixes":
      return "pullRequests.consequenceNeedsFixes";
    case "ship it":
      return "pullRequests.consequencePassed";
    default:
      return "pullRequests.consequencePending";
  }
}

/**
 * PR detail hero: verdict, inline score/threshold, consequence, the always
 * visible trust & limits strip, the on-demand handoff action and the P6
 * override callout when a numeric score sits above a blocking verdict.
 */
export function DecisionBrief({
  locale,
  review,
  counts,
  gateMinScore,
  actionSlot,
  onCopyFixPrompt,
}: {
  locale: Locale;
  review: PullRequestLatestReview | null;
  counts: PullRequestCounts;
  gateMinScore?: number | null;
  actionSlot?: ReactNode;
  onCopyFixPrompt: () => void;
}) {
  const verdict = review?.verdict ?? "";
  const gate = resolveGate(gateMinScore);
  const score = validScore(review?.score);
  const verdictLabel = localizedVerdictLabel(locale, verdict);
  const blocked = verdict.trim().toLowerCase() === "blocked";
  const override = p6OverrideActive(verdict, score, gate);
  const round = typeof review?.round === "number" && review.round > 0 ? review.round : null;
  const confidence = review === null ? null : confidenceLabel(locale, review);
  const lowConfidence = review !== null && confidenceIsLow(review);
  const calibration = review === null ? null : calibrationLabel(locale, review);
  const caps = review === null ? [] : reviewCapsLabels(locale, review);

  return (
    <section
      data-slot="decision-brief"
      className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-4 sm:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <StatusBadge tone={verdictTone(verdict)} strength={blocked ? "soft" : "bare"}>
            {verdictLabel}
          </StatusBadge>
          <ScoreGateBar locale={locale} review={review} gateMinScore={gateMinScore} />
          {round === null ? null : (
            <span
              data-slot="decision-round"
              className="font-mono text-xs tabular-nums text-(--text-muted)"
            >
              R{round}
            </span>
          )}
        </div>
        <div data-slot="pr-detail-actionbar" className="flex flex-wrap items-center gap-2">
          {actionSlot}
          {counts.findings > 0 ? (
            <Button
              data-slot="copy-fix-prompt"
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 mobile:min-h-11"
              aria-label={t(locale, "pullRequests.fixPrompt.label")}
              title={t(locale, "pullRequests.fixPrompt.labelWithCount", { count: counts.findings })}
              onClick={onCopyFixPrompt}
            >
              <Copy aria-hidden="true" />
              {t(locale, "pullRequests.fixPrompt.label")}
            </Button>
          ) : null}
        </div>
      </div>
      <h2 className="m-0 text-base leading-6 font-semibold text-(--text-primary)">
        {t(locale, consequenceHeadlineKey(verdict))}
      </h2>
      <p className="m-0 max-w-[72ch] text-sm leading-5 text-(--text-secondary)">
        {t(locale, "pullRequests.consequenceImpact")}
      </p>
      <div
        data-slot="decision-trust"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-(--text-muted)"
      >
        <span
          data-slot="trust-confidence"
          className={cn(lowConfidence && "text-(--tone-warn-fg)")}
        >
          {t(locale, "pullRequests.confidenceLabel")}{" "}
          <strong className="font-mono tabular-nums text-(--text-primary)">
            {confidence ?? "—"}
          </strong>
        </span>
        <span data-slot="trust-calibration">
          {t(locale, "pullRequests.calibrationLabel")}{" "}
          <strong className="text-(--text-primary)">{calibration ?? "—"}</strong>
        </span>
        <span data-slot="trust-caps">
          {t(locale, "pullRequests.capsLabel")}{" "}
          <strong className="text-(--text-primary)">
            {caps.length > 0 ? caps.join(" · ") : t(locale, "pullRequests.capsNone")}
          </strong>
        </span>
      </div>
      {override ? (
        <div
          data-slot="p6-override"
          style={{ "--ticket-notch-left": "40px" } as CSSProperties}
          className="orbit-ticket-notch flex items-start gap-2 border border-(--tone-danger-border) bg-(--tone-danger-bg) px-3 py-2 text-sm text-(--tone-danger-fg)"
        >
          <span>
            {t(locale, "pullRequests.p6Override", { score: score ?? 0, gate })}
          </span>
        </div>
      ) : null}
    </section>
  );
}
