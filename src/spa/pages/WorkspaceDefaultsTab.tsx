import { t, type Locale } from "../../i18n";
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
}: {
  locale: Locale;
  payload: WorkspaceDefaultsPayload;
  canManage: boolean;
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
}) {
  return (
    <div className="flex flex-col gap-(--spacing-4)">
      <section
        data-slot="workspace-default-policies-group"
        aria-label={t(locale, "workspace.reviewPolicyGroupDefaults")}
        className="flex flex-col"
      >
        <div className="border-b border-(--border-subtle) py-3">
          <h2 className="text-sm font-semibold text-(--text-primary)">
            {t(locale, "workspace.reviewPolicyGroupDefaults")}
          </h2>
        </div>
        <ReviewSettingsCards
          locale={locale}
          presentation="shared"
          settings={payload.defaults}
          path={`${apiBase()}/api/targets/defaults`}
          readOnly={!canManage}
          onReload={onReload}
        />
      </section>
      <section
        data-slot="workspace-default-rules-group"
        aria-label={t(locale, "workspace.reviewPolicyGroupRules")}
        className="flex flex-col"
      >
        <ReviewRulesCard
          locale={locale}
          mode="workspace"
          canManage={canManage}
          onReload={onReload}
        />
      </section>
    </div>
  );
}
