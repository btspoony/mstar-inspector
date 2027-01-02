import { cn } from "@design-system";
import { t, type Locale } from "../../i18n";
import type { PullRequestLatestReview } from "../pages/data";
import {
  resolveGate,
  scoreBand,
  validScore,
} from "../pages/pullRequestDetailModel";

/**
 * Inline score/threshold line inside the DecisionBrief. The numeric score sits
 * beside the gate threshold, and the gate authority is always the GitHub
 * Check — a score at or above the threshold never claims the gate passed (P6).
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
  const gate = resolveGate(gateMinScore);
  const score = validScore(review?.score);
  return (
    <span
      data-slot="score-gate-bar"
      aria-label={t(locale, "pullRequests.scoreLabel")}
      className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 font-mono text-xs tabular-nums text-(--text-muted)"
    >
      <strong
        data-slot="score-gate-value"
        className={cn(
          "font-semibold",
          score === null ? "text-(--text-faint)" : scoreBand(score, gate).text,
        )}
      >
        {score === null ? "—" : `${score} / 100`}
      </strong>
      <span aria-hidden="true">·</span>
      <span>{t(locale, "pullRequests.gateFloor", { score: gate })}</span>
      <span aria-hidden="true">·</span>
      <span data-slot="gate-authority">{t(locale, "pullRequests.gateAuthority")}</span>
    </span>
  );
}
