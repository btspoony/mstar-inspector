import type { ReviewJobPayload } from "../contracts/review-job";
import { getPreemptionGraceMs, type DegradedReason } from "../dashboard/runtime-config-store";
import { settlePreemptedAttempt } from "./preempted-settlement";
import { attemptMarker, reviewAttemptSandbox } from "./review-attempt";
import { toBaseFields, type ProcessDeps } from "./review-attempt-execution";
import type { PreemptOutcome } from "./sandbox";

type PreemptMode = Extract<PreemptOutcome, { kind: "preempted" }>["mode"];

/** Why the coordinator stopped this attempt: a newer generation, or a silent runner. */
export type PreemptReason = "generation" | "watchdog";

/** `reason` → the failure code its row carries: supersession is a halt, a watchdog stop an incident. */
const PREEMPT_CODE = {
  generation: "review.superseded.preempted",
  watchdog: "review.runner.unresponsive",
} as const;

export type PreemptAttemptResult =
  | { kind: "settled"; mode: PreemptMode; exitCode: number | null; usageRows: number }
  | { kind: "stopped-unusable"; mode: PreemptMode; exitCode: number | null }
  | { kind: "not-preempted"; reason: "not-running" | "marker-mismatch" | "retired" | "unavailable" };

/**
 * Stop one running attempt's paid process, then settle its failure and usage
 * in one batch. A degraded grace read still answers the documented default:
 * an unreadable settings row must never refuse a preemption.
 */
export async function preemptAttempt(
  deps: Pick<ProcessDeps, "env" | "getSandbox" | "log">,
  ref: { attemptId: string; payload: ReviewJobPayload; usageWorkspaceId?: string },
  opts: { reason: PreemptReason },
): Promise<PreemptAttemptResult> {
  const db = deps.env.DB;
  const grace = await getPreemptionGraceMs(db);
  if (grace.degraded) {
    preemptWarn(deps.log, ref.payload, ref.attemptId, "review_preemption_grace_degraded", grace.reason ?? "read-failed");
  }

  const sandbox = await reviewAttemptSandbox(deps, ref.attemptId);
  if (sandbox.preempt === undefined) return { kind: "not-preempted", reason: "unavailable" };
  const outcome = await sandbox.preempt(attemptMarker(ref.attemptId), ref.attemptId, { graceMs: grace.graceMs });
  if (outcome.kind !== "preempted") return { kind: "not-preempted", reason: outcome.kind };

  const settlement = await settlePreemptedAttempt(
    db,
    {
      attemptId: ref.attemptId,
      payload: ref.payload,
      workspaceId: ref.usageWorkspaceId ?? null,
      tokenUsage: outcome.tokenUsage,
      launchNonce: outcome.launchNonce,
      mode: outcome.mode,
      code: PREEMPT_CODE[opts.reason],
    },
    Date.now(),
  );
  if (settlement.kind === "settled") {
    return { kind: "settled", mode: outcome.mode, exitCode: outcome.exitCode, usageRows: settlement.usageRows };
  }
  preemptWarn(deps.log, ref.payload, ref.attemptId, "review_preempt_refused", settlement.reason);
  return { kind: "stopped-unusable", mode: outcome.mode, exitCode: outcome.exitCode };
}

/** Live-tail warn. The event names and reasons are typed members of `ConsumerLogFields`. */
function preemptWarn(
  log: ProcessDeps["log"],
  payload: ReviewJobPayload,
  attemptId: string,
  event: "review_preemption_grace_degraded" | "review_preempt_refused",
  reason: DegradedReason | "not-launched" | "unusable-document",
): void {
  log.warn(
    { ...toBaseFields(payload), attempt_id: attemptId, event, reason },
    `${event}: ${reason}`,
  );
}
