import { useMemo, useState, type SubmitEvent } from "react";
import {
  Button,
  CardContent,
  CardHeader,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Toggle,
} from "@design-system";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { RECONCILE_FIELDS, type ReconcileField, type ReconcileConfig, type ReconcileValues } from "../../contracts/reconcile-settings";
import { SWEEP_FIELDS, type SweepField, type SweepConfig, type SweepValues } from "../../contracts/sweep-settings";
import type { LlmProxyPolicy, LlmProxyPolicyField } from "../../../packages/shared/src/llm-proxy-policy";
import { DURATION_REPORT_CAP_MAX_MS, DURATION_REPORT_CAP_MIN_MS } from "../../contracts/duration-report";
import { APP_VERSION } from "../../version";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { useSaveSignal, type SaveStatus } from "../components/save-signal";
import { PageNotice, SaveInFlight } from "../pages/PageNotice";
import { concurrencySubmitBlocked } from "../pages/data";
import { formatRelativeTime } from "../relative-time";
import {
  AdminWriteError,
  readBotMultipliers,
  readDurationReport,
  readRuntime,
  replayMaintenanceDeferred,
  retryLifecycle,
  saveCiStatusTimeout,
  saveReviewLevel,
  saveSweepSettings,
  setAttemptCap,
  setBillingLowBalanceWarnPercent,
  setBillingPastDueGrace,
  saveReconcileSettings,
  setCheckBudgets,
  setCheckProgressIntervalMs,
  setCommentClaimSettings,
  setDrainCushion,
  setFreeSharedBotAllowed,
  setFreeSharedBotMinGithubAgeDays,
  setGateSecretsRetention,
  setLivenessHeartbeatTimeoutMs,
  setLlmProxyEnabled,
  setLlmProxyPolicy,
  setLostReplySettleMs,
  setMaintenance,
  setPreemptionGraceMs,
  setProAppLimit,
  setPublicOrigin,
  setRecheckAssignmentMaxBytes,
  setReviewSignalSettings,
  setSeatSettings,
  setSystemConcurrency,
  setMultiPushSettings,
  setWorkspaceDefaultConcurrency,
  useLoaded,
  type AdmissionDropCounts,
  type AttemptCapConfig,
  type BillingLowBalanceWarnConfig,
  type BillingPastDueGraceConfig,
  type CheckBudgetConfig,
  type CheckProgressConfig,
  type CiStatusTimeoutConfig,
  type CommentClaimConfig,
  type DrainCushionConfig,
  type DurationPercentiles,
  type DurationReport,
  type FreeSharedBotAllowedConfig,
  type FreeSharedBotMinGithubAgeDaysConfig,
  type GateSecretsRetentionConfig,
  type LivenessHeartbeatConfig,
  type LlmProxyEnabledConfig,
  type LlmProxyPolicyConfig,
  type Loaded,
  type LostReplySettleConfig,
  type MaintenanceConfig,
  type MultiPushConfig,
  type MultiPushStrategy,
  type PreemptionGraceConfig,
  type ProAppLimitConfig,
  type PublicOriginConfig,
  type QueueBacklog,
  type RecheckAssignmentConfig,
  type LifecycleRetryInput,
  type ReviewLevelConfig,
  type ReviewsRunningAnswer,
  type ReviewsRunningConfig,
  type ReviewSignalConfig,
  type RouteWorkflowConfig,
  type SeatSettingsConfig,
  type WorkspaceConcurrencyConfig,
} from "./api";
import { ConsolePath, Screen, withDetail } from "./screen";
const ADMISSION_DROP_FIELDS = [
  { reason: "pr-held", label: "admin.runtime.admissionDropsPrHeld" },
  { reason: "system-cap", label: "admin.runtime.admissionDropsSystemCap" },
  { reason: "workspace-cap", label: "admin.runtime.admissionDropsWorkspaceCap" },
  { reason: "error", label: "admin.runtime.admissionDropsError" },
] as const satisfies ReadonlyArray<{ reason: keyof AdmissionDropCounts; label: DictionaryKey }>;
function oldestWait(locale: Locale, queue: QueueBacklog | null): string {
  if (queue === null) return t(locale, "admin.runtime.queueUnreadable");
  if (queue.oldestMessageTimestamp === null) return t(locale, "admin.runtime.queueEmpty");
  return formatRelativeTime(queue.oldestMessageTimestamp, locale);
}
function routeWorkflowStored(locale: Locale, gate: RouteWorkflowConfig): string {
  if (gate.reason === "untrusted") {
    return t(locale, "admin.runtime.routeWorkflowStoredUntrusted", { value: gate.rejected ?? "" });
  }
  if (gate.degraded) return t(locale, "admin.runtime.routeWorkflowStoredUnreadable");
  return gate.saved
    ? t(locale, "admin.runtime.routeWorkflowStoredSaved", { value: gate.mode })
    : t(locale, "admin.runtime.routeWorkflowStoredAbsent");
}
function routeWorkflowEffective(locale: Locale, gate: RouteWorkflowConfig): string {
  return t(
    locale,
    gate.mode === "on"
      ? "admin.runtime.routeWorkflowEffectiveOn"
      : "admin.runtime.routeWorkflowEffectiveOff",
  );
}
function sweepFieldUnreadable(sweep: SweepConfig, field: SweepField): boolean {
  return sweep.degraded && (sweep.invalid.length === 0 || sweep.invalid.includes(field));
}
/** The operator's label for a stored tier; an unknown id stays untranslated. */
function levelLabel(locale: Locale, level: string): string {
  if (level === "quick") return t(locale, "admin.runtime.reviewLevelQuick");
  if (level === "deep") return t(locale, "admin.runtime.reviewLevelDeep");
  if (level === "default") return t(locale, "admin.runtime.reviewLevelStandard");
  return level;
}
type LifecycleDraft = {
  appId: string;
  installationId: string;
  owner: string;
  repo: string;
  prNumber: string;
  publicationId: string;
  reason: string;
};
const EMPTY_LIFECYCLE_DRAFT: LifecycleDraft = {
  appId: "",
  installationId: "",
  owner: "",
  repo: "",
  prNumber: "",
  publicationId: "",
  reason: "",
};
/** The retry body, or `null` while any field is missing or non-integral. */
function lifecycleRetryInput(draft: LifecycleDraft): LifecycleRetryInput | null {
  const scope = {
    appId: draft.appId.trim(),
    installationId: Number(draft.installationId.trim()),
    owner: draft.owner.trim(),
    repo: draft.repo.trim(),
    prNumber: Number(draft.prNumber.trim()),
  };
  const publicationId = draft.publicationId.trim();
  const reason = draft.reason.trim();
  if (
    scope.appId === "" ||
    draft.installationId.trim() === "" ||
    !Number.isSafeInteger(scope.installationId) ||
    scope.owner === "" ||
    scope.repo === "" ||
    draft.prNumber.trim() === "" ||
    !Number.isSafeInteger(scope.prNumber) ||
    publicationId === "" ||
    reason === ""
  ) {
    return null;
  }
  return { scope, publicationId, reason };
}
const REVIEWS_ANSWER_KEYS: Record<ReviewsRunningAnswer, DictionaryKey> = {
  running: "admin.runtime.reviewsAnswerRunning",
  "paused-platform": "admin.runtime.reviewsAnswerPausedPlatform",
  "blocked-deployment-gate": "admin.runtime.reviewsAnswerBlockedDeploymentGate",
  "paused-maintenance": "admin.runtime.reviewsAnswerPausedMaintenance",
  "unreadable-state": "admin.runtime.reviewsAnswerUnreadableState",
};
const MULTI_PUSH_STRATEGY_KEYS: Record<MultiPushStrategy, DictionaryKey> = {
  preempt: "admin.runtime.multiPushStrategyPreempt",
  coalesce_wait: "admin.runtime.multiPushStrategyCoalesceWait",
};
const LLM_PROXY_POLICY_FIELD_KEYS: Record<LlmProxyPolicyField["key"], DictionaryKey> = {
  maxCallsPerAttempt: "admin.runtime.llmProxyPolicyFieldMaxCallsPerAttempt",
  maxKeyAttempts: "admin.runtime.llmProxyPolicyFieldMaxKeyAttempts",
  preFirstByteAttemptTimeoutMs: "admin.runtime.llmProxyPolicyFieldPreFirstByteAttemptTimeoutMs",
  preFirstByteTotalBudgetPerRequestMs:
    "admin.runtime.llmProxyPolicyFieldPreFirstByteTotalBudgetPerRequestMs",
  keyRetryTotalBudgetPerReviewAttemptMs:
    "admin.runtime.llmProxyPolicyFieldKeyRetryTotalBudgetPerReviewAttemptMs",
  fallbackReserveCapMs: "admin.runtime.llmProxyPolicyFieldFallbackReserveCapMs",
  fallbackReservePct: "admin.runtime.llmProxyPolicyFieldFallbackReservePct",
  maxRequestBodyBytes: "admin.runtime.llmProxyPolicyFieldMaxRequestBodyBytes",
  cooldownUnauthorizedMs: "admin.runtime.llmProxyPolicyFieldCooldownUnauthorizedMs",
  cooldownForbiddenGenericMs: "admin.runtime.llmProxyPolicyFieldCooldownForbiddenGenericMs",
  cooldownForbiddenCredentialMs: "admin.runtime.llmProxyPolicyFieldCooldownForbiddenCredentialMs",
  cooldownRateLimitDefaultMs: "admin.runtime.llmProxyPolicyFieldCooldownRateLimitDefaultMs",
  cooldownRateLimitMinMs: "admin.runtime.llmProxyPolicyFieldCooldownRateLimitMinMs",
  cooldownRateLimitMaxMs: "admin.runtime.llmProxyPolicyFieldCooldownRateLimitMaxMs",
  cooldownServerErrorBaseMs: "admin.runtime.llmProxyPolicyFieldCooldownServerErrorBaseMs",
  cooldownServerErrorMaxMs: "admin.runtime.llmProxyPolicyFieldCooldownServerErrorMaxMs",
  cooldownRetentionMs: "admin.runtime.llmProxyPolicyFieldCooldownRetentionMs",
};
function multiPushStrategyLabel(locale: Locale, strategy: MultiPushStrategy): string {
  return t(locale, MULTI_PUSH_STRATEGY_KEYS[strategy]);
}
/** Empty disables the badge; otherwise a canonical https:// origin with no trailing slash. */
function publicOriginValid(value: string): boolean {
  if (value === "") return true;
  if (!value.startsWith("https://") || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}
const REVIEWS_UNREADABLE_KEYS: Record<string, DictionaryKey> = {
  maintenance: "admin.runtime.reviewsAnswerUnreadableMaintenance",
  platform: "admin.runtime.reviewsAnswerUnreadablePlatform",
  gate: "admin.runtime.reviewsAnswerUnreadableGate",
};
function reviewsPlatform(locale: Locale, platform: ReviewsRunningConfig["platform"]): string {
  if (platform.unreadable) return t(locale, "admin.runtime.reviewsPlatformUnreadable");
  return t(
    locale,
    platform.enabled ? "admin.runtime.reviewsPlatformOn" : "admin.runtime.reviewsPlatformOff",
  );
}
function ReviewsRunningCard({
  locale,
  data,
  routeWorkflow,
}: {
  locale: Locale;
  data: ReviewsRunningConfig;
  routeWorkflow: RouteWorkflowConfig | null;
}) {
  return (
    <SectionCard tier="primary">
      <CardHeader>
        <SectionCardTitle>{t(locale, "admin.runtime.reviewsTitle")}</SectionCardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">{t(locale, "admin.runtime.reviewsDescription")}</p>
        <p className="mt-4 text-base font-medium" data-reviews-running="answer">
          {t(
            locale,
            data.answer === "unreadable-state" && data.unreadableSource !== null
              ? (REVIEWS_UNREADABLE_KEYS[data.unreadableSource] ??
                  "admin.runtime.reviewsAnswerUnreadableState")
              : REVIEWS_ANSWER_KEYS[data.answer],
          )}
        </p>
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <dt className="text-muted-foreground">{t(locale, "admin.runtime.reviewsPlatformLabel")}</dt>
            <dd className="font-medium" data-reviews-running="platform">
              {reviewsPlatform(locale, data.platform)}
            </dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-muted-foreground">{t(locale, "admin.runtime.reviewsRouteLabel")}</dt>
            <dd className="font-medium" data-reviews-running="route">
              {t(locale, routeWorkflow === null
                ? "admin.runtime.reviewsRouteUnreadable"
                : routeWorkflow.reason === "read-failed"
                  ? "admin.runtime.reviewsRouteDegraded"
                  : routeWorkflow.degraded
                    ? "admin.runtime.reviewsRouteUntrusted"
                    : routeWorkflow.mode === "on"
                      ? "admin.runtime.reviewsRouteOn"
                      : "admin.runtime.reviewsRouteOff")}
            </dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-muted-foreground">{t(locale, "admin.runtime.reviewsPausedAppsLabel")}</dt>
            <dd className="font-medium" data-reviews-running="paused-apps">
              {data.pausedApps === null
                ? t(locale, "admin.runtime.reviewsPausedAppsUnreadable")
                : data.pausedApps}
            </dd>
          </div>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground" data-reviews-running="precedence">
          {t(locale, "admin.runtime.reviewsPrecedence")}
        </p>
        {data.appsHref === null ? null : (
          <a
            className="mt-4 inline-flex w-fit text-sm text-(--tone-neutral-fg) hover:underline"
            href={data.appsHref}
          >
            {t(locale, "admin.runtime.reviewsPausedAppsLink")}
          </a>
        )}
      </CardContent>
    </SectionCard>
  );
}
function CardOutcome({
  notice,
  status,
}: {
  notice: { kind: "success" | "error"; message: string } | null;
  status: SaveStatus;
}) {
  if (notice === null) return null;
  if (notice.kind === "success") {
    return status === "success" ? (
      <span role="status" className="sr-only">
        {notice.message}
      </span>
    ) : null;
  }
  return (
    <div className="mt-4">
      <PageNotice kind={notice.kind} message={notice.message} />
    </div>
  );
}
function DurationReportCard({
  locale,
  state,
  reload,
  onApply,
}: {
  locale: Locale;
  state: Loaded<DurationReport>;
  reload: () => void;
  onApply: (capMs: number) => void;
}) {
  const [candidate, setCandidate] = useState("");
  const candidateValue = Number(candidate);
  const candidateValid =
    candidate.trim() !== "" &&
    Number.isInteger(candidateValue) &&
    candidateValue >= DURATION_REPORT_CAP_MIN_MS &&
    candidateValue <= DURATION_REPORT_CAP_MAX_MS;
  const formatMs = (value: number | null): string => (value === null ? "—" : `${Math.round(value)} ms`);
  return (
    <SectionCard tier="secondary">
      <CardHeader>
        <SectionCardTitle>{t(locale, "admin.runtime.durationTitle")}</SectionCardTitle>
      </CardHeader>
      <CardContent>
        {state.status === "loading" ? (
          <p className="text-sm text-muted-foreground">{t(locale, "common.loading")}</p>
        ) : state.status === "error" ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-muted-foreground">
              {withDetail(locale, t(locale, "common.loadFailed"), state.detail)}
            </p>
            <Button type="button" variant="secondary" onClick={reload}>
              {t(locale, "common.retry")}
            </Button>
          </div>
        ) : (
          (() => {
            const report = state.data;
            const rows: ReadonlyArray<{ key: string; label: DictionaryKey; value: DurationPercentiles | null }> = [
              { key: "total", label: "admin.runtime.durationTotal", value: report.total },
              { key: "queue-wait", label: "admin.runtime.durationQueueWait", value: report.phases.queueWait },
              { key: "execution", label: "admin.runtime.durationExecution", value: report.phases.execution },
              { key: "publication", label: "admin.runtime.durationPublication", value: report.phases.publication },
            ];
            const cutoff = report.cutoff;
            const excluded = report.excluded;
            const excludedTotal =
              excluded["check-open-at-settle"] +
              excluded["no-settlement-record"] +
              excluded["no-boundary"] +
              excluded.unsettled +
              excluded["pre-prepare"];
            const excludedParams = {
              checkOpen: excluded["check-open-at-settle"],
              recordMissing: excluded["no-settlement-record"],
              noBoundary: excluded["no-boundary"],
              unsettled: excluded.unsettled,
              prePrepare: excluded["pre-prepare"],
            };
            return (
              <>
                <p className="text-sm text-muted-foreground" data-duration="description">
                  {t(locale, "admin.runtime.durationDescription", { days: report.window.days })}
                </p>
                {report.sampleSize === 0 ? (
                  <p className="mt-4 text-sm font-medium" data-duration="empty">
                    {excludedTotal === 0
                      ? t(locale, "admin.runtime.durationEmpty")
                      : t(locale, "admin.runtime.durationEmptyExcluded", {
                          n: excludedTotal,
                          ...excludedParams,
                        })}
                  </p>
                ) : (
                  <>
                    <p className="mt-2 text-xs text-muted-foreground" data-duration="sample">
                      {t(locale, "admin.runtime.durationSample", { n: report.sampleSize })}
                    </p>
                    <table className="mt-3 w-full text-sm">
                      <thead>
                        <tr className="text-left text-muted-foreground">
                          <th className="py-1 font-normal" />
                          <th className="py-1 font-normal">{t(locale, "admin.runtime.durationP50")}</th>
                          <th className="py-1 font-normal">{t(locale, "admin.runtime.durationP90")}</th>
                          <th className="py-1 font-normal">{t(locale, "admin.runtime.durationMax")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row) => (
                          <tr key={row.key} className="border-t border-(--border-subtle)">
                            <td className="py-1 text-muted-foreground">{t(locale, row.label)}</td>
                            <td className="py-1 font-medium" data-duration={`${row.key}-p50`}>
                              {formatMs(row.value?.p50Ms ?? null)}
                            </td>
                            <td className="py-1 font-medium" data-duration={`${row.key}-p90`}>
                              {formatMs(row.value?.p90Ms ?? null)}
                            </td>
                            <td className="py-1 font-medium" data-duration={`${row.key}-max`}>
                              {formatMs(row.value?.maxMs ?? null)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(locale, "admin.runtime.durationBuckets")}
                    </p>
                    <p className="mt-3 text-xs text-muted-foreground" data-duration="excluded">
                      {t(locale, "admin.runtime.durationExcluded", excludedParams)}
                    </p>
                  </>
                )}
                <p className="mt-2 text-xs text-muted-foreground" data-duration="failure-tail">
                  {t(locale, "admin.runtime.durationFailureTail")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-duration="settlement-basis">
                  {t(locale, "admin.runtime.durationSettlementBasis")}
                </p>
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (candidateValid) onApply(candidateValue);
                  }}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="duration-candidate-cap">
                      {t(locale, "admin.runtime.durationCandidateLabel")}
                    </label>
                    <Input
                      id="duration-candidate-cap"
                      className="w-48"
                      inputMode="numeric"
                      autoComplete="off"
                      value={candidate}
                      onChange={(event) => setCandidate(event.target.value)}
                    />
                    {candidate.trim() !== "" && !candidateValid ? (
                      <p className="text-xs text-(--tone-warn-fg)" data-duration="candidate-range">
                        {t(locale, "admin.runtime.durationCandidateRange", {
                          min: DURATION_REPORT_CAP_MIN_MS,
                          max: DURATION_REPORT_CAP_MAX_MS,
                        })}
                      </p>
                    ) : null}
                  </div>
                  <Button type="submit" variant="secondary" disabled={!candidateValid}>
                    {t(locale, "admin.runtime.durationCandidateApply")}
                  </Button>
                </form>
                {cutoff === null ? null : (
                  <div className="mt-3 text-sm" data-duration="cutoff">
                    {report.sampleSize === 0 ? (
                      <p>{t(locale, "admin.runtime.durationCutoffEmpty")}</p>
                    ) : cutoff.over === 0 ? (
                      <p>{t(locale, "admin.runtime.durationCutoffNone", { cap: cutoff.capMs })}</p>
                    ) : (
                      <p>
                        {t(locale, "admin.runtime.durationCutoff", {
                          cap: cutoff.capMs,
                          over: cutoff.over,
                          n: report.sampleSize,
                          share: cutoff.share === null ? "—" : `${(cutoff.share * 100).toFixed(1)}%`,
                        })}
                      </p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(locale, "admin.runtime.durationCrossed", {
                        queueWait: cutoff.crossed.queueWait,
                        execution: cutoff.crossed.execution,
                        publication: cutoff.crossed.publication,
                      })}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(locale, "admin.runtime.durationCaveat")}
                    </p>
                  </div>
                )}
              </>
            );
          })()
        )}
      </CardContent>
    </SectionCard>
  );
}
export function RuntimePage({ locale }: { locale: Locale }) {
  const { state, reload, update } = useLoaded(readRuntime);
  const [durationCapMs, setDurationCapMs] = useState<number | null>(null);
  // Read alongside the snapshot, not after it: the analysis card no longer waits
  // for the runtime payload, so both requests are in flight together.
  const durationRead = useMemo(() => () => readDurationReport(durationCapMs), [durationCapMs]);
  const duration = useLoaded(durationRead);
  const multipliers = useLoaded(readBotMultipliers);
  const [draft, setDraft] = useState<string | null>(null);
  const [levelDraft, setLevelDraft] = useState<string | null>(null);
  const [ciTimeoutDraft, setCiTimeoutDraft] = useState<string | null>(null);
  const [workspaceConcurrencyDraft, setWorkspaceConcurrencyDraft] = useState<string | null>(null);
  const [multiPushStrategyDraft, setMultiPushStrategyDraft] = useState<MultiPushStrategy | null>(null);
  const [multiPushDebounceDraft, setMultiPushDebounceDraft] = useState<string | null>(null);
  const [terminalizeDraft, setTerminalizeDraft] = useState<string | null>(null);
  const [updateDraft, setUpdateDraft] = useState<string | null>(null);
  const [retryDraft, setRetryDraft] = useState<string | null>(null);
  const [attemptsDraft, setAttemptsDraft] = useState<string | null>(null);
  const [outboxDraft, setOutboxDraft] = useState<string | null>(null);
  const [signalRetryDraft, setSignalRetryDraft] = useState<string | null>(null);
  const [signalAttemptsDraft, setSignalAttemptsDraft] = useState<string | null>(null);
  const [signalOutboxDraft, setSignalOutboxDraft] = useState<string | null>(null);
  const [signalFromDraft, setSignalFromDraft] = useState<string | null>(null);
  const [signalToDraft, setSignalToDraft] = useState<string | null>(null);
  const [reconcileDraft, setReconcileDraft] = useState<Partial<Record<ReconcileField, string>>>({});
  const [sweepDraft, setSweepDraft] = useState<Partial<Record<SweepField, string>>>({});
  const [recheckDraft, setRecheckDraft] = useState<string | null>(null);
  const [seatLinesDraft, setSeatLinesDraft] = useState<string | null>(null);
  const [seatSeatsDraft, setSeatSeatsDraft] = useState<string | null>(null);
  const [lostReplyDraft, setLostReplyDraft] = useState<string | null>(null);
  const [preemptionGraceDraft, setPreemptionGraceDraft] = useState<string | null>(null);
  const [livenessHeartbeatDraft, setLivenessHeartbeatDraft] = useState<string | null>(null);
  const [drainCushionDraft, setDrainCushionDraft] = useState<string | null>(null);
  const [checkProgressDraft, setCheckProgressDraft] = useState<string | null>(null);
  const [proLimitDraft, setProLimitDraft] = useState<string | null>(null);
  const [publicOriginDraft, setPublicOriginDraft] = useState<string | null>(null);
  const [freeSharedBotAllowedTarget, setFreeSharedBotAllowedTarget] = useState<boolean | null>(null);
  const [llmProxyEnabledTarget, setLlmProxyEnabledTarget] = useState<boolean | null>(null);
  const [llmProxyPolicyDraft, setLlmProxyPolicyDraft] = useState<
    Partial<Record<keyof LlmProxyPolicy, string>>
  >({});
  const [freeSharedBotMinAgeDraft, setFreeSharedBotMinAgeDraft] = useState<string | null>(null);
  const [billingGraceDraft, setBillingGraceDraft] = useState<string | null>(null);
  const [gateRetentionDraft, setGateRetentionDraft] = useState<string | null>(null);
  const [billingLowBalanceDraft, setBillingLowBalanceDraft] = useState<string | null>(null);
  const [attemptCapDraft, setAttemptCapDraft] = useState<string | null>(null);
  const [attemptCapConfirming, setAttemptCapConfirming] = useState(false);
  const [attemptCapSaveUnknown, setAttemptCapSaveUnknown] = useState(false);
  const [attemptCapEcho, setAttemptCapEcho] = useState<number | null>(null);
  const [attemptCapChangedElsewhere, setAttemptCapChangedElsewhere] = useState<number | null>(null);
  const [maintenanceTarget, setMaintenanceTarget] = useState<boolean | null>(null);
  const [reasonDraft, setReasonDraft] = useState<string | null>(null);
  const [replayFailureIdDraft, setReplayFailureIdDraft] = useState("");
  const [lifecycleDraft, setLifecycleDraft] = useState<LifecycleDraft>(EMPTY_LIFECYCLE_DRAFT);
  const [busy, setBusy] = useState(false);
  const concurrencySignal = useSaveSignal();
  const workspaceConcurrencySignal = useSaveSignal();
  const multiPushSignal = useSaveSignal();
  const checkBudgetsSignal = useSaveSignal();
  const commentClaimSignal = useSaveSignal();
  const reviewSignalSignal = useSaveSignal();
  const reconcileSignal = useSaveSignal();
  const sweepSignal = useSaveSignal();
  const recheckAssignmentSignal = useSaveSignal();
  const seatSettingsSignal = useSaveSignal();
  const lostReplySignal = useSaveSignal();
  const preemptionGraceSignal = useSaveSignal();
  const livenessHeartbeatSignal = useSaveSignal();
  const drainCushionSignal = useSaveSignal();
  const checkProgressSignal = useSaveSignal();
  const proLimitSignal = useSaveSignal();
  const publicOriginSignal = useSaveSignal();
  const freeSharedBotAllowedSignal = useSaveSignal();
  const llmProxyEnabledSignal = useSaveSignal();
  const llmProxyPolicySignal = useSaveSignal();
  const freeSharedBotMinAgeSignal = useSaveSignal();
  const billingGraceSignal = useSaveSignal();
  const gateRetentionSignal = useSaveSignal();
  const billingLowBalanceSignal = useSaveSignal();
  const attemptCapSignal = useSaveSignal();
  const maintenanceSignal = useSaveSignal();
  const reviewLevelSignal = useSaveSignal();
  const ciStatusTimeoutSignal = useSaveSignal();
  const maintenanceReplaySignal = useSaveSignal();
  const lifecycleRetrySignal = useSaveSignal();
  const [notice, setNotice] = useState<{
    kind: "success" | "error";
    message: string;
    source:
      | "concurrency"
      | "workspaceConcurrency"
      | "multiPush"
      | "checkBudgets"
      | "commentClaim"
      | "reviewSignal"
      | "sweep"
      | "reconcile"
      | "recheckAssignment"
      | "seatSettings"
      | "lostReplySettle"
      | "preemptionGrace"
      | "livenessHeartbeat"
      | "drainCushion"
      | "checkProgress"
      | "proAppLimit"
      | "publicOrigin"
      | "freeSharedBotAllowed"
      | "llmProxyEnabled"
      | "llmProxyPolicy"
      | "freeSharedBotMinGithubAgeDays"
      | "billingPastDueGraceHours"
      | "gateSecretsRetentionHours"
      | "billingLowBalanceWarnPercent"
      | "attemptCap"
      | "maintenance"
      | "reviewLevel"
      | "ciStatusTimeout"
      | "maintenanceReplay"
      | "lifecycleRetry";
  } | null>(null);
  async function onSubmit(
    event: SubmitEvent<HTMLFormElement>,
    stored: number,
    degraded: boolean,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(degraded, draft)) return;
    const next = Number((draft ?? String(stored)).trim());
    setBusy(true);
    setNotice(null);
    concurrencySignal.start();
    try {
      const saved = await setSystemConcurrency(next);
      update((data) => ({ ...data, concurrency: saved, degraded: false }));
      setDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.concurrencySaved"),
        source: "concurrency",
      });
      concurrencySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.concurrencyFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "concurrency",
      });
      concurrencySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveWorkspaceConcurrency(
    event: SubmitEvent<HTMLFormElement>,
    stored: WorkspaceConcurrencyConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const storedText = stored.degraded ? "" : String(stored.value);
    if (workspaceConcurrencyDraft === null || workspaceConcurrencyDraft === storedText) return;
    const trimmed = workspaceConcurrencyDraft.trim();
    const value = Number(trimmed);
    if (
      trimmed === "" ||
      !Number.isInteger(value) ||
      value < stored.min ||
      value > stored.max
    ) {
      return;
    }
    setBusy(true);
    setNotice(null);
    workspaceConcurrencySignal.start();
    try {
      const saved = await setWorkspaceDefaultConcurrency(value, stored);
      update((data) => ({ ...data, workspaceConcurrency: saved }));
      setWorkspaceConcurrencyDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.workspaceConcurrencySaved"),
        source: "workspaceConcurrency",
      });
      workspaceConcurrencySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.workspaceConcurrencyFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "workspaceConcurrency",
      });
      workspaceConcurrencySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveMultiPush(
    event: SubmitEvent<HTMLFormElement>,
    stored: MultiPushConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const storedDebounce = stored.degraded ? "" : String(stored.debounceMs);
    const strategy = multiPushStrategyDraft ?? stored.strategy;
    const debounceText = multiPushDebounceDraft ?? storedDebounce;
    const dirty =
      (multiPushStrategyDraft !== null && multiPushStrategyDraft !== stored.strategy) ||
      (multiPushDebounceDraft !== null && multiPushDebounceDraft !== storedDebounce);
    if (!dirty) return;
    const trimmed = debounceText.trim();
    const debounceMs = Number(trimmed);
    if (
      trimmed === "" ||
      !Number.isInteger(debounceMs) ||
      debounceMs < stored.debounceMin ||
      debounceMs > stored.debounceMax
    ) {
      return;
    }
    setBusy(true);
    setNotice(null);
    multiPushSignal.start();
    try {
      const saved = await setMultiPushSettings({ strategy, debounceMs }, stored);
      update((data) => ({ ...data, multiPush: saved }));
      setMultiPushStrategyDraft(null);
      setMultiPushDebounceDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.multiPushSaved"),
        source: "multiPush",
      });
      multiPushSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.multiPushFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "multiPush",
      });
      multiPushSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveBudgets(
    event: SubmitEvent<HTMLFormElement>,
    stored: CheckBudgetConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (
      concurrencySubmitBlocked(stored.degraded, terminalizeDraft) ||
      concurrencySubmitBlocked(stored.degraded, updateDraft)
    ) {
      return;
    }
    const terminalizeMs = Number((terminalizeDraft ?? String(stored.terminalizeMs)).trim());
    const updateMs = Number((updateDraft ?? String(stored.updateMs)).trim());
    setBusy(true);
    setNotice(null);
    checkBudgetsSignal.start();
    try {
      const saved = await setCheckBudgets({ terminalizeMs, updateMs }, stored);
      update((data) => ({ ...data, checkBudgets: saved }));
      setTerminalizeDraft(null);
      setUpdateDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.checkSaved"),
        source: "checkBudgets",
      });
      checkBudgetsSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.checkFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "checkBudgets",
      });
      checkBudgetsSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveClaim(
    event: SubmitEvent<HTMLFormElement>,
    stored: CommentClaimConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (
      concurrencySubmitBlocked(stored.degraded, retryDraft) ||
      concurrencySubmitBlocked(stored.degraded, attemptsDraft) ||
      concurrencySubmitBlocked(stored.degraded, outboxDraft)
    ) {
      return;
    }
    const retryMs = Number((retryDraft ?? String(stored.retryMs)).trim());
    const maxAttempts = Number((attemptsDraft ?? String(stored.maxAttempts)).trim());
    const outboxCap = Number((outboxDraft ?? String(stored.outboxCap)).trim());
    setBusy(true);
    setNotice(null);
    commentClaimSignal.start();
    try {
      const saved = await setCommentClaimSettings({ retryMs, maxAttempts, outboxCap }, stored);
      update((data) => ({ ...data, commentClaim: saved }));
      setRetryDraft(null);
      setAttemptsDraft(null);
      setOutboxDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.claimSaved"),
        source: "commentClaim",
      });
      commentClaimSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.claimFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "commentClaim",
      });
      commentClaimSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveSignal(
    event: SubmitEvent<HTMLFormElement>,
    stored: ReviewSignalConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (
      concurrencySubmitBlocked(stored.degraded, signalRetryDraft) ||
      concurrencySubmitBlocked(stored.degraded, signalAttemptsDraft) ||
      concurrencySubmitBlocked(stored.degraded, signalOutboxDraft)
    ) {
      return;
    }
    const retryMs = Number((signalRetryDraft ?? String(stored.retryMs)).trim());
    const maxAttempts = Number((signalAttemptsDraft ?? String(stored.maxAttempts)).trim());
    const outboxCap = Number((signalOutboxDraft ?? String(stored.outboxCap)).trim());
    // An empty instant is the operator's "off" — never a partial window.
    const fromRaw = (signalFromDraft ?? stored.backfillFrom ?? "").trim();
    const toRaw = (signalToDraft ?? stored.backfillTo ?? "").trim();
    const backfillFrom = fromRaw === "" ? null : fromRaw;
    const backfillTo = toRaw === "" ? null : toRaw;
    setBusy(true);
    setNotice(null);
    reviewSignalSignal.start();
    try {
      const saved = await setReviewSignalSettings(
        { retryMs, maxAttempts, outboxCap, backfillFrom, backfillTo },
        stored,
      );
      update((data) => ({ ...data, reviewSignal: saved }));
      setSignalRetryDraft(null);
      setSignalAttemptsDraft(null);
      setSignalOutboxDraft(null);
      setSignalFromDraft(null);
      setSignalToDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.signalSaved"),
        source: "reviewSignal",
      });
      reviewSignalSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.signalFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "reviewSignal",
      });
      reviewSignalSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveReconcile(event: SubmitEvent<HTMLFormElement>, stored: ReconcileConfig): Promise<void> {
    event.preventDefault();
    if (busy || RECONCILE_FIELDS.some((field) => concurrencySubmitBlocked(stored.degraded, reconcileDraft[field] ?? null))) {
      return;
    }
    const values = {} as ReconcileValues;
    for (const field of RECONCILE_FIELDS) {
      values[field] = Number(reconcileDraft[field] ?? stored.values[field]);
    }
    setBusy(true);
    setNotice(null);
    reconcileSignal.start();
    try {
      await saveReconcileSettings(values);
      update((data) => ({ ...data, reconcile: { ...stored, values, degraded: false } }));
      setReconcileDraft({});
      setNotice({ kind: "success", message: t(locale, "admin.runtime.reconcileSaved"), source: "reconcile" });
      reconcileSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.reconcileFailed");
      setNotice({
        kind: "error",
        message: error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
        source: "reconcile",
      });
      reconcileSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveSweep(event: SubmitEvent<HTMLFormElement>, stored: SweepConfig): Promise<void> {
    event.preventDefault();
    if (busy || SWEEP_FIELDS.some((field) => concurrencySubmitBlocked(sweepFieldUnreadable(stored, field), sweepDraft[field] ?? null))) {
      return;
    }
    const values = {} as SweepValues;
    for (const field of SWEEP_FIELDS) {
      values[field] = Number(sweepDraft[field] ?? stored.values[field]);
    }
    setBusy(true);
    setNotice(null);
    sweepSignal.start();
    try {
      await saveSweepSettings(values);
      update((data) => ({ ...data, sweep: { ...stored, values, degraded: false, invalid: [] } }));
      setSweepDraft({});
      setNotice({ kind: "success", message: t(locale, "admin.runtime.sweepSaved"), source: "sweep" });
      sweepSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.sweepFailed");
      setNotice({
        kind: "error",
        message: error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
        source: "sweep",
      });
      sweepSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveLevel(event: SubmitEvent<HTMLFormElement>, stored: ReviewLevelConfig): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const value = levelDraft ?? stored.value;
    setBusy(true);
    setNotice(null);
    reviewLevelSignal.start();
    try {
      await saveReviewLevel(value);
      update((data) => ({ ...data, reviewLevel: { ...stored, value, degraded: false } }));
      setLevelDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.reviewLevelSaved"),
        source: "reviewLevel",
      });
      reviewLevelSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.reviewLevelFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "reviewLevel",
      });
      reviewLevelSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveCiStatusTimeout(
    event: SubmitEvent<HTMLFormElement>,
    stored: CiStatusTimeoutConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, ciTimeoutDraft)) return;
    const value = Number((ciTimeoutDraft ?? String(stored.value)).trim());
    if (!Number.isInteger(value) || value < stored.min || value > stored.max) return;
    setBusy(true);
    setNotice(null);
    ciStatusTimeoutSignal.start();
    try {
      await saveCiStatusTimeout(value);
      update((data) => ({ ...data, ciStatusTimeout: { ...stored, value, degraded: false } }));
      setCiTimeoutDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.ciStatusTimeoutSaved"),
        source: "ciStatusTimeout",
      });
      ciStatusTimeoutSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.ciStatusTimeoutFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "ciStatusTimeout",
      });
      ciStatusTimeoutSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onReplayMaintenanceDeferred(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const failureId = replayFailureIdDraft.trim();
    if (failureId === "") return;
    setBusy(true);
    setNotice(null);
    maintenanceReplaySignal.start();
    try {
      await replayMaintenanceDeferred(failureId);
      setReplayFailureIdDraft("");
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.maintenanceReplayRequested"),
        source: "maintenanceReplay",
      });
      maintenanceReplaySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.maintenanceReplayFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "maintenanceReplay",
      });
      maintenanceReplaySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onRetryLifecycle(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const input = lifecycleRetryInput(lifecycleDraft);
    if (input === null) return;
    setBusy(true);
    setNotice(null);
    lifecycleRetrySignal.start();
    try {
      await retryLifecycle(input);
      setLifecycleDraft(EMPTY_LIFECYCLE_DRAFT);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.lifecycleRetryRequested"),
        source: "lifecycleRetry",
      });
      lifecycleRetrySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.lifecycleRetryFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "lifecycleRetry",
      });
      lifecycleRetrySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  function setLifecycleField(field: keyof LifecycleDraft, value: string): void {
    setLifecycleDraft((current) => ({ ...current, [field]: value }));
  }
  async function onSaveRecheck(
    event: SubmitEvent<HTMLFormElement>,
    stored: RecheckAssignmentConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, recheckDraft)) return;
    const maxBytes = Number((recheckDraft ?? String(stored.maxBytes)).trim());
    setBusy(true);
    setNotice(null);
    recheckAssignmentSignal.start();
    try {
      const saved = await setRecheckAssignmentMaxBytes(maxBytes, stored);
      update((data) => ({ ...data, recheckAssignment: saved }));
      setRecheckDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.recheckSaved"),
        source: "recheckAssignment",
      });
      recheckAssignmentSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.recheckFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "recheckAssignment",
      });
      recheckAssignmentSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveSeats(
    event: SubmitEvent<HTMLFormElement>,
    stored: SeatSettingsConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (stored.degraded && seatLinesDraft === null && seatSeatsDraft === null) return;
    const smallDiffMaxLines = Number(
      (seatLinesDraft ?? String(stored.smallDiffMaxLines)).trim(),
    );
    const smallDiffSeats = Number((seatSeatsDraft ?? String(stored.smallDiffSeats)).trim());
    setBusy(true);
    setNotice(null);
    seatSettingsSignal.start();
    try {
      const saved = await setSeatSettings(smallDiffMaxLines, smallDiffSeats, stored);
      update((data) => ({ ...data, seatSettings: saved }));
      setSeatLinesDraft(null);
      setSeatSeatsDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.seatSettingsSaved"),
        source: "seatSettings",
      });
      seatSettingsSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.seatSettingsFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "seatSettings",
      });
      seatSettingsSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveLostReply(
    event: SubmitEvent<HTMLFormElement>,
    stored: LostReplySettleConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, lostReplyDraft)) return;
    const settleMs = Number((lostReplyDraft ?? String(stored.settleMs)).trim());
    setBusy(true);
    setNotice(null);
    lostReplySignal.start();
    try {
      const saved = await setLostReplySettleMs(settleMs, stored);
      update((data) => ({ ...data, lostReplySettle: saved }));
      setLostReplyDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.lostReplySaved"),
        source: "lostReplySettle",
      });
      lostReplySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.lostReplyFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "lostReplySettle",
      });
      lostReplySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSavePreemptionGrace(
    event: SubmitEvent<HTMLFormElement>,
    stored: PreemptionGraceConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, preemptionGraceDraft)) return;
    const graceMs = Number((preemptionGraceDraft ?? String(stored.graceMs)).trim());
    setBusy(true);
    setNotice(null);
    preemptionGraceSignal.start();
    try {
      const saved = await setPreemptionGraceMs(graceMs, stored);
      update((data) => ({ ...data, preemptionGrace: saved }));
      setPreemptionGraceDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.preemptionGraceSaved"),
        source: "preemptionGrace",
      });
      preemptionGraceSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.preemptionGraceFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "preemptionGrace",
      });
      preemptionGraceSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveLivenessHeartbeat(
    event: SubmitEvent<HTMLFormElement>,
    stored: LivenessHeartbeatConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, livenessHeartbeatDraft)) return;
    const heartbeatTimeoutMs = Number(
      (livenessHeartbeatDraft ?? String(stored.heartbeatTimeoutMs)).trim(),
    );
    setBusy(true);
    setNotice(null);
    livenessHeartbeatSignal.start();
    try {
      const saved = await setLivenessHeartbeatTimeoutMs(heartbeatTimeoutMs, stored);
      update((data) => ({ ...data, livenessHeartbeat: saved }));
      setLivenessHeartbeatDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.livenessHeartbeatSaved"),
        source: "livenessHeartbeat",
      });
      livenessHeartbeatSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.livenessHeartbeatFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "livenessHeartbeat",
      });
      livenessHeartbeatSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveDrainCushion(
    event: SubmitEvent<HTMLFormElement>,
    stored: DrainCushionConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, drainCushionDraft)) return;
    const cushion = Number((drainCushionDraft ?? String(stored.cushion)).trim());
    setBusy(true);
    setNotice(null);
    drainCushionSignal.start();
    try {
      const saved = await setDrainCushion(cushion, stored);
      update((data) => ({ ...data, drainCushion: saved }));
      setDrainCushionDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.drainCushionSaved"),
        source: "drainCushion",
      });
      drainCushionSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.drainCushionFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "drainCushion",
      });
      drainCushionSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveCheckProgress(
    event: SubmitEvent<HTMLFormElement>,
    stored: CheckProgressConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, checkProgressDraft)) return;
    const progressIntervalMs = Number(
      (checkProgressDraft ?? String(stored.progressIntervalMs)).trim(),
    );
    setBusy(true);
    setNotice(null);
    checkProgressSignal.start();
    try {
      const saved = await setCheckProgressIntervalMs(progressIntervalMs, stored);
      update((data) => ({ ...data, checkProgress: saved }));
      setCheckProgressDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.checkProgressSaved"),
        source: "checkProgress",
      });
      checkProgressSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.checkProgressFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "checkProgress",
      });
      checkProgressSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveProAppLimit(
    event: SubmitEvent<HTMLFormElement>,
    stored: ProAppLimitConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, proLimitDraft)) return;
    const value = Number((proLimitDraft ?? String(stored.value)).trim());
    setBusy(true);
    setNotice(null);
    proLimitSignal.start();
    try {
      const saved = await setProAppLimit(value);
      update((data) => ({ ...data, proAppLimit: { ...stored, value: saved, degraded: false } }));
      setProLimitDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.proAppLimitSaved"),
        source: "proAppLimit",
      });
      proLimitSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.proAppLimitFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "proAppLimit",
      });
      proLimitSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSavePublicOrigin(
    event: SubmitEvent<HTMLFormElement>,
    stored: PublicOriginConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const next = (publicOriginDraft ?? (stored.value ?? "")).trim();
    if (!publicOriginValid(next)) return;
    setBusy(true);
    setNotice(null);
    publicOriginSignal.start();
    try {
      const saved = await setPublicOrigin(next === "" ? null : next, stored.default);
      update((data) => ({ ...data, publicOrigin: saved }));
      setPublicOriginDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.publicOriginSaved"),
        source: "publicOrigin",
      });
      publicOriginSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.publicOriginFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "publicOrigin",
      });
      publicOriginSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveFreeSharedBotAllowed(
    stored: FreeSharedBotAllowedConfig,
    value: boolean,
  ): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    freeSharedBotAllowedSignal.start();
    try {
      const saved = await setFreeSharedBotAllowed(value);
      update((data) => ({
        ...data,
        freeSharedBotAllowed: { ...stored, value: saved, degraded: false },
      }));
      setFreeSharedBotAllowedTarget(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.freeSharedBotAllowedSaved"),
        source: "freeSharedBotAllowed",
      });
      freeSharedBotAllowedSignal.succeed();
    } catch (error) {
      setFreeSharedBotAllowedTarget(null);
      const generic = t(locale, "admin.runtime.freeSharedBotAllowedFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "freeSharedBotAllowed",
      });
      freeSharedBotAllowedSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveLlmProxyEnabled(
    stored: LlmProxyEnabledConfig,
    value: boolean,
  ): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    llmProxyEnabledSignal.start();
    try {
      const saved = await setLlmProxyEnabled(value);
      update((data) => ({
        ...data,
        llmProxyEnabled: { ...stored, value: saved, degraded: false },
      }));
      setLlmProxyEnabledTarget(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.llmProxyEnabledSaved"),
        source: "llmProxyEnabled",
      });
      llmProxyEnabledSignal.succeed();
    } catch (error) {
      setLlmProxyEnabledTarget(null);
      const generic = t(locale, "admin.runtime.llmProxyEnabledFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "llmProxyEnabled",
      });
      llmProxyEnabledSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveLlmProxyPolicy(
    event: SubmitEvent<HTMLFormElement>,
    stored: LlmProxyPolicyConfig,
  ): Promise<void> {
    event.preventDefault();
    if (
      busy ||
      stored.bounds.some((bound) =>
        concurrencySubmitBlocked(stored.degraded, llmProxyPolicyDraft[bound.key] ?? null),
      )
    ) {
      return;
    }
    const value = {} as LlmProxyPolicy;
    for (const bound of stored.bounds) {
      value[bound.key] = Number(llmProxyPolicyDraft[bound.key] ?? stored.value[bound.key]);
    }
    setBusy(true);
    setNotice(null);
    llmProxyPolicySignal.start();
    try {
      const saved = await setLlmProxyPolicy(value);
      update((data) => ({ ...data, llmProxyPolicy: { ...stored, value: saved, degraded: false } }));
      setLlmProxyPolicyDraft({});
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.llmProxyPolicySaved"),
        source: "llmProxyPolicy",
      });
      llmProxyPolicySignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.llmProxyPolicyFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "llmProxyPolicy",
      });
      llmProxyPolicySignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveFreeSharedBotMinGithubAgeDays(
    event: SubmitEvent<HTMLFormElement>,
    stored: FreeSharedBotMinGithubAgeDaysConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, freeSharedBotMinAgeDraft)) return;
    const value = Number((freeSharedBotMinAgeDraft ?? String(stored.value)).trim());
    setBusy(true);
    setNotice(null);
    freeSharedBotMinAgeSignal.start();
    try {
      const saved = await setFreeSharedBotMinGithubAgeDays(value);
      update((data) => ({
        ...data,
        freeSharedBotMinGithubAgeDays: { ...stored, value: saved, degraded: false },
      }));
      setFreeSharedBotMinAgeDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysSaved"),
        source: "freeSharedBotMinGithubAgeDays",
      });
      freeSharedBotMinAgeSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "freeSharedBotMinGithubAgeDays",
      });
      freeSharedBotMinAgeSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveBillingGrace(
    event: SubmitEvent<HTMLFormElement>,
    stored: BillingPastDueGraceConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, billingGraceDraft)) return;
    const hours = Number((billingGraceDraft ?? String(stored.hours)).trim());
    setBusy(true);
    setNotice(null);
    billingGraceSignal.start();
    try {
      const saved = await setBillingPastDueGrace(hours);
      update((data) => ({
        ...data,
        billingPastDueGraceHours: { ...stored, hours: saved, degraded: false },
      }));
      setBillingGraceDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.billingGraceSaved"),
        source: "billingPastDueGraceHours",
      });
      billingGraceSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.billingGraceFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "billingPastDueGraceHours",
      });
      billingGraceSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveGateRetention(
    event: SubmitEvent<HTMLFormElement>,
    stored: GateSecretsRetentionConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, gateRetentionDraft)) return;
    const value = Number((gateRetentionDraft ?? String(stored.value)).trim());
    setBusy(true);
    setNotice(null);
    gateRetentionSignal.start();
    try {
      const saved = await setGateSecretsRetention(value);
      update((data) => ({
        ...data,
        gateSecretsRetentionHours: { ...stored, value: saved, degraded: false },
      }));
      setGateRetentionDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.gateSecretsRetentionSaved"),
        source: "gateSecretsRetentionHours",
      });
      gateRetentionSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.gateSecretsRetentionFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "gateSecretsRetentionHours",
      });
      gateRetentionSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function onSaveBillingLowBalance(
    event: SubmitEvent<HTMLFormElement>,
    stored: BillingLowBalanceWarnConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, billingLowBalanceDraft)) return;
    const percent = Number((billingLowBalanceDraft ?? String(stored.percent)).trim());
    setBusy(true);
    setNotice(null);
    billingLowBalanceSignal.start();
    try {
      const saved = await setBillingLowBalanceWarnPercent(percent);
      update((data) => ({
        ...data,
        billingLowBalanceWarnPercent: { ...stored, percent: saved, degraded: false },
      }));
      setBillingLowBalanceDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.billingLowBalanceSaved"),
        source: "billingLowBalanceWarnPercent",
      });
      billingLowBalanceSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.billingLowBalanceFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "billingLowBalanceWarnPercent",
      });
      billingLowBalanceSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  async function confirmAttemptCap(echo: number | null): Promise<boolean> {
    const fresh = await readRuntime().catch(() => null);
    if (!fresh?.attemptCap) return false;
    update(() => fresh);
    setAttemptCapConfirming(false);
    setAttemptCapSaveUnknown(false);
    setAttemptCapEcho(null);
    setAttemptCapChangedElsewhere(
      echo === null || fresh.attemptCap.degraded || fresh.attemptCap.capMs === echo
        ? null
        : fresh.attemptCap.capMs,
    );
    return true;
  }
  async function onRetryAttemptCap(): Promise<void> {
    if (busy || !attemptCapConfirming) return;
    setBusy(true);
    try {
      await confirmAttemptCap(attemptCapEcho);
    } finally {
      setBusy(false);
    }
  }
  async function onSaveAttemptCap(
    event: SubmitEvent<HTMLFormElement>,
    stored: AttemptCapConfig,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (concurrencySubmitBlocked(stored.degraded, attemptCapDraft)) return;
    const capMs = Number((attemptCapDraft ?? String(stored.capMs)).trim());
    setBusy(true);
    setNotice(null);
    attemptCapSignal.start();
    setAttemptCapConfirming(true);
    setAttemptCapSaveUnknown(false);
    try {
      const saved = await setAttemptCap(capMs, stored);
      setAttemptCapDraft(null);
      setAttemptCapEcho(saved.capMs);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.attemptCapSaved"),
        source: "attemptCap",
      });
      attemptCapSignal.succeed();
      await confirmAttemptCap(saved.capMs);
    } catch (error) {
      if (error instanceof AdminWriteError && error.status >= 400 && error.status < 500) {
        setAttemptCapSaveUnknown(false);
        setAttemptCapEcho(null);
        const generic = t(locale, "admin.runtime.attemptCapFailed");
        setNotice({
          kind: "error",
          message: `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`,
          source: "attemptCap",
        });
        attemptCapSignal.fail();
        await confirmAttemptCap(null);
      } else {
        setAttemptCapSaveUnknown(true);
        setAttemptCapEcho(null);
        attemptCapSignal.fail();
      }
    } finally {
      setBusy(false);
    }
  }
  async function onSaveMaintenance(stored: MaintenanceConfig, enabled: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    maintenanceSignal.start();
    try {
      const saved = await setMaintenance(
        enabled ? { enabled, reason: (reasonDraft ?? "").trim() || undefined } : { enabled },
        stored,
      );
      update((data) => ({ ...data, maintenance: saved }));
      setMaintenanceTarget(null);
      setReasonDraft(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.runtime.maintenanceSaved"),
        source: "maintenance",
      });
      maintenanceSignal.succeed();
    } catch (error) {
      const generic = t(locale, "admin.runtime.maintenanceFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
        source: "maintenance",
      });
      maintenanceSignal.fail();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.runtime")}
        description={t(locale, "admin.runtime.description")}
        actions={<ConsolePath page="runtime" />}
      />
      <Screen
        state={state}
        failed={t(locale, "admin.runtime.loadFailed")}
        onRetry={reload}
        locale={locale}
      >
        {(data) => {
          const budgets = data.checkBudgets;
          const workspaceConcurrency = data.workspaceConcurrency;
          const multiPush = data.multiPush;
          const claim = data.commentClaim;
          const signal = data.reviewSignal;
          const sweep = data.sweep;
          const reconcile = data.reconcile;
          const recheck = data.recheckAssignment;
          const seatSettings = data.seatSettings;
          const attemptCap = data.attemptCap;
          const lostReplySettle = data.lostReplySettle;
          const preemptionGrace = data.preemptionGrace;
          const livenessHeartbeat = data.livenessHeartbeat;
          const drainCushion = data.drainCushion;
          const checkProgress = data.checkProgress;
          const proAppLimit = data.proAppLimit;
          const publicOrigin = data.publicOrigin;
          const publicOriginInput = publicOriginDraft ?? (publicOrigin?.value ?? "");
          const publicOriginInputValid = publicOriginValid(publicOriginInput.trim());
          const freeSharedBotAllowed = data.freeSharedBotAllowed;
          const llmProxyEnabled = data.llmProxyEnabled;
          const llmProxyPolicy = data.llmProxyPolicy;
          const freeSharedBotMinAgeDays = data.freeSharedBotMinGithubAgeDays;
          const billingGrace = data.billingPastDueGraceHours;
          const gateRetention = data.gateSecretsRetentionHours;
          const billingLowBalance = data.billingLowBalanceWarnPercent;
          const routeWorkflow = data.routeWorkflow;
          const drops = data.admissionDrops24h;
          const queue = data.queue;
          const reviewsRunning = data.reviewsRunning;
          const maintenance = data.maintenance;
          const level = data.reviewLevel;
          const ciStatusTimeout = data.ciStatusTimeout;
          const replayFailureId = replayFailureIdDraft.trim();
          const lifecycleInput = lifecycleRetryInput(lifecycleDraft);
          const maintenanceOn = maintenanceTarget ?? maintenance?.enabled ?? false;
          const freeSharedBotAllowedOn =
            freeSharedBotAllowedTarget ?? freeSharedBotAllowed?.value ?? false;
          const llmProxyEnabledOn = llmProxyEnabledTarget ?? llmProxyEnabled?.value ?? false;
          const workspaceStoredText = workspaceConcurrency?.degraded
            ? ""
            : workspaceConcurrency === null
              ? ""
              : String(workspaceConcurrency.value);
          const workspaceValue = workspaceConcurrencyDraft ?? workspaceStoredText;
          const workspaceTrimmed = workspaceValue.trim();
          const workspaceNumber = Number(workspaceTrimmed);
          const workspaceValid =
            workspaceConcurrency !== null &&
            workspaceTrimmed !== "" &&
            Number.isInteger(workspaceNumber) &&
            workspaceNumber >= workspaceConcurrency.min &&
            workspaceNumber <= workspaceConcurrency.max;
          const workspaceDirty =
            workspaceConcurrencyDraft !== null && workspaceConcurrencyDraft !== workspaceStoredText;
          const storedStrategy = multiPush?.strategy ?? "preempt";
          const storedDebounceText = multiPush?.degraded ? "" : (multiPush === null ? "" : String(multiPush.debounceMs));
          const selectedStrategy = multiPushStrategyDraft ?? storedStrategy;
          const debounceValue = multiPushDebounceDraft ?? storedDebounceText;
          const debounceTrimmed = debounceValue.trim();
          const debounceNumber = Number(debounceTrimmed);
          const debounceValid =
            multiPush !== null &&
            debounceTrimmed !== "" &&
            Number.isInteger(debounceNumber) &&
            debounceNumber >= multiPush.debounceMin &&
            debounceNumber <= multiPush.debounceMax;
          const multiPushDirty =
            (multiPushStrategyDraft !== null && multiPushStrategyDraft !== storedStrategy) ||
            (multiPushDebounceDraft !== null && multiPushDebounceDraft !== storedDebounceText);
          return (
          <div className="flex flex-col gap-4">
            {reviewsRunning === null ? null : (
              <ReviewsRunningCard locale={locale} data={reviewsRunning} routeWorkflow={routeWorkflow} />
            )}
            {maintenance === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.maintenanceTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.maintenanceDescription")}
                </p>
                {notice?.source === "maintenance" ? (
                  <CardOutcome notice={notice} status={maintenanceSignal.status} />
                ) : null}
                <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">{t(locale, "admin.flags.stateColumn")}</dt>
                    <dd className="font-medium" data-maintenance="state">
                      {t(
                        locale,
                        maintenance.unreadable
                          ? "admin.runtime.maintenanceStateUnreadable"
                          : maintenance.enabled
                            ? "admin.runtime.maintenanceStateOn"
                            : "admin.runtime.maintenanceStateOff",
                      )}
                    </dd>
                  </div>
                  {maintenance.enabled && maintenance.since !== null ? (
                    <div className="flex flex-col gap-1">
                      <dt className="text-muted-foreground">
                        {t(locale, "admin.runtime.maintenanceSinceLabel")}
                      </dt>
                      <dd className="font-medium" data-maintenance="since">
                        {formatRelativeTime(maintenance.since, locale)}
                      </dd>
                    </div>
                  ) : null}
                  {maintenance.enabled && maintenance.reason !== null ? (
                    <div className="flex flex-col gap-1">
                      <dt className="text-muted-foreground">
                        {t(locale, "admin.runtime.maintenanceReasonLabel")}
                      </dt>
                      <dd className="font-medium" data-maintenance="reason">
                        {maintenance.reason}
                      </dd>
                    </div>
                  ) : null}
                </dl>
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void onSaveMaintenance(maintenance, maintenanceOn);
                  }}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="maintenance-reason">
                      {t(locale, "admin.runtime.maintenanceReasonLabel")}
                    </label>
                    <Input
                      id="maintenance-reason"
                      className="w-64"
                      autoComplete="off"
                      disabled={busy || !maintenanceOn}
                      value={reasonDraft ?? ""}
                      onChange={(event) => setReasonDraft(event.target.value)}
                    />
                  </div>
                  <Toggle
                    variant="outline"
                    pressed={maintenanceOn}
                    disabled={busy}
                    aria-label={t(locale, "admin.flags.stateAria", {
                      flag: t(locale, "admin.runtime.maintenanceTitle"),
                      state: t(
                        locale,
                        maintenanceOn ? "admin.runtime.maintenanceStateOn" : "admin.runtime.maintenanceStateOff",
                      ),
                    })}
                    onPressedChange={(next) => setMaintenanceTarget(next)}
                  >
                    {t(locale, maintenanceOn ? "admin.flags.stateOn" : "admin.flags.stateOff")}
                  </Toggle>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={maintenanceSignal.status === "idle" ? undefined : maintenanceSignal.status}
                  >
                    {t(
                      locale,
                      maintenanceOn ? "admin.runtime.maintenanceOn" : "admin.runtime.maintenanceOff",
                    )}
                  </Button>
                  <SaveInFlight show={maintenanceSignal.status === "loading"} locale={locale} />
                </form>
              </CardContent>
            </SectionCard>
            )}
            {workspaceConcurrency === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.workspaceConcurrencyTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.workspaceConcurrencyDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-workspace-concurrency="range">
                  {t(locale, "admin.runtime.workspaceConcurrencyRange", {
                    min: workspaceConcurrency.min,
                    max: workspaceConcurrency.max,
                  })}
                </p>
                {notice?.source === "workspaceConcurrency" ? (
                  <CardOutcome notice={notice} status={workspaceConcurrencySignal.status} />
                ) : null}
                {workspaceConcurrency.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.workspaceConcurrencyUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveWorkspaceConcurrency(event, workspaceConcurrency)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="workspace-concurrency">
                      {t(locale, "admin.runtime.workspaceConcurrencyLabel")}
                    </label>
                    <Input
                      id="workspace-concurrency"
                      type="number"
                      min={workspaceConcurrency.min}
                      max={workspaceConcurrency.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      aria-invalid={
                        workspaceConcurrencyDraft !== null && !workspaceValid ? true : undefined
                      }
                      value={workspaceValue}
                      onChange={(event) => setWorkspaceConcurrencyDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setWorkspaceConcurrencyDraft(null)}
                  >
                    {t(locale, "common.cancel")}
                  </Button>
                  <Button
                    type="submit"
                    disabled={busy || !workspaceDirty || !workspaceValid}
                    status={
                      workspaceConcurrencySignal.status === "idle"
                        ? undefined
                        : workspaceConcurrencySignal.status
                    }
                  >
                    {t(locale, "common.save")}
                  </Button>
                  <SaveInFlight
                    show={workspaceConcurrencySignal.status === "loading"}
                    locale={locale}
                  />
                  {workspaceConcurrency.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {workspaceConcurrencyDraft !== null && !workspaceValid ? (
                  <p role="alert" className="mt-2 text-xs text-destructive">
                    {t(locale, "admin.runtime.workspaceConcurrencyInvalid", {
                      min: workspaceConcurrency.min,
                      max: workspaceConcurrency.max,
                    })}
                  </p>
                ) : null}
                {workspaceConcurrency.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-workspace-concurrency="current">
                    {t(locale, "admin.runtime.workspaceConcurrencyCurrent", {
                      value: workspaceConcurrency.value,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {multiPush === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.multiPushTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.multiPushDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-multi-push="range">
                  {t(locale, "admin.runtime.multiPushDebounceRange", {
                    min: multiPush.debounceMin,
                    max: multiPush.debounceMax,
                  })}
                </p>
                {notice?.source === "multiPush" ? (
                  <CardOutcome notice={notice} status={multiPushSignal.status} />
                ) : null}
                {multiPush.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.multiPushUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveMultiPush(event, multiPush)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="multi-push-strategy">
                      {t(locale, "admin.runtime.multiPushStrategyLabel")}
                    </label>
                    <Select
                      value={selectedStrategy}
                      onValueChange={(next) => {
                        if (next === "preempt" || next === "coalesce_wait") {
                          setMultiPushStrategyDraft(next);
                        }
                      }}
                    >
                      <SelectTrigger id="multi-push-strategy" className="w-56">
                        <SelectValue>{multiPushStrategyLabel(locale, selectedStrategy)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {multiPush.strategies.map((strategy) => (
                          <SelectItem key={strategy} value={strategy}>
                            {multiPushStrategyLabel(locale, strategy)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="multi-push-debounce-ms">
                      {t(locale, "admin.runtime.multiPushDebounceLabel")}
                    </label>
                    <Input
                      id="multi-push-debounce-ms"
                      type="number"
                      min={multiPush.debounceMin}
                      max={multiPush.debounceMax}
                      className="w-40"
                      autoComplete="off"
                      required
                      aria-invalid={
                        multiPushDebounceDraft !== null && !debounceValid ? true : undefined
                      }
                      value={debounceValue}
                      onChange={(event) => setMultiPushDebounceDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setMultiPushStrategyDraft(null);
                      setMultiPushDebounceDraft(null);
                    }}
                  >
                    {t(locale, "common.cancel")}
                  </Button>
                  <Button
                    type="submit"
                    disabled={busy || !multiPushDirty || !debounceValid}
                    status={multiPushSignal.status === "idle" ? undefined : multiPushSignal.status}
                  >
                    {t(locale, "common.save")}
                  </Button>
                  <SaveInFlight show={multiPushSignal.status === "loading"} locale={locale} />
                  {multiPush.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {multiPushDebounceDraft !== null && !debounceValid ? (
                  <p role="alert" className="mt-2 text-xs text-destructive">
                    {t(locale, "admin.runtime.multiPushDebounceInvalid", {
                      min: multiPush.debounceMin,
                      max: multiPush.debounceMax,
                    })}
                  </p>
                ) : null}
                {multiPush.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-multi-push="current">
                    {t(locale, "admin.runtime.multiPushCurrent", {
                      strategy: multiPushStrategyLabel(locale, multiPush.strategy),
                      debounceMs: multiPush.debounceMs,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.concurrencyTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.concurrencyDescription")}
                </p>
                {notice?.source === "concurrency" ? (
                  <CardOutcome notice={notice} status={concurrencySignal.status} />
                ) : null}
                {data.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.concurrencyUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSubmit(event, data.concurrency, data.degraded)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="system-concurrency">
                      {t(locale, "admin.runtime.concurrencyLabel")}
                    </label>
                    <Input
                      id="system-concurrency"
                      type="number"
                      min={data.min}
                      max={data.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={draft ?? (data.degraded ? "" : String(data.concurrency))}
                      onChange={(event) => setDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={concurrencySignal.status === "idle" ? undefined : concurrencySignal.status}
                  >
                    {t(locale, "admin.runtime.concurrencySave")}
                  </Button>
                  <SaveInFlight show={concurrencySignal.status === "loading"} locale={locale} />
                  {data.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {data.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.concurrencyCurrent", { value: data.concurrency })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            {proAppLimit === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.proAppLimitTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.proAppLimitDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-pro-app-limit="range">
                  {t(locale, "admin.runtime.proAppLimitRange", {
                    min: proAppLimit.min,
                    max: proAppLimit.max,
                  })}
                </p>
                {notice?.source === "proAppLimit" ? (
                  <CardOutcome notice={notice} status={proLimitSignal.status} />
                ) : null}
                {proAppLimit.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.proAppLimitUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveProAppLimit(event, proAppLimit)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="pro-app-limit">
                      {t(locale, "admin.runtime.proAppLimitLabel")}
                    </label>
                    <Input
                      id="pro-app-limit"
                      type="number"
                      min={proAppLimit.min}
                      max={proAppLimit.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={proLimitDraft ?? (proAppLimit.degraded ? "" : String(proAppLimit.value))}
                      onChange={(event) => setProLimitDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={proLimitSignal.status === "idle" ? undefined : proLimitSignal.status}
                  >
                    {t(locale, "admin.runtime.proAppLimitSave")}
                  </Button>
                  <SaveInFlight show={proLimitSignal.status === "loading"} locale={locale} />
                  {proAppLimit.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {proAppLimit.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-pro-app-limit="current">
                    {t(locale, "admin.runtime.proAppLimitCurrent", { value: proAppLimit.value })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {publicOrigin === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.publicOriginTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.publicOriginDescription")}
                </p>
                {notice?.source === "publicOrigin" ? (
                  <CardOutcome notice={notice} status={publicOriginSignal.status} />
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSavePublicOrigin(event, publicOrigin)}
                >
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="public-origin">
                      {t(locale, "admin.runtime.publicOriginLabel")}
                    </label>
                    <Input
                      id="public-origin"
                      type="text"
                      inputMode="url"
                      className="w-full max-w-md"
                      autoComplete="off"
                      placeholder="https://inspector.mstar.page"
                      value={publicOriginInput}
                      onChange={(event) => setPublicOriginDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy || !publicOriginInputValid}
                    status={publicOriginSignal.status === "idle" ? undefined : publicOriginSignal.status}
                  >
                    {t(locale, "admin.runtime.publicOriginSave")}
                  </Button>
                  <SaveInFlight show={publicOriginSignal.status === "loading"} locale={locale} />
                </form>
                {!publicOriginInputValid ? (
                  <p role="alert" className="mt-2 text-xs text-destructive">
                    {t(locale, "admin.runtime.publicOriginInvalid")}
                  </p>
                ) : null}
                <p className="mt-2 text-xs text-muted-foreground" data-public-origin="current">
                  {t(locale, "admin.runtime.publicOriginCurrent", {
                    value: publicOrigin.value ?? t(locale, "admin.runtime.publicOriginDisabled"),
                  })}{" "}
                  {t(locale, "admin.runtime.publicOriginDefault", {
                    value: publicOrigin.default ?? t(locale, "admin.runtime.publicOriginDisabled"),
                  })}
                </p>
              </CardContent>
            </SectionCard>
            )}
            {freeSharedBotAllowed === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.freeSharedBotAllowedTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.freeSharedBotAllowedDescription")}
                </p>
                {notice?.source === "freeSharedBotAllowed" ? (
                  <CardOutcome notice={notice} status={freeSharedBotAllowedSignal.status} />
                ) : null}
                {freeSharedBotAllowed.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.freeSharedBotAllowedUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void onSaveFreeSharedBotAllowed(freeSharedBotAllowed, freeSharedBotAllowedOn);
                  }}
                >
                  <Toggle
                    id="free-shared-bot-allowed"
                    variant="outline"
                    pressed={freeSharedBotAllowedOn}
                    disabled={busy}
                    aria-label={t(locale, "admin.flags.stateAria", {
                      flag: t(locale, "admin.runtime.freeSharedBotAllowedTitle"),
                      state: t(
                        locale,
                        freeSharedBotAllowedOn
                          ? "admin.runtime.freeSharedBotAllowedOn"
                          : "admin.runtime.freeSharedBotAllowedOff",
                      ),
                    })}
                    onPressedChange={(next) => setFreeSharedBotAllowedTarget(next)}
                  >
                    {t(locale, freeSharedBotAllowedOn ? "admin.flags.stateOn" : "admin.flags.stateOff")}
                  </Toggle>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={freeSharedBotAllowedSignal.status === "idle" ? undefined : freeSharedBotAllowedSignal.status}
                  >
                    {t(locale, "admin.runtime.freeSharedBotAllowedSave")}
                  </Button>
                  <SaveInFlight show={freeSharedBotAllowedSignal.status === "loading"} locale={locale} />
                  {freeSharedBotAllowed.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {freeSharedBotAllowed.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-free-shared-bot-allowed="current">
                    {t(
                      locale,
                      freeSharedBotAllowed.value
                        ? "admin.runtime.freeSharedBotAllowedOn"
                        : "admin.runtime.freeSharedBotAllowedOff",
                    )}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {llmProxyEnabled === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.llmProxyEnabledTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.llmProxyEnabledDescription")}
                </p>
                {notice?.source === "llmProxyEnabled" ? (
                  <CardOutcome notice={notice} status={llmProxyEnabledSignal.status} />
                ) : null}
                {llmProxyEnabled.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.llmProxyEnabledUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void onSaveLlmProxyEnabled(llmProxyEnabled, llmProxyEnabledOn);
                  }}
                >
                  <Toggle
                    id="llm-proxy-enabled"
                    variant="outline"
                    pressed={llmProxyEnabledOn}
                    disabled={busy}
                    aria-label={t(locale, "admin.flags.stateAria", {
                      flag: t(locale, "admin.runtime.llmProxyEnabledTitle"),
                      state: t(
                        locale,
                        llmProxyEnabledOn
                          ? "admin.runtime.llmProxyEnabledOn"
                          : "admin.runtime.llmProxyEnabledOff",
                      ),
                    })}
                    onPressedChange={(next) => setLlmProxyEnabledTarget(next)}
                  >
                    {t(locale, llmProxyEnabledOn ? "admin.flags.stateOn" : "admin.flags.stateOff")}
                  </Toggle>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={llmProxyEnabledSignal.status === "idle" ? undefined : llmProxyEnabledSignal.status}
                  >
                    {t(locale, "admin.runtime.llmProxyEnabledSave")}
                  </Button>
                  <SaveInFlight show={llmProxyEnabledSignal.status === "loading"} locale={locale} />
                  {llmProxyEnabled.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {llmProxyEnabled.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-llm-proxy-enabled="current">
                    {t(
                      locale,
                      llmProxyEnabled.value
                        ? "admin.runtime.llmProxyEnabledOn"
                        : "admin.runtime.llmProxyEnabledOff",
                    )}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {llmProxyPolicy === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.llmProxyPolicyTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.llmProxyPolicyDescription")}
                </p>
                {notice?.source === "llmProxyPolicy" ? (
                  <CardOutcome notice={notice} status={llmProxyPolicySignal.status} />
                ) : null}
                {llmProxyPolicy.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.llmProxyPolicyUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  id="llm-proxy-policy"
                  className="mt-4 space-y-4"
                  onSubmit={(event) => void onSaveLlmProxyPolicy(event, llmProxyPolicy)}
                >
                  <div className="grid max-w-3xl gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {llmProxyPolicy.bounds.map((bound) => (
                      <div className="flex flex-col gap-1.5" key={bound.key}>
                        <label
                          className="text-sm font-medium"
                          htmlFor={`llm-proxy-policy-${bound.key}`}
                        >
                          {t(locale, LLM_PROXY_POLICY_FIELD_KEYS[bound.key])}
                        </label>
                        <Input
                          id={`llm-proxy-policy-${bound.key}`}
                          type="number"
                          min={bound.min}
                          max={bound.max}
                          step={1}
                          autoComplete="off"
                          required
                          disabled={busy}
                          value={
                            llmProxyPolicyDraft[bound.key] ??
                            (llmProxyPolicy.degraded ? "" : String(llmProxyPolicy.value[bound.key]))
                          }
                          onChange={(event) => {
                            const value = event.target.value;
                            setLlmProxyPolicyDraft((drafts) => ({ ...drafts, [bound.key]: value }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="submit"
                      disabled={busy}
                      status={
                        llmProxyPolicySignal.status === "idle"
                          ? undefined
                          : llmProxyPolicySignal.status
                      }
                    >
                      {t(locale, "admin.runtime.llmProxyPolicySave")}
                    </Button>
                    <SaveInFlight show={llmProxyPolicySignal.status === "loading"} locale={locale} />
                    {llmProxyPolicy.degraded ? (
                      <Button type="button" variant="secondary" onClick={reload}>
                        {t(locale, "common.retry")}
                      </Button>
                    ) : null}
                  </div>
                </form>
                {llmProxyPolicy.degraded ? null : (
                  <dl
                    className="mt-2 grid gap-x-6 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3"
                    data-llm-proxy-policy="current"
                  >
                    {llmProxyPolicy.bounds.map((bound) => (
                      <div className="flex gap-1" key={bound.key}>
                        <dt>{t(locale, LLM_PROXY_POLICY_FIELD_KEYS[bound.key])}:</dt>
                        <dd data-llm-proxy-policy-field={bound.key}>
                          {llmProxyPolicy.value[bound.key]}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </CardContent>
            </SectionCard>
            )}
            {freeSharedBotMinAgeDays === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-free-shared-bot-min-age-days="range">
                  {t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysRange", {
                    min: freeSharedBotMinAgeDays.min,
                    max: freeSharedBotMinAgeDays.max,
                  })}
                </p>
                {notice?.source === "freeSharedBotMinGithubAgeDays" ? (
                  <CardOutcome notice={notice} status={freeSharedBotMinAgeSignal.status} />
                ) : null}
                {freeSharedBotMinAgeDays.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveFreeSharedBotMinGithubAgeDays(event, freeSharedBotMinAgeDays)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="free-shared-bot-min-age-days">
                      {t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysLabel")}
                    </label>
                    <Input
                      id="free-shared-bot-min-age-days"
                      type="number"
                      min={freeSharedBotMinAgeDays.min}
                      max={freeSharedBotMinAgeDays.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={
                        freeSharedBotMinAgeDraft ??
                        (freeSharedBotMinAgeDays.degraded ? "" : String(freeSharedBotMinAgeDays.value))
                      }
                      onChange={(event) => setFreeSharedBotMinAgeDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={freeSharedBotMinAgeSignal.status === "idle" ? undefined : freeSharedBotMinAgeSignal.status}
                  >
                    {t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysSave")}
                  </Button>
                  <SaveInFlight show={freeSharedBotMinAgeSignal.status === "loading"} locale={locale} />
                  {freeSharedBotMinAgeDays.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {freeSharedBotMinAgeDays.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-free-shared-bot-min-age-days="current">
                    {t(locale, "admin.runtime.freeSharedBotMinGithubAgeDaysCurrent", {
                      value: freeSharedBotMinAgeDays.value,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {billingGrace === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.billingGraceTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.billingGraceDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-billing-grace="range">
                  {t(locale, "admin.runtime.billingGraceRange", {
                    min: billingGrace.min,
                    max: billingGrace.max,
                  })}
                </p>
                {notice?.source === "billingPastDueGraceHours" ? (
                  <CardOutcome notice={notice} status={billingGraceSignal.status} />
                ) : null}
                {billingGrace.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.billingGraceUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveBillingGrace(event, billingGrace)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="billing-grace-hours">
                      {t(locale, "admin.runtime.billingGraceLabel")}
                    </label>
                    <Input
                      id="billing-grace-hours"
                      type="number"
                      min={billingGrace.min}
                      max={billingGrace.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={billingGraceDraft ?? (billingGrace.degraded ? "" : String(billingGrace.hours))}
                      onChange={(event) => setBillingGraceDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={billingGraceSignal.status === "idle" ? undefined : billingGraceSignal.status}
                  >
                    {t(locale, "admin.runtime.billingGraceSave")}
                  </Button>
                  <SaveInFlight show={billingGraceSignal.status === "loading"} locale={locale} />
                  {billingGrace.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {billingGrace.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-billing-grace="current">
                    {t(locale, "admin.runtime.billingGraceCurrent", { hours: billingGrace.hours })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {gateRetention === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.gateSecretsRetentionTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.gateSecretsRetentionDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-gate-secrets-retention="range">
                  {t(locale, "admin.runtime.gateSecretsRetentionRange", {
                    min: gateRetention.min,
                    max: gateRetention.max,
                  })}
                </p>
                {notice?.source === "gateSecretsRetentionHours" ? (
                  <CardOutcome notice={notice} status={gateRetentionSignal.status} />
                ) : null}
                {gateRetention.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.gateSecretsRetentionUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveGateRetention(event, gateRetention)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="gate-secrets-retention-hours">
                      {t(locale, "admin.runtime.gateSecretsRetentionLabel")}
                    </label>
                    <Input
                      id="gate-secrets-retention-hours"
                      type="number"
                      min={gateRetention.min}
                      max={gateRetention.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={gateRetentionDraft ?? (gateRetention.degraded ? "" : String(gateRetention.value))}
                      onChange={(event) => setGateRetentionDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={gateRetentionSignal.status === "idle" ? undefined : gateRetentionSignal.status}
                  >
                    {t(locale, "admin.runtime.gateSecretsRetentionSave")}
                  </Button>
                  <SaveInFlight show={gateRetentionSignal.status === "loading"} locale={locale} />
                  {gateRetention.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {gateRetention.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-gate-secrets-retention="current">
                    {t(locale, "admin.runtime.gateSecretsRetentionCurrent", { value: gateRetention.value })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {billingLowBalance === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.billingLowBalanceTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.billingLowBalanceDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-billing-low-balance="range">
                  {t(locale, "admin.runtime.billingLowBalanceRange", {
                    min: billingLowBalance.min,
                    max: billingLowBalance.max,
                  })}
                </p>
                {notice?.source === "billingLowBalanceWarnPercent" ? (
                  <CardOutcome notice={notice} status={billingLowBalanceSignal.status} />
                ) : null}
                {billingLowBalance.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.billingLowBalanceUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveBillingLowBalance(event, billingLowBalance)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="billing-low-balance-percent">
                      {t(locale, "admin.runtime.billingLowBalanceLabel")}
                    </label>
                    <Input
                      id="billing-low-balance-percent"
                      type="number"
                      min={billingLowBalance.min}
                      max={billingLowBalance.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={
                        billingLowBalanceDraft ??
                        (billingLowBalance.degraded ? "" : String(billingLowBalance.percent))
                      }
                      onChange={(event) => setBillingLowBalanceDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={
                      billingLowBalanceSignal.status === "idle"
                        ? undefined
                        : billingLowBalanceSignal.status
                    }
                  >
                    {t(locale, "admin.runtime.billingLowBalanceSave")}
                  </Button>
                  <SaveInFlight
                    show={billingLowBalanceSignal.status === "loading"}
                    locale={locale}
                  />
                  {billingLowBalance.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {billingLowBalance.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-billing-low-balance="current">
                    {t(locale, "admin.runtime.billingLowBalanceCurrent", {
                      percent: billingLowBalance.percent,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {attemptCap === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.attemptCapTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.attemptCapDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-attempt-cap="range">
                  {t(locale, "admin.runtime.attemptCapRange", {
                    min: attemptCap.min,
                    max: attemptCap.max,
                    minMinutes: Math.round(attemptCap.min / 60_000),
                    maxMinutes: Math.round(attemptCap.max / 60_000),
                  })}
                </p>
                {notice?.source === "attemptCap" ? (
                  <CardOutcome notice={notice} status={attemptCapSignal.status} />
                ) : null}
                {attemptCap.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.attemptCapUnreadable")} />
                  </div>
                ) : attemptCapConfirming ? (
                  <div className="mt-4" data-attempt-cap="confirming">
                    {attemptCapSaveUnknown ? (
                      <p className="text-sm text-(--tone-warn-fg)" data-attempt-cap="unknown">
                        {t(locale, "admin.runtime.attemptCapUnknown")}
                      </p>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {t(locale, "admin.runtime.attemptCapConfirming")}
                      </p>
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      className="mt-2"
                      data-attempt-cap="retry"
                      disabled={busy}
                      onClick={() => void onRetryAttemptCap()}
                    >
                      {t(locale, "common.retry")}
                    </Button>
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveAttemptCap(event, attemptCap)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="attempt-cap-ms">
                      {t(locale, "admin.runtime.attemptCapLabel")}
                    </label>
                    <Input
                      id="attempt-cap-ms"
                      type="number"
                      min={attemptCap.min}
                      max={attemptCap.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      disabled={busy || attemptCapConfirming}
                      value={
                        attemptCapConfirming
                          ? ""
                          : (attemptCapDraft ?? (attemptCap.degraded ? "" : String(attemptCap.capMs)))
                      }
                      onChange={(event) => setAttemptCapDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy || attemptCapConfirming}
                    status={attemptCapSignal.status === "idle" ? undefined : attemptCapSignal.status}
                  >
                    {t(locale, "admin.runtime.attemptCapSave")}
                  </Button>
                  <SaveInFlight show={attemptCapSignal.status === "loading"} locale={locale} />
                  {attemptCap.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {attemptCap.degraded || attemptCapConfirming ? null : (
                  <>
                    <p className="mt-2 text-xs text-muted-foreground" data-attempt-cap="effective">
                      {t(
                        locale,
                        attemptCap.saved
                          ? "admin.runtime.attemptCapCurrentSaved"
                          : "admin.runtime.attemptCapCurrentDefault",
                        { value: attemptCap.capMs },
                      )}
                    </p>
                    {attemptCapChangedElsewhere === null ? null : (
                      <p className="mt-1 text-xs text-(--tone-warn-fg)" data-attempt-cap="changed-elsewhere">
                        {t(locale, "admin.runtime.attemptCapChangedElsewhere", {
                          value: attemptCapChangedElsewhere,
                        })}
                      </p>
                    )}
                  </>
                )}
              </CardContent>
            </SectionCard>
            )}
            {lostReplySettle === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.lostReplyTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.lostReplyDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-lost-reply="range">
                  {t(locale, "admin.runtime.lostReplyRange", {
                    min: lostReplySettle.min,
                    max: lostReplySettle.max,
                    minMinutes: Math.round(lostReplySettle.min / 60_000),
                    maxMinutes: Math.round(lostReplySettle.max / 60_000),
                  })}
                </p>
                {notice?.source === "lostReplySettle" ? (
                  <CardOutcome notice={notice} status={lostReplySignal.status} />
                ) : null}
                {lostReplySettle.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.lostReplyUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveLostReply(event, lostReplySettle)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="lost-reply-settle-ms">
                      {t(locale, "admin.runtime.lostReplyLabel")}
                    </label>
                    <Input
                      id="lost-reply-settle-ms"
                      type="number"
                      min={lostReplySettle.min}
                      max={lostReplySettle.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={lostReplyDraft ?? (lostReplySettle.degraded ? "" : String(lostReplySettle.settleMs))}
                      onChange={(event) => setLostReplyDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={lostReplySignal.status === "idle" ? undefined : lostReplySignal.status}
                  >
                    {t(locale, "admin.runtime.lostReplySave")}
                  </Button>
                  <SaveInFlight show={lostReplySignal.status === "loading"} locale={locale} />
                  {lostReplySettle.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {lostReplySettle.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-lost-reply="current">
                    {t(locale, "admin.runtime.lostReplyCurrent", { value: lostReplySettle.settleMs })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {preemptionGrace === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.preemptionGraceTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.preemptionGraceDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-preemption-grace="range">
                  {t(locale, "admin.runtime.preemptionGraceRange", {
                    min: preemptionGrace.min,
                    max: preemptionGrace.max,
                    minSeconds: Math.round(preemptionGrace.min / 1_000),
                    maxSeconds: Math.round(preemptionGrace.max / 1_000),
                  })}
                </p>
                {notice?.source === "preemptionGrace" ? (
                  <CardOutcome notice={notice} status={preemptionGraceSignal.status} />
                ) : null}
                {preemptionGrace.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.preemptionGraceUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSavePreemptionGrace(event, preemptionGrace)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="preemption-grace-ms">
                      {t(locale, "admin.runtime.preemptionGraceLabel")}
                    </label>
                    <Input
                      id="preemption-grace-ms"
                      type="number"
                      min={preemptionGrace.min}
                      max={preemptionGrace.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        preemptionGraceDraft ??
                        (preemptionGrace.degraded ? "" : String(preemptionGrace.graceMs))
                      }
                      onChange={(event) => setPreemptionGraceDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={
                      preemptionGraceSignal.status === "idle" ? undefined : preemptionGraceSignal.status
                    }
                  >
                    {t(locale, "admin.runtime.preemptionGraceSave")}
                  </Button>
                  <SaveInFlight
                    show={preemptionGraceSignal.status === "loading"}
                    locale={locale}
                  />
                  {preemptionGrace.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {preemptionGrace.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-preemption-grace="current">
                    {t(locale, "admin.runtime.preemptionGraceCurrent", {
                      value: preemptionGrace.graceMs,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {livenessHeartbeat === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.livenessHeartbeatTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.livenessHeartbeatDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-liveness-heartbeat="range">
                  {t(locale, "admin.runtime.livenessHeartbeatRange", {
                    min: livenessHeartbeat.min,
                    max: livenessHeartbeat.max,
                  })}
                </p>
                {notice?.source === "livenessHeartbeat" ? (
                  <CardOutcome notice={notice} status={livenessHeartbeatSignal.status} />
                ) : null}
                {livenessHeartbeat.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.livenessHeartbeatUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveLivenessHeartbeat(event, livenessHeartbeat)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="liveness-heartbeat-timeout-ms">
                      {t(locale, "admin.runtime.livenessHeartbeatLabel")}
                    </label>
                    <Input
                      id="liveness-heartbeat-timeout-ms"
                      type="number"
                      min={livenessHeartbeat.min}
                      max={livenessHeartbeat.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        livenessHeartbeatDraft ??
                        (livenessHeartbeat.degraded
                          ? ""
                          : String(livenessHeartbeat.heartbeatTimeoutMs))
                      }
                      onChange={(event) => setLivenessHeartbeatDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={
                      livenessHeartbeatSignal.status === "idle"
                        ? undefined
                        : livenessHeartbeatSignal.status
                    }
                  >
                    {t(locale, "admin.runtime.livenessHeartbeatSave")}
                  </Button>
                  <SaveInFlight
                    show={livenessHeartbeatSignal.status === "loading"}
                    locale={locale}
                  />
                  {livenessHeartbeat.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {livenessHeartbeat.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-liveness-heartbeat="current">
                    {t(locale, "admin.runtime.livenessHeartbeatCurrent", {
                      value: livenessHeartbeat.heartbeatTimeoutMs,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {drainCushion === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.drainCushionTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.drainCushionDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-drain-cushion="range">
                  {t(locale, "admin.runtime.drainCushionRange", {
                    min: drainCushion.min,
                    max: drainCushion.max,
                  })}
                </p>
                {notice?.source === "drainCushion" ? (
                  <CardOutcome notice={notice} status={drainCushionSignal.status} />
                ) : null}
                {drainCushion.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.drainCushionUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveDrainCushion(event, drainCushion)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="drain-cushion">
                      {t(locale, "admin.runtime.drainCushionLabel")}
                    </label>
                    <Input
                      id="drain-cushion"
                      type="number"
                      min={drainCushion.min}
                      max={drainCushion.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        drainCushionDraft ??
                        (drainCushion.degraded ? "" : String(drainCushion.cushion))
                      }
                      onChange={(event) => setDrainCushionDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={drainCushionSignal.status === "idle" ? undefined : drainCushionSignal.status}
                  >
                    {t(locale, "admin.runtime.drainCushionSave")}
                  </Button>
                  <SaveInFlight show={drainCushionSignal.status === "loading"} locale={locale} />
                  {drainCushion.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {drainCushion.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-drain-cushion="current">
                    {t(locale, "admin.runtime.drainCushionCurrent", { value: drainCushion.cushion })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {checkProgress === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.checkProgressTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.checkProgressDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-check-progress="range">
                  {t(locale, "admin.runtime.checkProgressRange", {
                    min: checkProgress.min,
                    max: checkProgress.max,
                  })}
                </p>
                {notice?.source === "checkProgress" ? (
                  <CardOutcome notice={notice} status={checkProgressSignal.status} />
                ) : null}
                {checkProgress.degraded ? (
                  <div className="mt-4">
                    <PageNotice
                      kind="warn"
                      message={t(locale, "admin.runtime.checkProgressUnreadable")}
                    />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveCheckProgress(event, checkProgress)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="check-progress-interval-ms">
                      {t(locale, "admin.runtime.checkProgressLabel")}
                    </label>
                    <Input
                      id="check-progress-interval-ms"
                      type="number"
                      min={checkProgress.min}
                      max={checkProgress.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        checkProgressDraft ??
                        (checkProgress.degraded ? "" : String(checkProgress.progressIntervalMs))
                      }
                      onChange={(event) => setCheckProgressDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={checkProgressSignal.status === "idle" ? undefined : checkProgressSignal.status}
                  >
                    {t(locale, "admin.runtime.checkProgressSave")}
                  </Button>
                  <SaveInFlight show={checkProgressSignal.status === "loading"} locale={locale} />
                  {checkProgress.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {checkProgress.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-check-progress="current">
                    {t(locale, "admin.runtime.checkProgressCurrent", {
                      value: checkProgress.progressIntervalMs,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {routeWorkflow === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.routeWorkflowTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.routeWorkflowDescription")}
                </p>
                <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t(locale, "admin.runtime.routeWorkflowStoredLabel")}
                    </dt>
                    <dd className="font-medium" data-route-workflow="stored">
                      {routeWorkflowStored(locale, routeWorkflow)}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t(locale, "admin.runtime.routeWorkflowEffectiveLabel")}
                    </dt>
                    <dd className="font-medium" data-route-workflow="effective">
                      {routeWorkflowEffective(locale, routeWorkflow)}
                    </dd>
                  </div>
                </dl>
              </CardContent>
            </SectionCard>
            )}
            {budgets === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.checkTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.checkDescription")}
                </p>
                {notice?.source === "checkBudgets" ? (
                  <CardOutcome notice={notice} status={checkBudgetsSignal.status} />
                ) : null}
                {budgets.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.checkUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveBudgets(event, budgets)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="check-terminalize-budget">
                      {t(locale, "admin.runtime.terminalizeLabel")}
                    </label>
                    <Input
                      id="check-terminalize-budget"
                      type="number"
                      min={budgets.terminalizeMin}
                      max={budgets.terminalizeMax}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={
                        terminalizeDraft ??
                        (budgets.degraded ? "" : String(budgets.terminalizeMs))
                      }
                      onChange={(event) => setTerminalizeDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="check-update-budget">
                      {t(locale, "admin.runtime.updateLabel")}
                    </label>
                    <Input
                      id="check-update-budget"
                      type="number"
                      min={budgets.updateMin}
                      max={budgets.updateMax}
                      className="w-32"
                      autoComplete="off"
                      required
                      value={
                        updateDraft ??
                        (budgets.degraded ? "" : String(budgets.updateMs))
                      }
                      onChange={(event) => setUpdateDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={checkBudgetsSignal.status === "idle" ? undefined : checkBudgetsSignal.status}
                  >
                    {t(locale, "admin.runtime.checkSave")}
                  </Button>
                  <SaveInFlight show={checkBudgetsSignal.status === "loading"} locale={locale} />
                  {budgets.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {budgets.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.checkCurrent", {
                      terminalize: budgets.terminalizeMs,
                      update: budgets.updateMs,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {claim === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.claimTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.claimDescription")}
                </p>
                {notice?.source === "commentClaim" ? (
                  <CardOutcome notice={notice} status={commentClaimSignal.status} />
                ) : null}
                {claim.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.claimUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveClaim(event, claim)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="claim-retry-budget">
                      {t(locale, "admin.runtime.retryLabel")}
                    </label>
                    <Input
                      id="claim-retry-budget"
                      type="number"
                      min={claim.retryMin}
                      max={claim.retryMax}
                      className="w-36"
                      autoComplete="off"
                      required
                      value={retryDraft ?? (claim.degraded ? "" : String(claim.retryMs))}
                      onChange={(event) => setRetryDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="claim-attempts-budget">
                      {t(locale, "admin.runtime.attemptsLabel")}
                    </label>
                    <Input
                      id="claim-attempts-budget"
                      type="number"
                      min={claim.attemptsMin}
                      max={claim.attemptsMax}
                      className="w-24"
                      autoComplete="off"
                      required
                      value={attemptsDraft ?? (claim.degraded ? "" : String(claim.maxAttempts))}
                      onChange={(event) => setAttemptsDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="claim-outbox-budget">
                      {t(locale, "admin.runtime.outboxLabel")}
                    </label>
                    <Input
                      id="claim-outbox-budget"
                      type="number"
                      min={claim.outboxMin}
                      max={claim.outboxMax}
                      className="w-24"
                      autoComplete="off"
                      required
                      value={outboxDraft ?? (claim.degraded ? "" : String(claim.outboxCap))}
                      onChange={(event) => setOutboxDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={commentClaimSignal.status === "idle" ? undefined : commentClaimSignal.status}
                  >
                    {t(locale, "admin.runtime.claimSave")}
                  </Button>
                  <SaveInFlight show={commentClaimSignal.status === "loading"} locale={locale} />
                  {claim.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {claim.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.claimCurrent", {
                      retry: claim.retryMs,
                      attempts: claim.maxAttempts,
                      outbox: claim.outboxCap,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {signal === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.signalTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.signalDescription")}
                </p>
                {notice?.source === "reviewSignal" ? (
                  <CardOutcome notice={notice} status={reviewSignalSignal.status} />
                ) : null}
                {signal.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.signalUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveSignal(event, signal)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="signal-retry-budget">
                      {t(locale, "admin.runtime.signalRetryLabel")}
                    </label>
                    <Input
                      id="signal-retry-budget"
                      type="number"
                      min={signal.retryMin}
                      max={signal.retryMax}
                      className="w-36"
                      autoComplete="off"
                      required
                      value={signalRetryDraft ?? (signal.degraded ? "" : String(signal.retryMs))}
                      onChange={(event) => setSignalRetryDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="signal-attempts-budget">
                      {t(locale, "admin.runtime.signalAttemptsLabel")}
                    </label>
                    <Input
                      id="signal-attempts-budget"
                      type="number"
                      min={signal.attemptsMin}
                      max={signal.attemptsMax}
                      className="w-24"
                      autoComplete="off"
                      required
                      value={signalAttemptsDraft ?? (signal.degraded ? "" : String(signal.maxAttempts))}
                      onChange={(event) => setSignalAttemptsDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="signal-outbox-budget">
                      {t(locale, "admin.runtime.signalOutboxLabel")}
                    </label>
                    <Input
                      id="signal-outbox-budget"
                      type="number"
                      min={signal.outboxMin}
                      max={signal.outboxMax}
                      className="w-24"
                      autoComplete="off"
                      required
                      value={signalOutboxDraft ?? (signal.degraded ? "" : String(signal.outboxCap))}
                      onChange={(event) => setSignalOutboxDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="signal-backfill-from">
                      {t(locale, "admin.runtime.signalBackfillFromLabel")}
                    </label>
                    <Input
                      id="signal-backfill-from"
                      type="text"
                      className="w-56"
                      autoComplete="off"
                      placeholder="2026-12-01T00:00:00Z"
                      value={signalFromDraft ?? (signal.backfillFrom ?? "")}
                      onChange={(event) => setSignalFromDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="signal-backfill-to">
                      {t(locale, "admin.runtime.signalBackfillToLabel")}
                    </label>
                    <Input
                      id="signal-backfill-to"
                      type="text"
                      className="w-56"
                      autoComplete="off"
                      placeholder="2026-12-08T00:00:00Z"
                      value={signalToDraft ?? (signal.backfillTo ?? "")}
                      onChange={(event) => setSignalToDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={reviewSignalSignal.status === "idle" ? undefined : reviewSignalSignal.status}
                  >
                    {t(locale, "admin.runtime.signalSave")}
                  </Button>
                  <SaveInFlight show={reviewSignalSignal.status === "loading"} locale={locale} />
                  {signal.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                <p className="mt-2 text-xs text-muted-foreground">
                  {t(locale, "admin.runtime.signalBackfillHint")}
                </p>
                {signal.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.signalCurrent", {
                      retry: signal.retryMs,
                      attempts: signal.maxAttempts,
                      outbox: signal.outboxCap,
                    })}{" "}
                    {signal.backfillFrom === null
                      ? t(locale, "admin.runtime.signalBackfillOff")
                      : t(locale, "admin.runtime.signalBackfillWindow", {
                          from: signal.backfillFrom,
                          to: signal.backfillTo ?? "",
                        })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {reconcile === null ? null : (
              <SectionCard tier="secondary">
                <CardHeader>
                  <SectionCardTitle>{t(locale, "admin.runtime.reconcileTitle")}</SectionCardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground">{t(locale, "admin.runtime.reconcileDescription")}</p>
                  {notice?.source === "reconcile" ? <CardOutcome notice={notice} status={reconcileSignal.status} /> : null}
                  {reconcile.degraded ? (
                    <div className="mt-4">
                      <PageNotice kind="warn" message={t(locale, "admin.runtime.reconcileUnreadable")} />
                    </div>
                  ) : null}
                  <form className="mt-4 space-y-4" onSubmit={(event) => void onSaveReconcile(event, reconcile)}>
                    <div className="grid max-w-3xl gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {RECONCILE_FIELDS.map((field) => (
                        <div className="flex flex-col gap-1.5" key={field}>
                          <label className="text-sm font-medium" htmlFor={`reconcile-${field}`}>
                            {t(locale, `admin.runtime.reconcileFields.${field}`)}
                          </label>
                          <Input
                            id={`reconcile-${field}`}
                            type="number"
                            min={reconcile.limits[field].min}
                            max={reconcile.limits[field].max}
                            autoComplete="off"
                            required
                            disabled={busy}
                            value={reconcileDraft[field] ?? (reconcile.degraded ? "" : String(reconcile.values[field]))}
                            onChange={(event) => {
                              const value = event.target.value;
                              setReconcileDraft((drafts) => ({ ...drafts, [field]: value }));
                            }}
                          />
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="submit"
                        disabled={busy}
                        status={reconcileSignal.status === "idle" ? undefined : reconcileSignal.status}
                      >
                        {t(locale, "admin.runtime.reconcileSave")}
                      </Button>
                      <SaveInFlight show={reconcileSignal.status === "loading"} locale={locale} />
                      {reconcile.degraded ? (
                        <Button type="button" variant="secondary" onClick={reload}>
                          {t(locale, "common.retry")}
                        </Button>
                      ) : null}
                    </div>
                  </form>
                </CardContent>
              </SectionCard>
            )}
            {sweep === null ? null : (
              <SectionCard tier="secondary">
                <CardHeader>
                  <SectionCardTitle>{t(locale, "admin.runtime.sweepTitle")}</SectionCardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground">{t(locale, "admin.runtime.sweepDescription")}</p>
                  {notice?.source === "sweep" ? <CardOutcome notice={notice} status={sweepSignal.status} /> : null}
                  {sweep.degraded ? (
                    <div className="mt-4">
                      <PageNotice
                        kind="warn"
                        message={
                          sweep.invalid.length > 0
                            ? t(locale, "admin.runtime.sweepInvalidRows", {
                                fields: new Intl.ListFormat(locale === "zh_CN" ? "zh-CN" : "en").format(
                                  sweep.invalid.map((field) => t(locale, `admin.runtime.sweepFields.${field}`)),
                                ),
                              })
                            : t(locale, "admin.runtime.sweepUnreadable")
                        }
                      />
                    </div>
                  ) : null}
                  <form className="mt-4 space-y-4" onSubmit={(event) => void onSaveSweep(event, sweep)}>
                    <div className="grid max-w-3xl gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {SWEEP_FIELDS.map((field) => {
                        const invalid = sweep.degraded && sweep.invalid.includes(field);
                        return (
                          <div className="flex flex-col gap-1.5" key={field}>
                            <label className="text-sm font-medium" htmlFor={`sweep-${field}`}>
                              {t(locale, `admin.runtime.sweepFields.${field}`)}
                            </label>
                            <Input
                              id={`sweep-${field}`}
                              type="number"
                              min={sweep.limits[field].min}
                              max={sweep.limits[field].max}
                              autoComplete="off"
                              required
                              disabled={busy}
                              aria-invalid={invalid || undefined}
                              aria-describedby={invalid ? `sweep-${field}-invalid` : undefined}
                              value={sweepDraft[field] ?? (sweepFieldUnreadable(sweep, field) ? "" : String(sweep.values[field]))}
                              onChange={(event) => {
                                const value = event.target.value;
                                setSweepDraft((drafts) => ({ ...drafts, [field]: value }));
                              }}
                            />
                            {invalid ? (
                              <p className="text-xs text-destructive" id={`sweep-${field}-invalid`}>
                                {t(locale, "admin.runtime.sweepInvalidField")}
                              </p>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="submit"
                        disabled={busy}
                        status={sweepSignal.status === "idle" ? undefined : sweepSignal.status}
                      >
                        {t(locale, "admin.runtime.sweepSave")}
                      </Button>
                      <SaveInFlight show={sweepSignal.status === "loading"} locale={locale} />
                      {sweep.degraded && sweep.invalid.length === 0 ? (
                        <Button type="button" variant="secondary" onClick={reload}>
                          {t(locale, "common.retry")}
                        </Button>
                      ) : null}
                    </div>
                  </form>
                </CardContent>
              </SectionCard>
            )}
            {level === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.reviewLevelTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.reviewLevelDescription")}
                </p>
                {notice?.source === "reviewLevel" ? (
                  <CardOutcome notice={notice} status={reviewLevelSignal.status} />
                ) : null}
                {level.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.reviewLevelUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveLevel(event, level)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="default-review-level">
                      {t(locale, "admin.runtime.reviewLevelLabel")}
                    </label>
                    <div className="w-64">
                      <Select
                        value={levelDraft ?? level.value}
                        onValueChange={setLevelDraft}
                        disabled={busy}
                      >
                        <SelectTrigger id="default-review-level">
                          <SelectValue>{levelLabel(locale, levelDraft ?? level.value)}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {level.levels.map((option) => (
                            <SelectItem key={option} value={option}>
                              {levelLabel(locale, option)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={reviewLevelSignal.status === "idle" ? undefined : reviewLevelSignal.status}
                  >
                    {t(locale, "admin.runtime.reviewLevelSave")}
                  </Button>
                  <SaveInFlight show={reviewLevelSignal.status === "loading"} locale={locale} />
                  {level.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
              </CardContent>
            </SectionCard>
            )}
            {ciStatusTimeout === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.ciStatusTimeoutTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.ciStatusTimeoutDescription")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground" data-ci-status-timeout="range">
                  {t(locale, "admin.runtime.ciStatusTimeoutRange", {
                    min: ciStatusTimeout.min,
                    max: ciStatusTimeout.max,
                  })}
                </p>
                {notice?.source === "ciStatusTimeout" ? (
                  <CardOutcome notice={notice} status={ciStatusTimeoutSignal.status} />
                ) : null}
                {ciStatusTimeout.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.ciStatusTimeoutUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveCiStatusTimeout(event, ciStatusTimeout)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="ci-status-timeout-ms">
                      {t(locale, "admin.runtime.ciStatusTimeoutLabel")}
                    </label>
                    <Input
                      id="ci-status-timeout-ms"
                      type="number"
                      min={ciStatusTimeout.min}
                      max={ciStatusTimeout.max}
                      className="w-32"
                      autoComplete="off"
                      required
                      disabled={busy}
                      value={ciTimeoutDraft ?? (ciStatusTimeout.degraded ? "" : String(ciStatusTimeout.value))}
                      onChange={(event) => setCiTimeoutDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={ciStatusTimeoutSignal.status === "idle" ? undefined : ciStatusTimeoutSignal.status}
                  >
                    {t(locale, "admin.runtime.ciStatusTimeoutSave")}
                  </Button>
                  <SaveInFlight show={ciStatusTimeoutSignal.status === "loading"} locale={locale} />
                  {ciStatusTimeout.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {ciStatusTimeout.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground" data-ci-status-timeout="current">
                    {t(locale, "admin.runtime.ciStatusTimeoutCurrent", { value: ciStatusTimeout.value })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {recheck === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.recheckTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.recheckDescription")}
                </p>
                {notice?.source === "recheckAssignment" ? (
                  <CardOutcome notice={notice} status={recheckAssignmentSignal.status} />
                ) : null}
                {recheck.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.recheckUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveRecheck(event, recheck)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="recheck-assignment-bytes">
                      {t(locale, "admin.runtime.recheckLabel")}
                    </label>
                    <Input
                      id="recheck-assignment-bytes"
                      type="number"
                      min={recheck.min}
                      max={recheck.max}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={recheckDraft ?? (recheck.degraded ? "" : String(recheck.maxBytes))}
                      onChange={(event) => setRecheckDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={recheckAssignmentSignal.status === "idle" ? undefined : recheckAssignmentSignal.status}
                  >
                    {t(locale, "admin.runtime.recheckSave")}
                  </Button>
                  <SaveInFlight show={recheckAssignmentSignal.status === "loading"} locale={locale} />
                  {recheck.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {recheck.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.recheckCurrent", { value: recheck.maxBytes })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {seatSettings === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.seatSettingsTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.seatSettingsDescription")}
                </p>
                {notice?.source === "seatSettings" ? (
                  <CardOutcome notice={notice} status={seatSettingsSignal.status} />
                ) : null}
                {seatSettings.degraded ? (
                  <div className="mt-4">
                    <PageNotice kind="warn" message={t(locale, "admin.runtime.seatSettingsUnreadable")} />
                  </div>
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onSaveSeats(event, seatSettings)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="seat-settings-lines">
                      {t(locale, "admin.runtime.seatSettingsLinesLabel")}
                    </label>
                    <Input
                      id="seat-settings-lines"
                      type="number"
                      min={seatSettings.linesMin}
                      max={seatSettings.linesMax}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        seatLinesDraft ?? (seatSettings.degraded ? "" : String(seatSettings.smallDiffMaxLines))
                      }
                      onChange={(event) => setSeatLinesDraft(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="seat-settings-seats">
                      {t(locale, "admin.runtime.seatSettingsSeatsLabel")}
                    </label>
                    <Input
                      id="seat-settings-seats"
                      type="number"
                      min={seatSettings.seatsMin}
                      max={seatSettings.seatsMax}
                      className="w-40"
                      autoComplete="off"
                      required
                      value={
                        seatSeatsDraft ?? (seatSettings.degraded ? "" : String(seatSettings.smallDiffSeats))
                      }
                      onChange={(event) => setSeatSeatsDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy}
                    status={seatSettingsSignal.status === "idle" ? undefined : seatSettingsSignal.status}
                  >
                    {t(locale, "admin.runtime.seatSettingsSave")}
                  </Button>
                  <SaveInFlight show={seatSettingsSignal.status === "loading"} locale={locale} />
                  {seatSettings.degraded ? (
                    <Button type="button" variant="secondary" onClick={reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  ) : null}
                </form>
                {seatSettings.degraded ? null : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(locale, "admin.runtime.seatSettingsCurrent", {
                      lines: seatSettings.smallDiffMaxLines,
                      seats: seatSettings.smallDiffSeats,
                    })}
                  </p>
                )}
              </CardContent>
            </SectionCard>
            )}
            {drops === null ? null : (
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.admissionDropsTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.admissionDropsDescription")}
                </p>
                <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
                  {ADMISSION_DROP_FIELDS.map(({ reason, label }) => (
                    <div key={reason} className="flex flex-col gap-1">
                      <dt className="text-muted-foreground">{t(locale, label)}</dt>
                      <dd className="text-lg font-medium" data-admission-drops={reason}>
                        {drops[reason]}
                      </dd>
                    </div>
                  ))}
                </dl>
              </CardContent>
            </SectionCard>
            )}
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.queueTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.queueDescription")}
                </p>
                <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t(locale, "admin.runtime.queueBacklogLabel")}
                    </dt>
                    <dd className="text-lg font-medium" data-queue="backlog">
                      {queue === null
                        ? t(locale, "admin.runtime.queueUnreadable")
                        : queue.backlogCount}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t(locale, "admin.runtime.queueOldestLabel")}
                    </dt>
                    <dd className="text-lg font-medium" data-queue="oldest">
                      {oldestWait(locale, queue)}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t(locale, "admin.runtime.githubRateLimitedLabel")}
                    </dt>
                    <dd className="text-lg font-medium" data-queue="rate-limited">
                      {data.githubRateLimited24h === null
                        ? t(locale, "admin.runtime.queueUnreadable")
                        : data.githubRateLimited24h}
                    </dd>
                  </div>
                </dl>
              </CardContent>
            </SectionCard>
            <DurationReportCard
              locale={locale}
              state={duration.state}
              reload={duration.reload}
              onApply={setDurationCapMs}
            />
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.botMultipliersTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.botMultipliersDescription")}
                </p>
                {multipliers.state.status === "error" ? (
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <PageNotice
                      kind="error"
                      message={withDetail(
                        locale,
                        t(locale, "admin.runtime.botMultipliersFailed"),
                        multipliers.state.detail,
                      )}
                    />
                    <Button type="button" variant="secondary" size="sm" onClick={multipliers.reload}>
                      {t(locale, "common.retry")}
                    </Button>
                  </div>
                ) : multipliers.state.status === "ready" ? (
                  multipliers.state.data.groups.length === 0 ? (
                    <p className="mt-4 text-sm text-muted-foreground">
                      {t(locale, "admin.runtime.botMultipliersEmpty")}
                    </p>
                  ) : (
                    <ul className="mt-4 flex flex-col gap-2 text-sm">
                      {multipliers.state.data.groups.map((group) => (
                        <li key={group.multiplier} className="flex flex-col gap-0.5">
                          <span className="font-medium tabular-nums">
                            {t(locale, "admin.runtime.botMultipliersGroup", {
                              multiplier: String(group.multiplier),
                              count: group.count,
                            })}
                          </span>
                          <span className="text-muted-foreground">
                            {group.bots.map((bot) => bot.name).join(", ")}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
              </CardContent>
            </SectionCard>
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.maintenanceReplayTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.maintenanceReplayDescription")}
                </p>
                {notice?.source === "maintenanceReplay" ? (
                  <CardOutcome notice={notice} status={maintenanceReplaySignal.status} />
                ) : null}
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(event) => void onReplayMaintenanceDeferred(event)}
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium" htmlFor="maintenance-replay-failure-id">
                      {t(locale, "admin.runtime.maintenanceReplayLabel")}
                    </label>
                    <Input
                      id="maintenance-replay-failure-id"
                      className="w-64"
                      autoComplete="off"
                      required
                      disabled={busy}
                      value={replayFailureIdDraft}
                      onChange={(event) => setReplayFailureIdDraft(event.target.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={busy || replayFailureId === ""}
                    status={maintenanceReplaySignal.status === "idle" ? undefined : maintenanceReplaySignal.status}
                  >
                    {t(locale, "admin.runtime.maintenanceReplayAction")}
                  </Button>
                  <SaveInFlight show={maintenanceReplaySignal.status === "loading"} locale={locale} />
                </form>
              </CardContent>
            </SectionCard>
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.runtime.lifecycleRetryTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {t(locale, "admin.runtime.lifecycleRetryDescription")}
                </p>
                {notice?.source === "lifecycleRetry" ? (
                  <CardOutcome notice={notice} status={lifecycleRetrySignal.status} />
                ) : null}
                <form className="mt-4 space-y-4" onSubmit={(event) => void onRetryLifecycle(event)}>
                  <div className="grid max-w-3xl gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-app-id">
                        {t(locale, "admin.runtime.lifecycleRetryAppIdLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-app-id"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.appId}
                        onChange={(event) => setLifecycleField("appId", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-installation-id">
                        {t(locale, "admin.runtime.lifecycleRetryInstallationIdLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-installation-id"
                        type="number"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.installationId}
                        onChange={(event) => setLifecycleField("installationId", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-owner">
                        {t(locale, "admin.runtime.lifecycleRetryOwnerLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-owner"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.owner}
                        onChange={(event) => setLifecycleField("owner", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-repo">
                        {t(locale, "admin.runtime.lifecycleRetryRepoLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-repo"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.repo}
                        onChange={(event) => setLifecycleField("repo", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-pr-number">
                        {t(locale, "admin.runtime.lifecycleRetryPrNumberLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-pr-number"
                        type="number"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.prNumber}
                        onChange={(event) => setLifecycleField("prNumber", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-publication-id">
                        {t(locale, "admin.runtime.lifecycleRetryPublicationIdLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-publication-id"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.publicationId}
                        onChange={(event) => setLifecycleField("publicationId", event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5 sm:col-span-2 lg:col-span-3">
                      <label className="text-sm font-medium" htmlFor="lifecycle-retry-reason">
                        {t(locale, "admin.runtime.lifecycleRetryReasonLabel")}
                      </label>
                      <Input
                        id="lifecycle-retry-reason"
                        autoComplete="off"
                        required
                        disabled={busy}
                        value={lifecycleDraft.reason}
                        onChange={(event) => setLifecycleField("reason", event.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="submit"
                      disabled={busy || lifecycleInput === null}
                      status={lifecycleRetrySignal.status === "idle" ? undefined : lifecycleRetrySignal.status}
                    >
                      {t(locale, "admin.runtime.lifecycleRetryAction")}
                    </Button>
                    <SaveInFlight show={lifecycleRetrySignal.status === "loading"} locale={locale} />
                  </div>
                </form>
              </CardContent>
            </SectionCard>
          </div>
          );
        }}
      </Screen>
      <p className="text-xs text-muted-foreground">
        {t(locale, "admin.runtime.version", { version: `v${APP_VERSION}` })}
      </p>
    </section>
  );
}
