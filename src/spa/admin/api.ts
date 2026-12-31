import { useCallback, useEffect, useState } from "react";
import { RECONCILE_FIELDS, type ReconcileConfig, type ReconcileLimits, type ReconcileValues } from "../../contracts/reconcile-settings";
import { SWEEP_FIELDS, type SweepConfig, type SweepField, type SweepLimits, type SweepValues } from "../../contracts/sweep-settings";
import { REVIEW_ANSWERS, type ReviewsRunAnswer } from "../../contracts/review-answer";
import { isByokRateBps } from "../../contracts/rp-limits";
import type { BotMultipliersReport } from "../../contracts/bot-multipliers";
import {
  LLM_PROXY_POLICY_FIELDS,
  parseLlmProxyPolicy,
  type LlmProxyPolicy,
  type LlmProxyPolicyField,
} from "../../../packages/shared/src/llm-proxy-policy";
import { ApiError, fetchJson } from "../api";
const BASE = "/_internal_admin/api";
export type FlagRow = { key: string; enabled: boolean };
/** One `GET /api/workspaces` row. */
export type WorkspaceRow = {
  id: string;
  name: string;
  slug: string;
  ownerLogin: string | null;
  memberCount: number;
  pendingInviteCount: number;
  planId: string;
  planName: string;
  includedMembers: number | null;
  createdAt: string;
};
/** One `GET /api/users` row; `isOperator` comes from the env allowlist, not a table. */
export type UserRow = {
  login: string;
  createdAt: string;
  workspaceCount: number;
  activeGrantCount: number;
  isOperator: boolean;
};
/** One open support window — the `support_grants` row's own column names. */
export type GrantRow = {
  id: string;
  workspace_id: string;
  /** The workspace's server-resolved name; `null` when the row is gone. */
  workspace_name: string | null;
  operator_login: string;
  reason: string;
  granted_by: string;
  created_at: string;
  expires_at: string;
};
export type Loaded<T> =
  | { status: "loading" }
  | { status: "error"; detail: string }
  // `refreshError` keeps the last good data on a failed reload: the screen stays
  // operable and its retry runs the same read again.
  | { status: "ready"; data: T; refreshError?: string };
/**
 * The operator console is the surface that explains a broken deployment, so a
 * failed read carries the status and the server's own sentence — never a bare
 * "could not load" beside a retry button.
 */
export function errorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body.trim();
    return body === "" ? `HTTP ${error.status}` : `HTTP ${error.status}: ${body.slice(0, 400)}`;
  }
  return error instanceof Error ? error.message : String(error);
}
type Json = Record<string, unknown>;
function map(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null) throw new Error(`admin API: ${what} is not an object`);
  return value as Json;
}
function list(value: unknown, what: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`admin API: ${what} is not a list`);
  return value.map((row) => map(row, `${what} row`));
}
function text(row: Json, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`admin API: ${key} is not a string`);
  return value;
}
function maybeText(row: Json, key: string): string | null {
  const value = row[key];
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`admin API: ${key} is not a string`);
  return value;
}
function num(row: Json, key: string): number {
  const value = row[key];
  if (typeof value !== "number") throw new Error(`admin API: ${key} is not a number`);
  return value;
}
function maybeNum(row: Json, key: string): number | null {
  const value = row[key];
  if (value === null) return null;
  if (typeof value !== "number") throw new Error(`admin API: ${key} is not a number`);
  return value;
}
function bool(row: Json, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") throw new Error(`admin API: ${key} is not a boolean`);
  return value;
}
export async function readFlags(): Promise<FlagRow[]> {
  const body = map(await fetchJson(`${BASE}/flags`), "flags response");
  return list(body.flags, "flags").map((row) => ({ key: text(row, "key"), enabled: bool(row, "enabled") }));
}
/** The §7.10 Check budgets as the operator API reports them. */
export type CheckBudgetConfig = {
  terminalizeMs: number;
  updateMs: number;
  terminalizeMin: number;
  terminalizeMax: number;
  updateMin: number;
  updateMax: number;
  degraded: boolean;
};
/** The migration-0048 comment-claim outbox budgets as the operator API reports them. */
export type CommentClaimConfig = {
  retryMs: number;
  maxAttempts: number;
  outboxCap: number;
  retryMin: number;
  retryMax: number;
  attemptsMin: number;
  attemptsMax: number;
  outboxMin: number;
  outboxMax: number;
  degraded: boolean;
};
/** The operator default review depth as the operator API reports it. */
export type ReviewLevelConfig = {
  /** The tier Apps without a depth of their own inherit. */
  value: string;
  /** The closed vocabulary, in reading order — the console never hardcodes it. */
  levels: string[];
  /** The stored level could not be read: `value` is the documented default. */
  degraded: boolean;
};
/** The CI status timeout as the operator API reports it. */
export type CiStatusTimeoutConfig = {
  value: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The review-result signal sender settings as the operator API reports them. */
export type ReviewSignalConfig = {
  retryMs: number;
  maxAttempts: number;
  outboxCap: number;
  /** Normalized RFC 3339 UTC instant, or `null` while the backfill is off. */
  backfillFrom: string | null;
  backfillTo: string | null;
  retryMin: number;
  retryMax: number;
  attemptsMin: number;
  attemptsMax: number;
  outboxMin: number;
  outboxMax: number;
  degraded: boolean;
};
/** The recheck seat's ask budget as the operator API reports it. */
export type RecheckAssignmentConfig = {
  maxBytes: number;
  min: number;
  max: number;
  degraded: boolean;
};
/**
 * The one end-to-end attempt cap. `saved` is true only when a stored row
 * produced `capMs`; an absent row answers the platform default with
 * `saved: false`, and the card must not present that as a saved value.
 */
export type AttemptCapConfig = {
  capMs: number;
  saved: boolean;
  min: number;
  max: number;
  degraded: boolean;
};
/**
 * The past-due grace window as the operator API reports it: how long a tenant
 * that went past due keeps access before the subscription expires.
 */
export type BillingPastDueGraceConfig = {
  hours: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The gate-secrets retention window as the operator API reports it. */
export type GateSecretsRetentionConfig = {
  value: number;
  min: number;
  max: number;
  degraded: boolean;
};
/**
 * The low-balance warning threshold as the operator API reports it: the
 * share of Credits used or reserved, at or above which a workspace is warned.
 */
export type BillingLowBalanceWarnConfig = {
  percent: number;
  min: number;
  max: number;
  degraded: boolean;
};
/**
 * The lost-reply observation window as the operator API reports it: how long a
 * launched row may stay outcome-less before the recovery pass settles it.
 */
export type LostReplySettleConfig = {
  settleMs: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The preemption grace window as the operator API reports it. */
export type PreemptionGraceConfig = {
  graceMs: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The liveness heartbeat timeout as the operator API reports it. */
export type LivenessHeartbeatConfig = {
  heartbeatTimeoutMs: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The preemption drain cushion as the operator API reports it. */
export type DrainCushionConfig = {
  cushion: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The Check progress interval as the operator API reports it. */
export type CheckProgressConfig = {
  progressIntervalMs: number;
  min: number;
  max: number;
  degraded: boolean;
};
/**
 * The Pro plan's App cap as the operator API reports it: how many Apps a
 * workspace on Pro may own.
 */
export type ProAppLimitConfig = {
  value: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The switch that offers the shared bot to Free workspaces. */
export type FreeSharedBotAllowedConfig = {
  value: boolean;
  degraded: boolean;
};
/** The switch that routes review model traffic through the platform LLM proxy. */
export type LlmProxyEnabledConfig = {
  value: boolean;
  degraded: boolean;
};
/** The LLM proxy retry, cooldown and budget policy as the operator API reports it. */
export type LlmProxyPolicyConfig = {
  value: LlmProxyPolicy;
  bounds: LlmProxyPolicyField[];
  degraded: boolean;
};
/** The minimum GitHub account age for the Free shared bot. */
export type FreeSharedBotMinGithubAgeDaysConfig = {
  value: number;
  min: number;
  max: number;
  degraded: boolean;
};
export type MultiPushStrategy = "preempt" | "coalesce_wait";
/** The platform per-workspace concurrency default as the operator API reports it. */
export type WorkspaceConcurrencyConfig = {
  value: number;
  min: number;
  max: number;
  degraded: boolean;
};
/** The platform multi-push policy as the operator API reports it. */
export type MultiPushConfig = {
  strategy: MultiPushStrategy;
  debounceMs: number;
  strategies: readonly MultiPushStrategy[];
  debounceMin: number;
  debounceMax: number;
  degraded: boolean;
};
/**
 * The small-diff seat rule as the operator API reports it: a diff at or under
 * `smallDiffMaxLines` changed lines fans out to `smallDiffSeats` seats instead
 * of the level's own count.
 */
export type SeatSettingsConfig = {
  smallDiffMaxLines: number;
  smallDiffSeats: number;
  linesMin: number;
  linesMax: number;
  seatsMin: number;
  seatsMax: number;
  degraded: boolean;
};
/**
 * The review route's operating switch as the operator API reports it: the
 * gate's own answer (`mode`) plus what the stored row holds behind it. A
 * hand-edited row the read path refuses answers `off` with `degraded: true`,
 * `reason: "untrusted"` and the raw value in `rejected`.
 */
export type RouteWorkflowConfig = {
  mode: "on" | "off";
  saved: boolean;
  degraded: boolean;
  reason: string | null;
  rejected: string | null;
};
export type ReviewsRunningAnswer = ReviewsRunAnswer;
/**
 * One operations answer for "are reviews running": the derived answer plus the
 * two facts behind it that the page does not already carry (the routing gate is
 * the top-level `routeWorkflow`). `pausedApps` is `null` when the App count
 * could not be read — never `0`; `appsHref` is the workspace-scoped Apps list,
 * `null` when no workspace ref could be resolved.
 */
export type ReviewsRunningConfig = {
  answer: ReviewsRunningAnswer;
  platform: { enabled: boolean; unreadable: boolean };
  unreadableSource: "gate" | "platform" | "maintenance" | null;
  pausedApps: number | null;
  appsHref: string | null;
};
/**
 * The maintenance window (D20): whether the platform is closed, the Operator's
 * reason and when it closed. `reason` / `since` are `null` whenever the window
 * is open — the store deletes both on disable, so a closed platform never
 * carries a stale window.
 */
export type MaintenanceConfig = {
  enabled: boolean;
  reason: string | null;
  since: string | null;
  unreadable: boolean;
};
/** Admission drops in the trailing 24h, one count per refusal reason. */
export type AdmissionDropCounts = {
  "pr-held": number;
  "system-cap": number;
  "workspace-cap": number;
  error: number;
};
/**
 * The live review-queue gauge. `null` at the config level means the gauge is
 * not readable — never that the queue is empty.
 */
export type QueueBacklog = {
  backlogCount: number;
  oldestMessageTimestamp: string | null;
};
/** The runtime parameters (iteration spec §1.1, spec §7.10). */
export type RuntimeConfig = {
  concurrency: number;
  min: number;
  max: number;
  degraded: boolean;
  workspaceConcurrency: WorkspaceConcurrencyConfig | null;
  multiPush: MultiPushConfig | null;
  proAppLimit: ProAppLimitConfig | null;
  publicOrigin: PublicOriginConfig | null;
  freeSharedBotAllowed: FreeSharedBotAllowedConfig | null;
  llmProxyEnabled: LlmProxyEnabledConfig | null;
  llmProxyPolicy: LlmProxyPolicyConfig | null;
  freeSharedBotMinGithubAgeDays: FreeSharedBotMinGithubAgeDaysConfig | null;
  billingPastDueGraceHours: BillingPastDueGraceConfig | null;
  gateSecretsRetentionHours: GateSecretsRetentionConfig | null;
  billingLowBalanceWarnPercent: BillingLowBalanceWarnConfig | null;
  checkBudgets: CheckBudgetConfig | null;
  commentClaim: CommentClaimConfig | null;
  reviewLevel: ReviewLevelConfig | null;
  ciStatusTimeout: CiStatusTimeoutConfig | null;
  reviewSignal: ReviewSignalConfig | null;
  sweep: SweepConfig | null;
  reconcile: ReconcileConfig | null;
  recheckAssignment: RecheckAssignmentConfig | null;
  attemptCap: AttemptCapConfig | null;
  lostReplySettle: LostReplySettleConfig | null;
  preemptionGrace: PreemptionGraceConfig | null;
  livenessHeartbeat: LivenessHeartbeatConfig | null;
  drainCushion: DrainCushionConfig | null;
  checkProgress: CheckProgressConfig | null;
  seatSettings: SeatSettingsConfig | null;
  routeWorkflow: RouteWorkflowConfig | null;
  reviewsRunning: ReviewsRunningConfig | null;
  maintenance: MaintenanceConfig | null;
  admissionDrops24h: AdmissionDropCounts | null;
  queue: QueueBacklog | null;
  /** `null` = the count could not be read — never a measured zero. */
  githubRateLimited24h: number | null;
  officialWorkspaceId: string | null;
};
function parseReconcile(row: Json): ReconcileConfig | null {
  if (row.reconcile === undefined) return null;
  const group = map(row.reconcile, "runtime reconcile");
  const rawValues = map(group.values, "runtime reconcile values");
  const rawLimits = map(group.limits, "runtime reconcile limits");
  const values = {} as ReconcileValues;
  const limits = {} as ReconcileLimits;
  for (const field of RECONCILE_FIELDS) {
    const range = map(rawLimits[field], `runtime reconcile limits.${field}`);
    values[field] = num(rawValues, field);
    limits[field] = { min: num(range, "min"), max: num(range, "max") };
  }
  return { values, limits, degraded: bool(group, "degraded") };
}
function parseSweep(row: Json): SweepConfig | null {
  if (row.sweep === undefined) return null;
  const group = map(row.sweep, "runtime sweep");
  const rawValues = map(group.values, "runtime sweep values");
  const rawLimits = map(group.limits, "runtime sweep limits");
  const values = {} as SweepValues;
  const limits = {} as SweepLimits;
  for (const field of SWEEP_FIELDS) {
    const range = map(rawLimits[field], `runtime sweep limits.${field}`);
    values[field] = num(rawValues, field);
    limits[field] = { min: num(range, "min"), max: num(range, "max") };
  }
  const invalid = group.invalid;
  if (!Array.isArray(invalid) || !invalid.every((field) => (SWEEP_FIELDS as readonly unknown[]).includes(field))) {
    throw new Error("admin API: runtime sweep invalid is not a list of sweep fields");
  }
  return { values, limits, degraded: bool(group, "degraded"), invalid: invalid as SweepField[] };
}
function parseProAppLimit(row: Json): ProAppLimitConfig | null {
  const raw = row.proAppLimit;
  if (raw === undefined) return null;
  const limit = map(raw, "runtime proAppLimit");
  return {
    value: num(limit, "value"),
    min: num(limit, "min"),
    max: num(limit, "max"),
    degraded: bool(limit, "degraded"),
  };
}
export type PublicOriginConfig = {
  value: string | null;
  default: string | null;
};
function parsePublicOrigin(row: Json): PublicOriginConfig | null {
  const raw = row.publicOrigin;
  if (raw === undefined || raw === null) return null;
  const group = map(raw, "runtime publicOrigin");
  if (group.value !== null && typeof group.value !== "string") {
    throw new Error("admin API: runtime publicOrigin value is not a string");
  }
  if (group.default !== null && group.default !== undefined && typeof group.default !== "string") {
    throw new Error("admin API: runtime publicOrigin default is not a string");
  }
  return {
    value: group.value === null ? null : (group.value as string),
    default: group.default === null || group.default === undefined ? null : (group.default as string),
  };
}
function parseFreeSharedBotAllowed(row: Json): FreeSharedBotAllowedConfig | null {
  const raw = row.freeSharedBotAllowed;
  if (raw === undefined) return null;
  const group = map(raw, "runtime freeSharedBotAllowed");
  return {
    value: bool(group, "value"),
    degraded: bool(group, "degraded"),
  };
}
function parseLlmProxyEnabled(row: Json): LlmProxyEnabledConfig | null {
  const raw = row.llmProxyEnabled;
  if (raw === undefined) return null;
  const group = map(raw, "runtime llmProxyEnabled");
  return {
    value: bool(group, "value"),
    degraded: bool(group, "degraded"),
  };
}
/** Strict parse of the LLM proxy policy group: 17 fields, 17 bounds, degraded; malformed is null. */
export function parseLlmProxyPolicyConfig(row: Json): LlmProxyPolicyConfig | null {
  const raw = row.llmProxyPolicy;
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const group = raw as Json;
  const parsed = parseLlmProxyPolicy(group.value);
  if (!parsed.ok) return null;
  const rawBounds = group.bounds;
  if (!Array.isArray(rawBounds) || rawBounds.length !== LLM_PROXY_POLICY_FIELDS.length) return null;
  const bounds: LlmProxyPolicyField[] = [];
  for (const field of LLM_PROXY_POLICY_FIELDS) {
    const item = rawBounds.find((candidate) => {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        return false;
      }
      return "key" in candidate && candidate.key === field.key;
    });
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    if (!("min" in item) || !("max" in item)) return null;
    if (
      typeof item.min !== "number" ||
      !Number.isSafeInteger(item.min) ||
      typeof item.max !== "number" ||
      !Number.isSafeInteger(item.max)
    ) {
      return null;
    }
    bounds.push({ key: field.key, min: item.min, max: item.max });
  }
  if (typeof group.degraded !== "boolean") return null;
  return { value: parsed.policy, bounds, degraded: group.degraded };
}
function parseFreeSharedBotMinGithubAgeDays(row: Json): FreeSharedBotMinGithubAgeDaysConfig | null {
  const raw = row.freeSharedBotMinGithubAgeDays;
  if (raw === undefined) return null;
  const group = map(raw, "runtime freeSharedBotMinGithubAgeDays");
  return {
    value: num(group, "value"),
    min: num(group, "min"),
    max: num(group, "max"),
    degraded: bool(group, "degraded"),
  };
}
function parseWorkspaceConcurrency(row: Json): WorkspaceConcurrencyConfig | null {
  const raw = row.workspaceConcurrency;
  if (raw === undefined) return null;
  const group = map(raw, "runtime workspaceConcurrency");
  return {
    value: num(group, "value"),
    min: num(group, "min"),
    max: num(group, "max"),
    degraded: bool(group, "degraded"),
  };
}
function parseMultiPush(row: Json): MultiPushConfig | null {
  const raw = row.multiPush;
  if (raw === undefined) return null;
  const group = map(raw, "runtime multiPush");
  const strategy = text(group, "strategy");
  if (strategy !== "preempt" && strategy !== "coalesce_wait") {
    throw new Error("admin API: runtime multiPush strategy is not recognised");
  }
  const strategies = group.strategies;
  if (
    !Array.isArray(strategies) ||
    !strategies.every((entry) => entry === "preempt" || entry === "coalesce_wait")
  ) {
    throw new Error("admin API: runtime multiPush strategies is not a valid list");
  }
  return {
    strategy,
    debounceMs: num(group, "debounceMs"),
    strategies: strategies as MultiPushStrategy[],
    debounceMin: num(group, "debounceMin"),
    debounceMax: num(group, "debounceMax"),
    degraded: bool(group, "degraded"),
  };
}
function parseCheckBudgets(row: Json): CheckBudgetConfig | null {
  const raw = row.checkBudgets;
  if (raw === undefined) return null;
  const budgets = map(raw, "runtime checkBudgets");
  return {
    terminalizeMs: num(budgets, "terminalizeMs"),
    updateMs: num(budgets, "updateMs"),
    terminalizeMin: num(budgets, "terminalizeMin"),
    terminalizeMax: num(budgets, "terminalizeMax"),
    updateMin: num(budgets, "updateMin"),
    updateMax: num(budgets, "updateMax"),
    degraded: bool(budgets, "degraded"),
  };
}
function parseCommentClaim(row: Json): CommentClaimConfig | null {
  const raw = row.commentClaim;
  if (raw === undefined) return null;
  const claim = map(raw, "runtime commentClaim");
  return {
    retryMs: num(claim, "retryMs"),
    maxAttempts: num(claim, "maxAttempts"),
    outboxCap: num(claim, "outboxCap"),
    retryMin: num(claim, "retryMin"),
    retryMax: num(claim, "retryMax"),
    attemptsMin: num(claim, "attemptsMin"),
    attemptsMax: num(claim, "attemptsMax"),
    outboxMin: num(claim, "outboxMin"),
    outboxMax: num(claim, "outboxMax"),
    degraded: bool(claim, "degraded"),
  };
}
function parseReviewLevel(row: Json): ReviewLevelConfig | null {
  const raw = row.reviewLevel;
  if (raw === undefined) return null;
  const level = map(raw, "runtime reviewLevel");
  const levels = level.levels;
  if (!Array.isArray(levels) || !levels.every((entry) => typeof entry === "string")) {
    throw new Error("admin API: runtime reviewLevel levels is not a list of strings");
  }
  return {
    value: text(level, "value"),
    levels: levels as string[],
    degraded: bool(level, "degraded"),
  };
}
function parseCiStatusTimeout(row: Json): CiStatusTimeoutConfig | null {
  const raw = row.ciStatusTimeout;
  if (raw === undefined) return null;
  const group = map(raw, "runtime ciStatusTimeout");
  return {
    value: num(group, "value"),
    min: num(group, "min"),
    max: num(group, "max"),
    degraded: bool(group, "degraded"),
  };
}
function parseReviewSignal(row: Json): ReviewSignalConfig | null {
  const raw = row.reviewSignal;
  if (raw === undefined) return null;
  const signal = map(raw, "runtime reviewSignal");
  return {
    retryMs: num(signal, "retryMs"),
    maxAttempts: num(signal, "maxAttempts"),
    outboxCap: num(signal, "outboxCap"),
    backfillFrom: maybeText(signal, "backfillFrom"),
    backfillTo: maybeText(signal, "backfillTo"),
    retryMin: num(signal, "retryMin"),
    retryMax: num(signal, "retryMax"),
    attemptsMin: num(signal, "attemptsMin"),
    attemptsMax: num(signal, "attemptsMax"),
    outboxMin: num(signal, "outboxMin"),
    outboxMax: num(signal, "outboxMax"),
    degraded: bool(signal, "degraded"),
  };
}
function parseRecheckAssignment(row: Json): RecheckAssignmentConfig | null {
  const raw = row.recheckAssignment;
  if (raw === undefined) return null;
  const budget = map(raw, "runtime recheckAssignment");
  return {
    maxBytes: num(budget, "maxBytes"),
    min: num(budget, "min"),
    max: num(budget, "max"),
    degraded: bool(budget, "degraded"),
  };
}
function parseSeatSettings(row: Json): SeatSettingsConfig | null {
  const raw = row.seatSettings;
  if (raw === undefined) return null;
  const seat = map(raw, "runtime seatSettings");
  return {
    smallDiffMaxLines: num(seat, "smallDiffMaxLines"),
    smallDiffSeats: num(seat, "smallDiffSeats"),
    linesMin: num(seat, "linesMin"),
    linesMax: num(seat, "linesMax"),
    seatsMin: num(seat, "seatsMin"),
    seatsMax: num(seat, "seatsMax"),
    degraded: bool(seat, "degraded"),
  };
}
function parseAttemptCap(row: Json): AttemptCapConfig | null {
  const raw = row.attemptCap;
  if (raw === undefined) return null;
  const cap = map(raw, "runtime attemptCap");
  return {
    capMs: num(cap, "capMs"),
    saved: bool(cap, "saved"),
    min: num(cap, "min"),
    max: num(cap, "max"),
    degraded: bool(cap, "degraded"),
  };
}
function parseBillingPastDueGrace(row: Json): BillingPastDueGraceConfig | null {
  const raw = row.billingPastDueGraceHours;
  if (raw === undefined) return null;
  const grace = map(raw, "runtime billingPastDueGraceHours");
  return {
    hours: num(grace, "hours"),
    min: num(grace, "min"),
    max: num(grace, "max"),
    degraded: bool(grace, "degraded"),
  };
}
export function parseGateSecretsRetention(row: Json): GateSecretsRetentionConfig | null {
  const raw = row.gateSecretsRetentionHours;
  if (raw === undefined) return null;
  const retention = map(raw, "runtime gateSecretsRetentionHours");
  return {
    value: num(retention, "value"),
    min: num(retention, "min"),
    max: num(retention, "max"),
    degraded: bool(retention, "degraded"),
  };
}
function parseBillingLowBalanceWarnPercent(row: Json): BillingLowBalanceWarnConfig | null {
  const raw = row.billingLowBalanceWarnPercent;
  if (raw === undefined) return null;
  const warn = map(raw, "runtime billingLowBalanceWarnPercent");
  return {
    percent: num(warn, "percent"),
    min: num(warn, "min"),
    max: num(warn, "max"),
    degraded: bool(warn, "degraded"),
  };
}
function parseLostReplySettle(row: Json): LostReplySettleConfig | null {
  const raw = row.lostReplySettle;
  if (raw === undefined) return null;
  const window = map(raw, "runtime lostReplySettle");
  return {
    settleMs: num(window, "settleMs"),
    min: num(window, "min"),
    max: num(window, "max"),
    degraded: bool(window, "degraded"),
  };
}
function parsePreemptionGrace(row: Json): PreemptionGraceConfig | null {
  const raw = row.preemptionGrace;
  if (raw === undefined) return null;
  const window = map(raw, "runtime preemptionGrace");
  return {
    graceMs: num(window, "graceMs"),
    min: num(window, "min"),
    max: num(window, "max"),
    degraded: bool(window, "degraded"),
  };
}
function parseLivenessHeartbeat(row: Json): LivenessHeartbeatConfig | null {
  const raw = row.livenessHeartbeat;
  if (raw === undefined) return null;
  const block = map(raw, "runtime livenessHeartbeat");
  return {
    heartbeatTimeoutMs: num(block, "heartbeatTimeoutMs"),
    min: num(block, "min"),
    max: num(block, "max"),
    degraded: bool(block, "degraded"),
  };
}
function parseDrainCushion(row: Json): DrainCushionConfig | null {
  const raw = row.drainCushion;
  if (raw === undefined) return null;
  const block = map(raw, "runtime drainCushion");
  return {
    cushion: num(block, "cushion"),
    min: num(block, "min"),
    max: num(block, "max"),
    degraded: bool(block, "degraded"),
  };
}
function parseCheckProgress(row: Json): CheckProgressConfig | null {
  const raw = row.checkProgress;
  if (raw === undefined) return null;
  const block = map(raw, "runtime checkProgress");
  return {
    progressIntervalMs: num(block, "progressIntervalMs"),
    min: num(block, "min"),
    max: num(block, "max"),
    degraded: bool(block, "degraded"),
  };
}
function routeWorkflowGate(raw: unknown): RouteWorkflowConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const gate = raw as Json;
  if (
    (gate.mode !== "on" && gate.mode !== "off") ||
    typeof gate.saved !== "boolean" ||
    typeof gate.degraded !== "boolean"
  ) {
    return null;
  }
  return {
    mode: gate.mode,
    saved: gate.saved,
    degraded: gate.degraded,
    reason: typeof gate.reason === "string" ? gate.reason : null,
    rejected: typeof gate.rejected === "string" ? gate.rejected : null,
  };
}
function parseRouteWorkflow(row: Json): RouteWorkflowConfig | null {
  const raw = row.routeWorkflow;
  if (raw === undefined) return null;
  const gate = routeWorkflowGate(raw);
  if (gate === null) throw new Error("admin API: routeWorkflow is not a gate answer");
  return gate;
}
function parseMaintenance(row: Json): MaintenanceConfig | null {
  const raw = row.maintenance;
  if (raw === undefined) return null;
  const window = map(raw, "runtime maintenance");
  return {
    enabled: bool(window, "enabled"),
    reason: maybeText(window, "reason"),
    since: maybeText(window, "since"),
    unreadable: window.unreadable === true,
  };
}
function parseAdmissionDrops(row: Json): AdmissionDropCounts | null {
  const raw = row.admissionDrops24h;
  if (raw === undefined) return null;
  const drops = map(raw, "runtime admissionDrops24h");
  return {
    "pr-held": num(drops, "pr-held"),
    "system-cap": num(drops, "system-cap"),
    "workspace-cap": num(drops, "workspace-cap"),
    error: num(drops, "error"),
  };
}
function parseQueue(row: Json): QueueBacklog | null {
  const raw = row.queue;
  if (typeof raw !== "object" || raw === null) return null;
  const queue = raw as Json;
  if (typeof queue.backlogCount !== "number") return null;
  return {
    backlogCount: queue.backlogCount,
    oldestMessageTimestamp:
      typeof queue.oldestMessageTimestamp === "string" ? queue.oldestMessageTimestamp : null,
  };
}
function parseReviewsRunning(row: Json): ReviewsRunningConfig | null {
  const raw = row.reviewsRunning;
  if (typeof raw !== "object" || raw === null) return null;
  const block = raw as Json;
  const platform = block.platform;
  if (typeof platform !== "object" || platform === null) return null;
  const facts = platform as Json;
  if (
    !(REVIEW_ANSWERS as readonly string[]).includes(block.answer as string) ||
    typeof facts.enabled !== "boolean" ||
    typeof facts.unreadable !== "boolean"
  ) {
    return null;
  }
  if (block.pausedApps !== null && typeof block.pausedApps !== "number") return null;
  const source = block.unreadableSource;
  if (
    source !== undefined &&
    source !== null &&
    source !== "gate" &&
    source !== "platform" &&
    source !== "maintenance"
  ) {
    return null;
  }
  return {
    answer: block.answer as ReviewsRunningAnswer,
    platform: { enabled: facts.enabled, unreadable: facts.unreadable },
    unreadableSource: source ?? null,
    pausedApps: block.pausedApps as number | null,
    appsHref: typeof block.appsHref === "string" ? block.appsHref : null,
  };
}
function parseGithubRateLimited(row: Json): number | null {
  const value = row.githubRateLimited24h;
  return typeof value === "number" ? value : null;
}
export async function readRuntime(): Promise<RuntimeConfig> {
  const body = map(await fetchJson(`${BASE}/runtime`), "runtime response");
  return {
    concurrency: num(body, "concurrency"),
    min: num(body, "min"),
    max: num(body, "max"),
    degraded: bool(body, "degraded"),
    workspaceConcurrency: parseWorkspaceConcurrency(body),
    multiPush: parseMultiPush(body),
    proAppLimit: parseProAppLimit(body),
    publicOrigin: parsePublicOrigin(body),
    freeSharedBotAllowed: parseFreeSharedBotAllowed(body),
    llmProxyEnabled: parseLlmProxyEnabled(body),
    llmProxyPolicy: parseLlmProxyPolicyConfig(body),
    freeSharedBotMinGithubAgeDays: parseFreeSharedBotMinGithubAgeDays(body),
    checkBudgets: parseCheckBudgets(body),
    commentClaim: parseCommentClaim(body),
    reviewLevel: parseReviewLevel(body),
    ciStatusTimeout: parseCiStatusTimeout(body),
    reviewSignal: parseReviewSignal(body),
    sweep: parseSweep(body),
    reconcile: parseReconcile(body),
    recheckAssignment: parseRecheckAssignment(body),
    attemptCap: parseAttemptCap(body),
    seatSettings: parseSeatSettings(body),
    billingPastDueGraceHours: parseBillingPastDueGrace(body),
    gateSecretsRetentionHours: parseGateSecretsRetention(body),
    billingLowBalanceWarnPercent: parseBillingLowBalanceWarnPercent(body),
    lostReplySettle: parseLostReplySettle(body),
    preemptionGrace: parsePreemptionGrace(body),
    livenessHeartbeat: parseLivenessHeartbeat(body),
    drainCushion: parseDrainCushion(body),
    checkProgress: parseCheckProgress(body),
    routeWorkflow: parseRouteWorkflow(body),
    reviewsRunning: parseReviewsRunning(body),
    maintenance: parseMaintenance(body),
    admissionDrops24h: parseAdmissionDrops(body),
    queue: parseQueue(body),
    githubRateLimited24h: parseGithubRateLimited(body),
    officialWorkspaceId:
      body.officialWorkspaceId === undefined ? null : maybeText(body, "officialWorkspaceId"),
  };
}
export type DurationPercentiles = { p50Ms: number; p90Ms: number; maxMs: number };
/** One candidate cap's observed cutoff: what it would exclude, and where. */
export type DurationReportCutoff = {
  capMs: number;
  over: number;
  share: number | null;
  crossed: { queueWait: number; execution: number; publication: number };
};
/**
 * The duration analysis report. Every percentile group is `null` when nothing
 * completed in the window: the surface must render "no sample", never a zero.
 */
export type DurationReport = {
  window: { days: number; startMs: number; endMs: number };
  sampleSize: number;
  total: DurationPercentiles | null;
  phases: {
    queueWait: DurationPercentiles | null;
    execution: DurationPercentiles | null;
    publication: DurationPercentiles | null;
  };
  excluded: {
    "check-open-at-settle": number;
    "no-settlement-record": number;
    "no-boundary": number;
    unsettled: number;
    "pre-prepare": number;
  };
  cutoff: DurationReportCutoff | null;
};
function percentilesOrNull(raw: unknown, what: string): DurationPercentiles | null {
  if (raw === null || raw === undefined) return null;
  const group = map(raw, what);
  return { p50Ms: num(group, "p50Ms"), p90Ms: num(group, "p90Ms"), maxMs: num(group, "maxMs") };
}
function parseCutoff(raw: unknown): DurationReportCutoff {
  const cutoff = map(raw, "duration cutoff");
  const crossed = map(cutoff.crossed, "duration cutoff crossed");
  return {
    capMs: num(cutoff, "capMs"),
    over: num(cutoff, "over"),
    share: maybeNum(cutoff, "share"),
    crossed: {
      queueWait: num(crossed, "queueWait"),
      execution: num(crossed, "execution"),
      publication: num(crossed, "publication"),
    },
  };
}
/**
 * Read the operator's duration report. `capMs` is the candidate the operator
 * typed; `null` asks for the distribution alone.
 */
export async function readDurationReport(capMs: number | null): Promise<DurationReport> {
  const query = capMs === null ? "" : `?capMs=${encodeURIComponent(String(capMs))}`;
  const body = map(await fetchJson(`${BASE}/runtime/duration-report${query}`), "duration report response");
  const window = map(body.window, "duration window");
  const phases = map(body.phases, "duration phases");
  const excluded = map(body.excluded, "duration exclusions");
  return {
    window: {
      days: num(window, "days"),
      startMs: num(window, "startMs"),
      endMs: num(window, "endMs"),
    },
    sampleSize: num(body, "sampleSize"),
    total: percentilesOrNull(body.total, "duration total"),
    phases: {
      queueWait: percentilesOrNull(phases.queueWait, "duration queueWait"),
      execution: percentilesOrNull(phases.execution, "duration execution"),
      publication: percentilesOrNull(phases.publication, "duration publication"),
    },
    excluded: {
      "check-open-at-settle": num(excluded, "check-open-at-settle"),
      "no-settlement-record": num(excluded, "no-settlement-record"),
      "no-boundary": num(excluded, "no-boundary"),
      unsettled: num(excluded, "unsettled"),
      "pre-prepare": num(excluded, "pre-prepare"),
    },
    cutoff: body.cutoff === null || body.cutoff === undefined ? null : parseCutoff(body.cutoff),
  };
}
/**
 * Set or clear the platform's official workspace, answering the id the server
 * stored (`null` for a clear). `null` is the only clear — the server refuses
 * an empty string as a body-shape error, so the console never sends one.
 */
export async function setOfficialWorkspace(workspaceId: string | null): Promise<string | null> {
  const answer = await write("PATCH", "/official-workspace", { workspaceId });
  if (typeof answer === "object" && answer !== null && "workspaceId" in answer) {
    const stored = answer.workspaceId;
    if (stored === null || typeof stored === "string") return stored;
  }
  return workspaceId;
}
export async function saveReconcileSettings(values: ReconcileValues): Promise<void> {
  await write("PATCH", "/runtime", { reconcile: values });
}
export async function saveSweepSettings(values: SweepValues): Promise<void> {
  await write("PATCH", "/runtime", { sweep: values });
}
export async function saveReviewLevel(value: string): Promise<void> {
  await write("PATCH", "/runtime", { reviewLevel: { value } });
}
export async function saveCiStatusTimeout(value: number): Promise<void> {
  await write("PATCH", "/runtime", { ciStatusTimeout: { value } });
}
function storedConcurrency(answer: unknown): number | null {
  if (typeof answer !== "object" || answer === null || !("concurrency" in answer)) return null;
  return typeof answer.concurrency === "number" ? answer.concurrency : null;
}
/**
 * Save the system cap, answering the value the server stored. A 2xx whose body
 * is unreadable still landed the write, so the accepted request value stands in
 * for the missing echo instead of reporting the save as a failure.
 */
export async function setSystemConcurrency(concurrency: number): Promise<number> {
  return storedConcurrency(await write("PATCH", "/runtime", { concurrency })) ?? concurrency;
}
/**
 * Save the platform per-workspace concurrency default, answering the stored
 * group. A 2xx whose body is unreadable still landed the write, so the accepted
 * request value stands in for the missing echo.
 */
export async function setWorkspaceDefaultConcurrency(
  value: number,
  stored: WorkspaceConcurrencyConfig,
): Promise<WorkspaceConcurrencyConfig> {
  const answer = await write("PATCH", "/runtime", { workspaceConcurrency: { value } });
  if (typeof answer === "object" && answer !== null && "workspaceConcurrency" in answer) {
    const saved = answer.workspaceConcurrency;
    if (typeof saved === "object" && saved !== null && "value" in saved && typeof saved.value === "number") {
      return { ...stored, value: saved.value, degraded: false };
    }
  }
  return { ...stored, value, degraded: false };
}
/**
 * Save the platform multi-push policy, answering the stored group. A 2xx whose
 * body is unreadable still landed the write, so the request pair stands in for
 * the missing echo.
 */
export async function setMultiPushSettings(
  value: { strategy: MultiPushStrategy; debounceMs: number },
  stored: MultiPushConfig,
): Promise<MultiPushConfig> {
  const answer = await write("PATCH", "/runtime", { multiPush: value });
  if (typeof answer === "object" && answer !== null && "multiPush" in answer) {
    const saved = answer.multiPush;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "strategy" in saved &&
      "debounceMs" in saved &&
      (saved.strategy === "preempt" || saved.strategy === "coalesce_wait") &&
      typeof saved.debounceMs === "number"
    ) {
      return { ...stored, strategy: saved.strategy, debounceMs: saved.debounceMs, degraded: false };
    }
  }
  return { ...stored, ...value, degraded: false };
}
/**
 * Save the Pro App cap, answering the value the server stored. A 2xx whose body
 * is unreadable still landed the write, so the accepted request value stands in
 * for the missing echo — the same rule as `setSystemConcurrency`.
 */
export async function setProAppLimit(value: number): Promise<number> {
  const answer = await write("PATCH", "/runtime", { proAppLimit: value });
  if (typeof answer === "object" && answer !== null && "proAppLimit" in answer) {
    return typeof answer.proAppLimit === "number" ? answer.proAppLimit : value;
  }
  return value;
}
/**
 * Save `dashboard.public_origin` (`null` disables it), answering the stored group.
 * A 2xx whose body is unreadable still landed the write, so the accepted request
 * value stands in for the missing echo.
 */
export async function setPublicOrigin(
  value: string | null,
  fallbackDefault: string | null = null,
): Promise<PublicOriginConfig> {
  const answer = await write("PATCH", "/runtime", { publicOrigin: value });
  if (typeof answer === "object" && answer !== null) {
    const parsed = parsePublicOrigin(answer as Json);
    if (parsed !== null) return parsed;
  }
  return { value, default: fallbackDefault };
}
/**
 * Save the Free shared-bot switch, answering the value the server stored. A 2xx
 * whose body is unreadable still landed the write, so the accepted request
 * value stands in for the missing echo.
 */
export async function setFreeSharedBotAllowed(value: boolean): Promise<boolean> {
  const answer = await write("PATCH", "/runtime", { freeSharedBotAllowed: value });
  if (typeof answer === "object" && answer !== null && "freeSharedBotAllowed" in answer) {
    return typeof answer.freeSharedBotAllowed === "boolean" ? answer.freeSharedBotAllowed : value;
  }
  return value;
}
/**
 * Save the LLM proxy switch, answering the value the server stored. A 2xx
 * whose body is unreadable still landed the write, so the accepted request
 * value stands in for the missing echo.
 */
export async function setLlmProxyEnabled(value: boolean): Promise<boolean> {
  const answer = await write("PATCH", "/runtime", { llmProxyEnabled: value });
  if (typeof answer === "object" && answer !== null && "llmProxyEnabled" in answer) {
    return typeof answer.llmProxyEnabled === "boolean" ? answer.llmProxyEnabled : value;
  }
  return value;
}
/**
 * Save the LLM proxy policy, answering the policy the server stored. A 2xx
 * whose body is unreadable still landed the write, so the accepted request
 * value stands in for the missing echo.
 */
export async function setLlmProxyPolicy(value: LlmProxyPolicy): Promise<LlmProxyPolicy> {
  const answer = await write("PATCH", "/runtime", { llmProxyPolicy: value });
  if (typeof answer === "object" && answer !== null && "llmProxyPolicy" in answer) {
    const parsed = parseLlmProxyPolicy(answer.llmProxyPolicy);
    if (parsed.ok) return parsed.policy;
  }
  return value;
}
/**
 * Save the minimum GitHub account age for the Free shared bot, answering the
 * value the server stored. A 2xx whose body is unreadable still landed the
 * write, so the accepted request value stands in for the missing echo.
 */
export async function setFreeSharedBotMinGithubAgeDays(value: number): Promise<number> {
  const answer = await write("PATCH", "/runtime", { freeSharedBotMinGithubAgeDays: value });
  if (typeof answer === "object" && answer !== null && "freeSharedBotMinGithubAgeDays" in answer) {
    return typeof answer.freeSharedBotMinGithubAgeDays === "number"
      ? answer.freeSharedBotMinGithubAgeDays
      : value;
  }
  return value;
}
/**
 * Save both Check budgets, answering the pair the server stored. The range
 * fields ride the loaded config, not the echo (the echo is the stored pair
 * only); a 2xx with an unreadable body still landed, so the request value
 * stands in — the same rule as `setSystemConcurrency`.
 */
export async function setCheckBudgets(
  value: { terminalizeMs: number; updateMs: number },
  stored: CheckBudgetConfig,
): Promise<CheckBudgetConfig> {
  const answer = await write("PATCH", "/runtime", { checkBudgets: value });
  if (typeof answer === "object" && answer !== null && "checkBudgets" in answer) {
    const saved = answer.checkBudgets;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "terminalizeMs" in saved &&
      "updateMs" in saved
    ) {
      const { terminalizeMs, updateMs } = saved;
      if (typeof terminalizeMs === "number" && typeof updateMs === "number") {
        return { ...stored, terminalizeMs, updateMs, degraded: false };
      }
    }
  }
  return { ...stored, ...value, degraded: false };
}
/**
 * Save the three comment-claim outbox settings, answering the trio the server
 * stored. The range fields ride the loaded config (the echo is the stored
 * values only); a 2xx with an unreadable body still landed, so the request
 * value stands in — the same rule as `setSystemConcurrency`.
 */
export async function setCommentClaimSettings(
  value: { retryMs: number; maxAttempts: number; outboxCap: number },
  stored: CommentClaimConfig,
): Promise<CommentClaimConfig> {
  const answer = await write("PATCH", "/runtime", { commentClaim: value });
  if (typeof answer === "object" && answer !== null && "commentClaim" in answer) {
    const saved = answer.commentClaim;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "retryMs" in saved &&
      "maxAttempts" in saved &&
      "outboxCap" in saved
    ) {
      const { retryMs, maxAttempts, outboxCap } = saved;
      if (
        typeof retryMs === "number" &&
        typeof maxAttempts === "number" &&
        typeof outboxCap === "number"
      ) {
        return { ...stored, retryMs, maxAttempts, outboxCap, degraded: false };
      }
    }
  }
  return { ...stored, ...value, degraded: false };
}
/**
 * Save the five review-result signal settings, answering the group the server
 * stored. A `null` backfill bound is the operator's "off": the server deletes
 * that row. A 2xx whose body is unreadable still landed, so the request value
 * stands in — the same rule as `setSystemConcurrency`.
 */
export async function setReviewSignalSettings(
  value: {
    retryMs: number;
    maxAttempts: number;
    outboxCap: number;
    backfillFrom: string | null;
    backfillTo: string | null;
  },
  stored: ReviewSignalConfig,
): Promise<ReviewSignalConfig> {
  const answer = await write("PATCH", "/runtime", { reviewSignal: value });
  if (typeof answer === "object" && answer !== null && "reviewSignal" in answer) {
    const saved = answer.reviewSignal;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "retryMs" in saved &&
      "maxAttempts" in saved &&
      "outboxCap" in saved
    ) {
      const { retryMs, maxAttempts, outboxCap } = saved;
      if (typeof retryMs === "number" && typeof maxAttempts === "number" && typeof outboxCap === "number") {
        return {
          ...stored,
          retryMs,
          maxAttempts,
          outboxCap,
          backfillFrom:
            "backfillFrom" in saved && typeof saved.backfillFrom === "string" ? saved.backfillFrom : null,
          backfillTo: "backfillTo" in saved && typeof saved.backfillTo === "string" ? saved.backfillTo : null,
          degraded: false,
        };
      }
    }
  }
  return { ...stored, ...value, degraded: false };
}
/**
 * Save the recheck ask budget, answering the value the server stored. A 2xx
 * whose body is unreadable still landed the write, so the request value stands
 * in — the same rule as `setSystemConcurrency`.
 */
export async function setRecheckAssignmentMaxBytes(
  maxBytes: number,
  stored: RecheckAssignmentConfig,
): Promise<RecheckAssignmentConfig> {
  const answer = await write("PATCH", "/runtime", { recheckAssignment: { maxBytes } });
  if (typeof answer === "object" && answer !== null && "recheckAssignment" in answer) {
    const saved = answer.recheckAssignment;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "maxBytes" in saved &&
      typeof saved.maxBytes === "number"
    ) {
      return { ...stored, maxBytes: saved.maxBytes, degraded: false };
    }
  }
  return { ...stored, maxBytes, degraded: false };
}
/**
 * Save the end-to-end attempt cap, answering the value the server stored. The
 * echo is the stored number only, so `saved: true` rides the landed write; a
 * 2xx with an unreadable body still landed, so the request value stands in —
 * the same rule as `setSystemConcurrency`.
 */
export async function setAttemptCap(capMs: number, stored: AttemptCapConfig): Promise<AttemptCapConfig> {
  const answer = await write("PATCH", "/runtime", { attemptCap: { capMs } });
  if (typeof answer === "object" && answer !== null && "attemptCap" in answer) {
    const saved = answer.attemptCap;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "capMs" in saved &&
      typeof saved.capMs === "number"
    ) {
      return { ...stored, capMs: saved.capMs, saved: true, degraded: false };
    }
  }
  return { ...stored, capMs, saved: true, degraded: false };
}
/**
 * Save the lost-reply observation window, answering the value the server
 * stored. Same rule as `setAttemptCap`: the echo is the stored number, and a
 * 2xx with an unreadable body still landed, so the request value stands in.
 */
/**
 * Save the past-due grace window, answering the value the server stored. A 2xx
 * whose body is unreadable still landed the write, so the accepted request
 * value stands in for the missing echo — the same rule as `setProAppLimit`.
 */
export async function setBillingPastDueGrace(hours: number): Promise<number> {
  const answer = await write("PATCH", "/runtime", { billingPastDueGraceHours: hours });
  if (typeof answer === "object" && answer !== null && "billingPastDueGraceHours" in answer) {
    return typeof answer.billingPastDueGraceHours === "number" ? answer.billingPastDueGraceHours : hours;
  }
  return hours;
}
/**
 * Save the gate-secrets retention window, answering the value the server
 * stored. A 2xx whose body is unreadable still landed the write, so the
 * accepted request value stands in for the missing echo.
 */
export async function setGateSecretsRetention(hours: number): Promise<number> {
  const answer = await write("PATCH", "/runtime", { gateSecretsRetentionHours: hours });
  if (typeof answer === "object" && answer !== null && "gateSecretsRetentionHours" in answer) {
    return typeof answer.gateSecretsRetentionHours === "number" ? answer.gateSecretsRetentionHours : hours;
  }
  return hours;
}
/**
 * Save the low-balance warning threshold, answering the value the server
 * stored. A 2xx whose body is unreadable still landed the write, so the
 * accepted request value stands in for the missing echo.
 */
export async function setBillingLowBalanceWarnPercent(percent: number): Promise<number> {
  const answer = await write("PATCH", "/runtime", { billingLowBalanceWarnPercent: percent });
  if (typeof answer === "object" && answer !== null && "billingLowBalanceWarnPercent" in answer) {
    return typeof answer.billingLowBalanceWarnPercent === "number"
      ? answer.billingLowBalanceWarnPercent
      : percent;
  }
  return percent;
}
export async function setLostReplySettleMs(
  settleMs: number,
  stored: LostReplySettleConfig,
): Promise<LostReplySettleConfig> {
  const answer = await write("PATCH", "/runtime", { lostReplySettle: { settleMs } });
  if (typeof answer === "object" && answer !== null && "lostReplySettle" in answer) {
    const saved = answer.lostReplySettle;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "settleMs" in saved &&
      typeof saved.settleMs === "number"
    ) {
      return { ...stored, settleMs: saved.settleMs, degraded: false };
    }
  }
  return { ...stored, settleMs, degraded: false };
}
export async function setPreemptionGraceMs(
  graceMs: number,
  stored: PreemptionGraceConfig,
): Promise<PreemptionGraceConfig> {
  const answer = await write("PATCH", "/runtime", { preemptionGrace: { graceMs } });
  if (typeof answer === "object" && answer !== null && "preemptionGrace" in answer) {
    const saved = answer.preemptionGrace;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "graceMs" in saved &&
      typeof saved.graceMs === "number"
    ) {
      return { ...stored, graceMs: saved.graceMs, degraded: false };
    }
  }
  return { ...stored, graceMs, degraded: false };
}
export async function setLivenessHeartbeatTimeoutMs(
  heartbeatTimeoutMs: number,
  stored: LivenessHeartbeatConfig,
): Promise<LivenessHeartbeatConfig> {
  const answer = await write("PATCH", "/runtime", { livenessHeartbeat: { heartbeatTimeoutMs } });
  if (typeof answer === "object" && answer !== null && "livenessHeartbeat" in answer) {
    const saved = answer.livenessHeartbeat;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "heartbeatTimeoutMs" in saved &&
      typeof saved.heartbeatTimeoutMs === "number"
    ) {
      return { ...stored, heartbeatTimeoutMs: saved.heartbeatTimeoutMs, degraded: false };
    }
  }
  return { ...stored, heartbeatTimeoutMs, degraded: false };
}
export async function setDrainCushion(
  cushion: number,
  stored: DrainCushionConfig,
): Promise<DrainCushionConfig> {
  const answer = await write("PATCH", "/runtime", { drainCushion: { cushion } });
  if (typeof answer === "object" && answer !== null && "drainCushion" in answer) {
    const saved = answer.drainCushion;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "cushion" in saved &&
      typeof saved.cushion === "number"
    ) {
      return { ...stored, cushion: saved.cushion, degraded: false };
    }
  }
  return { ...stored, cushion, degraded: false };
}
export async function setCheckProgressIntervalMs(
  progressIntervalMs: number,
  stored: CheckProgressConfig,
): Promise<CheckProgressConfig> {
  const answer = await write("PATCH", "/runtime", { checkProgress: { progressIntervalMs } });
  if (typeof answer === "object" && answer !== null && "checkProgress" in answer) {
    const saved = answer.checkProgress;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "progressIntervalMs" in saved &&
      typeof saved.progressIntervalMs === "number"
    ) {
      return { ...stored, progressIntervalMs: saved.progressIntervalMs, degraded: false };
    }
  }
  return { ...stored, progressIntervalMs, degraded: false };
}
/**
 * Save the small-diff seat rule, answering the values the server stored. The
 * echo carries both numbers, so `degraded: false` rides a landed write; a 2xx
 * with an unreadable body still landed, so the request values stand in — the
 * same rule as `setAttemptCap`.
 */
export async function setSeatSettings(
  smallDiffMaxLines: number,
  smallDiffSeats: number,
  stored: SeatSettingsConfig,
): Promise<SeatSettingsConfig> {
  const answer = await write("PATCH", "/runtime", {
    seatSettings: { smallDiffMaxLines, smallDiffSeats },
  });
  if (typeof answer === "object" && answer !== null && "seatSettings" in answer) {
    const saved = answer.seatSettings;
    if (
      typeof saved === "object" &&
      saved !== null &&
      "smallDiffMaxLines" in saved &&
      typeof saved.smallDiffMaxLines === "number" &&
      "smallDiffSeats" in saved &&
      typeof saved.smallDiffSeats === "number"
    ) {
      return {
        ...stored,
        smallDiffMaxLines: saved.smallDiffMaxLines,
        smallDiffSeats: saved.smallDiffSeats,
        degraded: false,
      };
    }
  }
  return { ...stored, smallDiffMaxLines, smallDiffSeats, degraded: false };
}
/**
 * Open or close the maintenance window, answering the state the server stored.
 * The server owns `since`, so an unreadable echo answers the REQUEST's flag —
 * the write already landed — but keeps the loaded window's stamps: claiming a
 * start time the console never read would be a guess.
 */
export async function setMaintenance(
  value: { enabled: boolean; reason?: string },
  stored: MaintenanceConfig,
): Promise<MaintenanceConfig> {
  const answer = await write("PATCH", "/runtime", { maintenance: value });
  if (typeof answer === "object" && answer !== null && "maintenance" in answer) {
    const saved = answer.maintenance;
    if (typeof saved === "object" && saved !== null && "enabled" in saved) {
      const { enabled, reason, since, unreadable } = saved as Json;
      if (typeof enabled === "boolean") {
        return {
          enabled,
          reason: typeof reason === "string" ? reason : null,
          since: typeof since === "string" ? since : null,
          unreadable: unreadable === true,
        };
      }
    }
  }
  return { ...stored, enabled: value.enabled };
}
/** The workspaces list plus the platform's designation, so the card needs no second read. */
export type WorkspacesPayload = {
  workspaces: WorkspaceRow[];
  officialWorkspaceId: string | null;
  /** Resolved server-side, so a designation outside the page still renders its name. */
  officialWorkspaceName: string | null;
  pagination: AdminPagination;
};

/** One Admin large table's query, matching the server's D16 paging contract. */
export type AdminListRequest = { page: number; q: string; limit?: number };

/** The server's `pagination` envelope. */
export type AdminPagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};

function listQuery({ page, q, limit }: AdminListRequest): string {
  let query = `page=${page}`;
  if (limit !== undefined) query += `&limit=${limit}`;
  return q === "" ? query : `${query}&q=${encodeURIComponent(q)}`;
}

function paginationOf(body: Json): AdminPagination {
  const paging = map(body.pagination, "pagination");
  return {
    page: num(paging, "page"),
    limit: num(paging, "limit"),
    total: num(paging, "total"),
    totalPages: num(paging, "totalPages"),
  };
}

export async function readWorkspaces(request: AdminListRequest): Promise<WorkspacesPayload> {
  const body = map(await fetchJson(`${BASE}/workspaces?${listQuery(request)}`), "workspaces response");
  return {
    workspaces: list(body.workspaces, "workspaces").map((row) => ({
      id: text(row, "id"),
      name: text(row, "name"),
      slug: text(row, "slug"),
      ownerLogin: maybeText(row, "ownerLogin"),
      memberCount: num(row, "memberCount"),
      pendingInviteCount: num(row, "pendingInviteCount"),
      planId: text(row, "planId"),
      planName: text(row, "planName"),
      includedMembers: maybeNum(row, "includedMembers"),
      createdAt: text(row, "createdAt"),
    })),
    officialWorkspaceId:
      body.officialWorkspaceId === undefined ? null : maybeText(body, "officialWorkspaceId"),
    officialWorkspaceName:
      body.officialWorkspaceName === undefined ? null : maybeText(body, "officialWorkspaceName"),
    pagination: paginationOf(body),
  };
}
export type WorkspaceBillingInboxOutcome = "applied" | "ignored_stale" | "deferred";

export type WorkspaceBillingQuery = {
  lotsPage?: number;
  ledgerPage?: number;
  inboxPage?: number;
  limit?: number;
  inboxOutcome?: WorkspaceBillingInboxOutcome | null;
  inboxQuery?: string;
};

export type WorkspaceBillingPageMeta = {
  page: number;
  limit: number;
  total: number;
  pageCount: number;
};

function billingPageMeta(value: unknown, what: string): WorkspaceBillingPageMeta {
  const row = map(value, what);
  return {
    page: num(row, "page"),
    limit: num(row, "limit"),
    total: num(row, "total"),
    pageCount: num(row, "pageCount"),
  };
}

/** One workspace's read-only billing troubleshooting view. */
export type WorkspaceBillingView = {
  workspace: { id: string; name: string; slug: string };
  plan: { id: string; name: string };
  subscription: {
    status: string;
    paymentStatus: string;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    graceUntil: string | null;
    catalogVersionId: string | null;
  };
  projection: {
    balanceMicros: number;
    reservedMicros: number;
    includedRemainingMicros: number;
    updatedAt: string;
  } | null;
  lots: Array<{
    id: string;
    source: string;
    grantedMicros: number;
    remainingMicros: number;
    expiresAt: string | null;
    createdAt: string;
  }>;
  ledger: Array<{
    id: string;
    lotId: string | null;
    lotSource: string | null;
    kind: string;
    amountMicros: number;
    createdAt: string;
  }>;
  inbox: Array<{
    source: string;
    sourceEventId: string;
    sequence: number;
    type: string;
    occurredAt: string;
    effectiveAt: string;
    outcome: string;
    receivedAt: string;
  }>;
  deferred: Array<{
    source: string;
    sourceEventId: string;
    dueAt: string;
    appliedAt: string | null;
    supersededAt: string | null;
  }>;
  pagination: {
    lots: WorkspaceBillingPageMeta;
    ledger: WorkspaceBillingPageMeta;
    inbox: WorkspaceBillingPageMeta;
  };
  totals: { lots: number; ledger: number; inbox: number; deferred: number };
};
export async function readWorkspaceBilling(
  workspaceId: string,
  query?: WorkspaceBillingQuery,
): Promise<WorkspaceBillingView> {
  const params = new URLSearchParams();
  if (query?.lotsPage !== undefined) params.set("lotsPage", String(query.lotsPage));
  if (query?.ledgerPage !== undefined) params.set("ledgerPage", String(query.ledgerPage));
  if (query?.inboxPage !== undefined) params.set("inboxPage", String(query.inboxPage));
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  if (query?.inboxOutcome != null) params.set("inboxOutcome", query.inboxOutcome);
  if (query?.inboxQuery !== undefined && query.inboxQuery.trim() !== "") {
    params.set("inboxQuery", query.inboxQuery.trim());
  }
  const search = params.toString();
  const body = map(
    await fetchJson(
      `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/billing${search === "" ? "" : `?${search}`}`,
    ),
    "workspace billing response",
  );
  const workspace = map(body.workspace, "workspace");
  const plan = map(body.plan, "plan");
  const subscription = map(body.subscription, "subscription");
  const projection = body.projection === null ? null : map(body.projection, "projection");
  return {
    workspace: {
      id: text(workspace, "id"),
      name: text(workspace, "name"),
      slug: text(workspace, "slug"),
    },
    plan: { id: text(plan, "id"), name: text(plan, "name") },
    subscription: {
      status: text(subscription, "status"),
      paymentStatus: text(subscription, "paymentStatus"),
      currentPeriodStart: maybeText(subscription, "currentPeriodStart"),
      currentPeriodEnd: maybeText(subscription, "currentPeriodEnd"),
      cancelAtPeriodEnd: bool(subscription, "cancelAtPeriodEnd"),
      graceUntil: maybeText(subscription, "graceUntil"),
      catalogVersionId: maybeText(subscription, "catalogVersionId"),
    },
    projection:
      projection === null
        ? null
        : {
            balanceMicros: num(projection, "balanceMicros"),
            reservedMicros: num(projection, "reservedMicros"),
            includedRemainingMicros: num(projection, "includedRemainingMicros"),
            updatedAt: text(projection, "updatedAt"),
          },
    lots: list(body.lots, "lots").map((row) => ({
      id: text(row, "id"),
      source: text(row, "source"),
      grantedMicros: num(row, "grantedMicros"),
      remainingMicros: num(row, "remainingMicros"),
      expiresAt: maybeText(row, "expiresAt"),
      createdAt: text(row, "createdAt"),
    })),
    ledger: list(body.ledger, "ledger").map((row) => ({
      id: text(row, "id"),
      lotId: maybeText(row, "lotId"),
      lotSource: maybeText(row, "lotSource"),
      kind: text(row, "kind"),
      amountMicros: num(row, "amountMicros"),
      createdAt: text(row, "createdAt"),
    })),
    inbox: list(body.inbox, "inbox").map((row) => ({
      source: text(row, "source"),
      sourceEventId: text(row, "sourceEventId"),
      sequence: num(row, "sequence"),
      type: text(row, "type"),
      occurredAt: text(row, "occurredAt"),
      effectiveAt: text(row, "effectiveAt"),
      outcome: text(row, "outcome"),
      receivedAt: text(row, "receivedAt"),
    })),
    deferred: list(body.deferred, "deferred").map((row) => ({
      source: text(row, "source"),
      sourceEventId: text(row, "sourceEventId"),
      dueAt: text(row, "dueAt"),
      appliedAt: maybeText(row, "appliedAt"),
      supersededAt: maybeText(row, "supersededAt"),
    })),
    pagination: (() => {
      const paging = map(body.pagination, "pagination");
      return {
        lots: billingPageMeta(paging.lots, "pagination.lots"),
        ledger: billingPageMeta(paging.ledger, "pagination.ledger"),
        inbox: billingPageMeta(paging.inbox, "pagination.inbox"),
      };
    })(),
    totals: (() => {
      const totals = map(body.totals, "totals");
      return {
        lots: num(totals, "lots"),
        ledger: num(totals, "ledger"),
        inbox: num(totals, "inbox"),
        deferred: num(totals, "deferred"),
      };
    })(),
  };
}
export type CreditGrantInput = {
  amountMicros: number;
  expiresAt?: string;
  reason: string;
  intentKey?: string;
};
export async function createCreditGrant(
  workspaceId: string,
  input: CreditGrantInput,
): Promise<void> {
  await write("POST", `/workspaces/${encodeURIComponent(workspaceId)}/credit-grants`, input);
}
/** A bot's scope: `owned` serves its workspace only, `shared` is offered platform-wide. */
export type BotScope = "owned" | "shared";
/** One `GET /api/bots` row: a live bot, its workspace and how far it reaches. */
export type BotRow = {
  botId: string;
  name: string;
  /** `null` on a standalone Review Bot row: the bot has no GitHub App. */
  githubAppId: number | null;
  workspaceId: string | null;
  workspaceName: string | null;
  isOfficial: boolean;
  /** The App's own scope; `null` on a standalone Review Bot row. */
  scope: BotScope | null;
  sharedAt: string | null;
  /** The review bot's own scope — the standalone editing path reads it. */
  botScope: BotScope | null;
  botSharedAt: string | null;
  installationCount: number;
  liveTargetCount: number;
};
function botScopeField(row: Json, key: string): BotScope | null {
  const value = row[key];
  if (value === null) return null;
  if (value !== "owned" && value !== "shared") {
    throw new Error(`admin API: bot ${key} is not owned|shared`);
  }
  return value;
}
export async function readBots(
  request: AdminListRequest,
): Promise<{ bots: BotRow[]; pagination: AdminPagination }> {
  const body = map(await fetchJson(`${BASE}/bots?${listQuery(request)}`), "bots response");
  const bots = list(body.bots, "bots").map((row): BotRow => ({
    botId: text(row, "botId"),
    name: text(row, "name"),
    githubAppId: maybeNum(row, "githubAppId"),
    workspaceId: maybeText(row, "workspaceId"),
    workspaceName: maybeText(row, "workspaceName"),
    isOfficial: bool(row, "isOfficial"),
    scope: botScopeField(row, "scope"),
    sharedAt: maybeText(row, "sharedAt"),
    botScope: botScopeField(row, "botScope"),
    botSharedAt: maybeText(row, "botSharedAt"),
    installationCount: num(row, "installationCount"),
    liveTargetCount: num(row, "liveTargetCount"),
  }));
  return { bots, pagination: paginationOf(body) };
}
/**
 * Move one bot between `owned` and `shared`. Only an unshare carries the
 * confirmation the server demands: a share is not destructive, so it never
 * sends one. The caller re-reads afterwards — `sharedAt` is the server's
 * stamp, not something the console may guess.
 */
function botScopeBody(scope: BotScope): { scope: BotScope; confirm?: true } {
  return scope === "owned" ? { scope, confirm: true } : { scope };
}
export async function setBotScope(botId: string, scope: BotScope): Promise<void> {
  await write("PATCH", `/bots/${encodeURIComponent(botId)}/scope`, botScopeBody(scope));
}
/** Move a standalone Review Bot between `owned` and `shared`; unshare confirms. */
export async function setReviewBotScope(botId: string, scope: BotScope): Promise<void> {
  await write("PATCH", `/review-bots/${encodeURIComponent(botId)}/scope`, botScopeBody(scope));
}
/** The per-Bot multiplier distribution: read-only, groups ordered by multiplier. */
export async function readBotMultipliers(): Promise<BotMultipliersReport> {
  const body = map(await fetchJson(`${BASE}/runtime/bot-multipliers`), "bot multipliers response");
  return {
    groups: list(body.groups, "bot multipliers").map((group) => ({
      multiplier: num(group, "multiplier"),
      count: num(group, "count"),
      bots: list(group.bots, "bot multiplier bots").map((bot) => ({
        botId: text(bot, "botId"),
        name: text(bot, "name"),
        workspaceId: text(bot, "workspaceId"),
      })),
    })),
  };
}
/** One `GET /api/usage` row: a live workspace's reviews this UTC month. */
export type UsageRow = {
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  sharedReviews: number;
  ownReviews: number;
};
/**
 * The month the route answered for plus one page of live workspaces' two
 * counts, in the server's decided order.
 */
export async function readUsage(
  request: AdminListRequest,
): Promise<{ month: string; workspaces: UsageRow[]; pagination: AdminPagination }> {
  const body = map(await fetchJson(`${BASE}/usage?${listQuery(request)}`), "usage response");
  return {
    month: text(body, "month"),
    workspaces: list(body.workspaces, "usage").map((row) => ({
      workspaceId: text(row, "workspaceId"),
      workspaceName: text(row, "workspaceName"),
      workspaceSlug: text(row, "workspaceSlug"),
      sharedReviews: num(row, "sharedReviews"),
      ownReviews: num(row, "ownReviews"),
    })),
    pagination: paginationOf(body),
  };
}

export async function readUsers(
  request: AdminListRequest,
): Promise<{ users: UserRow[]; pagination: AdminPagination }> {
  const body = map(await fetchJson(`${BASE}/users?${listQuery(request)}`), "users response");
  return {
    users: list(body.users, "users").map((row) => ({
      login: text(row, "login"),
      createdAt: text(row, "createdAt"),
      workspaceCount: num(row, "workspaceCount"),
      activeGrantCount: num(row, "activeGrantCount"),
      isOperator: bool(row, "isOperator"),
    })),
    pagination: paginationOf(body),
  };
}
export async function readGrants(): Promise<GrantRow[]> {
  const body = map(await fetchJson(`${BASE}/support-grants`), "support grants response");
  return list(body.grants, "grants").map((row) => ({
    id: text(row, "id"),
    workspace_id: text(row, "workspace_id"),
    workspace_name: maybeText(row, "workspace_name"),
    operator_login: text(row, "operator_login"),
    reason: text(row, "reason"),
    granted_by: text(row, "granted_by"),
    created_at: text(row, "created_at"),
    expires_at: text(row, "expires_at"),
  }));
}
/**
 * A refused console write: the status and the server's own message. Pages
 * render a localised generic failure as the primary notice and interpolate
 * `message` as secondary detail (`admin.refusalDetail`), never verbatim alone.
 */
export class AdminWriteError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AdminWriteError";
    this.status = status;
  }
}
function refusal(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      if (typeof parsed.error === "string") return parsed.error;
    }
  } catch {
  }
  return raw;
}
async function write(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    credentials: "same-origin",
    redirect: "manual",
    headers:
      body === undefined
        ? { Accept: "application/json" }
        : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new AdminWriteError(res.status, refusal(await res.text()));
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}
export async function setFlag(key: string, enabled: boolean): Promise<void> {
  await write("PATCH", "/flags", { key, enabled });
}
export async function setPlan(workspaceId: string, planId: string): Promise<void> {
  await write("PATCH", `/workspaces/${encodeURIComponent(workspaceId)}/plan`, { planId });
}
export async function setWorkspaceSlug(workspaceId: string, slug: string): Promise<void> {
  await write("PATCH", `/workspaces/${encodeURIComponent(workspaceId)}/slug`, { slug });
}
export type GrantInput = {
  workspaceId: string;
  operatorLogin: string;
  reason: string;
  ttlHours: number;
};
export async function createGrant(input: GrantInput): Promise<void> {
  await write("POST", "/support-grants", input);
}
export async function revokeGrant(id: string): Promise<void> {
  await write("DELETE", `/support-grants/${encodeURIComponent(id)}`);
}
/** Remove one user account; the server refuses self-removal and live references. */
export async function deleteUser(login: string): Promise<void> {
  await write("DELETE", `/users/${encodeURIComponent(login)}`);
}
/** Replay one maintenance-deferred delivery; the server requeues it. */
export async function replayMaintenanceDeferred(failureId: string): Promise<void> {
  await write("POST", `/maintenance-deferred/${encodeURIComponent(failureId)}/replay`);
}
export type LifecycleRetryInput = {
  scope: { appId: string; installationId: number; owner: string; repo: string; prNumber: number };
  publicationId: string;
  reason: string;
};
/** Retry one parked review publication with an audited reason. */
export async function retryLifecycle(input: LifecycleRetryInput): Promise<void> {
  await write("POST", "/lifecycle/retry", input);
}
/** One Ops control-plane credential metadata row; ciphertext is never part of the wire. */
export type OpsKeyRow = {
  id: string;
  label: string;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
};
function opsKeyRow(row: Json): OpsKeyRow {
  return {
    id: text(row, "id"),
    label: text(row, "label"),
    fingerprint: text(row, "fingerprint"),
    createdBy: text(row, "createdBy"),
    createdAt: text(row, "createdAt"),
    revokedAt: maybeText(row, "revokedAt"),
    revokedBy: maybeText(row, "revokedBy"),
  };
}
export async function readOpsKeys(): Promise<OpsKeyRow[]> {
  const body = map(await fetchJson(`${BASE}/ops-keys`), "ops keys response");
  return list(body.keys, "keys").map(opsKeyRow);
}
export async function createOpsKey(label: string): Promise<{ key: OpsKeyRow; secret: string }> {
  const body = map(await write("POST", "/ops-keys", { label }), "ops key create response");
  return { key: opsKeyRow(map(body.key, "ops key")), secret: text(body, "secret") };
}
export async function revokeOpsKey(id: string): Promise<string> {
  const body = map(await write("DELETE", `/ops-keys/${encodeURIComponent(id)}`), "ops key revoke response");
  return text(body, "revokedAt");
}
/** A plan of the catalogue, as the quota form labels one ceiling field per plan. */
export type QuotaPlan = { id: string; name: string };
/** One `GET /api/quota-versions` row — the profile plus its derived interval. */
export type QuotaVersionRow = {
  id: string;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  state: "current" | "scheduled" | "past";
  base: { quick: number; default: number; deep: number };
  rpPerCredit: number;
  /** Basis points: the fraction of a level weight the own-key path is priced at. */
  byokRateBps: number;
  notes: string | null;
  monthlyRp: Record<string, number | null>;
};
export type QuotaVersionsData = {
  judgingVersion: number | null;
  nextVersion: number;
  plans: QuotaPlan[];
  versions: QuotaVersionRow[];
  uncoveredPlanIds: string[];
};
/** The candidate numbers a preview and a publish share. */
export type QuotaCandidate = {
  effectiveFrom: string;
  base: { quick: number; default: number; deep: number };
  rpPerCredit: number;
  /** Basis points, never the decimal the operator typed. */
  byokRateBps: number;
  monthlyRp: Record<string, number | null>;
};
/**
 * The preview's answer, echoed back by the publish: `byokRateBps` is the rate
 * the numbers were computed with, so a publish that changed it is refused.
 */
export type QuotaImpact = { count: number; total: number; startsOn: string; byokRateBps: number };
function planIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string")) {
    throw new Error("admin API: uncoveredPlanIds must be a list of plan ids");
  }
  return value;
}
/**
 * The BYOK rate in the one domain writers and readers share: a whole number of
 * basis points from 0 to 1500. A response outside it is a server defect, not a
 * rate to publish.
 */
function basisPoints(row: Json, key: string): number {
  const value = row[key];
  if (!isByokRateBps(value)) {
    throw new Error(`admin API: ${key} is neither a whole number nor within the rate domain`);
  }
  return value;
}
function quotaCeilings(value: unknown, what: string): Record<string, number | null> {
  const ceilings: Record<string, number | null> = {};
  for (const [planId, entry] of Object.entries(map(value, what))) {
    if (entry !== null && typeof entry !== "number") {
      throw new Error(`admin API: ${what}.${planId} is neither a number nor null`);
    }
    ceilings[planId] = entry;
  }
  return ceilings;
}
export async function readQuotaVersions(): Promise<QuotaVersionsData> {
  const body = map(await fetchJson(`${BASE}/quota-versions`), "quota versions response");
  return {
    judgingVersion: maybeNum(body, "judgingVersion"),
    nextVersion: num(body, "nextVersion"),
    plans: list(body.plans, "plans").map((row) => ({ id: text(row, "id"), name: text(row, "name") })),
    uncoveredPlanIds: planIds(body.uncoveredPlanIds),
    versions: list(body.versions, "versions").map((row) => {
      const state = text(row, "state");
      if (state !== "current" && state !== "scheduled" && state !== "past") {
        throw new Error(`admin API: quota version state is not current|scheduled|past`);
      }
      const base = map(row.base, "base");
      return {
        id: text(row, "id"),
        version: num(row, "version"),
        effectiveFrom: text(row, "effectiveFrom"),
        effectiveTo: maybeText(row, "effectiveTo"),
        state,
        base: { quick: num(base, "quick"), default: num(base, "default"), deep: num(base, "deep") },
        rpPerCredit: num(row, "rpPerCredit"),
        byokRateBps: basisPoints(row, "byokRateBps"),
        notes: maybeText(row, "notes"),
        monthlyRp: quotaCeilings(row.monthlyRp, "monthlyRp"),
      };
    }),
  };
}
/** The candidate numbers' impact at today's usage. Writes nothing. */
export async function previewQuotaVersion(candidate: QuotaCandidate): Promise<QuotaImpact> {
  const body = map(
    await write("POST", "/quota-versions/preview", candidate),
    "quota impact response",
  );
  return {
    count: num(body, "count"),
    total: num(body, "total"),
    startsOn: text(body, "startsOn"),
    byokRateBps: basisPoints(body, "byokRateBps"),
  };
}
/**
 * Publish one version, answering the ordinal the server minted. The preview is
 * part of the body: a publish without one is refused, and so is one whose
 * numbers moved since it was shown.
 */
export async function createQuotaVersion(
  candidate: QuotaCandidate,
  notes: string | null,
  impact: QuotaImpact,
): Promise<number> {
  const answer = await write("POST", "/quota-versions", { ...candidate, notes, impact });
  return num(map(answer, "quota version response"), "version");
}
/**
 * One registered data upgrade (spec operator-data-upgrade § Upgrade registry
 * and state machine). The console states what the registry declared plus the
 * state row: `pending` is the documented state of an upgrade never started.
 */
export type DataUpgradeStatus = "pending" | "running" | "verifying" | "completed" | "failed";
export type DataUpgradeState = {
  status: DataUpgradeStatus;
  processed: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
};
/** The counts an item reports: preflight before, verify after. */
export type DataUpgradeCounts = Record<string, number>;
/** One `GET /api/data-upgrades` row. */
export type DataUpgradeRow = {
  id: string;
  title: string;
  impact: string;
  requiresDowntime: boolean;
  state: DataUpgradeState;
  preflight: DataUpgradeCounts;
};
const UPGRADE_STATUSES: readonly DataUpgradeStatus[] = [
  "pending",
  "running",
  "verifying",
  "completed",
  "failed",
];
function upgradeStatus(value: unknown): DataUpgradeStatus {
  const known = UPGRADE_STATUSES.find((status) => status === value);
  if (known === undefined) {
    throw new Error(`admin API: data upgrade status is not ${UPGRADE_STATUSES.join("|")}`);
  }
  return known;
}
function upgradeCounts(value: unknown, what: string): DataUpgradeCounts {
  const counts: DataUpgradeCounts = {};
  for (const [name, entry] of Object.entries(map(value, what))) {
    if (typeof entry !== "number") throw new Error(`admin API: ${what}.${name} is not a number`);
    counts[name] = entry;
  }
  return counts;
}
function upgradeState(value: unknown): DataUpgradeState {
  const row = map(value, "data upgrade state");
  return {
    status: upgradeStatus(row.status),
    processed: num(row, "processed"),
    startedAt: maybeText(row, "startedAt"),
    finishedAt: maybeText(row, "finishedAt"),
    lastError: maybeText(row, "lastError"),
  };
}
export async function readDataUpgrades(): Promise<DataUpgradeRow[]> {
  const body = map(await fetchJson(`${BASE}/data-upgrades`), "data upgrades response");
  return list(body.upgrades, "upgrades").map((row) => ({
    id: text(row, "id"),
    title: text(row, "title"),
    impact: text(row, "impact"),
    requiresDowntime: bool(row, "requiresDowntime"),
    state: upgradeState(row.state),
    preflight: upgradeCounts(row.preflight, "preflight"),
  }));
}
/** What one batch did: the rows it moved and whether anything is left. */
export type UpgradeBatch = { processed: number; done: boolean };
export type UpgradeStepAnswer = { state: DataUpgradeState; batch: UpgradeBatch };
export type UpgradeVerifyAnswer = { state: DataUpgradeState; checks: DataUpgradeCounts };
/** Read-only: recomputes the item's counts and writes no state. */
export async function preflightDataUpgrade(id: string): Promise<DataUpgradeCounts> {
  const body = map(
    await write("POST", `/data-upgrades/${encodeURIComponent(id)}/preflight`),
    "preflight response",
  );
  return upgradeCounts(body.preflight, "preflight");
}
/** ONE batch. `done` means the walk is finished — the item stays `running`. */
export async function stepDataUpgrade(id: string): Promise<UpgradeStepAnswer> {
  const body = map(
    await write("POST", `/data-upgrades/${encodeURIComponent(id)}/step`),
    "step response",
  );
  const batch = map(body.batch, "step batch");
  return {
    state: upgradeState(body.state),
    batch: { processed: num(batch, "processed"), done: bool(batch, "done") },
  };
}
/** Ends the item `completed` on all-zero checks, `failed` on any other. */
export async function verifyDataUpgrade(id: string): Promise<UpgradeVerifyAnswer> {
  const body = map(
    await write("POST", `/data-upgrades/${encodeURIComponent(id)}/verify`),
    "verify response",
  );
  return { state: upgradeState(body.state), checks: upgradeCounts(body.checks, "checks") };
}
/** Back to `pending` from any state; migrated rows are never undone. */
export async function resetDataUpgrade(id: string): Promise<DataUpgradeState> {
  const body = map(
    await write("POST", `/data-upgrades/${encodeURIComponent(id)}/reset`),
    "reset response",
  );
  return upgradeState(body.state);
}
/**
 * One read per screen, plus its retry/refresh and an in-place update.
 *
 * `read` must be a module-level function: a new closure each render would
 * re-run the effect on every render.
 */
export function useLoaded<T>(read: () => Promise<T>) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState((previous) => (previous.status === "ready" ? previous : { status: "loading" }));
    read().then(
      (data) => {
        if (live) setState({ status: "ready", data });
      },
      (error: unknown) => {
        if (!live) return;
        const detail = errorDetail(error);
        setState((previous) =>
          previous.status === "ready"
            ? { status: "ready", data: previous.data, refreshError: detail }
            : { status: "error", detail },
        );
      },
    );
    return () => {
      live = false;
    };
  }, [read, attempt]);
  const reload = useCallback(() => setAttempt((count) => count + 1), []);
  const update = useCallback(
    (change: (data: T) => T) =>
      setState((previous) =>
        previous.status === "ready" ? { status: "ready", data: change(previous.data) } : previous,
      ),
    [],
  );
  return { state, reload, update };
}
