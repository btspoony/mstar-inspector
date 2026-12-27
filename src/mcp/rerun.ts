import type { D1Database } from "@cloudflare/workers-types";
import { isFlagEnabled } from "../admin/flags";
import type { ReviewJobPayload } from "../contracts/review-job";
import { createReviewBotsStore } from "../dashboard/apps-store";
import { readDefaultReviewLevel } from "../dashboard/runtime-config-store";
import { createTargetsStore, readEffectiveTargetSettings } from "../dashboard/targets-store";
import type { DashboardD1 } from "../dashboard/users";
import { createDiagnosticQueue } from "../pipeline/review-attempt-execution";
import { deploymentModeOf } from "../worker/env";
import {
  defaultLog,
  deliveryRefusalReason,
  handleReviewJob,
  type DeliveryRefusal,
  type HandlerDeps,
} from "../worker/handlers";
import { selectReviewBot, type RelayRefusal } from "../worker/select-review-bot";
import type { McpToolContext } from "./tools";

export type TriggerRerunOutcome =
  | { ok: true; status: "starting"; rerunRequestId: string; headSha: string; targetId: string }
  | { ok: true; status: "already_running"; headSha: string; targetId: string }
  | { ok: false; reason: string; headSha?: string; targetId?: string };

type LedgerRow = { target_id: string; head_sha: string | null };

function rerunRelayRefusal(refusal: RelayRefusal, planId: string): DeliveryRefusal {
  switch (refusal.kind) {
    case "quota-plan":
      return { kind: "quota-plan" };
    case "quota-bot":
      return { kind: "quota-bot", botId: refusal.botId };
    case "no-review-bot":
      return { kind: "no-review-bot" };
    case "shared-bot-not-included":
      return { kind: "shared-bot-not-included", planId };
    case "entitlement-unreadable":
      return { kind: "entitlement-unreadable" };
  }
}

export async function triggerMcpRerun(
  ctx: McpToolContext,
  args: { owner: string; repo: string; prNumber: number; targetId?: string },
): Promise<TriggerRerunOutcome> {
  const db = ctx.db as unknown as DashboardD1;
  const { owner, repo, prNumber, targetId: requestedTargetId } = args;

  const ledgerSql = `SELECT p.target_id, p.head_sha
                       FROM pull_requests p
                       JOIN review_targets t
                         ON t.id = p.target_id AND t.workspace_id = ? AND t.deleted_at IS NULL
                      WHERE p.owner = ? AND p.repo = ? AND p.pr_number = ?${
                        requestedTargetId !== undefined ? " AND p.target_id = ?" : ""
                      }`;
  const ledgerBinds =
    requestedTargetId !== undefined
      ? [ctx.workspaceId, owner, repo, prNumber, requestedTargetId]
      : [ctx.workspaceId, owner, repo, prNumber];
  const ledger = await db.prepare(ledgerSql).bind(...ledgerBinds).all<LedgerRow>();
  if (ledger.results.length === 0) return { ok: false, reason: "not_found" };
  if (ledger.results.length > 1) return { ok: false, reason: "ambiguous" };

  const ledgerRow = ledger.results[0]!;
  const targetId = ledgerRow.target_id;
  const headSha = ledgerRow.head_sha;
  if (headSha === null || headSha.trim() === "") {
    return { ok: false, reason: "no_head", targetId };
  }

  const target = await createTargetsStore(db).getInWorkspace(ctx.workspaceId, targetId);
  if (target === null) return { ok: false, reason: "not_found" };

  const apps = createReviewBotsStore(db);
  const app = await apps.getAppById(target.app_id);
  if (app === null || app.deleted_at !== null) {
    return { ok: false, reason: "no_app", headSha, targetId };
  }
  const ownerLower = owner.toLowerCase();
  const visible = (await apps.listWorkspaceInstallations(app.id, ctx.workspaceId)).filter(
    (row) => row.removed_at === null,
  );
  let installationId: number | null = null;
  const matched = visible.find(
    (row) => row.account_login !== null && row.account_login.toLowerCase() === ownerLower,
  );
  if (matched !== undefined) {
    installationId = matched.installation_id;
  } else if (visible.length === 1) {
    installationId = visible[0]!.installation_id;
  } else if (app.workspace_id === ctx.workspaceId) {
    const owned = await apps.listInstallations(app.id);
    const ownerMatch = owned.find(
      (row) => row.account_login !== null && row.account_login.toLowerCase() === ownerLower,
    );
    if (ownerMatch !== undefined) {
      installationId = ownerMatch.installation_id;
    } else if (owned.length === 1) {
      installationId = owned[0]!.installation_id;
    }
  }
  if (installationId === null) {
    return { ok: false, reason: "no_installation", headSha, targetId };
  }

  if (app.review_enabled === 0) {
    return { ok: false, reason: "operational_paused", headSha, targetId };
  }
  const effective = await readEffectiveTargetSettings(db, target);
  if (!effective.reviewEnabled) {
    return { ok: false, reason: "business_paused", headSha, targetId };
  }
  const reviewGlobal = await isFlagEnabled(db, "review_global").catch(() => false);
  if (!reviewGlobal) {
    return { ok: false, reason: "review_global_off", headSha, targetId };
  }

  const mode = deploymentModeOf(ctx.env.DEPLOYMENT_MODE);
  let refusal: DeliveryRefusal | null = null;
  let selectedBotId: string | null = null;
  try {
    const level = effective.level ?? (await readDefaultReviewLevel(db)).value;
    const relay = await selectReviewBot({ db, mode, target, now: new Date(), level });
    if (relay.kind === "selected") {
      selectedBotId = relay.botId;
    } else {
      refusal = rerunRelayRefusal(relay.refusal, app.id);
    }
  } catch {
    refusal = { kind: "entitlement-unreadable" };
  }

  const { REVIEW_QUEUE, PR_COORDINATOR, IDEMPOTENCY_KV } = ctx.env;
  if (!REVIEW_QUEUE || !PR_COORDINATOR || !IDEMPOTENCY_KV) {
    return { ok: false, reason: "unconfigured", headSha, targetId };
  }

  const rerunRequestId = crypto.randomUUID();
  const payload: ReviewJobPayload = {
    installation_id: installationId,
    owner,
    repo,
    pr_number: prNumber,
    head_sha: headSha,
    action: "manual_rerun",
    triggered_by: "manual_rerun",
    rerun_request_id: rerunRequestId,
    botRef: { appId: app.id, botId: selectedBotId ?? app.id },
    targetId: target.id,
  };
  const deps: HandlerDeps = {
    env: {
      IDEMPOTENCY_KV,
      REVIEW_QUEUE,
      PR_COORDINATOR,
      DB: ctx.db as unknown as D1Database,
    },
    log: defaultLog,
    waitUntil: ctx.waitUntil,
    events: createDiagnosticQueue(),
    manualRerunRequestedBy: `mcp:${ctx.tokenId}`,
  };

  const outcome = await handleReviewJob(payload, deps, refusal).catch(() => null);
  if (outcome === null || outcome.kind === "retry") {
    return { ok: false, reason: "retry", headSha, targetId };
  }
  if (outcome.kind === "enqueued") {
    return { ok: true, status: "starting", rerunRequestId, headSha, targetId };
  }
  if (outcome.kind === "already_running") {
    return { ok: true, status: "already_running", headSha, targetId };
  }
  return {
    ok: false,
    reason: refusal !== null ? deliveryRefusalReason(refusal) : outcome.reason,
    headSha,
    targetId,
  };
}
