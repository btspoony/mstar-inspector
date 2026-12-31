import type { D1Database } from "@cloudflare/workers-types";
import { isFlagEnabled } from "../admin/flags";
import type { ReviewJobPayload } from "../contracts/review-job";
import {
  createReviewBotsStore,
  type AppInstallationRow,
  type GithubAppRow,
  type GithubAppTenantRow,
  type WorkspaceInstallationRow,
} from "../dashboard/apps-store";
import {
  getMaintenanceMode,
  getReviewRouteWorkflowGate,
  maintenanceClosed,
  readDefaultReviewLevel,
} from "../dashboard/runtime-config-store";
import { readEffectiveTargetSettings, type ReviewTargetRow } from "../dashboard/targets-store";
import type { DashboardD1 } from "../dashboard/users";
import { createDiagnosticQueue } from "../pipeline/review-attempt-execution";
import { deploymentModeOf, type Env } from "./env";
import {
  defaultLog,
  handleReviewJob,
  type DeliveryRefusal,
  type HandlerDeps,
} from "./handlers";
import { selectReviewBot, type RelayRefusal } from "./select-review-bot";

export type RerunLedgerRow = {
  targetId: string;
  headSha: string | null;
  authorLogin: string | null;
};

/**
 * The PR ledger row a rerun request names, scoped to live targets of the
 * workspace. `null` when absent; `"ambiguous"` when more than one live target
 * holds the same repository PR and the request names no target.
 */
export async function rerunLedgerRow(
  db: DashboardD1,
  workspaceId: string,
  targetId: string | null,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<RerunLedgerRow | "ambiguous" | null> {
  const selectSql = `SELECT p.target_id, p.head_sha, p.author_login
                       FROM pull_requests p
                       JOIN review_targets t
                         ON t.id = p.target_id AND t.workspace_id = ? AND t.deleted_at IS NULL`;
  type Row = { target_id: string; head_sha: string | null; author_login: string | null };
  const toRow = (row: Row): RerunLedgerRow => ({
    targetId: row.target_id,
    headSha: row.head_sha,
    authorLogin: row.author_login,
  });
  if (targetId !== null) {
    const row = await db
      .prepare(`${selectSql} WHERE p.target_id = ? AND p.owner = ? AND p.repo = ? AND p.pr_number = ?`)
      .bind(workspaceId, targetId, owner, repo, prNumber)
      .first<Row>();
    return row === null ? null : toRow(row);
  }
  const rows = await db
    .prepare(`${selectSql} WHERE p.owner = ? AND p.repo = ? AND p.pr_number = ?`)
    .bind(workspaceId, owner, repo, prNumber)
    .all<Row>();
  if (rows.results.length === 0) return null;
  if (rows.results.length > 1) return "ambiguous";
  return toRow(rows.results[0]!);
}

export function rerunRelayRefusal(refusal: RelayRefusal, appId: string): DeliveryRefusal {
  switch (refusal.kind) {
    case "quota-plan":
      return { kind: "quota-plan" };
    case "quota-bot":
      return { kind: "quota-bot", botId: refusal.botId };
    case "no-review-bot":
      return { kind: "no-review-bot" };
    case "shared-bot-not-included":
      return { kind: "shared-bot-not-included", planId: appId };
    case "shared-bot-ineligible":
      return { kind: "shared-bot-ineligible", reason: refusal.reason };
    case "entitlement-unreadable":
      return { kind: "entitlement-unreadable" };
  }
}

type RerunAppsStore = {
  listWorkspaceInstallations(appId: string, workspaceId: string): Promise<WorkspaceInstallationRow[]>;
  listInstallations(appId: string): Promise<AppInstallationRow[]>;
};

/** The installation this workspace can act on for the target's App and repo owner. */
export async function resolveRerunInstallationId(
  apps: RerunAppsStore,
  app: Pick<GithubAppRow, "id"> & { workspace_id?: string },
  workspaceId: string,
  owner: string,
): Promise<number | null> {
  const ownerLower = owner.toLowerCase();
  const visible = (await apps.listWorkspaceInstallations(app.id, workspaceId)).filter(
    (row) => row.removed_at === null,
  );
  const matched = visible.find(
    (row) => row.account_login !== null && row.account_login.toLowerCase() === ownerLower,
  );
  if (matched !== undefined) return matched.installation_id;
  if (visible.length === 1) return visible[0]!.installation_id;
  if (app.workspace_id === workspaceId) {
    const owned = await apps.listInstallations(app.id);
    const ownerMatch = owned.find(
      (row) => row.account_login !== null && row.account_login.toLowerCase() === ownerLower,
    );
    if (ownerMatch !== undefined) return ownerMatch.installation_id;
    if (owned.length === 1) return owned[0]!.installation_id;
  }
  return null;
}

export type ManualRerunGuardReason =
  | "no_head"
  | "no_app"
  | "no_installation"
  | "operational_paused"
  | "business_paused"
  | "review_global_off"
  | "maintenance"
  | "review_route_gate_off";

export type ManualRerunPrepared = {
  target: ReviewTargetRow;
  app: GithubAppTenantRow;
  installationId: number;
  headSha: string;
  refusal: DeliveryRefusal | null;
  selectedBotId: string | null;
};

export type ManualRerunPrepareOutcome =
  | { ok: true; prepared: ManualRerunPrepared }
  | { ok: false; reason: "no_head"; targetId: string }
  | {
      ok: false;
      reason: Exclude<ManualRerunGuardReason, "no_head">;
      headSha: string;
      targetId: string;
    };

/**
 * Run the manual-rerun guards shared by the dashboard route and the MCP tool:
 * head presence, App lookup, installation resolution, pause flags, the global
 * review flag and review-bot selection. Each caller maps the outcome to its
 * own surface.
 */
export async function prepareManualRerun(input: {
  db: DashboardD1;
  workspaceId: string;
  target: ReviewTargetRow;
  owner: string;
  headSha: string | null;
  deploymentMode: string | undefined;
}): Promise<ManualRerunPrepareOutcome> {
  const { db, workspaceId, target, owner, headSha } = input;
  const targetId = target.id;
  if (headSha === null || headSha.trim() === "") {
    return { ok: false, reason: "no_head", targetId };
  }
  if (maintenanceClosed(await getMaintenanceMode(db))) {
    return { ok: false, reason: "maintenance", headSha, targetId };
  }
  if ((await getReviewRouteWorkflowGate(db)).mode !== "on") {
    return { ok: false, reason: "review_route_gate_off", headSha, targetId };
  }

  const apps = createReviewBotsStore(db);
  const app = await apps.getAppById(target.app_id);
  if (app === null || app.deleted_at !== null) {
    return { ok: false, reason: "no_app", headSha, targetId };
  }
  const installationId = await resolveRerunInstallationId(apps, app, workspaceId, owner);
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

  const mode = deploymentModeOf(input.deploymentMode);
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

  return {
    ok: true,
    prepared: { target, app, installationId, headSha, refusal, selectedBotId },
  };
}

export type ManualRerunDispatchOutcome =
  | { kind: "enqueued"; rerunRequestId: string }
  | { kind: "already_running" }
  | { kind: "skipped"; reason: string; refusal: DeliveryRefusal | null }
  | { kind: "retry" };

/** Assemble and submit one manual-rerun review job for a prepared request. */
export async function dispatchManualRerun(input: {
  db: DashboardD1;
  prepared: ManualRerunPrepared;
  owner: string;
  repo: string;
  prNumber: number;
  env: Pick<Env, "IDEMPOTENCY_KV" | "REVIEW_QUEUE" | "PR_COORDINATOR">;
  waitUntil?: (promise: Promise<unknown>) => void;
  requestedBy: string;
}): Promise<ManualRerunDispatchOutcome> {
  const { db, prepared, owner, repo, prNumber, env, waitUntil, requestedBy } = input;
  const rerunRequestId = crypto.randomUUID();
  const payload: ReviewJobPayload = {
    installation_id: prepared.installationId,
    owner,
    repo,
    pr_number: prNumber,
    head_sha: prepared.headSha,
    action: "manual_rerun",
    triggered_by: "manual_rerun",
    rerun_request_id: rerunRequestId,
    botRef: { appId: prepared.app.id, botId: prepared.selectedBotId ?? prepared.app.id },
    targetId: prepared.target.id,
  };
  const deps: HandlerDeps = {
    env: {
      IDEMPOTENCY_KV: env.IDEMPOTENCY_KV,
      REVIEW_QUEUE: env.REVIEW_QUEUE,
      PR_COORDINATOR: env.PR_COORDINATOR,
      DB: db as unknown as D1Database,
    },
    log: defaultLog,
    waitUntil,
    events: createDiagnosticQueue(),
    manualRerunRequestedBy: requestedBy,
  };

  const outcome = await handleReviewJob(payload, deps, prepared.refusal).catch(() => null);
  if (outcome === null || outcome.kind === "retry") return { kind: "retry" };
  if (outcome.kind === "enqueued") return { kind: "enqueued", rerunRequestId };
  if (outcome.kind === "already_running") return { kind: "already_running" };
  return { kind: "skipped", reason: outcome.reason, refusal: prepared.refusal };
}
