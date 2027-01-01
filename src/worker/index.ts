import { Hono } from "hono";
import type { D1Database, ExecutionContext, MessageBatch, ScheduledController, Workflow } from "@cloudflare/workers-types";
import { deploymentModeOf, type Env, type ScheduledEnv } from "./env";
import { defaultSweepLog, runSweep } from "./sweep";
import { reconcileReviewLifecycle } from "./lifecycle-reconcile";
import { reconcileReviewChecks } from "./check-reconcile";
import { reconcileReviewRoute } from "../pipeline/route-reconcile";
import { applyDueBillingEvents, BILLING_DUE_ROW_CAP } from "../store/billing-events";
import { materializeCatalogForActiveQuota } from "../store/billing-catalog";
import { redactSecrets } from "../pipeline/redact";
import type { ReviewJobPayload } from "../contracts/review-job";
import { IDEMPOTENCY_SECONDS } from "../contracts/idem";
import type { PipelineEnv } from "../pipeline/consumer";
import type * as ConsumerModule from "../pipeline/consumer";
import type { AttemptRef } from "../pipeline/review-attempt-execution";
import {
  classifyWebhook,
  MENTION_MISS_REASON,
  NO_TARGET_REASON,
  payloadMentionsALogin,
  pullRequestRecord,
  WEBHOOK_BODY_LIMIT,
  webhookRepositoryFullName,
  type WebhookOutcome,
} from "./webhooks";
import {
  defaultLog,
  deliveryRefusalReason,
  emitWebhookEvent,
  handleReviewJob,
  type DeliveryRefusal,
} from "./handlers";
import { pruneAttemptEvents } from "../store/attempt-log-store";
import { selectReviewBot } from "./select-review-bot";
import { findCheckAttemptByRunId } from "../store/review-checks";
import { deliveryKeyOf, hasSettlementAbandonment } from "../store/review-route-store";
import {
  createReviewBotsStore,
  type DeliveryOutcome,
  type GithubAppTenantRow,
  type UpsertPullRequestInput,
} from "../dashboard/apps-store";
import {
  createTargetsStore,
  checkGateOf,
  readEffectiveTargetSettings,
  type EffectiveReviewTargetSettings,
  type ReviewTargetRow,
} from "../dashboard/targets-store";
import {
  getMaintenanceMode,
  getReviewRouteWorkflowGate,
  maintenanceClosed,
  readDefaultReviewLevel,
  REVIEW_ROUTE_WORKFLOW_KEY,
  reviewRunState,
} from "../dashboard/runtime-config-store";
import { QUEUE_MAX_ATTEMPTS } from "../store/failure-store";
import { readWorkspaceBotPrPolicy } from "../store/workspace-bot-pr-policy";
import { readEffectiveReviewRules } from "../store/review-rules-policy";
import { attachCheckAtAcceptance, createCheckLifecycle } from "../pipeline/checks";
import { createReviewCommenter, safeDeploymentMode } from "../pipeline/comment";
import { addCommentReaction, handleInlineFeedback } from "./inline-feedback";
import { createSecretbox } from "../dashboard/secretbox";
import {
  dashboardApp,
  dashboardMaintenanceGate,
  dashboardTenantGate,
  installationSetupConfirmRoute,
  installationSetupRoute,
} from "../dashboard/index";
import { adminApp } from "../admin/index";
import { isFlagEnabled } from "../admin/flags";
import { trailingSlashRedirect } from "./redirects";
import { spaDispatch } from "./spa-dispatch";
import { applySecurityHeaders } from "./security-headers";
import { DASHBOARD_THEME_SCRIPT_SHA256 } from "../dashboard/views";
import { billingApp } from "./billing-events";
import { billingCatalogApp } from "./billing-catalog";
import { opsCommercialApp } from "./ops-commercial";
import { mcpApp } from "../mcp/index";
import { writeWorkerLog } from "../observability/workers-log";
import { APP_VERSION } from "../version";

const app = new Hono<{ Bindings: Env }>();
/**
 * Registered before the mounted sub-apps so their terminal responses pass
 * through it. Any response that still lacks a CSP gets the strict headers
 * here. HTML is the dashboard SSR shell (static theme script only), so it gets
 * the static hash CSP with no body rewrite. Responses that already carry a CSP
 * (SPA/admin nonce CSP) are left untouched.
 */
app.use("*", async (c, next) => {
  await next();
  if (c.res.headers.has("content-security-policy")) return;
  const contentType = c.res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    applySecurityHeaders(c.res.headers);
    return;
  }
  applySecurityHeaders(c.res.headers, { scriptHashes: [DASHBOARD_THEME_SCRIPT_SHA256] });
});
/**
 * The signed billing surface rides the SaaS app BEFORE the SPA fallback: the
 * canonical event intake and the inbound catalog webhook. Each answers 404 on
 * its own in self-hosted mode, so every other deployment shape is untouched.
 */
app.route("/", billingApp);
app.route("/", billingCatalogApp);
app.route("/", opsCommercialApp);
app.route("/", mcpApp);
app.use("*", trailingSlashRedirect());
app.use("/dashboard/*", dashboardTenantGate);
app.use("/dashboard/*", dashboardMaintenanceGate);
// Exact "/" and "/index.html" only: both root SPA shell entries share the
// maintenance gate; other paths are answered by spaDispatch below.
app.use("/", dashboardMaintenanceGate);
app.use("/index.html", dashboardMaintenanceGate);
app.use("*", spaDispatch());
/**
 * Classifier outcome → delivery-record outcome (QC wave 1, S-2):
 * the pure mapping the per-App route applies immediately after
 * classifyWebhook — reject → rejected / ignore → ignored / job → paused
 * when the App's review switch is off, else ok. An `installation` delivery
 * maps to ignored: it is verified but not a reviewable event — it enqueues
 * nothing, so `ok` ("job enqueued") would overstate it and would also let
 * `DELIVERY_VERDICT_TIER_SQL` rank an install row above a newer ignored
 * delivery. The pause gate must never describe it as paused either.
 * Extracted from the inline
 * ternary so a future outcome (e.g. AL-21's `hold`) extends one function
 * instead of every call site; unit-tested in
 * tests/worker/webhook-deliveries.test.ts. `reviewEnabled` is the delivery's
 * EFFECTIVE pause (0 = the route's `paused` derivation: the bot's operational
 * flag or the target's business flag at 0); `reviewGlobal`
 * is the `review_global` server flag the route reads once per request (false =
 * the global kill switch closed the enqueue face for every App). Either switch
 * off makes a `job` read `paused`: `ok` means "job enqueued", so recording it
 * for a delivery the global flag blocked would overstate the platform exactly
 * as the per-App pause would.
 *
 * `sharedBotRefused` is the third gate: a job both switches admitted and the
 * shared-bot capability then refused reads `skipped`. `ok` would claim a job
 * was enqueued, and `paused` would tell an operator a switch is off while it
 * is on.
 *
 * `routeRefused` is the fourth gate: a job the review.route.workflow gate
 * refused at acceptance reads `refused`. It sits after the pauses on purpose:
 * a closed platform gate must not rewrite the visible reason a paused App's
 * delivery stopped at — the operator reads `paused` and sees the switch.
 */
export function deliveryOutcomeFromWebhook(
  outcome: { kind: Exclude<WebhookOutcome["kind"], "check_rerun"> },
  reviewEnabled: number,
  reviewGlobal: boolean,
  sharedBotRefused = false,
  routeRefused = false,
): DeliveryOutcome {
  if (outcome.kind === "reject") return "rejected";
  if (outcome.kind === "ignore") return "ignored";
  if (outcome.kind === "installation" || outcome.kind === "installation_removed" || outcome.kind === "pr-closed") return "ignored";
  if (outcome.kind === "inline_feedback") return "ignored";
  if (reviewEnabled === 0 || !reviewGlobal) return "paused";
  if (routeRefused) return "refused";
  return sharedBotRefused ? "skipped" : "ok";
}

async function resolveCheckRerunOutcome(
  db: D1Database,
  row: Pick<GithubAppTenantRow, "id" | "github_app_id">,
  rerun: Extract<WebhookOutcome, { kind: "check_rerun" }>,
  appsStore: ReturnType<typeof createReviewBotsStore>,
  target: ReviewTargetRow | null,
  webhookRef: string,
): Promise<Exclude<WebhookOutcome, { kind: "check_rerun" }>> {
  const attempt = await findCheckAttemptByRunId(db, row.github_app_id, rerun.checkRunId).catch(
    (err: unknown) => {
      webhookWarn(
        "check_rerun_lookup_failed",
        `${webhookRef} row_id=${row.id} check_run_id=${rerun.checkRunId} detail=${err instanceof Error ? err.message : String(err)}`,
        "per-App webhook could not resolve the rerequested check run — answering ignored (fail-closed)",
      );
      return undefined;
    },
  );
  if (attempt === undefined) {
    return { kind: "ignore", reason: "check run lookup failed" };
  }
  if (attempt === null) {
    webhookWarn(
      "check_rerun_no_attempt",
      `${webhookRef} row_id=${row.id} check_run_id=${rerun.checkRunId}`,
      "per-App webhook ignored a rerequested check run — no review check names it (foreign or pre-Checks run)",
    );
    return { kind: "ignore", reason: "no review check for this check run" };
  }
  if (attempt.owner !== rerun.owner || attempt.repo !== rerun.repo) {
    webhookInfo(
      "check_rerun_repo_renamed",
      `${webhookRef} row_id=${row.id} check_run_id=${rerun.checkRunId} attempt=${attempt.owner}/${attempt.repo} delivery=${rerun.owner}/${rerun.repo}`,
      "rerequested run resolved to a renamed repository — enqueueing under the delivery's current name",
    );
  }
  let headSha = attempt.headSha;
  if (target !== null) {
    try {
      const watermark = await appsStore.selectPrHead({
        targetId: target.id,
        owner: rerun.owner,
        repo: rerun.repo,
        prNumber: attempt.prNumber,
      });
      if (
        watermark !== null &&
        watermark.headSha !== null &&
        watermark.headSha !== "" &&
        watermark.headSha !== attempt.headSha
      ) {
        webhookInfo(
          "check_rerun_live_head",
          `${webhookRef} row_id=${row.id} check_run_id=${rerun.checkRunId} head=${attempt.headSha.slice(0, 7)}->${watermark.headSha.slice(0, 7)}`,
          "rerequested run resolved to the PR's current head — reviewing the watermark head instead of the run's own",
        );
        headSha = watermark.headSha;
      }
    } catch (err) {
      webhookWarn(
        "check_rerun_head_lookup_failed",
        `${webhookRef} row_id=${row.id} check_run_id=${rerun.checkRunId} detail=${err instanceof Error ? err.message : String(err)}`,
        "rerequested run could not read the pull_requests watermark — falling back to the run's own head (fail-open)",
      );
    }
  }
  return {
    kind: "job",
    payload: {
      installation_id: rerun.installationId,
      owner: rerun.owner,
      repo: rerun.repo,
      pr_number: attempt.prNumber,
      head_sha: headSha,
      action: "rerequested",
      triggered_by: "check_run",
      rerun_check_run_id: rerun.checkRunId,
    },
    installationAccount: rerun.installationAccount,
    accountAuthoritative: false,
  };
}

/**
 * The rerun redelivery marker, VERSIONED. It stores the payload admission
 * actually enqueued — the delivery identity a redelivery must reuse. The head a
 * redelivery resolves can move (a watermark fault or advance), so recomputing
 * the delivery key from the current request would name another delivery and let
 * an abandoned rerun look healthy.
 */
const RERUN_MARKER_VERSION = 1;

function admittedRerunPayload(raw: string): ReviewJobPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const marker = parsed as { v?: unknown; payload?: unknown };
  if (marker.v !== RERUN_MARKER_VERSION) return null;
  const payload = marker.payload as Partial<ReviewJobPayload> | undefined;
  const botRef = payload?.botRef;
  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof payload.installation_id !== "number" ||
    typeof payload.owner !== "string" ||
    typeof payload.repo !== "string" ||
    typeof payload.pr_number !== "number" ||
    typeof payload.action !== "string" ||
    typeof payload.triggered_by !== "string" ||
    typeof payload.targetId !== "string" ||
    // Entirely reconstructable identity: a marker without any of these cannot
    // name the delivery it admitted, and `deliveryKeyOf` would look up another
    // tuple and call the abandoned delivery healthy (F-023).
    typeof payload.head_sha !== "string" ||
    payload.head_sha === "" ||
    typeof payload.attachDeliveryId !== "string" ||
    payload.attachDeliveryId === "" ||
    typeof botRef !== "object" ||
    botRef === null ||
    typeof botRef.appId !== "string" ||
    botRef.appId === "" ||
    // The claim key of a rerun is `rerunIdemKey`, not the head-wide key. A
    // marker without the signed id would let admission read the ordinary
    // head's `done` claim and silently drop the replacement (F-025).
    !Number.isInteger(payload.rerun_check_run_id) ||
    (payload.rerun_check_run_id as number) <= 0
  ) {
    return null;
  }
  return payload as ReviewJobPayload;
}

function webhookWarn(event: string, detail: string, msg: string): void {
  defaultLog.warn({ event, reason: event, detail }, msg);
}

function webhookInfo(event: string, detail: string, msg: string): void {
  defaultLog.info({ event, reason: event, detail }, msg);
}

/** One best-effort bookkeeping write: a fault is a warn, never the response. */
async function bestEffortBookkeeping(event: string, msg: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    webhookWarn(event, detail, msg);
  }
}

async function readBodyWithinLimit(request: Request, limit: number): Promise<string | null> {
  const stream = request.body;
  if (stream === null) {
    return "";
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * How long the delivery path waits for the Check attach before it enqueues
 * (spec §7.9). The attach is one token mint, one create and two D1 writes in
 * the normal case; past this bound the enqueue proceeds and the attach keeps
 * running on the invocation context, where the consumer's bounded takeover of a
 * stalled delivery holder covers the overlap.
 */
export const CHECK_ATTACH_INLINE_BUDGET_MS = 2_500;

async function withinBudget(promise: Promise<unknown>, budgetMs: number): Promise<void> {
  const { promise: budget, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, budgetMs);
  try {
    await Promise.race([promise.then(() => {}), budget]);
  } finally {
    clearTimeout(timer);
  }
}

async function attachCheckOnAcceptance(input: {
  db: D1Database;
  env: Env;
  row: Pick<GithubAppTenantRow, "id" | "github_app_id" | "private_key_enc">;
  payload: Omit<ReviewJobPayload, "botRef" | "targetId">;
  deliveryId: string;
}): Promise<void> {
  const { db, env, row, payload, deliveryId } = input;
  const headSha = payload.head_sha;
  if (headSha === null) return;
  try {
    const pem = await createSecretbox(env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
      row.private_key_enc,
      `github_apps.private_key_enc:${row.id}`,
    );
    const commenter = createReviewCommenter(
      { APP_ID: String(row.github_app_id), PRIVATE_KEY: pem },
      { db, nowMs: () => Date.now(), deploymentMode: safeDeploymentMode(env.DEPLOYMENT_MODE) },
    );
    const adapter = commenter.checks;
    if (adapter === undefined) {
      webhookWarn(
        "check_attach_failed",
        "the App's review-write client exposes no Checks surface",
        "check attach failed — delivery unaffected (best-effort)",
      );
      return;
    }
    const result = await attachCheckAtAcceptance(
      { db, adapter, nowMs: () => Date.now() },
      {
        scope: {
          appId: row.id,
          installationId: payload.installation_id,
          owner: payload.owner,
          repo: payload.repo,
          prNumber: payload.pr_number,
        },
        githubAppId: row.github_app_id,
        headSha,
        triggeredBy: payload.triggered_by,
        action: payload.action,
        rerunCheckRunId: payload.rerun_check_run_id,
        rerunRequestId: payload.rerun_request_id,
        deliveryId,
      },
    );
    if (result.kind === "failed") {
      webhookWarn(
        "check_attach_failed",
        redactSecrets(result.reason),
        "check attach failed — delivery unaffected (best-effort)",
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    webhookWarn(
      "check_attach_failed",
      redactSecrets(detail),
      "check attach failed — delivery unaffected (best-effort)",
    );
  }
}

/**
 * The store-only settlement lane a REFUSED delivery uses (spec §7.9): a `null`
 * adapter freezes the skip's conclusion and releases the lease, so the minute
 * reconciler performs the single remote update and the webhook does ZERO
 * credential work.
 *
 * The App's REAL gate is read lazily — only when a settlement actually runs and
 * its head carries a readable result. Judging a head against an ABSENT gate
 * defers the run to a reconciler that only sees publications linked to the
 * attempt (or written after it), so a head whose publication already confirmed
 * and passed would freeze `failure` at the deadline. A gate read that faults
 * still rejects, which defers exactly as before (the transient-I/O case).
 */
export function refusalSkipSettlement(input: { db: D1Database; target: ReviewTargetRow }) {
  return createCheckLifecycle({
    db: input.db,
    nowMs: () => Date.now(),
    getAdapter: () => null,
    getCheckGate: async () => checkGateOf(await readEffectiveTargetSettings(input.db, input.target)),
  });
}

/**
 * Settle the refused delivery's Check AFTER this delivery's attach resolves.
 *
 * The webhook stops waiting at `CHECK_ATTACH_INLINE_BUDGET_MS` and the
 * invocation keeps the attach running; a settlement started inline would race a
 * create that is still in flight and find no settleable row (`review-checks`
 * claims only a row whose create state is `known` and that carries a run id).
 * The row would then be left to the recovery lane, which closes it as a
 * FAILURE instead of the neutral skip a refusal owes. Chaining keeps exactly
 * one settlement, on this delivery's own attach identity, inside the same
 * invocation — the claim condition itself is untouched.
 *
 * Best-effort by contract: an attach is already fully caught by
 * {@link attachCheckOnAcceptance}, and a settlement fault is one structured
 * warn. Nothing here can change the 2xx the route already owes GitHub.
 */
export async function settleRefusedAfterAttach(input: {
  attach: Promise<unknown>;
  settle: () => Promise<unknown>;
  warn: (detail: string) => void;
}): Promise<void> {
  try {
    await input.attach;
  } catch {
  }
  try {
    await input.settle();
  } catch (err) {
    input.warn(err instanceof Error ? err.message : String(err));
  }
}

app.get("/healthz", (c) => c.json({ ok: true, version: `v${APP_VERSION}` }));
app.route("/dashboard", dashboardApp);
/**
 * The manifest's `setup_url` target: GitHub returns a fresh installation here
 * with `installation_id`. One GitHub App has ONE setup URL, so this path names
 * the App only — every consumer installing the shared App arrives here, and the
 * route resolves the claiming workspace from the signed-in manager. It sits
 * OUTSIDE `/dashboard/*` on purpose (no workspace segment to classify), and
 * the maintenance window still closes it, exactly as it closes the dashboard.
 */
app.get("/setup/:appId", dashboardMaintenanceGate, installationSetupRoute);
/** The explicit confirmation: the only half that starts the install's OAuth. */
app.post("/setup/:appId", dashboardMaintenanceGate, installationSetupConfirmRoute);
app.post("/webhook/:workspaceId/:appId", async (c) => {
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > WEBHOOK_BODY_LIMIT) {
    webhookWarn(
      "webhook_body_too_large",
      `content_length=${contentLength}`,
      "per-App webhook rejected with 413 — body exceeds size limit",
    );
    return c.text("payload too large", 413);
  }
  const rawBody = await readBodyWithinLimit(c.req.raw, WEBHOOK_BODY_LIMIT);
  if (rawBody === null) {
    webhookWarn(
      "webhook_body_too_large",
      `read_bytes>${WEBHOOK_BODY_LIMIT}`,
      "per-App webhook rejected with 413 — body exceeds size limit",
    );
    return c.text("payload too large", 413);
  }
  const signature = c.req.header("x-hub-signature-256") ?? null;
  const eventName = c.req.header("x-github-event") ?? null;
  const githubDeliveryId = c.req.header("x-github-delivery") ?? null;

  const db = c.env.DB;
  if (db === undefined) {
    webhookWarn(
      "db_binding_missing",
      "env.DB is unbound",
      "per-App webhook rejected with 500 — DB binding missing (fail-closed)",
    );
    return c.text("db binding missing", 500);
  }
  // A test request's Hono context carries no ExecutionContext; the queued
  // diagnostic writes still run, they just have no invocation to outlive. The
  // context is taken HERE because the route-gate refusal returns before the
  // admission path.
  let executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined;
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = undefined;
  }
  const waitUntil =
    executionCtx === undefined ? undefined : (promise: Promise<unknown>) => executionCtx!.waitUntil(promise);
  const appsStore = createReviewBotsStore(db);

  const workspaceId = c.req.param("workspaceId");
  const appId = c.req.param("appId");
  const webhookRef = `workspace_id=${workspaceId} app_id=${appId}`;
  const row = await appsStore.getAppForWebhook(workspaceId, appId);
  if (row === null) {
    webhookWarn(
      "unknown_webhook_path",
      webhookRef,
      "per-App webhook rejected with 404 — unknown webhook path",
    );
    return c.text("unknown webhook path", 404);
  }
  if (row.deleted_at !== null) {
    webhookWarn("app_deleted", webhookRef, "per-App webhook rejected with 404 — app is soft-deleted");
    return c.text("unknown webhook path", 404);
  }
  if (row.status !== "active") {
    webhookWarn("app_disabled", webhookRef, "per-App webhook rejected with 404 — app is disabled");
    return c.text("unknown webhook path", 404);
  }

  const maintenance = await getMaintenanceMode(db);
  if (maintenanceClosed(maintenance)) {
    webhookWarn(
      "maintenance_skip",
      `${webhookRef} row_id=${row.id}`,
      "per-App webhook answered 503 — the platform is in its maintenance window, so GitHub retries this delivery",
    );
    return c.text("maintenance in progress", 503);
  }

  const targetsStore = createTargetsStore(db);
  const delivery: {
    target: ReviewTargetRow | null;
    installationId: number | null;
    effective: EffectiveReviewTargetSettings | null;
    unclaimed: boolean;
  } = {
    target: null,
    installationId: null,
    effective: null,
    unclaimed: false,
  };

  let appSecret: string;
  try {
    appSecret = await createSecretbox(c.env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
      row.webhook_secret_enc,
      `github_apps.webhook_secret_enc:${row.id}`,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    webhookWarn(
      "webhook_secret_decrypt_failed",
      detail,
      "per-App webhook rejected with 500 — webhook secret decrypt failed (fail-closed)",
    );
    return c.text("webhook secret decrypt failed", 500);
  }

  const appSlug = row.github_slug ?? "";
  let classified: unknown = null;
  let outcome = await classifyWebhook(
    appSecret,
    rawBody,
    signature,
    eventName,
    defaultLog,
    row.id,
    async ({ installationId, repository }) => {
      delivery.installationId = installationId;
      const repo = repository!;
      // Read the candidate WITHOUT binding any identity: an unauthorized
      // delivery must never write a repo_id onto a row — not even onto the
      // all-null placeholder of another installation's future claimant.
      const candidate = await targetsStore.selectByRepo(row.id, repo);
      if (candidate === null) return null;
      delivery.target = candidate.target;
      const target = delivery.target;
      if (target === null) return null;
      // The delivery seam of the admission predicate: a target row alone is not
      // admission. The target's workspace must hold that target for THIS
      // repository and still admit the delivery installation (an attachment, a
      // live legacy binding of it, or App ownership) — otherwise the delivery
      // is dropped exactly like an unknown repository: no identity binding, no
      // effective read, no job, no ledger row.
      if (!(await appsStore.canUseRepo(row.id, target.workspace_id, repo, delivery.installationId))) {
        delivery.unclaimed = true;
        delivery.target = null;
        return null;
      }
      const bound = await targetsStore.bindRepoIdentity(row.id, candidate, repo, delivery.installationId);
      if (bound === null) {
        // The binding lost its race (another row took the identity): the
        // delivery resolves to nothing rather than attributing it.
        delivery.target = null;
        return null;
      }
      delivery.target = bound;
      const [effective, botPrPolicy, reviewRules] = await Promise.all([
        readEffectiveTargetSettings(db, bound),
        readWorkspaceBotPrPolicy(db, bound.workspace_id),
        readEffectiveReviewRules(db, bound.workspace_id, bound.id),
      ]);
      delivery.effective = effective;
      return {
        mode: effective.triggerMode,
        appSlug,
        reviewDrafts: effective.reviewDrafts,
        githubAppId: row.github_app_id,
        botPrPolicy,
        targetBranches: reviewRules.targetBranches,
      };
    },
    (parsed) => {
      classified = parsed;
    },
  );

  if (
    appSlug === "" &&
    outcome.kind === "ignore" &&
    outcome.reason === MENTION_MISS_REASON &&
    payloadMentionsALogin(rawBody)
  ) {
    webhookWarn(
      "mention_unresolved",
      `${webhookRef} row_id=${row.id}`,
      "per-App webhook ignored an issue_comment mention — github_slug is not synced yet; open the App's settings page to sync it",
    );
  }

  const settled: Exclude<WebhookOutcome, { kind: "check_rerun" }> =
    outcome.kind === "check_rerun" ? await resolveCheckRerunOutcome(db, row, outcome, appsStore, delivery.target, webhookRef) : outcome;

  const target = delivery.target;
  if (settled.kind === "ignore" && settled.reason === NO_TARGET_REASON) {
    if (delivery.unclaimed) {
      webhookWarn(
        "target_repo_unclaimed",
        `${webhookRef} row_id=${row.id} installation_id=${delivery.installationId ?? "unknown"}`,
        "per-App webhook dropped an unclaimed repository with 200 — zero enqueue, no ledger row, no model call",
      );
    } else {
      webhookWarn(
        "no_target_for_repo",
        `${webhookRef} row_id=${row.id} installation_id=${delivery.installationId ?? "unknown"}`,
        "per-App webhook ignored with 200 — no review target resolves for this delivery (zero enqueue, no ledger row)",
      );
    }
  }
  const paused =
    target !== null && (row.review_enabled === 0 || !(delivery.effective?.reviewEnabled ?? false));

  let reviewGlobal = true;
  if (settled.kind === "job" && !paused) {
    try {
      reviewGlobal = await isFlagEnabled(db, "review_global");
    } catch (err) {
      reviewGlobal = false;
      const detail = err instanceof Error ? err.message : String(err);
      webhookWarn(
        "review_global_read_failed",
        detail,
        "review_global flag read failed — treating reviews as disabled (fail-closed); webhook response and bookkeeping unaffected",
      );
    }
  }
  if (settled.kind === "job") {
    const routeGate = await getReviewRouteWorkflowGate(db);
    if (routeGate.mode !== "on") {
      const line = JSON.stringify({
        event: "review_route_gate_closed",
        review_route_workflow: "off",
        gate_saved: routeGate.saved,
        gate_degraded: routeGate.degraded,
        gate_reason: routeGate.reason ?? null,
        gate_rejected: routeGate.rejected ?? null,
        installation_id: settled.payload.installation_id,
        owner: settled.payload.owner,
        repo: settled.payload.repo,
        pr_number: settled.payload.pr_number,
        head_sha: settled.payload.head_sha,
        msg: "review route is off (review.route.workflow) — delivery refused at acceptance: no Check attached, nothing enqueued",
      });
      if (routeGate.degraded) console.warn(line);
      else console.log(line);
      const outcome = deliveryOutcomeFromWebhook(settled, paused ? 0 : 1, reviewGlobal, false, true);
      emitWebhookEvent(
        {
          env: {
            IDEMPOTENCY_KV: c.env.IDEMPOTENCY_KV,
            REVIEW_QUEUE: c.env.REVIEW_QUEUE,
            PR_COORDINATOR: c.env.PR_COORDINATOR,
            DB: db,
          },
          waitUntil,
        },
        "webhook_delivery_refused",
        // The refusal precedes bot/target resolution: those key slots are null.
        deliveryKeyOf({ ...settled.payload, botRef: undefined, targetId: undefined } as unknown as ReviewJobPayload),
        {
          outcome: "skipped",
          reason: routeGate.reason ?? "review.route.workflow off",
          gate_degraded: routeGate.degraded,
          delivery_outcome: outcome,
        },
      );
      try {
        await appsStore.recordDelivery({
          appId: row.id,
          eventName,
          outcome: outcome,
          statusCode: null,
          repositoryFullName: webhookRepositoryFullName(classified),
          reason: outcome === "refused" ? `review.route.workflow gate off (degraded=${routeGate.degraded})` : null,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        webhookWarn("delivery_record_failed", detail, "webhook delivery record failed — webhook response unaffected");
      }
      return c.text("ignored", 200);
    }
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  let refusal: DeliveryRefusal | null = null;
  let selectedBotId: string | null = null;
  if (settled.kind === "job" && target !== null && !paused && reviewGlobal) {
    try {
      const effective = await readEffectiveTargetSettings(db, target);
      const level = effective.level ?? (await readDefaultReviewLevel(db)).value;
      const relay = await selectReviewBot({
        db,
        mode: mode === "saas" ? "saas" : "self-hosted",
        target,
        now: new Date(),
        level,
      });
      if (relay.kind === "selected") {
        selectedBotId = relay.botId;
      } else {
        const r = relay.refusal;
        refusal =
          r.kind === "quota-plan"
            ? { kind: "quota-plan" }
            : r.kind === "quota-bot"
              ? { kind: "quota-bot", botId: r.botId }
              : r.kind === "no-review-bot"
                ? { kind: "no-review-bot" }
                : r.kind === "shared-bot-ineligible"
                  ? { kind: "shared-bot-ineligible", reason: r.reason }
                  : r.kind === "shared-bot-not-included"
                    ? { kind: "shared-bot-not-included", planId: row.id }
                    : { kind: "entitlement-unreadable" };
      }
    } catch (err) {
      refusal = { kind: "entitlement-unreadable" };
      webhookWarn(
        "entitlement_gate_failed",
        redactSecrets(err instanceof Error ? err.message : String(err)),
        "entitlement gate could not answer — refusing the delivery (fail-closed), webhook answers 200",
      );
    }
  }
  const deliveryRecord = {
    appId: row.id,
    eventName,
    outcome: deliveryOutcomeFromWebhook(settled, paused ? 0 : 1, reviewGlobal, refusal !== null),
    statusCode: settled.kind === "reject" ? settled.status : null,
    repositoryFullName: webhookRepositoryFullName(classified),
    reason:
      settled.kind === "reject" ? settled.reason : refusal === null ? null : deliveryRefusalReason(refusal),
  };

  if (settled.kind === "reject") {
    await bestEffortBookkeeping(
      "delivery_record_failed",
      "webhook delivery record failed — webhook response unaffected",
      () => appsStore.recordDelivery(deliveryRecord),
    );
    return c.text(settled.reason, settled.status);
  }

  if (settled.kind === "inline_feedback") {
    const feedback = settled;
    let recorded = false;
    let reason = "error";
    if (target === null) {
      reason = "target_missing";
      webhookWarn(
        "inline_feedback_target_missing",
        `${webhookRef} row_id=${row.id} comment_id=${feedback.commentId}`,
        "inline feedback had no resolved review target — answering 200 with ignored delivery",
      );
    } else {
      try {
        const pem = await createSecretbox(c.env.DASHBOARD_ENCRYPTION_KEY).decryptSecret(
          row.private_key_enc,
          `github_apps.private_key_enc:${row.id}`,
        );
        const commenter = createReviewCommenter(
          { APP_ID: String(row.github_app_id), PRIVATE_KEY: pem },
          { db, nowMs: () => Date.now() },
        );
        const result = await handleInlineFeedback({
          db,
          appId: row.id,
          installationId: feedback.installationId,
          owner: feedback.owner,
          repo: feedback.repo,
          prNumber: feedback.prNumber,
          commentId: feedback.commentId,
          inReplyToId: feedback.inReplyToId,
          senderLogin: feedback.senderLogin,
          authorAssociation: feedback.authorAssociation,
          prAuthorLogin: feedback.prAuthorLogin,
          repoOwnerLogin: feedback.repoOwnerLogin,
          target: { id: target.id, workspaceId: target.workspace_id },
          signal: feedback.signal,
          note: feedback.note,
          addReaction: async () => {
            const grant = await commenter.getInstallationToken({
              scope: {
                appId: row.id,
                installationId: feedback.installationId,
                owner: feedback.owner,
                repo: feedback.repo,
                prNumber: feedback.prNumber,
              },
              purpose: "review-write",
            });
            return await addCommentReaction({
              token: grant.token,
              owner: feedback.owner,
              repo: feedback.repo,
              commentId: feedback.commentId,
            });
          },
        });
        recorded = result.recorded;
        reason = result.recorded ? "recorded" : result.reason;
        if (!recorded) {
          webhookWarn(
            "inline_feedback_ignored",
            `${webhookRef} row_id=${row.id} comment_id=${feedback.commentId} reason=${result.reason}`,
            "inline feedback not recorded — delivery recorded as ignored",
          );
        } else if (result.reaction === "failed") {
          webhookWarn(
            "inline_feedback_reaction_failed",
            `${webhookRef} row_id=${row.id} comment_id=${feedback.commentId}`,
            "inline feedback reaction failed — feedback preserved, webhook response unaffected",
          );
        }
      } catch (err) {
        reason = "error";
        const detail = redactSecrets(err instanceof Error ? err.message : String(err));
        webhookWarn(
          "inline_feedback_failed",
          `${webhookRef} row_id=${row.id} comment_id=${feedback.commentId} detail=${detail}`,
          "inline feedback failed — answering 200 (best-effort)",
        );
      }
    }
    await bestEffortBookkeeping(
      "delivery_record_failed",
      "webhook delivery record failed — webhook response unaffected",
      () =>
        appsStore.recordWebhookBookkeeping({
          delivery: {
            appId: row.id,
            eventName,
            outcome: recorded ? "ok" : "ignored",
            statusCode: null,
            repositoryFullName: webhookRepositoryFullName(classified),
            reason: recorded ? null : `inline feedback ${reason}`,
          },
          pullRequest: null,
          installation: {
            appId: row.id,
            installationId: feedback.installationId,
            accountLogin: feedback.installationAccount,
            authoritative: feedback.accountAuthoritative,
          },
        }),
    );
    return c.text("accepted", 200);
  }

  // The bookkeeping writes are ONE grouped database operation (QC wave: a
  // store-owned batch). The group is a transaction, so a fault leaves every
  // part unwritten — each pending write reports under its own warn event and
  // none of it can change the response.
  const bookkeepingEvents = [
    { event: "delivery_record_failed", msg: "webhook delivery record failed — webhook response unaffected" },
  ];
  let pullRequest: UpsertPullRequestInput | null = null;
  if (eventName === "pull_request" && target !== null) {
    const record = pullRequestRecord(classified);
    if (record === null) {
      webhookWarn(
        "pull_request_record_skipped",
        `${webhookRef} row_id=${row.id}`,
        "pull_request not recorded — payload carried no owner/repo/number/state",
      );
    } else {
      pullRequest = { appId: row.id, targetId: target.id, ...record };
      bookkeepingEvents.push({
        event: "pull_request_record_failed",
        msg: "pull_request record failed — webhook response unaffected",
      });
    }
  }
  bookkeepingEvents.push({
    event: "last_webhook_touch_failed",
    msg: "last_webhook_at touch failed — webhook response unaffected",
  });
  const installation =
    settled.kind === "job"
      ? {
          appId: row.id,
          installationId: settled.payload.installation_id,
          accountLogin: settled.installationAccount,
          authoritative: settled.accountAuthoritative,
        }
      : settled.kind === "installation"
        ? {
            appId: row.id,
            installationId: settled.installationId,
            accountLogin: settled.accountLogin,
            authoritative: settled.accountAuthoritative,
          }
        : null;
  if (installation !== null) {
    bookkeepingEvents.push({
      event: "installation_upsert_failed",
      msg: "installation upsert failed — webhook response and enqueue unaffected",
    });
  }

  try {
    await appsStore.recordWebhookBookkeeping({ delivery: deliveryRecord, pullRequest, installation });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    for (const entry of bookkeepingEvents) webhookWarn(entry.event, detail, entry.msg);
  }

  if (settled.kind === "ignore") {
    return c.text("ignored", 200);
  }

  if (settled.kind === "installation") {
    return c.text("accepted", 200);
  }

  if (settled.kind === "installation_removed") {
    try {
      await appsStore.markInstallationRemoved(row.id, settled.installationId);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      webhookWarn(
        "installation_remove_failed",
        detail,
        "installation removal stamp failed — webhook response and enqueue unaffected",
      );
    }
    return c.text("accepted", 200);
  }

  if (settled.kind === "pr-closed") {
    try {
      if (c.env.PR_COORDINATOR !== undefined) {
        // Loaded on demand: the coordinator module links cloudflare:workers.
        const { coordinatorOf } = await import("../pipeline/pr-coordinator");
        const coordinator = coordinatorOf(c.env, {
          installation_id: settled.installationId,
          owner: settled.owner,
          repo: settled.repo,
          pr_number: settled.prNumber,
        }) as { prClosed(): Promise<void> } | null;
        await coordinator?.prClosed();
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      webhookWarn(
        "coordinator_pr_closed_failed",
        detail,
        "coordinator prClosed failed — webhook response unaffected",
      );
    }
    return c.text("ignored", 200);
  }

  if (paused) {
    webhookInfo(
      "review_paused",
      webhookRef,
      "per-App webhook ignored with 2xx — app review paused (zero enqueue)",
    );
    return c.text("ignored", 200);
  }
  if (!reviewGlobal) {
    webhookInfo(
      "review_global_off",
      webhookRef,
      "per-App webhook ignored with 2xx — review_global flag off (zero enqueue)",
    );
    return c.text("ignored", 200);
  }
  const skipSettlement = refusalSkipSettlement({ db, target: target! });
  const selectedBotIdOrRefused = selectedBotId;
  // ONE payload identity for the rerun guard and admission: the guard's
  // abandonment read must name the same delivery admission does, so `botRef`,
  // `targetId` and the delivery header are stamped before either looks it up.
  const jobPayload: ReviewJobPayload = {
    ...settled.payload,
    botRef: { appId: row.id, botId: selectedBotIdOrRefused ?? row.id },
    targetId: target!.id,
    // The STABLE ingress identity: GitHub's delivery header is the same value on
    // every redelivery of one event, so admission (`deliveryKeyOf`), the queued
    // handoff and the abandonment all name the same delivery. A random id here
    // would be generated after admission had already looked the delivery up.
    // Non-webhook callers keep the hook's UUID fallback (below).
    attachDeliveryId: githubDeliveryId ?? undefined,
  };
  const rerunDeliveryKey =
    outcome.kind === "check_rerun" && githubDeliveryId !== null
      ? `check-rerun-delivery:${row.github_app_id}:${githubDeliveryId}`
      : null;
  // Admission runs on the delivery's ADMITTED identity. For a rerun redelivery
  // the marker is authoritative: the request resolves its head again, and a
  // watermark fault/advance would otherwise name another delivery (F-021).
  let admittedPayload: ReviewJobPayload = jobPayload;
  if (rerunDeliveryKey !== null) {
    let raw: string | null;
    try {
      raw = await c.env.IDEMPOTENCY_KV.get(rerunDeliveryKey);
    } catch (err) {
      webhookWarn(
        "check_rerun_marker_read_failed",
        `${webhookRef} delivery=${githubDeliveryId} detail=${err instanceof Error ? err.message : String(err)}`,
        "rerun redelivery marker read failed — answering 503 so the delivery is retried; nothing was sent",
      );
      return c.text("admission fault — redeliver this event", 503);
    }
    if (raw !== null) {
      const admitted = admittedRerunPayload(raw);
      if (admitted !== null) {
        // The marker names the ADMITTED delivery; the current request supplies
        // the execution policy. Any identity field that disagrees means the
        // marker does not describe this delivery, so nothing may be sent.
        const currentBot = jobPayload.botRef;
        if (
          admitted.installation_id !== jobPayload.installation_id ||
          admitted.owner !== jobPayload.owner ||
          admitted.repo !== jobPayload.repo ||
          admitted.pr_number !== jobPayload.pr_number ||
          admitted.botRef.appId !== currentBot.appId ||
          admitted.targetId !== jobPayload.targetId ||
          // A replay may reuse the stored id only when it IS this event's id;
          // a mismatched id names another rerun's claim key (F-025).
          admitted.rerun_check_run_id !== jobPayload.rerun_check_run_id
        ) {
          webhookWarn(
            "check_rerun_scope_mismatch",
            `${webhookRef} delivery=${githubDeliveryId}`,
            "rerun redelivery marker names another delivery scope — answering 503; nothing was sent",
          );
          return c.text("admission fault — redeliver this event", 503);
        }
        // Keep the admitted head/attachment identity (F-021) but execute with
        // the bot selected for THIS redelivery: `botId` is not part of the
        // delivery key, so the replacement still claims the admitted delivery.
        admittedPayload = {
          ...admitted,
          botRef: { appId: admitted.botRef.appId, botId: currentBot.botId },
        };
        // ONE abandonment read for the admitted delivery. A fault cannot prove
        // health, so the request is retried instead of falling through to a
        // second read that could find no row and send a duplicate (F-022).
        let abandoned: boolean;
        try {
          abandoned = await hasSettlementAbandonment(db, deliveryKeyOf(admitted));
        } catch (err) {
          webhookWarn(
            "check_rerun_abandonment_read_failed",
            `${webhookRef} delivery=${githubDeliveryId} detail=${err instanceof Error ? err.message : String(err)}`,
            "rerun redelivery abandonment read failed — answering 503; nothing was sent",
          );
          return c.text("admission fault — redeliver this event", 503);
        }
        if (!abandoned) {
          webhookInfo(
            "check_rerun_redelivery",
            `${webhookRef} delivery=${githubDeliveryId}`,
            "GitHub redelivered a rerequested check run already accepted — no second enqueue",
          );
          return c.text("ignored", 200);
        }
        webhookInfo(
          "check_rerun_recovery",
          `${webhookRef} delivery=${githubDeliveryId}`,
          "redelivered rerequested check run was abandoned — re-admitting its originally admitted delivery identity",
        );
      } else if (raw === "1") {
        // The LEGACY marker (the pre-versioning bare "1") cannot name the
        // admitted identity, so it may only use the current request's key. A
        // successful positive lookup can skip a healthy duplicate; a fault
        // proves nothing and must be retried, never handed to admission where a
        // second successful read could send the original payload again (F-022).
        try {
          if (!(await hasSettlementAbandonment(db, deliveryKeyOf(jobPayload)))) {
            webhookInfo(
              "check_rerun_redelivery",
              `${webhookRef} delivery=${githubDeliveryId}`,
              "GitHub redelivered a rerequested check run already accepted — no second enqueue",
            );
            return c.text("ignored", 200);
          }
        } catch (err) {
          webhookWarn(
            "check_rerun_abandonment_read_failed",
            `${webhookRef} delivery=${githubDeliveryId} detail=${err instanceof Error ? err.message : String(err)}`,
            "legacy rerun redelivery abandonment read failed — answering 503; nothing was sent",
          );
          return c.text("admission fault — redeliver this event", 503);
        }
      } else {
        // A versioned marker this build cannot read proves nothing about the
        // delivery's health: never skip on it and never enqueue the original
        // payload again.
        webhookWarn(
          "check_rerun_marker_unreadable",
          `${webhookRef} delivery=${githubDeliveryId}`,
          "rerun redelivery marker is unreadable — answering 503 so the delivery is re-admitted; nothing was sent",
        );
        return c.text("admission fault — redeliver this event", 503);
      }
    }
  }
  const handleOutcome = await handleReviewJob(
    admittedPayload,
    {
    env: {
      IDEMPOTENCY_KV: c.env.IDEMPOTENCY_KV,
      REVIEW_QUEUE: c.env.REVIEW_QUEUE,
      PR_COORDINATOR: c.env.PR_COORDINATOR,
      DB: db,
    },
    log: defaultLog,
    githubDeliveryId: githubDeliveryId ?? undefined,
    waitUntil,
    beforeEnqueue: async (payload) => {
      const attachDeliveryId = payload.attachDeliveryId ?? crypto.randomUUID();
      const attach = attachCheckOnAcceptance({ db, env: c.env, row, payload, deliveryId: attachDeliveryId });
      const headSha = payload.head_sha;
      const work =
        refusal === null || headSha === null
          ? attach
          : settleRefusedAfterAttach({
              attach,
              settle: () =>
                skipSettlement.settleSkipped({
                  scope: {
                    appId: row.id,
                    installationId: payload.installation_id,
                    owner: payload.owner,
                    repo: payload.repo,
                    prNumber: payload.pr_number,
                  },
                  headSha,
                  triggeredBy: payload.triggered_by,
                  action: payload.action,
                  rerunCheckRunId: payload.rerun_check_run_id,
                  rerunRequestId: payload.rerun_request_id,
                  attachDeliveryId,
                  reason: deliveryRefusalReason(refusal),
                }),
              warn: (detail) =>
                webhookWarn(
                  "check_skip_settle_failed",
                  redactSecrets(detail),
                  "check skip settlement failed — the run is left to the reconciler",
                ),
            });
      try {
        waitUntil?.(work);
      } catch {
        void work;
      }
      await withinBudget(attach, CHECK_ATTACH_INLINE_BUDGET_MS);
      return { ...payload, attachDeliveryId };
    },
  }, refusal);
  if (handleOutcome.kind === "retry") {
    webhookWarn(
      "admission_retry",
      `${webhookRef} delivery=${githubDeliveryId} reason=${handleOutcome.reason}`,
      "admission could not settle the delivery's identity — answering 503 so GitHub's manual redelivery retries it; nothing was sent",
    );
    return c.text("admission fault — redeliver this event", 503);
  }
  if (handleOutcome.kind === "enqueued" && rerunDeliveryKey !== null) {
    try {
      await c.env.IDEMPOTENCY_KV.put(
        rerunDeliveryKey,
        JSON.stringify({ v: RERUN_MARKER_VERSION, payload: handleOutcome.payload }),
        { expirationTtl: IDEMPOTENCY_SECONDS },
      );
    } catch (err) {
      webhookWarn(
        "check_rerun_redelivery_write_failed",
        `${webhookRef} delivery=${githubDeliveryId} detail=${err instanceof Error ? err.message : String(err)}`,
        "rerun redelivery guard write failed — a redelivery may enqueue again",
      );
    }
  }
  return c.text("accepted", 200);
});

const saasApp = new Hono<{ Bindings: Env }>()
  .route("/", app)
  .route("/_internal_admin", adminApp);

/**
 * The Check lane's own cron expression (spec §7.11.2): every minute. It runs
 * `reconcileReviewChecks` alone — the sweep and the publication reconciler
 * stay on their fifteen-minute cadence.
 */
export const CHECK_RECOVERY_CRON = "* * * * *";

/**
 * Apply the deferred billing events that have come due. SaaS only: a
 * self-hosted deployment has no billing inbox, and the free workspace never
 * needs one.
 *
 * ONE scan per tick, capped at `BILLING_DUE_ROW_CAP` rows: a backlog drains
 * across ticks, and a row whose application keeps failing is retried on a
 * later tick rather than being re-scanned in the same invocation. A failure is
 * logged and swallowed — the rows keep their `applied_at` unset.
 */
async function reconcileDueBillingEvents(db: D1Database): Promise<void> {
  const result = await applyDueBillingEvents(db, new Date(), BILLING_DUE_ROW_CAP);
  if (result.examined === 0) return;
  if (result.examined === BILLING_DUE_ROW_CAP) {
    defaultSweepLog.warn(
      {
        event: "ops_billing_due_reconcile_capped",
        detail: `row cap ${BILLING_DUE_ROW_CAP} reached — the next tick continues`,
      },
      "deferred billing events remain due past the row cap",
    );
  }
  defaultSweepLog.info?.(
    { event: "ops_billing_due_reconcile", ...result },
    "deferred billing events reconciled",
  );
}

async function runCheckReconcileStage(
  env: ScheduledEnv,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  try {
    await reconcileReviewChecks(env, waitUntil === undefined ? {} : { waitUntil });
  } catch (error) {
    defaultSweepLog.warn(
      {
        event: "ops_check_reconcile_failed",
        detail: redactSecrets(error instanceof Error ? error.message : String(error)),
      },
      "check reconcile failed",
    );
  }
}

type ReviewQueueEnv = Env & PipelineEnv & { REVIEW_WORKFLOW?: Workflow<AttemptRef> };

type ReviewQueueConsumerModule = Pick<
  typeof ConsumerModule,
  | "createReviewConsumer"
  | "createWorkflowInstance"
  | "createProcessDeps"
  | "deferMaintenanceBatch"
  | "settleHaltedBatch"
>;

/**
 * ONE queue batch, end to end: the shared run state, then the consumer through
 * the Workflow starter.
 *
 * The state is `reviewRunState` — the SAME derivation the operator answer
 * reads, so the console and the queue can never name different causes for the
 * same deployment. Two answers halt the batch visibly (`settleHaltedBatch`,
 * each with its own failure code and Check settlement) and one is a read FAULT:
 * nothing routes and nothing is fabricated as a pause, so the batch throws and
 * the queue redelivers it instead of dropping reviews.
 *
 * The consumer is a LOADER parameter (defaulting to the dynamic import) so a
 * test can drive this wiring with a fake module instead of stubbing
 * `src/pipeline/consumer` process-wide — `mock.module` cannot be undone in Bun
 * (measured: neither `mock.restore()` nor re-mocking restores the real one), so
 * a stub here would leak into every later file that imports the consumer.
 */
export async function runReviewQueueBatch(
  batch: MessageBatch<ReviewJobPayload>,
  env: ReviewQueueEnv,
  ctx: ExecutionContext,
  loadConsumer: () => Promise<ReviewQueueConsumerModule> = () => import("../pipeline/consumer"),
): Promise<void> {
  const run = await reviewRunState(env.DB);
  if (run.state === "running") {
    const { createReviewConsumer, createWorkflowInstance } = await loadConsumer();
    const workflow = env.REVIEW_WORKFLOW;
    if (workflow === undefined) {
      throw new Error("REVIEW_WORKFLOW binding is not configured — the review route cannot create an attempt");
    }
    await createReviewConsumer(
      env,
      undefined,
      {},
      { waitUntil: (promise) => ctx.waitUntil(promise) },
      (_deps, ref) => createWorkflowInstance(workflow, ref),
    )(batch);
    return;
  }
  const gate = run.gate;
  const fields = {
    event: "review_route_gate_closed",
    answer: run.state,
    review_route_workflow: gate.mode,
    gate_saved: gate.saved,
    gate_degraded: gate.degraded,
    gate_reason: gate.reason ?? null,
    gate_rejected: gate.rejected ?? null,
    platform_enabled: run.platform.enabled,
    platform_unreadable: run.platform.unreadable,
    batch_messages: batch.messages.length,
  };
  if (run.state === "unreadable-state") {
    const source = run.unreadableSource ?? "gate";
    console.warn(
      JSON.stringify({
        ...fields,
        unreadable_source: source,
        msg: "review run state could not be read — fail-closed: nothing routed, nothing settled, the batch is redelivered",
      }),
    );
    const retryable =
      batch.messages.length > 0 &&
      batch.messages.every(
        (message) => typeof message.retry === "function" && message.attempts < QUEUE_MAX_ATTEMPTS,
      );
    if (retryable) {
      for (const message of batch.messages) message.retry({ delaySeconds: 15 });
      console.log(
        JSON.stringify({
          ...fields,
          event: "review_queue_state_retry",
          unreadable_source: source,
          batch_messages: batch.messages.length,
          retry_delay_s: 15,
          msg: "review run state could not be read — fail-closed: nothing routed, nothing settled, every message is explicitly retried",
        }),
      );
      return;
    }
    throw new Error(
      source === "platform"
        ? "the platform review switch is unreadable — the batch is redelivered"
        : source === "maintenance"
          ? "the maintenance window is unreadable — the batch is redelivered"
          : `the review route gate is unreadable (${gate.reason ?? "unknown"}) — the batch is redelivered`,
    );
  }
  const consumer = await loadConsumer();
  const background = { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) };
  if (run.state === "paused-maintenance") {
    await consumer.deferMaintenanceBatch(batch, consumer.createProcessDeps(env, undefined, {}, background), undefined);
    return;
  }
  if (maintenanceClosed(await getMaintenanceMode(env.DB))) {
    await consumer.deferMaintenanceBatch(batch, consumer.createProcessDeps(env, undefined, {}, background), run.state);
    return;
  }
  if (run.state === "paused-platform") {
    await consumer.settleHaltedBatch(batch, env, run.state, undefined, {}, background);
    return;
  }
  console.log(
    JSON.stringify({
      ...fields,
      msg: `review route is closed (${REVIEW_ROUTE_WORKFLOW_KEY}) — every delivery in this batch is settled with a durable failure row and acked`,
    }),
  );
  await consumer.settleHaltedBatch(batch, env, run.state, undefined, {}, background);
}

export default {
  fetch: (request: Request, env: Env, ctx?: ExecutionContext): Response | Promise<Response> =>
    (env.DEPLOYMENT_MODE === "saas" ? saasApp : app).fetch(request, env, ctx),
  async queue(batch: MessageBatch<ReviewJobPayload>, env: ReviewQueueEnv, ctx: ExecutionContext): Promise<void> {
    await runReviewQueueBatch(batch, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: ScheduledEnv, ctx: ExecutionContext): Promise<void> {
    const waitUntil = (promise: Promise<unknown>): void => ctx.waitUntil?.(promise);
    if (env.DB) {
      const maintenance = await getMaintenanceMode(env.DB);
      if (maintenanceClosed(maintenance)) {
        defaultSweepLog.warn(
          { event: "maintenance_skip", detail: `cron=${controller.cron}` },
          "cron invocation skipped — the platform is in its maintenance window",
        );
        return;
      }
    }
    const db = env.DB;
    if (db !== undefined && (env as Env).DEPLOYMENT_MODE === "saas") {
      try {
        await materializeCatalogForActiveQuota(db, new Date());
      } catch {
        // A materialization fault can carry SQL text or tenant identifiers in
        // its driver message; log only a closed reason code. Never throw out of
        // lane: the Check lane and every sibling cron lane must still run.
        writeWorkerLog(
          "warn",
          { event: "ops_catalog_crossing_failed", detail: "catalog crossing failed" },
          "catalog crossing failed",
        );
      }
    }
    if (controller.cron === CHECK_RECOVERY_CRON) {
      await runCheckReconcileStage(env, waitUntil);
      return;
    }
    if (db === undefined) {
      defaultSweepLog.warn(
        { event: "ops_sweep_db_unbound", detail: "DB binding missing — sweep skipped" },
        "ops sweep skipped",
      );
      return;
    }
    if ((env as Env).DEPLOYMENT_MODE === "saas") {
      try {
        await reconcileDueBillingEvents(db);
      } catch {
        // A scan fault can carry SQL text or tenant identifiers in its driver
        // message; log only a closed reason code. Error level is what native
        // Cloudflare Observability / Issues capture. Never throw out of lane:
        // the sibling cron lanes below must still run.
        writeWorkerLog(
          "error",
          { event: "ops_billing_due_reconcile_failed", detail: "due-event scan failed" },
          "deferred billing reconciliation failed",
        );
      }
    }
    try {
      await runSweep(db, {
        alertUrl: env.ALERT_WEBHOOK_URL,
        queue: env.REVIEW_QUEUE,
        mode: (env as Env).DEPLOYMENT_MODE === "saas" ? "saas" : "self-hosted",
        // A missing producer binding turns the review-result signal lane off:
        // the deployment still works and the outbox rows accumulate harmlessly.
        ...(env.REVIEW_SIGNAL_QUEUE !== undefined
          ? { signal: { queue: env.REVIEW_SIGNAL_QUEUE } }
          : {}),
      });
    } catch (error) {
      defaultSweepLog.warn(
        {
          event: "ops_sweep_failed",
          detail: redactSecrets(error instanceof Error ? error.message : String(error)),
        },
        "ops sweep failed",
      );
    }
    try {
      await reconcileReviewLifecycle(env, { waitUntil });
    } catch (error) {
      defaultSweepLog.warn(
        {
          event: "ops_lifecycle_reconcile_failed",
          detail: redactSecrets(error instanceof Error ? error.message : String(error)),
        },
        "lifecycle reconcile failed",
      );
    }
    try {
      const routeKv = (env as Env).IDEMPOTENCY_KV;
      await reconcileReviewRoute({
        DB: db,
        REVIEW_QUEUE: env.REVIEW_QUEUE,
        IDEMPOTENCY_KV: routeKv,
        log: defaultSweepLog,
        waitUntil,
        // The persisted-adoption lane needs the same pipeline bindings the
        // consumer uses; it builds its own deps and never prepares or pays.
        pipeline: env as never,
      });
    } catch (error) {
      defaultSweepLog.warn(
        {
          event: "ops_route_reconcile_failed",
          detail: redactSecrets(error instanceof Error ? error.message : String(error)),
        },
        "route handoff reconcile failed",
      );
    }
    try {
      await pruneAttemptEvents(db, Date.now());
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "ops_attempt_log_prune_failed",
          detail: redactSecrets(error instanceof Error ? error.message : String(error)),
          msg: "attempt log prune failed — the retention lane retries on the next pass",
        }),
      );
    }
  },
};
