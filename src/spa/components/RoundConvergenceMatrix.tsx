import { Check, CircleAlert } from "lucide-react";
import { cn } from "@design-system";
import { t, type Locale } from "../../i18n";
import type { PullRequestFinding, PullRequestReview } from "../pages/data";
import {
  roundConvergence,
  type RoundConvergenceFinding,
} from "../pages/pullRequestDetailModel";

const SEVERITY_TONE: Record<string, string> = {
  "must-fix": "bg-(--tone-danger-fg)",
  "should-fix": "bg-(--tone-warn-fg)",
};

function cellState(
  finding: RoundConvergenceFinding,
  round: number,
  lastRound: number,
): "before" | "start" | "progress" | "fixed" | "after" | "blocked" | "empty" {
  if (round < finding.startRound) return "before";
  if (finding.resolved) {
    if (finding.endRound === null) return round === finding.startRound ? "start" : "progress";
    if (round > finding.endRound) return "after";
    if (round === finding.endRound) return "fixed";
    return round === finding.startRound ? "start" : "progress";
  }
  if (round === lastRound) return "blocked";
  return round === finding.startRound ? "start" : "progress";
}

/**
 * Round convergence grid derived strictly from the reviews page and tracked
 * findings: one row per must-fix/should-fix finding across R1..Rn, scrollable
 * horizontally so twelve-plus rounds stay legible.
 */
export function RoundConvergenceMatrix({
  locale,
  reviews,
  findings,
  latestRound,
}: {
  locale: Locale;
  reviews: readonly PullRequestReview[];
  findings: readonly PullRequestFinding[];
  latestRound?: number | null;
}) {
  const model = roundConvergence(reviews, findings, latestRound);
  if (model.findings.length === 0) return null;
  const lastRound = model.rounds[model.rounds.length - 1] ?? 1;
  const gridColumns = `minmax(180px, 1fr) repeat(${model.rounds.length}, 22px) 84px`;

  return (
    <section data-slot="round-convergence-matrix" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-base leading-6 font-semibold text-(--text-primary)">
          {t(locale, "pullRequests.convergenceTitle")}
        </h2>
        <span
          data-slot="round-convergence-resolved"
          className="font-mono text-xs tabular-nums text-(--text-muted)"
        >
          {t(locale, "pullRequests.convergenceResolved", {
            resolved: model.resolvedCount,
            total: model.findings.length,
          })}
        </span>
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-max">
          <div
            className="grid items-center gap-x-1 border-b border-(--border-subtle) py-1.5 text-xs text-(--text-faint)"
            style={{ gridTemplateColumns: gridColumns }}
          >
            <span>{t(locale, "pullRequests.findings")}</span>
            {model.rounds.map((round) => (
              <span key={round} className="text-center font-mono tabular-nums">
                R{round}
              </span>
            ))}
            <span className="text-right">{t(locale, "pullRequests.convergenceOpen")}</span>
          </div>
          <ul className="m-0 flex list-none flex-col p-0">
            {model.findings.map((finding) => (
              <li
                key={finding.key}
                className="grid items-center gap-x-1 border-b border-(--border-subtle) py-2 text-sm last:border-b-0"
                style={{ gridTemplateColumns: gridColumns }}
              >
                <span
                  className="min-w-0 truncate pr-2 font-medium text-(--text-primary)"
                  title={finding.title}
                >
                  {`${finding.title} · R${finding.startRound}`}
                </span>
                {model.rounds.map((round) => {
                  const state = cellState(finding, round, lastRound);
                  return (
                    <span key={round} className="flex items-center justify-center" aria-hidden="true">
                      {state === "fixed" ? (
                        <Check className="size-3.5 text-(--tone-success-fg)" />
                      ) : state === "blocked" ? (
                        <CircleAlert className="size-3.5 text-(--tone-danger-fg)" />
                      ) : state === "start" || state === "progress" ? (
                        <span
                          className={cn(
                            "block size-1.5 rounded-full",
                            state === "start"
                              ? SEVERITY_TONE[finding.severity] ?? "bg-(--text-muted)"
                              : "bg-(--border-strong)",
                          )}
                        />
                      ) : null}
                    </span>
                  );
                })}
                <span
                  className={cn(
                    "text-right text-xs",
                    finding.resolved ? "text-(--tone-success-fg)" : "text-(--tone-danger-fg)",
                  )}
                >
                  {finding.resolved
                    ? t(locale, "pullRequests.resolvedInRound", { round: finding.endRound ?? lastRound })
                    : t(locale, "pullRequests.convergenceOpen")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
