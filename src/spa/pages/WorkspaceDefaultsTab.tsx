import type { ReactNode } from "react";
import { t, type Locale } from "../../i18n";
import { SettingsCard } from "@design-system";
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
  return (
    <div className="flex flex-col gap-(--spacing-4)">
      <SettingsCard
        title={t(locale, "workspace.reviewPolicyCardTriggers")}
        subtitle={t(locale, "workspace.reviewPolicyCardTriggersSubtitle")}
        flush
      >
        {payload !== null ? (
          <ReviewSettingsCards
            locale={locale}
            presentation="shared"
            settings={payload.defaults}
            path={`${apiBase()}/api/targets/defaults`}
            readOnly={!canManage}
            onReload={onReload}
            section="triggers"
          />
        ) : null}
      </SettingsCard>
      <SettingsCard
        title={t(locale, "workspace.reviewPolicyCardEligibility")}
        subtitle={t(locale, "workspace.reviewPolicyCardEligibilitySubtitle")}
        flush
      >
        {payload !== null ? (
          <ReviewSettingsCards
            locale={locale}
            presentation="shared"
            settings={payload.defaults}
            path={`${apiBase()}/api/targets/defaults`}
            readOnly={!canManage}
            onReload={onReload}
            section="eligibility"
          />
        ) : null}
        {behavior}
      </SettingsCard>
      <ReviewRulesCard
        locale={locale}
        mode="workspace"
        canManage={canManage}
        onReload={onReload}
      />
    </div>
  );
}
