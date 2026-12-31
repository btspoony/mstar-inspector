import { FAILURE_SUMMARIES, isAutoRefundFailureCode } from "../contracts/failure-codes";
import type { ReviewJobPayload } from "../contracts/review-job";
import { readRecordedFailureCode, refundPlatformFaultExecution } from "../store/billing-refund";
import { settlementFailureRowStatement } from "../store/failure-store";
import { terminalSettlementStatements, type ReviewTokenUsageWrite } from "../store/token-usage-store";
import type { D1Like } from "../store/types";
import { validateTokenUsageDoc } from "../../packages/shared/src/token-usage-wire";
import { launchVerdict, readReviewLaunch, recordReviewFailureStatement } from "./review-attempt";
import type { PreemptOutcome } from "./sandbox";

type PreemptedSettlement =
  | { kind: "settled"; usageRows: number }
  | { kind: "refused"; reason: "not-launched" | "unusable-document" };

/**
 * Settle one preempted attempt: failure row, launched→failed transition and
 * attributable token usage in ONE batch. A row that is not `launched`, or a
 * usage document that cannot be trusted, refuses with zero writes so the
 * caller falls back to the ordinary failure path.
 */
export async function settlePreemptedAttempt(
  db: D1Like,
  input: {
    attemptId: string;
    payload: ReviewJobPayload;
    workspaceId: string | null;
    tokenUsage: string | null;
    launchNonce: string | null;
    mode: Extract<PreemptOutcome, { kind: "preempted" }>["mode"];
    code: "review.superseded.preempted" | "review.runner.unresponsive";
  },
  nowMs: number,
): Promise<PreemptedSettlement> {
  const verdict = launchVerdict(await readReviewLaunch(db, input.attemptId));
  if (verdict.kind !== "paid-unknown") return { kind: "refused", reason: "not-launched" };

  let usage: ReviewTokenUsageWrite | null = null;
  // A document that cannot be bound to THIS launch (no launch nonce) writes
  // nothing: its buckets may belong to whichever run last held the container.
  if (input.launchNonce !== null && input.tokenUsage !== null && input.tokenUsage.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.tokenUsage);
    } catch {
      return { kind: "refused", reason: "unusable-document" };
    }
    const gate = validateTokenUsageDoc(parsed);
    if (!gate.ok) return { kind: "refused", reason: "unusable-document" };
    if (gate.doc.nonce !== input.launchNonce) {
      return { kind: "refused", reason: "unusable-document" };
    }
    if (input.workspaceId !== null) {
      usage = {
        attemptId: input.attemptId,
        targetId: input.payload.targetId,
        workspaceId: input.workspaceId,
        occurredAt: new Date(nowMs).toISOString(),
        buckets: gate.doc.buckets,
      };
    }
  }

  const failureRow = settlementFailureRowStatement(
    db,
    {
      target_id: input.payload.targetId,
      installation_id: input.payload.installation_id,
      owner: input.payload.owner,
      repo: input.payload.repo,
      pr_number: input.payload.pr_number,
      head_sha: input.payload.head_sha ?? "",
      stage: "pipeline",
      error: `${input.code === "review.superseded.preempted" ? "preempted" : "unresponsive"}: ${input.mode}`,
      code: input.code,
      id: input.attemptId,
      trackId: input.attemptId,
      message: FAILURE_SUMMARIES[input.code],
    },
    input.attemptId,
  );
  const launchFailed = recordReviewFailureStatement(db, input.attemptId, nowMs);
  await db.batch(terminalSettlementStatements(db, { failureRow, launchFailed, usage }));
  const recordedCode = await readRecordedFailureCode(db, input.attemptId);
  if (isAutoRefundFailureCode(recordedCode)) {
    await refundPlatformFaultExecution(db, { attemptId: input.attemptId, failureCode: recordedCode });
  }
  return { kind: "settled", usageRows: usage === null ? 0 : usage.buckets.length };
}
