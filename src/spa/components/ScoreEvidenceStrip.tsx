import { useId, useState, type CSSProperties } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { PullRequestLatestReview } from "../pages/data";
import {
  dimensionBarClass,
  factorShortText,
  resolveGate,
  validScore,
} from "../pages/pullRequestDetailModel";

const DIMENSION_ITEMS: ReadonlyArray<{ key: string; labelKey: DictionaryKey }> = [
  { key: "correctness", labelKey: "pullRequests.dimensionCorrectness" },
  { key: "security_contracts", labelKey: "pullRequests.dimensionSecurityContracts" },
  { key: "spec_alignment", labelKey: "pullRequests.dimensionSpecAlignment" },
  { key: "verification_hygiene", labelKey: "pullRequests.dimensionVerificationHygiene" },
];

/**
 * Collapsed-by-default score evidence strip. Expanded, every active dimension
 * sits in one row (`repeat(var(--dc), minmax(0, 1fr))`), collapsing to 2×2 at
 * ≤700px; N/A dimensions leave the grid for one quiet line. The outer
 * `.orbit-card` wakes its orbital rim from the expanded toggle.
 */
export function ScoreEvidenceStrip({
  locale,
  review,
  gateMinScore,
}: {
  locale: Locale;
  review: PullRequestLatestReview | null;
  gateMinScore?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const dimensions = review?.dimensions ?? null;
  if (dimensions === null) return null;
  const gate = resolveGate(gateMinScore);
  const items = DIMENSION_ITEMS.filter((item) => dimensions[item.key] !== undefined);
  if (items.length === 0) return null;

  const active = items.flatMap((item) => {
    const dimension = dimensions[item.key];
    if (dimension === undefined) return [];
    const score = validScore(dimension.score);
    const na = score === null || dimension.applicable === false;
    return na ? [] : [{ item, dimension, score: score! }];
  });
  const inactive = items.filter((item) => !active.some((entry) => entry.item.key === item.key));

  return (
    <section
      data-slot="score-evidence-strip"
      className="orbit-card overflow-hidden rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card)"
    >
      <button
        type="button"
        data-slot="score-evidence-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium text-(--text-primary)"
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{t(locale, "pullRequests.scoreEvidence")}</span>
          <span className="font-mono text-xs font-normal tabular-nums text-(--text-muted)">
            {t(locale, "pullRequests.scoreEvidenceActive", { active: active.length })}
            {inactive.length > 0
              ? ` / ${t(locale, "pullRequests.scoreEvidenceNA", { na: inactive.length })}`
              : ""}
          </span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-(--text-muted) transition-transform",
            !open && "-rotate-90",
          )}
        />
      </button>
      {open ? (
        <div id={panelId} className="flex flex-col border-t border-(--border-subtle)">
          <div
            data-slot="score-evidence-dimensions"
            aria-label={t(locale, "pullRequests.scoringScorecard")}
            data-dc={active.length}
            style={
              {
                "--dc": active.length,
                gridTemplateColumns: "repeat(var(--dc), minmax(0, 1fr))",
              } as CSSProperties
            }
            className="grid gap-3 p-4 max-[700px]:grid-cols-2!"
          >
            {active.map(({ item, dimension, score }, index) => {
              const factors = (dimension.factors ?? [])
                .map((factor) => factorShortText(locale, factor))
                .filter((text): text is string => text !== null && text !== "");
              return (
                <div
                  key={item.key}
                  data-slot="score-dimension"
                  data-dimension={item.key}
                  className={cn(
                    "flex min-w-0 flex-col gap-1.5",
                    index > 0 && "border-l border-(--border-subtle) pl-3",
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-(--text-secondary)">
                    <span className="font-medium">{t(locale, item.labelKey)}</span>
                    {dimension.weight === undefined ? null : (
                      <span className="font-mono tabular-nums text-(--text-faint)">
                        {dimension.weight}%
                      </span>
                    )}
                  </div>
                  <div
                    data-slot="score-dimension-value"
                    className="font-mono text-base font-semibold tabular-nums text-(--text-primary)"
                  >
                    {score}
                  </div>
                  <div className="relative">
                    <div className="h-1.5 overflow-hidden rounded-full bg-(--surface-page)">
                      <div
                        data-slot="score-dimension-fill"
                        className={cn("h-full rounded-full", dimensionBarClass(score, false, gate))}
                        style={{ width: `${Math.max(0, Math.min(100, score))}%` }}
                      />
                    </div>
                    <span
                      data-slot="score-dimension-gate"
                      aria-hidden="true"
                      className="absolute -top-1 -bottom-1 w-px -translate-x-1/2 bg-(--text-primary)"
                      style={{ left: `${gate}%` }}
                    />
                  </div>
                  {factors.length === 0 ? null : (
                    <ul
                      data-slot="score-dimension-factors"
                      className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-xs text-(--text-muted)"
                    >
                      {factors.map((text, factorIndex) => (
                        <li key={`${text}-${factorIndex}`} className="flex items-start gap-1.5">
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
          {inactive.length === 0 ? null : (
            <p
              data-slot="score-evidence-na"
              className="m-0 border-t border-(--border-subtle) px-4 py-2 text-xs text-(--text-faint)"
            >
              {t(locale, "pullRequests.naLine", {
                labels: inactive.map((item) => t(locale, item.labelKey)).join(" · "),
              })}
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
