/**
 * Operator-facing failure codes — the ONE closed vocabulary a `review_failures`
 * row can be looked up by (`review_failures.error_code`), and the sentence a PR
 * author reads as the first line of that failure.
 *
 * Deliberately dependency-free: the Worker writes a code, the SPA renders one,
 * and neither should pull the other's graph in to name a failure.
 *
 * A summary states what happened AND whether anything was charged or published,
 * in plain words. It never names our mechanism (the sandbox, its markers, our
 * class names, our millisecond arithmetic): the mechanism stays in the row's
 * `error` detail, which the UI only shows inside the collapsed block.
 *
 * The list below is closed: adding one is a deliberate act.
 */
export const FAILURE_CODES = [
  "review.config.unresolved",
  "review.container.unavailable",
  "review.container.lost_before_paid",
  "review.container.lost_after_claim",
  "review.container.retired",
  "review.budget.preparation_spent",
  "review.budget.runner_spent",
  "review.input.oversized",
  "review.input.config_changed",
  "review.input.decision_moved",
  "review.paid.reply_lost",
  "review.output.invalid",
  "review.output.degraded_published",
  "review.publish.deadline_spent",
  "review.github.rate_limited",
  "review.github.cleanup_limited",
  "review.admission.refused",
  "review.superseded.preempted",
  "review.runner.unresponsive",
  "review.paused.platform",
  "review.blocked.deployment_gate",
  "review.delivery.deferred",
  "review.delivery.quota_exhausted",
  "review.delivery.entitlement_unreadable",
  "review.delivery.shared_bot_account_age",
  "review.delivery.shared_bot_platform_disabled",
  "review.metering.unrecorded",
  "review.recheck.unaccounted",
  "review.internal.unclassified",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

/**
 * The closed platform-fault set: a charged review that ends on one of these
 * codes without a durable publication is automatically refunded.
 */
export const AUTO_REFUND_FAILURE_CODES = [
  "review.runner.unresponsive",
  "review.output.invalid",
  "review.publish.deadline_spent",
  "review.github.rate_limited",
  "review.paid.reply_lost",
  "review.budget.runner_spent",
  "review.internal.unclassified",
  "review.input.config_changed",
] as const satisfies readonly FailureCode[];

export type AutoRefundFailureCode = (typeof AUTO_REFUND_FAILURE_CODES)[number];

const AUTO_REFUND_CODE_SET: ReadonlySet<string> = new Set(AUTO_REFUND_FAILURE_CODES);

export function isAutoRefundFailureCode(value: unknown): value is AutoRefundFailureCode {
  return typeof value === "string" && AUTO_REFUND_CODE_SET.has(value);
}

/**
 * The codes a DELIBERATE halt writes: the platform switch is off (operator
 * action), the deployment's routing gate is not open (deployment action), or
 * a newer commit deliberately preempted this attempt (supersession). All are
 * recorded as ordinary `pipeline` rows, so the PR keeps its durable trace and
 * the dashboard keeps counting them — but none is an incident, so the sweep's
 * infrastructure total excludes these CODES the same way it excludes the
 * `maintenance_deferred` STAGE. Keyed by code rather than stage because these
 * rows share `pipeline` with real infrastructure failures.
 *
 * A watchdog stop (`review.runner.unresponsive`) is deliberately absent: the
 * runner stalled on its own, so that one IS an incident and stays counted.
 */
export const REVIEW_HALT_CODES = Object.freeze([
  "review.paused.platform",
  "review.blocked.deployment_gate",
  "review.superseded.preempted",
] as const);

const CODE_SET: ReadonlySet<string> = new Set(FAILURE_CODES);

export function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && CODE_SET.has(value);
}

/** One plain sentence for a PR author: what happened, and whether it was charged. */
export const FAILURE_SUMMARIES: Record<FailureCode, string> = {
  "review.config.unresolved":
    "The review could not start because this repository's review setup is not usable. Nothing was charged; an operator has to fix the setup.",
  "review.container.unavailable":
    "The review environment could not be started. Nothing was charged; it will be retried.",
  "review.container.lost_before_paid":
    "The review environment was restarted before the review began. Nothing was charged. Ask for a review again, or push a new commit, to run a fresh attempt.",
  "review.container.lost_after_claim":
    "The review was interrupted right after it started, before it produced any result. Nothing was charged. Ask for a review again, or push a new commit, to run a fresh attempt.",
  "review.container.retired":
    "This review attempt was cancelled for good, so it will not run again. Nothing was charged; ask for a new review to retry.",
  "review.budget.preparation_spent":
    "This review did not get past its preparation within its time budget. Nothing was charged.",
  "review.budget.runner_spent":
    "This review used up its time budget while analysing the changes. Nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire.",
  "review.input.oversized":
    "This review was refused because the material prepared for it exceeds the platform's review input limit, or because that material together with the provider configuration it needs is larger than the review input transport allows. Nothing was charged. Reduce the size of this change, then trigger a new review.",
  "review.input.config_changed":
    "This review was already charged, but the provider settings it depends on could not be verified as the ones it was charged with, so it was not started again. Nothing further was charged; when nothing was published, any Credits already charged for this attempt are automatically returned to the workspace and do not expire. Start a new review.",
  "review.input.decision_moved":
    "This review was not started because its provider settings decision changed before it could run. No charge for it was recorded, or any recorded charge could not be verified; nothing was published. Start a new review.",
  "review.paid.reply_lost":
    "The review process was started but its result never came back. Whether it finished is unknown, and nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire.",
  "review.output.invalid":
    "The review finished but its result was not a readable review. Nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire.",
  "review.output.degraded_published":
    "The review result was not readable as a normal review, so a reduced review was posted instead. No normal review was published.",
  "review.publish.deadline_spent":
    "The review finished its analysis, but there was no time left to publish it. Nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire.",
  "review.github.rate_limited":
    "GitHub asked the bot to slow down before the review could be published. Nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire; the next review may go through.",
  "review.github.cleanup_limited":
    "GitHub rate-limited cleanup of an older review comment. The review itself was published; an older comment may remain.",
  "review.admission.refused":
    "This commit was not reviewed: another review holds a slot for this pull request, or a concurrent-review limit (workspace or platform) was reached. Nothing was charged.",
  "review.superseded.preempted":
    "This review was stopped because a newer commit replaced it. The work it had done is recorded and charged for; nothing was published.",
  "review.runner.unresponsive":
    "This review was stopped because its runner stopped making progress. Nothing was published; any Credits charged for it are automatically returned to the workspace and do not expire. Nothing is wrong with your change; mention the review bot in a PR comment to run it again.",
  "review.paused.platform":
    "This commit was not reviewed: the platform has paused code reviews. Nothing was charged; a new push or mention reviews it after the operator resumes the service.",
  "review.blocked.deployment_gate":
    "This commit was not reviewed: this deployment has not opened its review route, so queued reviews cannot start. Nothing was charged; a new push or mention reviews it after the route is opened.",
  "review.delivery.deferred":
    "This commit was not reviewed: the platform was closed and the queued delivery expired. Nothing was charged.",
  "review.delivery.quota_exhausted":
    "This commit was not reviewed: the workspace's remaining review quota for this period is less than this review needs. Nothing was charged.",
  "review.delivery.entitlement_unreadable":
    "This commit was not reviewed: the bot could not confirm its access to this repository. Nothing was charged.",
  "review.delivery.shared_bot_account_age":
    "This commit was not reviewed: the workspace owner's GitHub account does not yet meet the minimum age for the shared review bot, or its age could not be verified. Nothing was charged.",
  "review.delivery.shared_bot_platform_disabled":
    "This commit was not reviewed: the platform has turned off the shared review bot for Free workspaces. Nothing was charged; the review can run once an operator turns the shared bot back on.",
  "review.metering.unrecorded":
    "The review's usage row could not be confirmed: it may be missing or written more than once. Usage figures may be off; nothing extra was charged, and the review itself is unaffected.",
  "review.recheck.unaccounted":
    "A follow-up check could not be reconciled. Nothing extra was charged; the check may need a manual re-run.",
  "review.internal.unclassified":
    "The review stopped because something failed inside the review service. Any Credits charged for it are automatically returned to the workspace and do not expire when nothing was published; the recorded failure names where it stopped and what caused it, so an operator can act.",
};
