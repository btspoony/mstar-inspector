import { CHECK_UPDATE_MIN } from "./check-budgets";

export const RECONCILE_FIELDS = [
  "lifecycleMaxRequests",
  "lifecycleRunBudgetMs",
  "lifecyclePerRequestMs",
  "lifecycleThreadOperationRequests",
  "lifecyclePublicationLaneMaxRequests",
  "lifecycleSelectLimit",
  "lifecycleMaxAttempts",
  "lifecycleTriggerMaxAttempts",
  "lifecycleTriggerCooldownMs",
  "checkMaxRequests",
  "checkRunBudgetMs",
  "checkPerRequestMs",
  "checkRowMaxRequests",
  "checkSelectLimit",
  "checkMaxAttempts",
  "artifactsOrphanRetentionMs",
] as const;

export type ReconcileField = (typeof RECONCILE_FIELDS)[number];
export type ReconcileValues = Record<ReconcileField, number>;
export type ReconcileLimits = Record<ReconcileField, { min: number; max: number }>;
export type ReconcileConfig = {
  values: ReconcileValues;
  limits: ReconcileLimits;
  degraded: boolean;
};

const RECONCILE_REQUEST_HARD_MAX = 100;
const RECONCILE_RUN_HARD_MAX_MS = 60_000;
const RECONCILE_REQUEST_HARD_MAX_MS = 15_000;
const RECONCILE_SELECT_HARD_MAX = 100;
const RECONCILE_ATTEMPTS_HARD_MAX = 10;

/** Non-mutating preflight estimates; only actual dispatches spend requests. */
export const RECONCILE_REQUEST_ESTIMATES = {
  plan: 1,
  send: 2,
  discovery: 2,
  identity: 1,
  credentials: 2,
} as const;

const { plan, send, discovery, credentials } = RECONCILE_REQUEST_ESTIMATES;
const CHECK_ROW_MIN_REQUESTS = credentials + discovery + send;
const PUBLICATION_MIN_REQUESTS = credentials + plan + send;
const THREAD_MIN_REQUESTS = credentials + discovery + discovery + plan + discovery;
const LIFECYCLE_MIN_REQUESTS = PUBLICATION_MIN_REQUESTS + THREAD_MIN_REQUESTS;
const REQUEST_MIN_MS = CHECK_UPDATE_MIN;
const LIFECYCLE_RUN_MIN_MS = LIFECYCLE_MIN_REQUESTS * REQUEST_MIN_MS;
const CHECK_RUN_MIN_MS = CHECK_ROW_MIN_REQUESTS * REQUEST_MIN_MS;

export const RECONCILE_RULES = {
  lifecycleMaxRequests: { key: "platform.reconcile.lifecycle.max_requests", fallback: 80, min: LIFECYCLE_MIN_REQUESTS, max: RECONCILE_REQUEST_HARD_MAX },
  lifecycleRunBudgetMs: { key: "platform.reconcile.lifecycle.run_budget_ms", fallback: 45_000, min: LIFECYCLE_RUN_MIN_MS, max: RECONCILE_RUN_HARD_MAX_MS },
  lifecyclePerRequestMs: { key: "platform.reconcile.lifecycle.per_request_ms", fallback: 5_000, min: REQUEST_MIN_MS, max: RECONCILE_REQUEST_HARD_MAX_MS },
  lifecycleThreadOperationRequests: { key: "platform.reconcile.lifecycle.thread_operation_requests", fallback: 15, min: THREAD_MIN_REQUESTS, max: RECONCILE_REQUEST_HARD_MAX },
  lifecyclePublicationLaneMaxRequests: { key: "platform.reconcile.lifecycle.publication_lane_max_requests", fallback: 40, min: PUBLICATION_MIN_REQUESTS, max: RECONCILE_REQUEST_HARD_MAX },
  lifecycleSelectLimit: { key: "platform.reconcile.lifecycle.select_limit", fallback: 10, min: 1, max: RECONCILE_SELECT_HARD_MAX },
  lifecycleMaxAttempts: { key: "platform.reconcile.lifecycle.max_attempts", fallback: 5, min: 1, max: RECONCILE_ATTEMPTS_HARD_MAX },
  lifecycleTriggerMaxAttempts: { key: "platform.reconcile.lifecycle.trigger_max_attempts", fallback: 2, min: 1, max: RECONCILE_ATTEMPTS_HARD_MAX },
  lifecycleTriggerCooldownMs: { key: "platform.reconcile.lifecycle.trigger_cooldown_ms", fallback: 300_000, min: 60_000, max: 3_600_000 },
  checkMaxRequests: { key: "platform.reconcile.check.max_requests", fallback: 100, min: CHECK_ROW_MIN_REQUESTS, max: RECONCILE_REQUEST_HARD_MAX },
  checkRunBudgetMs: { key: "platform.reconcile.check.run_budget_ms", fallback: 60_000, min: CHECK_RUN_MIN_MS, max: RECONCILE_RUN_HARD_MAX_MS },
  checkPerRequestMs: { key: "platform.reconcile.check.per_request_ms", fallback: 5_000, min: REQUEST_MIN_MS, max: RECONCILE_REQUEST_HARD_MAX_MS },
  checkRowMaxRequests: { key: "platform.reconcile.check.row_max_requests", fallback: 6, min: CHECK_ROW_MIN_REQUESTS, max: RECONCILE_REQUEST_HARD_MAX },
  checkSelectLimit: { key: "platform.reconcile.check.select_limit", fallback: 25, min: 1, max: RECONCILE_SELECT_HARD_MAX },
  checkMaxAttempts: { key: "platform.reconcile.check.max_attempts", fallback: 5, min: 1, max: RECONCILE_ATTEMPTS_HARD_MAX },
  // How long a stored review input may live with no row pointing at it. Long
  // enough that a writer's put and its pointer write always sit inside it.
  artifactsOrphanRetentionMs: { key: "platform.reconcile.artifacts.orphan_retention_ms", fallback: 86_400_000, min: 3_600_000, max: 2_592_000_000 },
} satisfies Record<ReconcileField, { key: string; fallback: number; min: number; max: number }>;

export const RECONCILE_LIMITS = Object.fromEntries(RECONCILE_FIELDS.map((field) => {
  const { min, max } = RECONCILE_RULES[field];
  return [field, { min, max }];
})) as ReconcileLimits;

export const RECONCILE_DEFAULTS = Object.fromEntries(RECONCILE_FIELDS.map((field) => [field, RECONCILE_RULES[field].fallback])) as ReconcileValues;

/**
 * A complete authoritative absence scan re-reads every page twice (the walk
 * and its stability re-pass) plus one head read, plus the direct target read
 * the observer only issues for a target-bearing (update) publication.
 * Discovery must fit this BEFORE it claims the row: a claim spends an attempt,
 * and a scan that cannot finish is a budget refusal, never a failed attempt
 * (§8.1).
 */
export function publicationScanReservationRequests(pages: number, readsTarget = false): number {
  return Math.max(1, pages) * 2 + 1 + (readsTarget ? 1 : 0);
}

/** The pre-claim reservation for an unknown page count: one page's full walk. */
export const PUBLICATION_SCAN_RESERVED_PAGES = 1;

/** The explicit-user retry lane's bounds, resolved from operator settings. */
export type PublicationTriggerBudget = { maxAttempts: number; cooldownMs: number };

export function publicationTriggerBudgetOf(values: ReconcileValues): PublicationTriggerBudget {
  return {
    maxAttempts: values.lifecycleTriggerMaxAttempts,
    cooldownMs: values.lifecycleTriggerCooldownMs,
  };
}

/** What one owed-Check debt needs to reach GitHub: the credential probe, its
 *  two admission reservations and the create request itself. */
const CHECK_OWED_LANE_MIN_REQUESTS = credentials + discovery + 1;

/**
 * The owed-Check lane's guaranteed share of one M7 pass (§8.1): the ordinary
 * Check batch runs first and could otherwise spend the whole round, leaving a
 * due debt unprocessed every pass. The share is a floor, never a cap — once
 * the debt lane has run, the rest of the allowance goes back to ordinary work.
 * It is NEVER zero while a debt is due, not even at the legal minimum round:
 * a debt that cannot be admitted this pass would be starved every pass. When
 * the round cannot fund a cold row AND a debt, the debt wins and ordinary work
 * simply defers to its next due time.
 */
export function checkOwedLaneReserve(values: ReconcileValues): { requests: number; ms: number } {
  const requests = Math.min(CHECK_OWED_LANE_MIN_REQUESTS, values.checkMaxRequests);
  const ms = Math.min(requests * values.checkPerRequestMs, values.checkRunBudgetMs);
  return { requests, ms };
}

/**
 * True when the round cannot FUND both lanes, so one of them would starve:
 * either the request allowance left to ordinary work cannot pay for one cold
 * row, or the debt's time share is the whole run (ordinary work has no window
 * at all). Lanes then take turns instead of one starving the other.
 */
export function checkLanesMustRotate(values: ReconcileValues): boolean {
  const reserve = checkOwedLaneReserve(values);
  if (reserve.ms >= values.checkRunBudgetMs) return true;
  return values.checkMaxRequests - reserve.requests < CHECK_ROW_MIN_REQUESTS;
}

export function invalidReconcileRelations(values: ReconcileValues): ReconcileField[] {
  const invalid: ReconcileField[] = [];
  if (values.lifecyclePerRequestMs > values.lifecycleRunBudgetMs) invalid.push("lifecyclePerRequestMs", "lifecycleRunBudgetMs");
  if (values.checkPerRequestMs > values.checkRunBudgetMs) invalid.push("checkPerRequestMs", "checkRunBudgetMs");
  if (values.lifecyclePublicationLaneMaxRequests > values.lifecycleMaxRequests) invalid.push("lifecyclePublicationLaneMaxRequests", "lifecycleMaxRequests");
  if (values.lifecycleThreadOperationRequests > values.lifecycleMaxRequests) invalid.push("lifecycleThreadOperationRequests", "lifecycleMaxRequests");
  if (values.lifecyclePublicationLaneMaxRequests + values.lifecycleThreadOperationRequests > values.lifecycleMaxRequests) invalid.push("lifecyclePublicationLaneMaxRequests", "lifecycleThreadOperationRequests");
  if (values.checkRowMaxRequests > values.checkMaxRequests) invalid.push("checkRowMaxRequests", "checkMaxRequests");
  return [...new Set(invalid)];
}
