import { createTargetsStore } from "../dashboard/targets-store";
import type { DashboardD1 } from "../dashboard/users";
import { deliveryRefusalReason } from "../worker/handlers";
import {
  dispatchManualRerun,
  prepareManualRerun,
  rerunLedgerRow,
} from "../worker/manual-rerun";
import type { McpToolContext } from "./tools";

export type TriggerRerunOutcome =
  | { ok: true; status: "starting"; rerunRequestId: string; headSha: string; targetId: string }
  | { ok: true; status: "already_running"; headSha: string; targetId: string }
  | { ok: false; reason: string; headSha?: string; targetId?: string };

export async function triggerMcpRerun(
  ctx: McpToolContext,
  args: { owner: string; repo: string; prNumber: number; targetId?: string },
): Promise<TriggerRerunOutcome> {
  const db = ctx.db as unknown as DashboardD1;
  const { owner, repo, prNumber, targetId: requestedTargetId } = args;

  const ledger = await rerunLedgerRow(
    db,
    ctx.workspaceId,
    requestedTargetId ?? null,
    owner,
    repo,
    prNumber,
  );
  if (ledger === null) return { ok: false, reason: "not_found" };
  if (ledger === "ambiguous") return { ok: false, reason: "ambiguous" };

  const target = await createTargetsStore(db).getInWorkspace(ctx.workspaceId, ledger.targetId);
  if (target === null) return { ok: false, reason: "not_found" };

  const prepared = await prepareManualRerun({
    db,
    workspaceId: ctx.workspaceId,
    target,
    owner,
    headSha: ledger.headSha,
    deploymentMode: ctx.env.DEPLOYMENT_MODE,
  });
  if (!prepared.ok) {
    if (prepared.reason === "no_head") {
      return { ok: false, reason: "no_head", targetId: prepared.targetId };
    }
    return {
      ok: false,
      reason: prepared.reason,
      headSha: prepared.headSha,
      targetId: prepared.targetId,
    };
  }

  const { REVIEW_QUEUE, PR_COORDINATOR, IDEMPOTENCY_KV } = ctx.env;
  if (!REVIEW_QUEUE || !PR_COORDINATOR || !IDEMPOTENCY_KV) {
    return {
      ok: false,
      reason: "unconfigured",
      headSha: prepared.prepared.headSha,
      targetId: prepared.prepared.target.id,
    };
  }

  const outcome = await dispatchManualRerun({
    db,
    prepared: prepared.prepared,
    owner,
    repo,
    prNumber,
    env: { REVIEW_QUEUE, PR_COORDINATOR, IDEMPOTENCY_KV },
    waitUntil: ctx.waitUntil,
    requestedBy: `mcp:${ctx.tokenId}`,
  });
  const { headSha, target: resolvedTarget } = prepared.prepared;
  const targetId = resolvedTarget.id;
  if (outcome.kind === "retry") {
    return { ok: false, reason: "retry", headSha, targetId };
  }
  if (outcome.kind === "enqueued") {
    return { ok: true, status: "starting", rerunRequestId: outcome.rerunRequestId, headSha, targetId };
  }
  if (outcome.kind === "already_running") {
    return { ok: true, status: "already_running", headSha, targetId };
  }
  return {
    ok: false,
    reason: outcome.refusal !== null ? deliveryRefusalReason(outcome.refusal) : outcome.reason,
    headSha,
    targetId,
  };
}
