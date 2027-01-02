import type { ReactNode } from "react";
import { t, type Locale } from "../../i18n";
import { tc } from "../../i18n/insights-config-copy";
import { apiBase } from "../workspace-base";
import { isReviewLevel, isReviewTriggerMode, type ReviewLevel } from "./data";
import { ReviewRulesCard } from "./ReviewRulesCard";
import { ReviewSettingsCards, type TargetPolicySettings } from "./TargetSettingsTab";

/** `GET /api/targets/all` — the workspace defaults the fixed list row opens. */
export type WorkspaceDefaultsPayload = {
  defaults: TargetPolicySettings;
  target_count: number;
};

/** All-or-nothing (the `parseTargets` rule): a drifted body is no payload. */
export function parseWorkspaceDefaults(data: unknown): WorkspaceDefaultsPayload | null {
  if (typeof data !== "object" || data === null) return null;
  const { defaults, target_count } = data as Record<string, unknown>;
  if (typeof defaults !== "object" || defaults === null) return null;
  const row = defaults as Record<string, unknown>;
  if (
    !isReviewTriggerMode(row.trigger_mode) ||
    (row.review_level !== null && !isReviewLevel(row.review_level)) ||
    typeof row.check_min_score !== "number" ||
    !Array.isArray(row.check_pass_verdicts) ||
    !row.check_pass_verdicts.every((verdict) => typeof verdict === "string") ||
    typeof row.check_pass_verdicts_readable !== "boolean" ||
    typeof row.review_drafts !== "boolean" ||
    typeof row.review_enabled !== "boolean" ||
    typeof target_count !== "number"
  ) {
    return null;
  }
  return {
    defaults: {
      trigger_mode: row.trigger_mode,
      review_level: row.review_level as ReviewLevel | null,
      check_min_score: row.check_min_score,
      check_pass_verdicts: row.check_pass_verdicts as string[],
      check_pass_verdicts_readable: row.check_pass_verdicts_readable,
      review_drafts: row.review_drafts,
      review_enabled: row.review_enabled,
    },
    target_count,
  };
}

export function WorkspaceDefaultsTab({
  locale,
  payload,
  canManage,
  onReload,
  behavior,
}: {
  locale: Locale;
  payload: WorkspaceDefaultsPayload | null;
  canManage: boolean;
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
  behavior?: ReactNode;
}) {
  const triggersTitle = t(locale, "workspace.reviewPolicyCardTriggers");
  const triggersSubtitle = t(locale, "workspace.reviewPolicyCardTriggersSubtitle");
  const eligibilityTitle = t(locale, "workspace.reviewPolicyCardEligibility");
  const eligibilitySubtitle = t(locale, "workspace.reviewPolicyCardEligibilitySubtitle");
  const settings: TargetPolicySettings = payload?.defaults ?? {
    trigger_mode: "open",
    review_level: null,
    check_min_score: 0,
    check_pass_verdicts: [],
    check_pass_verdicts_readable: true,
    review_drafts: false,
    review_enabled: true,
  };
  return (
    <div className="flex flex-col gap-(--spacing-4)">
      {payload !== null ? (
        <p
          data-slot="workspace-defaults-scope"
          className="orbit-capsule inline-flex w-fit items-center self-start border border-(--border-subtle) bg-(--surface-recessed) px-3 py-1 text-xs text-(--text-muted)"
        >
          {payload.target_count === 1
            ? tc(locale, "workspace.defaultsScopeOne")
            : tc(locale, "workspace.defaultsScope", { count: payload.target_count })}
        </p>
      ) : null}
      <ReviewSettingsCards
        locale={locale}
        presentation="shared"
        settings={settings}
        path={`${apiBase()}/api/targets/defaults`}
        readOnly={!canManage || payload === null}
        onReload={onReload}
        section="all"
        cards
        rowsReady={payload !== null}
        triggersTitle={triggersTitle}
        triggersSubtitle={triggersSubtitle}
        eligibilityTitle={eligibilityTitle}
        eligibilitySubtitle={eligibilitySubtitle}
        behavior={behavior}
      />
      <ReviewRulesCard
        locale={locale}
        mode="workspace"
        canManage={canManage}
        onReload={onReload}
      />
    </div>
  );
}
