import type { ReviewJobPayload } from "../contracts/review-job";
import { getPreemptionGraceMs } from "../dashboard/runtime-config-store";
import { settlePreemptedAttempt } from "./preempted-settlement";
import { attemptMarker, reviewAttemptSandbox } from "./review-attempt";
import { toBaseFields, type ConsumerLogFields, type ProcessDeps } from "./review-attempt-execution";
import type { PreemptOutcome } from "./sandbox";

type PreemptMode = Extract<PreemptOutcome, { kind: "preempted" }>["mode"];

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
    },
    Date.now(),
  );
  if (settlement.kind === "settled") {
    return { kind: "settled", mode: outcome.mode, exitCode: outcome.exitCode, usageRows: settlement.usageRows };
  }
  preemptWarn(deps.log, ref.payload, ref.attemptId, "review_preempt_refused", settlement.reason);
  return { kind: "stopped-unusable", mode: outcome.mode, exitCode: outcome.exitCode };
}

/**
 * Live-tail warn. The preemption event names are not part of the durable
 * attempt-event catalog, so the cast only widens the local log fields.
 */
function preemptWarn(
  log: ProcessDeps["log"],
  payload: ReviewJobPayload,
  attemptId: string,
  event: "review_preemption_grace_degraded" | "review_preempt_refused",
  reason: string,
): void {
  log.warn(
    { ...toBaseFields(payload), attempt_id: attemptId, event, reason } as unknown as ConsumerLogFields,
    `${event}: ${reason}`,
  );
}
