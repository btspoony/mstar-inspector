
import type { CiStatus, CustomProviderDeclaration, ReviewLevel } from "../../packages/shared/src/runtime";
import { APPLIED_MODEL_MAX_CHARS, APPLIED_MODEL_PATH, APPLIED_MODEL_PATTERN } from "../../packages/shared/src/runtime";
import { validateTokenUsageDoc, type TokenUsageBucket, type TokenUsageDoc } from "../../packages/shared/src/token-usage-wire";
import type { FailureCode } from "../contracts/failure-codes";
import type { AttemptEventInput } from "../contracts/log-event";
import type { ReviewJobPayload } from "../contracts/review-job";
import {
  createAppConfigStore,
  providerKeyId,
  type AppConfigD1,
  type CustomProviderConsumerConfig,
  type CustomProviderModelMeta,
  type CustomProviderModelsMeta,
} from "../dashboard/app-config-store";
import { createReviewBotsStore } from "../dashboard/apps-store";
import { readBotSetupReadiness } from "../dashboard/bot-setup-readiness";
import type { ReviewTargetRow } from "../dashboard/targets-store";
import type { DashboardD1 } from "../dashboard/users";
import { getSandboxImage } from "../contracts/sandbox-images";
import { createSecretbox } from "../dashboard/secretbox";
import { hasUsageEventForAttempt } from "../store/usage-store";
import { idemKey, manualRerunIdemKey } from "../contracts/idem";
import type { GitOpsCommands } from "./gitops";
import { catalogLimitsFor } from "../contracts/provider-catalog-limits";
import { resolveModelSize } from "../contracts/provider-models";
import {
  encodeCapabilityPayload,
  encodeCredentialPayload,
  type CredentialPools,
} from "../../packages/shared/src/credential-payload";
import {
  mintCapabilityToken,
  type CapabilityRecord,
  type FallbackPlan,
  type FallbackPlanBot,
  type FrozenCustomProvider,
  type FrozenCustomProviderModelMeta,
  type ProxyAliasRecord,
  type ProxyProviderRecord,
} from "../../packages/shared/src/capability-token";
import {
  fallbackProviderAlias,
  LLM_PROXY_HOST,
  proxyBaseUrl,
} from "../../packages/shared/src/provider-auth";
import type {
  ModelsProxyAliasModel,
  ModelsProxyAliasProvider,
} from "../../packages/runner/src/models-synthesis";
import { validateUpstreamBaseUrl } from "../../packages/shared/src/upstream-url";
import {
  PRIOR_FINDING_NOTE_MAX_CHARS,
  PRIOR_FINDING_TITLE_MAX_CHARS,
  type PriorFinding,
} from "../../packages/shared/src/prior-findings-wire";
import type { LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";
import { buildPoolManifest } from "../../packages/shared/src/pool-manifest";
import { getLlmProxyEnabled, getLlmProxyPolicy } from "../dashboard/runtime-config-store";
import {
  readChain,
  selectReviewBotChain,
  type ChainBot,
  type RelayRefusal,
} from "../worker/select-review-bot";
import {
  LEGACY_BUILTIN_RUNTIME_IDS,
  PROVIDER_CATALOG,
  PROVIDER_RUNTIME_IDS,
  providerEnvName,
  runtimeProviderId,
} from "./provider-catalog";
import { redactDocument, redactExactSecrets, redactReviewOutput, redactReviewOutputExact, redactSecrets } from "./redact";
import {
  EXEC_TIMEOUT_GIT_MS,
  POST_RUNNER_READ_TIMEOUT_MS,
  RUNNER_DOCUMENT_MAX_BYTES,
  STEP_RESULT_MAX_BYTES,
  STEP_RESULT_SAFETY_BYTES,
  type RunnerBudgetAnchor,
} from "../review-budget";
import type { FailureStage } from "../store/failure-store";
import type { D1Like, D1StatementLike } from "../store/types";
import {
  attemptKey,
  deferCheckForPendingPublication,
  deferCheckRecovery,
  type Lease as CheckLease,
} from "../store/review-checks";
import {
  capFindings,
  clampFindingSizes,
  dropRedactedSuggestions,
  parseBudgetExhaustedSignal,
  parseReviewOutput,
  type BudgetExhaustedOutcome,
} from "../review/schema";
import {
  isRecheckStatusReason,
  RECHECK_OUTPUT_PATH,
  RECHECK_STATUS_ERROR_MAX_CHARS,
  validateRecheckDoc,
  validateRecheckHeadCatalog,
  validateRecheckStructure,
  type RecheckDoc,
  type RecheckInput,
  type RecheckStatus,
} from "../../packages/shared/src/recheck-wire";
import {
  REPORT_OUTPUT_PATH,
  validateReportDoc,
  type PrContext,
  type ReportDoc,
} from "../../packages/shared/src/report-wire";
import { assertSandboxGrant, type ReviewCommenter } from "./comment";
import {
  BOUNDED_READ_ABSENT_FLAG,
  buildGitOpsCommands,
  CLONE_DIR,
  DIFF_PATH,
  gitTransportEnv,
  readRecheckCommand,
  readRecheckHeadCatalogCommand,
  readRecheckStatusCommand,
  readReportCommand,
  readTokenUsageCommand,
  processResultReadCommand,
  processResultReadDiagnosticCommand,
  RUNNER_INPUT_PATH,
  RUNNER_PATH,
  runnerCommand,
} from "./gitops";
import { tokenUsageStatements, type ReviewTokenUsageWrite } from "../store/token-usage-store";
import {
  isSandboxTeardownObservation,
  sandboxTeardownObservation,
  type SandboxObservation,
  type SandboxStopReason,
  type SandboxTeardownObservation,
} from "./sandbox-observation";
import {
  type DestroyOutcome,
  type DetachedStart,
  type ExecObserve,
  type MarkedRun,
  type RetentionProof,
  type ReviewSandbox,
} from "./sandbox";
import {
  enqueueSandboxDiagnostics,
  observeSandbox,
  type SandboxObserve,
} from "./sandbox-observer";
import { constantCause, execCause, execSensitiveValues } from "./sandbox-errors";
import type { ShellCommand } from "./shell-command";
import { describeStoredReviewInput } from "../store/review-input-store";
import { readInputAdmission } from "../store/review-route-store";
import { redactReviewInputUrls, reviewInputUrlExpirySeconds, reviewInputUrlSigner } from "../store/review-input-url";
import type { ReviewInputUrlSigner } from "../store/review-input-url";
import type {
  ArtifactRef,
  PreparedAttempt,
  ReviewExecutionSummary,
} from "./review-attempt-execution";
import type { ReviewPolicyInput } from "../../packages/shared/src/review-rules";

/**
 * The attempt token's exact bytes: literal prefix, lowercase attempt id, one
 * LF. It identifies the attempt and nothing else — no credential, no host, no
 * checkout fact — so it can be read back from the container and compared
 * verbatim.
 *
 * It proves "this container is the one this attempt wrote" and nothing more: it
 * cannot stop a REPLAYED prepare from stamping a replacement container, because
 * an exclusive create protects an existing file, not an absent one. That half
 * is the durable first-provisioning claim in the attempt's own row; until that
 * row exists, no recovery path may be enabled, and none is wired here.
 *
 * An unproven container is never destroyed: no counter, elapsed time or lost
 * reply proves a paid child stopped, so it is left to the platform. Its
 * absolute lifetime is UNVERIFIED — the configured inactivity timeout is not
 * evidence of a hard reclamation bound (a still-active process or a stalled
 * destroy RPC is not shown to be bounded by idleness). The leftover is accepted
 * on that unverified footing, and nothing may "clean up" an unproven attempt —
 * not a recovery path, not a reconciler, not a later same-name call.
 */
export function attemptMarker(attemptId: string): string {
  return `mstar.review-attempt/v1:${attemptId.toLowerCase()}\n`;
}

/**
 * The container one attempt owns. The id derives only from the attempt, so two
 * attempts can never address the same container and a later step (or a
 * recovery run) can address the one that holds the prepared checkout.
 */
export function attemptSandboxId(attemptId: string): string {
  return `review-${attemptId.toLowerCase()}`;
}

/**
 * THE container handle. It exists only after the attempt's provisioning row
 * does (migration 0090): `claimReviewAttempt` is the one writer that mints the
 * id and this is the one reader a caller may use, so a start path cannot reach
 * `ensureRunning` for an attempt the database has not heard of. A caller that
 * asks for a handle without that row is told so instead of being handed one
 * (this is the enforcement behind "no row means no container", not a note).
 */
export async function reviewAttemptSandbox(
  deps: {
    env: { SANDBOX: unknown; DB: D1Like };
    getSandbox: (binding: unknown, id: string) => Promise<ReviewSandbox>;
  },
  attemptId: string,
  observe?: SandboxObserve,
): Promise<ReviewSandbox> {
  const activation = await readAttemptActivation(deps.env.DB, attemptId);
  if (activation === null || !activation.activated) {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: it has not won the activation transition, so no container may be addressed for it`,
      "review.container.unavailable",
    );
  }
  if (activation.revoked) {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: a successor revoked it, so nothing may start for it again`,
      "review.container.retired",
    );
  }
  if (activation.sandboxId === null) {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: its provisioning row carries no minted container id`,
      "review.container.unavailable",
    );
  }
  try {
    const handle = await deps.getSandbox(deps.env.SANDBOX, activation.sandboxId);
    return observe === undefined ? handle : observeSandbox(handle, observe);
  } catch (err) {
    const detail = redactSecrets(err instanceof Error ? err.message : String(err));
    throw new AttemptUnknownError(
      `attempt ${attemptId}: its container handle could not be resolved (${detail}) — the container's state is unknown`,
      "review.container.unavailable",
    );
  }
}

/** One attempt's activation state, as the provisioning row records it. */
export type AttemptActivation = {
  sandboxId: string | null;
  activated: boolean;
  revoked: boolean;
  /** The attempt's result is durable in D1; no container state can change it. */
  persisted: boolean;
};

/**
 * The attempt's activation state, or null when it never claimed a provisioning
 * row. A REJECTED read is not a state: it throws `AttemptUnknownError` at this
 * one reader, so no caller can mistake a read fault for "not activated" — that
 * mistake would conclude the Check, destroy the container and release capacity
 * on evidence nobody observed.
 */
export async function readAttemptActivation(db: D1Like, attemptId: string): Promise<AttemptActivation | null> {
  let row: {
    sandbox_id: string | null;
    activated_ms: number | null;
    revoked_ms: number | null;
    state: string;
  } | null;
  try {
    row = await db
      .prepare(`SELECT sandbox_id, activated_ms, revoked_ms, state FROM review_launches WHERE attempt_id = ?`)
      .bind(attemptId)
      .first<{ sandbox_id: string | null; activated_ms: number | null; revoked_ms: number | null; state: string }>();
  } catch (err) {
    const detail = redactSecrets(err instanceof Error ? err.message : String(err));
    throw new AttemptUnknownError(
      `attempt ${attemptId}: its activation could not be read (${detail}) — nothing may be concluded about its container`,
      "review.container.unavailable",
    );
  }
  if (row === null) return null;
  return {
    sandboxId: row.sandbox_id,
    activated: row.activated_ms !== null,
    revoked: row.revoked_ms !== null,
    persisted: row.state === "persisted",
  };
}

/**
 * The successor's claim over an attempt that never activated. ONE guarded
 * write: it INSERTS the row (which is the claim when there is none) or revokes
 * one that was never activated, and it refuses a row that activated — that is
 * the case where only the container itself can say whether anything runs.
 *
 * `true` means this caller now holds the fact "no container could ever have
 * been created for that attempt", which is the ONLY way capacity and the PR
 * move without observing the container.
 */
export async function claimUnactivatedAttempt(db: D1Like, attemptId: string, nowMs: number): Promise<boolean> {
  const written = await db
    .prepare(
      `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, abandoned_at_ms, sandbox_id, revoked_ms)
       VALUES (?, 'abandoned', ?, ?, ?, ?)
       ON CONFLICT (attempt_id) DO UPDATE
          SET revoked_ms = excluded.revoked_ms
        WHERE review_launches.activated_ms IS NULL AND review_launches.revoked_ms IS NULL`,
    )
    .bind(attemptId, nowMs, nowMs, attemptSandboxId(attemptId), nowMs)
    .run();
  return written.meta.changes === 1;
}

/**
 * Record a revocation that the attempt's OWN container already proved
 * (`revoke()` answered not-running). The write is not assumed: the caller gets
 * `true` only when the row now reads revoked, so a failed or lost write keeps
 * the takeover from proceeding.
 */
export async function markAttemptRevoked(db: D1Like, attemptId: string, nowMs: number): Promise<boolean> {
  await db
    .prepare(`UPDATE review_launches SET revoked_ms = ? WHERE attempt_id = ? AND revoked_ms IS NULL`)
    .bind(nowMs, attemptId)
    .run();
  return (await readAttemptActivation(db, attemptId))?.revoked === true;
}

/**
 * The attempt's container could not be proven to be the one this attempt
 * prepared, or its state could not be read at all. Nothing paid ran on that
 * evidence; the outcome is `unknown` — neither a failure nor a success.
 */
export class AttemptUnknownError extends Error {
  /**
   * Optional teardown evidence the throw site itself observed. Own serializable
   * properties so a rebuilt error still carries them; absent for the throw
   * sites that never probed the process.
   */
  readonly observation?: SandboxTeardownObservation | null;
  readonly stopReason?: SandboxStopReason;
  /**
   * The operator-facing code the throw site knows to be true — never inferred
   * from the phase or the message later.
   *
   * `cause` is the bounded evidence the sandbox boundary handed back for an
   * unobservable paid step (error name, message, elapsed time). It is evidence
   * only: nothing classifies on it, and the settlement branch never reads it.
   */
  constructor(
    message: string,
    readonly code: FailureCode,
    readonly cause?: string,
    evidence?: { observation?: SandboxTeardownObservation | null; stopReason?: SandboxStopReason },
  ) {
    super(message);
    this.name = "AttemptUnknownError";
    this.observation = evidence?.observation;
    this.stopReason = evidence?.stopReason;
  }
}

/**
 * The PAID exec was issued by THIS invocation and its reply was lost, so the
 * child may still be running on a container nobody can read. This is the one
 * originating reply-loss that authorises a forced stop. Other
 * `review.paid.reply_lost` throws — a launch-fence store fault, a concurrent
 * invocation's already-launched refusal, or a replay fence — may still have an
 * active owner on the container, so they keep the retention veto (I-000913).
 */
export class PaidExecReplyLostError extends AttemptUnknownError {
  constructor(
    message: string,
    cause?: string,
    evidence?: { observation?: SandboxTeardownObservation | null; stopReason?: SandboxStopReason },
  ) {
    super(message, "review.paid.reply_lost", cause, {
      observation: evidence?.observation ?? null,
      stopReason: evidence?.stopReason ?? "unavailable",
    });
    this.name = "PaidExecReplyLostError";
  }
}

/**
 * The slot could not be provisioned inside the caller's absolute deadline
 * (start, inactivity setting or marker write did not answer). TRANSIENT: the
 * next entry re-provisions from scratch, because the D1 row still proves no
 * paid step was sent.
 */
export class ContainerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContainerUnavailableError";
  }
}

/**
 * The slot is not running. TRANSIENT: only `provision` may start a container,
 * so the retry re-provisions rather than reviving this handle. Declared in the
 * dependency-free `./sandbox-errors` leaf and re-exported here, so a consumer
 * that only classifies outcomes never links the container binding.
 */
export { ContainerNotRunningError } from "./sandbox-errors";

/**
 * This repository's per-App review configuration could not be resolved, so the
 * attempt cannot pay. TERMINAL and operator-actionable: a retry changes
 * nothing until someone fixes the App.
 */
export class ConfigUnresolvedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigUnresolvedError";
  }
}

/**
 * The slot is retired: the durable fence says nothing may ever start here
 * again. TERMINAL — retrying it only burns the step's retry budget.
 */
export class AttemptRetiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttemptRetiredError";
  }
}

/**
 * The slot stopped or was replaced BEFORE the paid step was sent. TERMINAL but
 * free: the D1 row still proves no paid work, so nothing was charged and a new
 * attempt may run.
 */
export class ContainerLostBeforePaidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContainerLostBeforePaidError";
  }
}

/**
 * The slot stopped or was replaced AFTER the launch row moved to `launched`.
 * The paid exec was never issued (the marker proof precedes it), so this is a
 * confirmed no-result — never a lost reply. The row is moved to `failed` before
 * this is thrown.
 */
export class ContainerLostAfterClaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContainerLostAfterClaimError";
  }
}

/**
 * The container refused to start a process because the attempt's absolute
 * deadline (less the kill grace) was already gone when the request reached it.
 * NOTHING ran, so this is a CONFIRMED cap stop — never `unknown` (which would
 * hold the container and capacity) and never a lost reply.
 */
export class ExecDeadlineRefusedError extends Error {
  constructor(readonly remainingMs: number) {
    super(`the exec deadline was spent before the process started (${remainingMs}ms left)`);
    this.name = "ExecDeadlineRefusedError";
  }
}

/**
 * Destroy the attempt's container ONLY after proving it is still the one this
 * attempt prepared AND that the caller may destroy it (the result is durable,
 * or no paid work started). `destroyed` and `stopped` both end the slot (both
 * fence it); `unknown` destroys nothing, so a replacement incarnation is never
 * torn down and a running paid command never loses its only copy.
 */
export async function discardReviewAttempt(
  sandbox: ReviewSandbox,
  attemptId: string,
  retention: RetentionProof,
): Promise<DestroyOutcome> {
  return sandbox.destroyMarked(attemptMarker(attemptId), retention);
}

const CLAIM_ATTEMPT_SQL = `
INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation, sandbox_id, activated_ms)
VALUES (?, 'provisioned', ?, ?, ?, ?, ?)
ON CONFLICT (attempt_id) DO NOTHING
`;



const FREEZE_ATTEMPT_IDENTITY_SQL = `
UPDATE review_launches SET attempt_key = ?, attempt_generation = ?
WHERE attempt_id = ? AND attempt_key IS NULL
`;

const READ_ATTEMPT_IDENTITY_SQL = `SELECT attempt_key, attempt_generation FROM review_launches WHERE attempt_id = ?`;

/** One attempt's frozen Check identity: the key and the generation it belongs to. */
export type AttemptIdentity = { key: string; generation: number };

const CLAIM_LAUNCH_SQL = `
UPDATE review_launches
SET state = 'launched', launched_at_ms = ?
WHERE attempt_id = ? AND state = 'provisioned'
`;

/**
 * The launch-time DECISION fence: the paid step may start only while the
 * attempt's admission still binds EXACTLY the runner configuration this
 * callback measured, and no no-charge refusal has replaced it. A competing
 * callback that rebound or charged a different configuration wins the race at
 * this statement, so a stale runner never executes.
 */
const CLAIM_LAUNCH_DECISION_SQL = `
UPDATE review_launches
SET state = 'launched', launched_at_ms = ?
WHERE attempt_id = ? AND state = 'provisioned'
  AND EXISTS (SELECT 1 FROM review_attempt_handoffs h
               WHERE h.attempt_id = ?
                 AND h.settled_ms IS NULL
                 AND json_extract(h.payload_json, '$.knownInputRefusal') IS NULL
                 AND json_extract(h.payload_json, '$.knownInputAdmission.providerConfigDigest') = ?)
`;

/** The paid step's decision moved under this callback: nothing may launch. */
export class ConfigDecisionMovedError extends Error {
  constructor(
    attemptId: string,
    /**
     * Whether a usage row for THIS attempt proved the charge before the decision
     * moved. Public wording must never claim a charge that is not durable.
     */
    readonly charged: boolean,
  ) {
    super(`attempt ${attemptId}: the provider configuration decision moved before the paid step — refusing to launch`);
    this.name = "ConfigDecisionMovedError";
  }
}

/** Whether the handoff still binds this exact configuration (and no refusal). */
async function decisionStillHolds(
  db: D1Like,
  attemptId: string,
  providerConfigDigest: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM review_attempt_handoffs h
        WHERE h.attempt_id = ?
          AND h.settled_ms IS NULL
          AND json_extract(h.payload_json, '$.knownInputRefusal') IS NULL
          AND json_extract(h.payload_json, '$.knownInputAdmission.providerConfigDigest') = ?`,
    )
    .bind(attemptId, providerConfigDigest)
    .first<{ present: number }>();
  return row !== null;
}

const COMPLETE_LAUNCH_SQL = `
UPDATE review_launches
SET state = 'persisted', persisted_at_ms = ?, result_json = ?, gate_secrets_enc = ?, result_outcome = 'persisted'
WHERE attempt_id = ? AND state = 'launched'
`;

const GATE_SECRETS_AAD = "review_launches.gate_secrets_enc";

const READ_GATE_SECRETS_SQL = `SELECT gate_secrets_enc FROM review_launches WHERE attempt_id = ?`;

/**
 * Seal the paid session's EXACT gate set — the provider keys it transported and
 * the installation token it minted — onto its own attempt row (I-000685). This
 * is the set the SEC-01 gate must scan for on a RESUMED host: re-resolving the
 * App config there would scan for whatever the config holds later, so a rotated
 * or removed key's echo would pass. Nothing but that gate opens it.
 */
export async function sealGateSecrets(
  encryptionKey: string | undefined,
  attemptId: string,
  values: readonly string[],
): Promise<string> {
  return createSecretbox(encryptionKey).encryptSecret(
    JSON.stringify(values),
    `${GATE_SECRETS_AAD}:${attemptId}`,
  );
}

/**
 * The sealed set's plaintext list. Throws on a tampered / AAD-mismatched /
 * key-lost envelope — the gate must never treat an unreadable set as empty.
 */
export async function openGateSecrets(
  encryptionKey: string | undefined,
  attemptId: string,
  envelope: string,
): Promise<string[]> {
  const parsed: unknown = JSON.parse(
    await createSecretbox(encryptionKey).decryptSecret(envelope, `${GATE_SECRETS_AAD}:${attemptId}`),
  );
  if (!Array.isArray(parsed) || !parsed.every((value): value is string => typeof value === "string")) {
    throw new Error(`attempt ${attemptId}: the sealed gate credential set is not a string list`);
  }
  return parsed;
}

/**
 * The persisted result's sealed gate set, or `null` when that row records none.
 * A NULL is only ever a PERSISTED-RESULT fact: the seal is taken before the paid
 * exec (an encryption fault fails the step, so no result is written), and a
 * sealing fault can therefore never leave a persisted row without one — the only
 * NULL rows are attempts paid before the column existed. A store fault throws:
 * the caller must retry, never publish a body it could not scan.
 */
export async function readGateSecretsEnvelope(db: D1Like, attemptId: string): Promise<string | null> {
  const row = await db
    .prepare(READ_GATE_SECRETS_SQL)
    .bind(attemptId)
    .first<{ gate_secrets_enc: string | null }>();
  return row?.gate_secrets_enc ?? null;
}

/**
 * Drop the sealed gate credential set once the attempt is terminal. Teardown
 * calls this so the envelope never outlives a finished attempt until the
 * retention sweep; `true` means this write cleared a present envelope.
 */
export async function clearGateSecretsEnvelope(db: D1Like, attemptId: string): Promise<boolean> {
  const written = await db
    .prepare(`UPDATE review_launches SET gate_secrets_enc = NULL WHERE attempt_id = ? AND gate_secrets_enc IS NOT NULL`)
    .bind(attemptId)
    .run();
  return written.meta.changes === 1;
}

const RECORD_LAUNCH_FAILURE_SQL = `
UPDATE review_launches
SET state = 'failed', failed_at_ms = ?, result_outcome = 'failed'
WHERE attempt_id = ? AND state = 'launched'
`;

/**
 * The same conditional write as a STATEMENT, for a caller that must land it in
 * ONE batch beside the durable failure row it stands for (the lost-reply
 * settlement): a row may never be authorised as settled ahead of the fact it
 * records, and a half-applied settlement must not exist.
 *
 * `onlyAfterLandedRow` additionally requires the statement placed immediately
 * before it in the same batch to have changed exactly one row (the adoption
 * expiry's guarded chain), so a losing guard never transitions a launch.
 */
export function recordReviewFailureStatement(
  db: D1Like,
  attemptId: string,
  nowMs: number,
  options: { onlyAfterLandedRow?: boolean } = {},
): D1StatementLike {
  return db
    .prepare(`${RECORD_LAUNCH_FAILURE_SQL}${options.onlyAfterLandedRow === true ? " AND changes() = 1" : ""}`)
    .bind(nowMs, attemptId);
}

const ABANDON_LAUNCH_SQL = `
INSERT INTO review_launches (attempt_id, state, claimed_at_ms, abandoned_at_ms, sandbox_id)
VALUES (?, 'abandoned', ?, ?, ?)
ON CONFLICT (attempt_id) DO UPDATE
   SET state = 'abandoned', abandoned_at_ms = excluded.abandoned_at_ms
 WHERE review_launches.state = 'provisioned'
`;

const NOTE_CHECK_OWED_SQL = `
UPDATE review_launches
SET check_owed_ms = ?, check_key = ?, check_generation = ?
WHERE attempt_id = ? AND check_owed_ms IS NULL
  AND EXISTS (
    SELECT 1 FROM review_checks c
     WHERE c.attempt_key = ? AND c.generation = ? AND c.terminal_ms IS NULL
  )
`;

const RELEASE_OWED_CHECK_LEASE_SQL = `
UPDATE review_checks
SET holder = NULL, lease_until_ms = NULL, updated_ms = ?
WHERE attempt_key = ?
  AND generation = ?
  AND terminal_ms IS NULL
  AND holder = 'consumer:attempt:' || ?
  AND desired = 'in_progress'
  AND create_state = 'known'
`;

const BUMP_CHECK_OWED_SQL = `
UPDATE review_launches
SET check_owed_ms = ?
WHERE check_owed_ms IS NOT NULL
  AND check_key = (SELECT c.attempt_key FROM review_checks c WHERE c.id = ?)
  AND check_generation = (SELECT c.generation FROM review_checks c WHERE c.id = ?)
`;

const CLEAR_CHECK_OWED_SQL = `
UPDATE review_launches
SET check_owed_ms = NULL, check_key = NULL, check_generation = NULL
WHERE check_owed_ms IS NOT NULL
  AND check_key = (SELECT c.attempt_key FROM review_checks c WHERE c.id = ?)
  AND check_generation = (SELECT c.generation FROM review_checks c WHERE c.id = ?)
`;

const CLEAR_CONCLUDED_CHECK_OWED_SQL = `
UPDATE review_launches
SET check_owed_ms = NULL, check_key = NULL, check_generation = NULL
WHERE check_owed_ms IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM review_checks c
     WHERE c.attempt_key = review_launches.check_key
       AND c.generation = review_launches.check_generation
       AND c.terminal_ms IS NOT NULL
  )
`;

const READ_LAUNCH_SQL = `
SELECT state, claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms, abandoned_at_ms, result_json, result_outcome, check_owed_ms
FROM review_launches
WHERE attempt_id = ?
`;

/**
 * The row's state vocabulary — exactly the schema's CHECK list. A value outside
 * it means this build is older than the row, which decodes as `unknown` (never
 * as "no row"), so a new state can never be read as permission.
 */
export const LAUNCH_STATES = ["provisioned", "launched", "persisted", "failed", "abandoned"] as const;
export type LaunchRowState = (typeof LAUNCH_STATES)[number];

function isLaunchState(raw: string): raw is LaunchRowState {
  return (LAUNCH_STATES as readonly string[]).includes(raw);
}

type LaunchRow = {
  state: string;
  claimed_at_ms: number;
  launched_at_ms: number | null;
  persisted_at_ms: number | null;
  failed_at_ms: number | null;
  abandoned_at_ms: number | null;
  result_json: string | null;
  result_outcome: string | null;
  check_owed_ms: number | null;
};

/** Unreachable by construction: the compiler proves every state is handled. */
export function noLaunchState(state: never): never {
  throw new Error(`review_launches: unhandled state ${JSON.stringify(state)}`);
}

/**
 * THE plan's retention table, in code. `launchVerdict` is the ONLY place the
 * row's state is turned into meaning; every reader switches on the verdict, so
 * a seventh state cannot be added without the compiler naming every reader's
 * answer (and `noLaunchState` proves the switch is complete).

 *   absent      → never-claimed      (nothing was ever provisioned)
 *   unknown     → unrecognised       (a row this build cannot interpret)
 *   provisioned → never-paid         (a container may exist; no paid exec sent)
 *   abandoned   → owned-by-cleanup   (another cleanup owns its destruction)
 *   launched    → paid-unknown       (the paid exec was sent, no durable outcome)
 *   persisted   → persisted          (the result is durable)
 *   failed      → paid-failed        (the paid call returned a nonzero status)
 */
export type LaunchVerdict =
  | { kind: "never-claimed" }
  | { kind: "unrecognised" }
  | { kind: "never-paid" }
  | { kind: "owned-by-cleanup" }
  | { kind: "paid-unknown" }
  | { kind: "persisted"; execution: ReviewAttemptExecution; persistedAtMs: number }
  | { kind: "paid-failed" };

export function launchVerdict(state: ReviewLaunchState | null): LaunchVerdict {
  if (state === null) return { kind: "never-claimed" };
  switch (state.state) {
    case "unknown":
      return { kind: "unrecognised" };
    case "provisioned":
      return { kind: "never-paid" };
    case "abandoned":
      return { kind: "owned-by-cleanup" };
    case "launched":
      return { kind: "paid-unknown" };
    case "persisted":
      return { kind: "persisted", execution: state.execution, persistedAtMs: state.persistedAtMs };
    case "failed":
      return { kind: "paid-failed" };
    default:
      return noLaunchState(state);
  }
}

/**
 * Where one attempt is in the paid-step machine, as the row records it. The
 * state IS the retention contract: `provisioned` has not sent
 * the paid exec, `launched` has and carries no outcome yet, and the two
 * terminal states carry theirs.
 */
export type ReviewLaunchState =
  | { state: "provisioned"; claimedAtMs: number; checkOwedMs: number | null }
  | { state: "launched"; claimedAtMs: number; launchedAtMs: number; checkOwedMs: number | null }
  | {
      state: "persisted";
      claimedAtMs: number;
      launchedAtMs: number;
      persistedAtMs: number;
      execution: ReviewAttemptExecution;
      checkOwedMs: number | null;
    }
  | { state: "failed"; claimedAtMs: number; launchedAtMs: number; failedAtMs: number; checkOwedMs: number | null }
  | { state: "abandoned"; claimedAtMs: number; abandonedAtMs: number; checkOwedMs: number | null }
  | { state: "unknown"; claimedAtMs: number | null };

/**
 * The launch decision. `ok` means this caller owns the one paid step of the
 * attempt; every refusal names why the step may not be taken, and `persisted`
 * carries the durable result so a replay reads it instead of paying again.
 * `no-claim` covers an attempt that never prepared (no row) and a row that is
 * not in a launchable state — both refuse.
 */
export type LaunchClaim =
  | { ok: true }
  | { ok: false; reason: "already-launched" }
  | { ok: false; reason: "persisted"; execution: ReviewAttemptExecution }
  | { ok: false; reason: "failed" }
  | { ok: false; reason: "no-claim" }
  | { ok: false; reason: "decision-moved" };

/**
 * Claim the right to provision this attempt's container. `claimed` means THIS
 * entry created the row and may start the container; `already-claimed` means an
 * earlier entry did, so this one may only prove the incarnation that already
 * exists.
 */
export async function claimReviewAttempt(
  db: D1Like,
  attemptId: string,
  nowMs: number,
  identity: AttemptIdentity | null,
): Promise<"claimed" | "already-claimed"> {
  const written = await db
    .prepare(CLAIM_ATTEMPT_SQL)
    .bind(attemptId, nowMs, identity?.key ?? null, identity?.generation ?? null, attemptSandboxId(attemptId), nowMs)
    .run();
  return written.meta.changes === 1 ? "claimed" : "already-claimed";
}

/**
 * Whether this attempt's D1 row entitles a caller to provision its container.
 *
 * The row IS the authority to start (D1): only `provisioned` with no launch and
 * no revocation proves that nothing paid can be lost, so a stopped or
 * undeclared slot may be started again. Every other state refuses — and a
 * revoked row is refused as `retired`, because no retry can ever help.
 */
async function readProvisionGate(
  db: D1Like,
  attemptId: string,
): Promise<"may-provision" | "retired" | string> {
  const row = await db
    .prepare(`SELECT state, launched_at_ms, revoked_ms FROM review_launches WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ state: string; launched_at_ms: number | null; revoked_ms: number | null }>();
  if (row === null) return "absent";
  if (row.revoked_ms !== null) return "retired";
  if (row.state !== "provisioned" || row.launched_at_ms !== null) return `'${row.state}'`;
  return "may-provision";
}

/**
 * Freeze the attempt's Check identity the first time it is knowable. ONE
 * conditional write whose CAS is `attempt_key IS NULL`: `true` means this caller
 * won; `false` means another caller already froze a different head — a moved
 * head — and the caller settles this attempt as skipped instead of continuing.
 */
export async function freezeAttemptIdentity(
  db: D1Like,
  attemptId: string,
  identity: AttemptIdentity,
): Promise<boolean> {
  const written = await db
    .prepare(FREEZE_ATTEMPT_IDENTITY_SQL)
    .bind(identity.key, identity.generation, attemptId)
    .run();
  return written.meta.changes === 1;
}

/** The FROZEN identity for this attempt — the only value later phases may use. */
export async function readAttemptIdentity(
  db: D1Like,
  attemptId: string,
): Promise<AttemptIdentity | null> {
  const row = await db
    .prepare(READ_ATTEMPT_IDENTITY_SQL)
    .bind(attemptId)
    .first<{ attempt_key: string | null; attempt_generation: number | null }>();
  if (row?.attempt_key == null || row.attempt_generation == null) return null;
  return { key: row.attempt_key, generation: row.attempt_generation };
}

/**
 * Take the attempt's one paid step: `provisioned` → `launched` in one
 * conditional statement, taken in the caller's statement that is ABOUT TO SEND
 * the exec. A row already launched — a lost reply, a retried entry, a restart —
 * changes nothing and is refused, a persisted row hands back its durable
 * result instead, and a failed row (the paid call returned a nonzero status)
 * refuses a second launch without inventing a result.
 */
export async function claimReviewLaunch(
  db: D1Like,
  attemptId: string,
  nowMs: number,
  /**
   * The exact provider configuration this callback measured. When given, the
   * claim is a CAS on the durable admission binding: a competing callback that
   * rebound or charged another configuration makes this launch lose.
   */
  decision?: { providerConfigDigest: string },
): Promise<LaunchClaim> {
  const written =
    decision === undefined
      ? await db.prepare(CLAIM_LAUNCH_SQL).bind(nowMs, attemptId).run()
      : await db
          .prepare(CLAIM_LAUNCH_DECISION_SQL)
          .bind(nowMs, attemptId, attemptId, decision.providerConfigDigest)
          .run();
  if (written.meta.changes === 1) return { ok: true };
  if (
    decision !== undefined &&
    !(await decisionStillHolds(db, attemptId, decision.providerConfigDigest))
  ) {
    return { ok: false, reason: "decision-moved" };
  }
  const verdict = launchVerdict(await readReviewLaunch(db, attemptId));
  switch (verdict.kind) {
    case "persisted":
      return { ok: false, reason: "persisted", execution: verdict.execution };
    case "paid-unknown":
      return { ok: false, reason: "already-launched" };
    case "paid-failed":
      return { ok: false, reason: "failed" };
    case "never-claimed":
    case "never-paid":
      return { ok: false, reason: "no-claim" };
    case "owned-by-cleanup":
      return { ok: false, reason: "no-claim" };
    case "unrecognised":
      return { ok: false, reason: "no-claim" };
    default:
      return noLaunchState(verdict);
  }
}

/**
 * Record the paid step's RESULT and its completion as one fact: the row reaches
 * `persisted` only in the statement that stores the result, so completion
 * cannot be recorded before the result is durable (the schema refuses the
 * combination). `false` means the row did not move — nothing is confirmed.
 *
 * When the attempt's token-usage write rides along (`usage`), the completion
 * statement and every usage upsert go in ONE D1 batch — a transaction — so a
 * successful execution is never recorded as finished without its usage rows:
 * a fault rolls both back and the existing `false`/unknown path decides the
 * attempt. The completion statement leads, so `meta.changes` of the FIRST
 * batch result keeps its `=== 1` meaning.
 *
 * @param gateSecretsEnc the seal taken BEFORE the exec (see `runReviewAttempt`).
 *   A `null` is only legitimate for a row that predates the seal (or a test that
 *   writes the result directly) — never for an attempt this build paid, whose
 *   sealing fault fails the step before the result exists.
 */
export async function completeReviewLaunch(
  db: D1Like,
  attemptId: string,
  execution: ReviewAttemptExecution,
  nowMs: number,
  gateSecretsEnc: string | null = null,
  usage: ReviewTokenUsageWrite | null = null,
): Promise<boolean> {
  const complete = db
    .prepare(COMPLETE_LAUNCH_SQL)
    .bind(nowMs, encodeExecution(execution), gateSecretsEnc, attemptId);
  const statements = usage === null ? [complete] : [complete, ...tokenUsageStatements(db, usage)];
  const written = statements.length === 1 ? [await complete.run()] : await db.batch(statements);
  return written[0]!.meta.changes === 1;
}

/**
 * Record the attempt's terminal NO-RESULT outcome on its own row, as ONE
 * conditional statement, AFTER the durable failure row exists — the settlement
 * calls this once its `review_failures` insert resolved, so the row never
 * authorises destruction ahead of the fact it stands for. An ambiguous exec
 * records nothing, so a resumed cleanup still holds the container.
 *
 * The two pre-exec stop paths in `runReviewAttempt` call it directly: there the
 * exec never started, so the row is the only place that fact can be written.
 */
export async function recordReviewFailure(
  db: D1Like,
  attemptId: string,
  nowMs: number,
): Promise<boolean> {
  const written = await db.prepare(RECORD_LAUNCH_FAILURE_SQL).bind(nowMs, attemptId).run();
  return written.meta.changes === 1;
}

/**
 * Record that this attempt's Check settlement is still owed, on the attempt row
 * (see NOTE_CHECK_OWED_SQL). Idempotent; `false` means the row is gone or the
 * obligation was already stamped.
 *
 * When `releaseLease` is not `false` (the default), the same `db.batch` also
 * releases ONLY this attempt's own consumer lease (`consumer:attempt:<attemptId>`)
 * for the same attempt's nonterminal `desired = 'in_progress'` row whose create
 * is already `known` — never another holder, a delivery lease, a frozen intent,
 * a terminal row or a row whose create is still in flight/unknown (a detached
 * begin needs its lease to attach and then release/defer itself). The release
 * runs whether or not this call stamped the obligation, so it self-heals a
 * prior torn stamp. Its authority is identity-bound rather than lease-triple
 * fenced: the caller's frozen attempt identity (holder string + check
 * key/generation) is the fence. The handoff supplies `releaseLease`: `true`
 * when the invocation holds no settlement (a resumed invocation whose
 * settlement could not adopt its Check), `false` for a give-up that still
 * holds a settlement, which runs only the stamp and keeps its lease. When
 * released, the recovery lane can select the owed row at `check_owed_ms`
 * instead of waiting out the execution lease.
 */
export async function noteCheckOwed(
  db: D1Like,
  input: {
    attemptId: string;
    checkKey: string;
    checkGeneration: number;
    dueMs: number;
    nowMs?: number;
    releaseLease?: boolean;
  },
): Promise<boolean> {
  const note = db
    .prepare(NOTE_CHECK_OWED_SQL)
    .bind(
      input.dueMs,
      input.checkKey,
      input.checkGeneration,
      input.attemptId,
      input.checkKey,
      input.checkGeneration,
    );
  if (input.releaseLease === false) {
    const written = await note.run();
    return written.meta.changes === 1;
  }
  const results = await db.batch([
    note,
    db
      .prepare(RELEASE_OWED_CHECK_LEASE_SQL)
      .bind(input.nowMs ?? Date.now(), input.checkKey, input.checkGeneration, input.attemptId),
  ]);
  return results[0]?.meta.changes === 1;
}

/**
 * Advance the obligation's due instant after a FAILED recovery attempt, exactly
 * as the Check row's own `next_attempt_ms` advances — otherwise a repeatedly
 * failing row cycles without ever backing off.
 */
export async function bumpCheckOwed(
  db: D1Like,
  checkAttemptId: string,
  dueMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(BUMP_CHECK_OWED_SQL)
    .bind(dueMs, checkAttemptId, checkAttemptId)
    .run();
  return written.meta.changes === 1;
}

/**
 * The Check obligation is settled: clear it, so the reconciler stops selecting
 * the attempt. Named by the CHECK's id — the association is the Check's own
 * `attempt_key` + `generation`, which this statement resolves — because the
 * acknowledgement comes from the lane that concluded the Check, never from the
 * writer.
 */
export async function clearCheckOwed(db: D1Like, checkAttemptId: string): Promise<boolean> {
  const written = await db.prepare(CLEAR_CHECK_OWED_SQL).bind(checkAttemptId, checkAttemptId).run();
  return written.meta.changes === 1;
}

/**
 * Clear every mark whose Check has already concluded — the retry path for a
 * clear that faulted, and the cleanup for a holder that terminated the Check
 * itself. Idempotent, one statement, safe to run on every pass.
 */
export async function clearConcludedCheckOwed(db: D1Like): Promise<number> {
  const written = await db.prepare(CLEAR_CONCLUDED_CHECK_OWED_SQL).run();
  return written.meta.changes;
}

/**
 * Claim the attempt for destruction — and `absent` is NO EXCEPTION: with no row
 * this INSERTs one already `abandoned`, with a row it moves `provisioned` →
 * `abandoned`, in ONE statement whose `changes` is the whole answer. `true`
 * means THIS caller won and may destroy the container; `false` means another
 * caller owns the attempt (it may be about to send the exec), so no destruction
 * may follow a read that is now stale.
 *
 * Writing the row is what closes the first-provisioning race: a caller can no
 * longer insert a paid row after cleanup decided there was none.
 */
export async function abandonReviewLaunch(db: D1Like, attemptId: string, nowMs: number): Promise<boolean> {
  const written = await db
    .prepare(ABANDON_LAUNCH_SQL)
    .bind(attemptId, nowMs, nowMs, attemptSandboxId(attemptId))
    .run();
  return written.meta.changes === 1;
}

/**
 * Defer a Check to recovery AND advance the owed obligation in ONE call, so a
 * caller cannot advance one without the other: the obligation's due instant is
 * exactly the Check's own `next_attempt_ms`. SQL cannot update two tables in one
 * statement, so the pairing is one store function rather than one SQL text.
 *
 * `recovery` spends one attempt and backs off; `proof-wait` gives the claim back
 * without spending one (the publication may prove itself at any moment) and
 * re-arms at the same instant.
 */
export async function deferCheckWithOwed(
  db: D1Like,
  input: {
    checkAttemptId: string;
    lease: CheckLease;
    nextAttemptMs: number;
    nowMs: number;
    kind: "recovery" | "proof-wait";
    state?: "pending" | "remote-unconfirmed";
    reason?: string;
  },
): Promise<boolean> {
  await bumpCheckOwed(db, input.checkAttemptId, input.nextAttemptMs);
  let deferred: boolean;
  try {
    deferred =
      input.kind === "proof-wait"
        ? await deferCheckForPendingPublication(db, input.checkAttemptId, input.lease, input.nextAttemptMs, input.nowMs)
        : await deferCheckRecovery(
            db,
            input.checkAttemptId,
            input.lease,
            {
              state: input.state ?? "remote-unconfirmed",
              nextAttemptMs: input.nextAttemptMs,
              reason: input.reason ?? "recovery deferred",
            },
            input.nowMs,
          );
  } catch (err) {
    throw err;
  }
  return deferred;
}

/**
 * The attempt's launch row, or null when it never prepared.
 *
 * The state is parsed as a UNION: every member is mapped explicitly (with the
 * `never` default proving completeness), and anything this build does not know —
 * an unrecognised state value, or a state whose coupled facts are missing —
 * decodes as `unknown`. It is never `null`: "no row" means nothing was ever
 * claimed, and collapsing the two would turn an unreadable row into permission.
 */
export async function readReviewLaunch(db: D1Like, attemptId: string): Promise<ReviewLaunchState | null> {
  const row = await db.prepare(READ_LAUNCH_SQL).bind(attemptId).first<LaunchRow>();
  if (row === null) return null;
  const unreadable = (): ReviewLaunchState => ({ state: "unknown", claimedAtMs: row.claimed_at_ms });
  if (!isLaunchState(row.state)) return unreadable();
  switch (row.state) {
    case "provisioned":
      return row.result_outcome !== null
        ? unreadable()
        : { state: "provisioned", claimedAtMs: row.claimed_at_ms, checkOwedMs: row.check_owed_ms };
    case "abandoned":
      return row.abandoned_at_ms === null || row.result_outcome !== null
        ? unreadable()
        : {
            state: "abandoned",
            claimedAtMs: row.claimed_at_ms,
            abandonedAtMs: row.abandoned_at_ms,
            checkOwedMs: row.check_owed_ms,
          };
    case "launched":
      return row.launched_at_ms === null || row.result_outcome !== null
        ? unreadable()
        : {
            state: "launched",
            claimedAtMs: row.claimed_at_ms,
            launchedAtMs: row.launched_at_ms,
            checkOwedMs: row.check_owed_ms,
          };
    case "failed":
      return row.launched_at_ms === null || row.failed_at_ms === null || row.result_outcome !== "failed"
        ? unreadable()
        : {
            state: "failed",
            claimedAtMs: row.claimed_at_ms,
            launchedAtMs: row.launched_at_ms,
            failedAtMs: row.failed_at_ms,
            checkOwedMs: row.check_owed_ms,
          };
    case "persisted":
      if (
        row.launched_at_ms === null ||
        row.persisted_at_ms === null ||
        row.result_json === null ||
        row.result_outcome !== "persisted"
      ) {
        return unreadable();
      }
      return {
        state: "persisted",
        claimedAtMs: row.claimed_at_ms,
        launchedAtMs: row.launched_at_ms,
        persistedAtMs: row.persisted_at_ms,
        execution: decodeExecution(attemptId, row.result_json),
        checkOwedMs: row.check_owed_ms,
      };
    default:
      return noLaunchState(row.state);
  }
}

function encodeExecution(execution: ReviewAttemptExecution): string {
  return JSON.stringify({
    run: { stdout: execution.run.stdout, exitCode: execution.run.exitCode },
    recheck:
      execution.recheck === null ? null : { ...execution.recheck, rejected: [...execution.recheck.rejected] },
    report: execution.report,
    appliedProvider: execution.appliedProvider,
    ...(execution.omitted_findings === undefined ? {} : { omitted_findings: execution.omitted_findings }),
    ...(execution.observation === undefined ? {} : { observation: execution.observation }),
  });
}

function decodeExecution(attemptId: string, json: string): ReviewAttemptExecution {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(json);
  } catch {
  }
  const stored = parsed as
    | ((Partial<{ run: { stdout: string; exitCode: number } }> & {
        recheck?: (Omit<RecheckRead, "rejected"> & { rejected: string[] }) | null;
        report?: ReportDoc | null;
        appliedProvider?: string | null;
        omitted_findings?: unknown;
        observation?: unknown;
      }))
    | null;
  if (typeof stored?.run?.exitCode !== "number" || typeof stored.run.stdout !== "string") {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: its recorded result cannot be read back — nothing was launched`,
      "review.internal.unclassified",
    );
  }
  const omitted =
    typeof stored.omitted_findings === "number" && Number.isInteger(stored.omitted_findings) && stored.omitted_findings > 0
      ? stored.omitted_findings
      : undefined;
  // A half-valid persisted observation is dropped whole, and a valid one is
  // re-projected: only teardown facts may come back out of durable state.
  const observation = isSandboxTeardownObservation(stored.observation)
    ? sandboxTeardownObservation(stored.observation)
    : undefined;
  return {
    run: { stdout: stored.run.stdout, stderr: "", exitCode: stored.run.exitCode },
    recheck:
      stored.recheck == null ? null : { ...stored.recheck, rejected: new Set(stored.recheck.rejected) },
    report: stored.report ?? null,
    appliedProvider: stored.appliedProvider ?? null,
    ...(omitted === undefined ? {} : { omitted_findings: omitted }),
    ...(observation === undefined ? {} : { observation }),
  };
}

/**
 * Structured log sink of one attempt. The caller owns the field schema; this
 * module only adds the fields of the step it is in.
 */
export type AttemptLogFields = Record<string, unknown>;

export type AttemptLog = {
  info(fields: AttemptLogFields, msg?: string): void;
  warn(fields: AttemptLogFields, msg?: string): void;
};

/**
 * Buffer one diagnostic fact for the attempt. Purely synchronous: the paid
 * step never waits for persistence, and every string must already be redacted
 * because the drained batch crosses the Workflow step boundary without the
 * exact secret values.
 */
const DOCUMENT_READ_DETAIL_MAX_CHARS = 500;

/** One bounded, redacted detail: exact secrets first, then the shape pass. */
function documentReadDetail(text: string, secretValues: readonly string[]): string {
  return redactExactSecrets(redactSecrets(text), secretValues).slice(0, DOCUMENT_READ_DETAIL_MAX_CHARS);
}

function capUtf16(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return text.slice(0, end);
}

/**
 * The `priorFindings` field a PreparedAttempt carries. Free text is scrubbed
 * with secret-shape and exact-secret redaction before serialization, and an
 * empty or absent list omits the field entirely so legacy snapshots stay
 * byte-identical.
 */
export function priorFindingsSnapshotField(
  findings: readonly PriorFinding[] | undefined,
  secretValues: readonly string[],
): Pick<PreparedAttempt, "priorFindings"> | Record<string, never> {
  if (findings === undefined || findings.length === 0) return {};
  const scrub = (text: string): string => redactExactSecrets(redactSecrets(text), secretValues);
  return {
    priorFindings: findings.map((finding) => ({
      ...finding,
      title: capUtf16(scrub(finding.title), PRIOR_FINDING_TITLE_MAX_CHARS),
      ...(finding.filePath === undefined ? {} : { filePath: scrub(finding.filePath) }),
      ...(finding.category === undefined ? {} : { category: scrub(finding.category) }),
      ...(finding.feedbackNote === undefined
        ? {}
        : {
            feedbackNote: capUtf16(scrub(finding.feedbackNote), PRIOR_FINDING_NOTE_MAX_CHARS),
          }),
    })),
  };
}

function bufferAttemptEvent(
  attemptId: string | undefined,
  event: Omit<AttemptEventInput, "attempt_id" | "workflow_instance" | "ts_ms" | "secrets">,
): void {
  if (attemptId === undefined) return;
  try {
    enqueueSandboxDiagnostics(attemptId, [
      { ...event, attempt_id: attemptId, workflow_instance: attemptId },
    ]);
  } catch {
    // A diagnostic must never change the paid result.
  }
}

/**
 * The facts one attempt carries across its steps: the coarse stage the caller's
 * failure path attributes a row to, the session's ACTUAL secret values (SEC-01
 * exact-value defense) and the runner's start instant (visibility only). They
 * are passed by reference so a throw inside a step still leaves them visible to
 * the caller's catch.
 */
export type ReviewAttemptProgress = {
  failureStage: FailureStage;
  secretValues: string[];
  runnerStartedAt: number | undefined;
  runnerReturned: boolean;
  lastStage?: string;
};

/** The container, credential and checkout an attempt's paid step runs on. */
export type PreparedReviewAttempt = {
  sandbox: ReviewSandbox;
  token: string;
  cmds: GitOpsCommands;
  headSha: string;
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan };
};

/** What the paid step left in the container for collection. */
export type ReviewAttemptExecution = {
  run: { stdout: string; stderr: string; exitCode: number };
  recheck: RecheckRead | null;
  report: ReportDoc | null;
  appliedProvider: string | null;
  /**
   * The recovered process's FINAL observation, when recovery produced one.
   * Teardown reads it from here instead of probing a destroyed container; it
   * is the nonce-free teardown projection, so the launch comparison value
   * never becomes durable result data.
   */
  observation?: SandboxTeardownObservation;
  /**
   * Findings the RECOVERY cap dropped before the result crossed the step
   * boundary. Absent (the normal path) means no pre-collection omission; the
   * collect path's own cap reports its own count beside this one.
   */
  omitted_findings?: number;
};

/**
 * The derived-deadline refusal: an attempt's own clock declined a step or a
 * paid exec. `window` names which derived window was spent — the runner
 * window frozen at the anchor (`runner`), or the preparation window before
 * the runner received an allocation (`preparation`).
 */
export class RoundBudgetSpent extends Error {
  constructor(
    message: string,
    readonly window: BudgetExhaustedOutcome["budgetWindow"],
  ) {
    super(message);
    this.name = "RoundBudgetSpent";
  }
}

/**
 * The resolved wall-clock stop: the outcome is built at the site that
 * observed the evidence (the runner's exit-0 signal, or the sandbox exec
 * killed at the anchored deadline) and carried to the caller's single
 * publication catch, which publishes it once — Check, durable failure row,
 * then ack.
 */
export class BudgetExhaustedError extends Error {
  /** Optional teardown evidence: a recovered exit proves the process stopped. */
  readonly observation?: SandboxTeardownObservation | null;
  readonly stopReason?: SandboxStopReason;
  constructor(
    readonly outcome: BudgetExhaustedOutcome,
    message: string,
    readonly lastStage?: string,
    evidence?: { observation?: SandboxTeardownObservation | null; stopReason?: SandboxStopReason },
    readonly tokenUsage?: TokenUsageBucket[],
  ) {
    super(message);
    this.name = "BudgetExhaustedError";
    this.observation = evidence?.observation;
    this.stopReason = evidence?.stopReason;
  }
}

/**
 * What the derived pre-runner cutoff still owes a bounded preparation step,
 * capped at the step's own budget. THROWS the explicit round-budget failure
 * once spent: a spent deadline must decline the step, never manufacture a
 * positive (1ms) timeout that starts paid work and then fails it for the
 * wrong cause. The runner's own budget is derived once, at the anchor, and
 * never re-clamped here. `nowMs` fixes the clock when the caller must reuse
 * its own sample — a step whose timeout AND whose kill attribution read one
 * instant (the runner input write) passes it; everyone else takes the fresh
 * read.
 */
export function boundedStepTimeout(
  runnerDeadlineMs: number,
  capMs: number,
  step: string,
  window: BudgetExhaustedOutcome["budgetWindow"],
  nowMs = Date.now(),
): number {
  const left = Math.min(capMs, runnerDeadlineMs - nowMs);
  if (left <= 0) {
    throw new RoundBudgetSpent(
      `round budget spent: ${step} declined — the derived runner deadline was already spent before this step`,
      window,
    );
  }
  return left;
}

type BoundedRead = { text: string | null; failure: "overflow" | "unreadable" | null };

type ReportBoundedRead = { text: string | null; failure: "overflow" | "unreadable" | "absent" | null };

export function parseBoundedRead(stdout: string): BoundedRead;
export function parseBoundedRead(stdout: string, provesAbsence: true): ReportBoundedRead;
export function parseBoundedRead(stdout: string, provesAbsence = false): ReportBoundedRead {
  const out = stdout.trimEnd();
  const split = out.lastIndexOf("\n");
  if (split < 0) return { text: null, failure: "unreadable" };
  const flag = out.slice(split + 1).trim();
  if (provesAbsence && flag === BOUNDED_READ_ABSENT_FLAG) return { text: null, failure: "absent" };
  if (flag !== "0") return { text: null, failure: "overflow" };
  return { text: out.slice(0, split), failure: null };
}

/**
 * The captured content BEFORE the bounded-read flag line, for fit (`0`) and
 * overflow (`1`) output. Malformed output (no flag line or an unknown flag)
 * has no prefix.
 */
export function boundedReadPrefix(stdout: string): string {
  const out = stdout.trimEnd();
  const split = out.lastIndexOf("\n");
  if (split < 0) return "";
  const flag = out.slice(split + 1).trim();
  if (flag !== "0" && flag !== "1") return "";
  return out.slice(0, split);
}

/**
 * A marker-guarded read of a post-paid document. Every outcome other than
 * `ran` is an explicit unknown whose message NAMES the observation, so an
 * operator can tell "the slot was replaced" from "the slot stopped" — the
 * collection is fail-closed either way
 * (docs/specs/architecture/review-budget.md, "Deployment gate — the review route").
 */
async function boundedRead(
  sandbox: ReviewSandbox,
  marker: string,
  command: ShellCommand,
  timeoutMs: number,
): Promise<BoundedRead>;
async function boundedRead(
  sandbox: ReviewSandbox,
  marker: string,
  command: ShellCommand,
  timeoutMs: number,
  provesAbsence: true,
): Promise<ReportBoundedRead>;
async function boundedRead(
  sandbox: ReviewSandbox,
  marker: string,
  command: ShellCommand,
  timeoutMs: number,
  provesAbsence = false,
): Promise<ReportBoundedRead> {
  let read: MarkedRun;
  const openedAtMs = Date.now();
  try {
    read = await sandbox.runMarked(marker, command, { timeout: timeoutMs });
  } catch (err) {
    read = { kind: "reply-lost", cause: execCause(err, openedAtMs, execSensitiveValues(command)) };
  }
  if (read.kind !== "ran") {
    throw new AttemptUnknownError(
      `the attempt container could not be read (${read.kind})${lostReplyCause(read)} — its result is not collected`,
      "review.paid.reply_lost",
      read.kind === "reply-lost" ? read.cause : undefined,
    );
  }
  if (read.exitCode !== 0) return { text: null, failure: "unreadable" };
  return provesAbsence ? parseBoundedRead(read.stdout, true) : parseBoundedRead(read.stdout);
}

function boundedStatusText(value: unknown): string | null {
  return typeof value === "string"
    ? redactSecrets(value).slice(0, RECHECK_STATUS_ERROR_MAX_CHARS)
    : null;
}

function parseRecheckStatus(text: string | null, headSha: string): RecheckStatus | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    if (value["schema"] !== "mstar.recheck-status/v1" || value["headSha"] !== headSha) return null;
    const outcome = value["outcome"];
    if (outcome !== "ok" && outcome !== "skipped" && outcome !== "failed") return null;
    const rejectedRowIds = Array.isArray(value["rejected_row_ids"])
      ? value["rejected_row_ids"].filter((id): id is string => typeof id === "string")
      : [];
    const rejectedUnnamed = value["rejected_unnamed"];
    return {
      schema: "mstar.recheck-status/v1",
      headSha,
      outcome,
      rejected: rejectedRowIds.length,
      rejected_row_ids: rejectedRowIds,
      rejected_unnamed:
        typeof rejectedUnnamed === "number" && Number.isInteger(rejectedUnnamed) && rejectedUnnamed >= 0
          ? rejectedUnnamed
          : 0,
      reason: isRecheckStatusReason(value["reason"]) ? value["reason"] : null,
      error: boundedStatusText(value["error"]),
    };
  } catch {
    return null;
  }
}

/**
 * Bounded read + validation of the runner's recheck output:
 * the audited fixed-path command (`src/pipeline/gitops.ts`
 * `readRecheckCommand`) emits `<content>\n<overflow-flag>` where the flag is
 * `wc -c`'s own output, i.e. NEWLINE-TERMINATED (`…\n0\n` / `…\n1\n`). The
 * flag is therefore read off the last non-empty line after the trailing
 * newline(s) are dropped — a transport that preserves or trims that final
 * newline parses identically. Flag `0` = within the byte bound. Anything else
 * (non-zero exit, overflow, malformed JSON, failed validation) is NO recheck:
 * the round proceeds with every selected row conservatively omitted, never a
 * fabricated document.
 *
 * The SAME transport reads the seat's status document, which is what makes a
 * round that produced no usable document attributable in D1 without container
 * stderr. Rows `validateRecheckDoc` dropped come back as `rejected` so the
 * reconciliation can name them `invalid-output` instead of `omitted` — but the
 * written document is ALREADY filtered by the seat, so a second validation
 * pass sees no drops; the status's `rejected_row_ids` is the only surviving
 * record of them and is therefore the primary source. It is trusted only for
 * the row IDs this round actually sent. A drop that carried no usable rowId
 * cannot be named: the status's `rejected_unnamed` count is the record of it,
 * and the reconciliation attributes those drops by position among the
 * sent-but-unanswered rows. The two sources are unioned by taking the larger
 * count, since the seat filters its document before writing it.
 */
export type RecheckRead = {
  doc: RecheckDoc | null;
  docFailure: string | null;
  rejected: ReadonlySet<string>;
  anonymousRejectedRows: number;
  status: RecheckStatus | null;
};

/** What the round asked the recheck seat, without the bodies the runner owns. */
export type RecheckExpectation = {
  headSha: string;
  rowIds: ReadonlySet<string>;
  /** Present for a legacy full-load admission; absent for a summary admission. */
  full: RecheckInput | null;
};

/**
 * Structural validation for a summary admission: the Worker no longer holds the
 * target/evidence bodies, so it proves the document's identity, schema and row
 * membership and rejects anything foreign or duplicate. On the legacy full-load
 * fallback (`expectation.full !== null`), EVERY row — including any citing a
 * `head-ev-*` slice ID — must pass the full body-aware `validateRecheckDoc`
 * against the Worker's trusted catalog (`expectation.full.evidence`) union
 * runner-emitted slices validated from `RECHECK_HEAD_CATALOG_PATH`, with no
 * prefix-based bypass.
 */
export async function readRecheckDoc(
  sandbox: ReviewSandbox,
  marker: string,
  expectation: RecheckExpectation,
): Promise<RecheckRead> {
  const [docRead, statusRead, headCatalogRead] = await Promise.all([
    boundedRead(sandbox, marker, readRecheckCommand(RECHECK_OUTPUT_PATH), POST_RUNNER_READ_TIMEOUT_MS),
    boundedRead(sandbox, marker, readRecheckStatusCommand(), POST_RUNNER_READ_TIMEOUT_MS),
    expectation.full !== null
      ? boundedRead(sandbox, marker, readRecheckHeadCatalogCommand(), POST_RUNNER_READ_TIMEOUT_MS)
      : Promise.resolve(null),
  ]);
  let doc: RecheckDoc | null = null;
  const docText = docRead.text !== null && docRead.text.trim() !== "" ? docRead.text : null;
  let docFailure: string | null =
    docRead.failure ?? (docRead.text !== null && docText === null ? "absent" : null);
  const droppedRowIds = new Set<string>();
  let anonymousRejectedRows = 0;
  if (docText !== null) {
    try {
      const parsedDoc = JSON.parse(docText);
      let effectiveFull = expectation.full;
      if (
        effectiveFull !== null &&
        headCatalogRead !== null &&
        headCatalogRead.failure === null &&
        headCatalogRead.text !== null &&
        headCatalogRead.text.trim() !== ""
      ) {
        try {
          const parsedCatalog: unknown = JSON.parse(headCatalogRead.text);
          const existingIds = new Set(effectiveFull.evidence.map((slice) => slice.id));
          const headSlices = validateRecheckHeadCatalog(parsedCatalog, expectation.headSha, existingIds);
          if (headSlices.length > 0) {
            effectiveFull = { ...effectiveFull, evidence: [...effectiveFull.evidence, ...headSlices] };
          }
        } catch {
          // Malformed catalog fails closed: validate against Worker diff slices only.
        }
      }
      const gate =
        effectiveFull !== null
          ? validateRecheckDoc(parsedDoc, effectiveFull)
          : validateRecheckStructure(parsedDoc, {
              headSha: expectation.headSha,
              rowIds: expectation.rowIds,
            });
      if (gate.ok) {
        doc = gate.doc;
        docFailure = null;
        for (const row of gate.rejected) {
          if (row.rowId === null) anonymousRejectedRows += 1;
          else droppedRowIds.add(row.rowId);
        }
      } else {
        docFailure = `invalid-document: ${gate.error}`;
      }
    } catch {
      docFailure = "invalid-document: not JSON";
    }
  }
  const status = parseRecheckStatus(statusRead.text, expectation.headSha);
  const sent = expectation.rowIds;
  const rejected = new Set(droppedRowIds);
  const answeredRowIds = new Set((doc?.results ?? []).map((row) => row.rowId));
  for (const rowId of status?.rejected_row_ids ?? []) {
    if (sent.has(rowId) && !answeredRowIds.has(rowId)) rejected.add(rowId);
  }
  const unnamedRejectedRows = Math.max(anonymousRejectedRows, status?.rejected_unnamed ?? 0);
  return { doc, docFailure, rejected, anonymousRejectedRows: unnamedRejectedRows, status };
}

async function readAppliedProvider(
  sandbox: ReviewSandbox,
  marker: string,
  secretValues: string[],
  log: AttemptLog,
  fields: AttemptLogFields,
  attemptId?: string,
): Promise<string | null> {
  let read: ReportBoundedRead;
  try {
    read = await boundedRead(
      sandbox,
      marker,
      readReportCommand(APPLIED_MODEL_PATH),
      POST_RUNNER_READ_TIMEOUT_MS,
      true,
    );
  } catch (err) {
    const detail = documentReadDetail(err instanceof Error ? err.message : String(err), secretValues);
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: { document: "applied_model", status: "read_failed", applied_provider: null, detail },
    });
    throw err;
  }
  if (read.failure !== null) {
    if (read.failure !== "absent") {
      const message = `applied-model document ${read.failure}`;
      log.warn({ ...fields, applied_model: read.failure }, message);
      bufferAttemptEvent(attemptId, {
        source: "runner",
        event: "runner_document_read",
        phase: "review",
        stage: "runner",
        data: {
          document: "applied_model",
          status: read.failure,
          applied_provider: null,
          detail: documentReadDetail(message, secretValues),
        },
      });
    }
    return null;
  }
  if (read.text === null || read.text.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    log.warn({ ...fields, applied_model: "invalid-json" }, "applied-model document is not JSON — left unrecorded");
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
      document: "applied_model",
      status: "invalid_json",
      applied_provider: null,
      detail: "applied-model document is not JSON",
    },
    });
    return null;
  }
  const value = (parsed as { appliedModel?: unknown } | null)?.appliedModel;
  if (typeof value !== "string") {
    log.warn(
      { ...fields, applied_model: "invalid-document" },
      "applied-model document carries no provider — left unrecorded",
    );
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "applied_model",
        status: "invalid_document",
        applied_provider: null,
        detail: "the document does not name a usable provider/model pair",
      },
    });
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > APPLIED_MODEL_MAX_CHARS) {
    log.warn(
      { ...fields, applied_model: "invalid-document" },
      "applied-model document exceeds the provider bound — left unrecorded",
    );
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "applied_model",
        status: "invalid_document",
        applied_provider: null,
        detail: "the document does not name a usable provider/model pair",
      },
    });
    return null;
  }
  const redacted = redactExactSecrets(redactSecrets(trimmed), secretValues).trim();
  if (!APPLIED_MODEL_PATTERN.test(redacted)) {
    log.warn(
      { ...fields, applied_model: "invalid-document" },
      "applied-model document does not name a provider/model pair — left unrecorded",
    );
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "applied_model",
        status: "invalid_document",
        applied_provider: null,
        detail: "the document does not name a usable provider/model pair",
      },
    });
    return null;
  }
  bufferAttemptEvent(attemptId, {
    source: "runner",
    event: "runner_document_read",
    phase: "review",
    stage: "runner",
    data: { document: "applied_model", status: "read", applied_provider: redacted, detail: null },
  });
  return redacted;
}

type TokenUsageRead = {
  doc: TokenUsageDoc | null;
  status:
    | "applied"
    | "read_failed"
    | "overflow"
    | "unreadable"
    | "invalid_json"
    | "invalid_document"
    | "foreign_nonce"
    | null;
  detail: string | null;
};

async function readTokenUsage(
  sandbox: ReviewSandbox,
  marker: string,
  expectedNonce: string,
  log: AttemptLog,
  fields: AttemptLogFields,
): Promise<TokenUsageRead> {
  let read: ReportBoundedRead;
  try {
    read = await boundedRead(
      sandbox,
      marker,
      readTokenUsageCommand(),
      POST_RUNNER_READ_TIMEOUT_MS,
      true,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(
      { ...fields, token_usage: "read-failed", error: detail },
      "token-usage document read faulted — left unrecorded",
    );
    return { doc: null, status: "read_failed", detail };
  }
  if (read.failure !== null) {
    if (read.failure !== "absent") {
      log.warn({ ...fields, token_usage: read.failure }, `token-usage document ${read.failure}`);
      return { doc: null, status: read.failure, detail: `token-usage document ${read.failure}` };
    }
    return { doc: null, status: null, detail: null };
  }
  if (read.text === null || read.text.trim() === "") return { doc: null, status: null, detail: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    log.warn({ ...fields, token_usage: "invalid-json" }, "token-usage document is not JSON — left unrecorded");
    return { doc: null, status: "invalid_json", detail: null };
  }
  const gate = validateTokenUsageDoc(parsed);
  if (!gate.ok) {
    log.warn(
      { ...fields, token_usage: "invalid-document", token_usage_error: gate.error },
      `token-usage document failed its gate — left unrecorded: ${gate.error}`,
    );
    return { doc: null, status: "invalid_document", detail: gate.error };
  }
  if (gate.doc.nonce !== expectedNonce) {
    log.warn(
      { ...fields, token_usage: "foreign-nonce" },
      "token-usage document carries a foreign nonce — a stale document, left unrecorded",
    );
    return { doc: null, status: "foreign_nonce", detail: null };
  }
  return { doc: gate.doc, status: "applied", detail: null };
}

async function readReportDoc(
  sandbox: ReviewSandbox,
  marker: string,
  secretValues: string[],
  expectedHeadSha: string,
  log: AttemptLog,
  fields: AttemptLogFields,
  attemptId?: string,
): Promise<ReportDoc | null> {
  let read: ReportBoundedRead;
  try {
    read = await boundedRead(sandbox, marker, readReportCommand(), POST_RUNNER_READ_TIMEOUT_MS, true);
  } catch (err) {
    const detail = documentReadDetail(err instanceof Error ? err.message : String(err), secretValues);
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: { document: "report", status: "read_failed", applied_provider: null, detail },
    });
    throw err;
  }
  if (read.failure !== null) {
    const message = `report document ${read.failure} — sections render none`;
    log.warn({ ...fields, report_doc: read.failure }, message);
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "report",
        status: read.failure,
        applied_provider: null,
        detail: documentReadDetail(message, secretValues),
      },
    });
    return null;
  }
  if (read.text === null || read.text.trim() === "") {
    log.warn({ ...fields, report_doc: "empty" }, "report document empty — sections render none");
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "report",
        status: "empty",
        applied_provider: null,
        detail: "report document empty",
      },
    });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    log.warn({ ...fields, report_doc: "invalid-json" }, "report document is not JSON — sections render none");
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "report",
        status: "invalid_json",
        applied_provider: null,
        detail: "report document is not JSON",
      },
    });
    return null;
  }
  const redact = (text: string) => redactExactSecrets(redactSecrets(text), secretValues);
  const gate = validateReportDoc(parsed);
  if (!gate.ok) {
    const error = redact(gate.error);
    log.warn(
      { ...fields, report_doc: "invalid-document", report_doc_error: error },
      `report document failed its gate — sections render none: ${error}`,
    );
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "report",
        status: "invalid_document",
        applied_provider: null,
        detail: documentReadDetail(`report document failed its gate: ${error}`, secretValues),
      },
    });
    return null;
  }
  if (gate.doc.headSha !== expectedHeadSha) {
    log.warn(
      {
        ...fields,
        report_doc: "stale-head",
        report_doc_head_sha: gate.doc.headSha,
      },
      `report document is bound to head ${gate.doc.headSha}, not the reviewed head ${expectedHeadSha} — sections render none`,
    );
    bufferAttemptEvent(attemptId, {
      source: "runner",
      event: "runner_document_read",
      phase: "review",
      stage: "runner",
      data: {
        document: "report",
        status: "stale_head",
        applied_provider: null,
        detail: documentReadDetail(
          `report document is bound to head ${gate.doc.headSha}, not the reviewed head ${expectedHeadSha}`,
          secretValues,
        ),
      },
    });
    return null;
  }
  bufferAttemptEvent(attemptId, {
    source: "runner",
    event: "runner_document_read",
    phase: "review",
    stage: "runner",
    data: { document: "report", status: "read", applied_provider: null, detail: null },
  });
  return {
    schema: "mstar.report/v1",
    headSha: gate.doc.headSha,
    overview: redact(gate.doc.overview),
    linkedIssueAc: redact(gate.doc.linkedIssueAc),
    verified: redact(gate.doc.verified),
    rejected: redact(gate.doc.rejected),
    planToFix: redact(gate.doc.planToFix),
  };
}

const HARNESS_ROOT = "/opt/mstar-harness";
const OMP_AGENT_DIR = "/opt/omp-agent";
export const LLM_PROXY_CA_CERT_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** Capability tokens outlive the attempt deadline briefly so a request already
 * in flight at the cutoff is not cut off by clock skew. */
const CAPABILITY_EXPIRY_SKEW_MS = 60_000;

/**
 * Per-App AI configuration for the runner exec env. `keys` maps provider id
 * to decrypted key pools in store order; modelChain is the verbatim stored
 * selector chain. Missing chains or keyless chain providers fail closed.
 */
export type RunnerAppConfig = {
  keys: Record<string, string[]>;
  modelChain: string | null;
};

/**
 * The effective model selector chain for one message plus WHERE it came from.
 * AL-24-5 zero global fallback: the App's verbatim non-blank chain is the ONLY
 * source. A falsy/whitespace-only chain = unset (input bounds) →
 * `chain: undefined` (unreachable on the production path: the fail-closed
 * assertAppConfigComplete gate rejects a chain-less App before the
 * runner/put steps; the undefined shape survives only for direct unit calls
 * to this single-point parser). `fromApp` is always true. This is THE chain
 * single source — used by the runner exec env and the version-record put, so
 * the recorded model can never drift from the chain the runner actually saw.
 */
export function effectiveModelChain(
  appCfg: RunnerAppConfig | undefined,
): { chain: string | undefined; fromApp: boolean } {
  const appChain =
    typeof appCfg?.modelChain === "string" && appCfg.modelChain.trim() !== ""
      ? appCfg.modelChain
      : undefined;
  if (appChain !== undefined) return { chain: appChain, fromApp: true };
  return { chain: undefined, fromApp: true };
}

/**
 * The head (primary) selector of an effective chain — the version record
 * written to `reviews.model`. Comma-separated, trimmed,
 * empty segments dropped (the same grammar as the runner-side selector
 * parse). No chain → NULL — reachable only from direct unit calls: on the
 * production path assertAppConfigComplete fail-closes any App whose chain
 * is missing or parses to zero selectors (AL-24-5), so a successful put
 * never records NULL (the in-image DEFAULT_MODEL_PATTERN scaffold is
 * unreachable from the consumer).
 */
export function chainHeadSelector(chain: string | undefined): string | null {
  if (chain === undefined) return null;
  for (const segment of chain.split(",")) {
    const selector = segment.trim();
    if (selector !== "") return selector;
  }
  return null;
}

function toRunnerCustomProvider(provider: CustomProviderConsumerConfig): CustomProviderDeclaration {
  const declaration: CustomProviderDeclaration = {
    provider_id: provider.provider_id,
    base_url: provider.base_url,
    api: provider.api,
    model_ids: [...provider.model_ids],
  };
  const catalog = catalogLimitsFor(provider.provider_id);
  const meta: CustomProviderModelsMeta = {};
  for (const modelId of provider.model_ids) {
    const declared = provider.models_meta?.[modelId];
    const resolved = resolveModelSize(declared, catalog?.[modelId]);
    const entry: CustomProviderModelMeta = {};
    if (resolved.contextWindow !== undefined) entry.contextWindow = resolved.contextWindow;
    if (resolved.maxTokens !== undefined) entry.maxTokens = resolved.maxTokens;
    if (declared?.name !== undefined) entry.name = declared.name;
    if (declared?.reasoning !== undefined) entry.reasoning = declared.reasoning;
    if (declared?.input !== undefined) entry.input = [...declared.input];
    if (Object.keys(entry).length > 0) meta[modelId] = entry;
  }
  if (Object.keys(meta).length > 0) declaration.models_meta = meta;
  return declaration;
}

const NO_CUSTOM_PROVIDER_IDS: ReadonlySet<string> = new Set();

/**
 * The stored chain as omp names the provider: only a mapped selector's
 * provider prefix changes; every other byte (order, whitespace, model id,
 * thinking suffix) is kept. `reviews.model` records the STORED head selector,
 * so the version row never carries the runtime id.
 *
 * A provider id the App declares as a CUSTOM provider is never rewritten: its
 * key pool stays under the declaration id by design, so mapping `gemini` to
 * `google` would pair the wrong credential with the chain. The legacy builtin
 * mapping therefore applies only when no declaration claims that id.
 */
export function runtimeModelChain(
  chain: string,
  customProviderIds: ReadonlySet<string> = NO_CUSTOM_PROVIDER_IDS,
): string {
  return chain
    .split(",")
    .map((segment) => {
      const provider = segment.trim().split("/")[0] ?? "";
      if (customProviderIds.has(provider)) return segment;
      const runtime = runtimeProviderId(provider);
      if (runtime === provider) return segment;
      const at = segment.indexOf(provider);
      return segment.slice(0, at) + runtime + segment.slice(at + provider.length);
    })
    .join(",");
}

function buildRunnerEnv(
  appCfg: RunnerAppConfig,
  customProviderIds: ReadonlySet<string>,
  attemptId: string,
  opts?: { llmProxy?: boolean; aliasModelChain?: string },
): Record<string, string> {
  const runnerEnv: Record<string, string> = {
    HARNESS_PLUGIN_ROOT: HARNESS_ROOT,
    PI_CODING_AGENT_DIR: OMP_AGENT_DIR,
    // The paid exec is the only place the runner can learn its attempt id;
    // its structured stderr lines carry it on the Worker's sanitized
    // stderr → Workers Logs forwarding path.
    MSTAR_ATTEMPT_ID: attemptId,
  };
  if (opts?.aliasModelChain !== undefined) {
    runnerEnv.OMP_REVIEW_MODEL = opts.aliasModelChain;
  } else {
    const { chain } = effectiveModelChain(appCfg);
    if (chain !== undefined) {
      runnerEnv.OMP_REVIEW_MODEL = runtimeModelChain(chain, customProviderIds);
    }
  }
  if (opts?.llmProxy === true) {
    runnerEnv.NODE_EXTRA_CA_CERTS = LLM_PROXY_CA_CERT_PATH;
    runnerEnv.GIT_SSL_CAINFO = LLM_PROXY_CA_CERT_PATH;
    runnerEnv.SSL_CERT_FILE = LLM_PROXY_CA_CERT_PATH;
  }
  return runnerEnv;
}

/** The provider ids a capability payload carries: the same keys the direct
 * key pool would have used (runtime id for builtin, provider id for custom),
 * minus the legacy providers the proxy refused to expose. */
function capabilityCredentialProviderIds(
  appCfg: RunnerAppConfig,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  skippedRuntimeIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (provider: string): void => {
    if (seen.has(provider)) return;
    seen.add(provider);
    ids.push(provider);
  };
  for (const [provider, keys] of Object.entries(appCfg.keys)) {
    if (providerEnvName(provider) === undefined && !Object.hasOwn(LEGACY_BUILTIN_RUNTIME_IDS, provider)) {
      continue;
    }
    if (!keys.some((key) => key.trim() !== "")) continue;
    const runtimeId = runtimeProviderId(provider);
    if (skippedRuntimeIds.has(runtimeId)) continue;
    add(runtimeId);
  }
  for (const decl of customProviders ?? []) {
    if (!decl.api_keys.some((key) => key.trim() !== "")) continue;
    add(decl.provider_id);
  }
  return ids;
}

function catalogEntryForProvider(storedProviderId: string, runtimeId: string) {
  if (Object.hasOwn(PROVIDER_CATALOG, storedProviderId)) return PROVIDER_CATALOG[storedProviderId];
  if (Object.hasOwn(PROVIDER_CATALOG, runtimeId)) return PROVIDER_CATALOG[runtimeId];
  return undefined;
}

type LegacyLane = { api: string | null; baseUrl: string | null; models: readonly string[] };

export type LegacyLaneSkipReason =
  | "missing_catalog_entry"
  | "unsupported_api"
  | "invalid_base_url"
  | "credential_envelope_auth";

/** Every wire api the proxy's endpoint matcher accepts. */
const CAPABILITY_SUPPORTED_APIS: Readonly<Record<string, true>> = {
  "anthropic-messages": true,
  "openai-completions": true,
  "openai-responses": true,
  typesafe: true,
  openrouter: true,
  "google-generative-ai": true,
};

/** Api enum omp's models.yml schema accepts in a provider/model `api:` field. */
const OMP_MODELS_YML_APIS: Readonly<Record<string, true>> = {
  "openai-completions": true,
  "openai-responses": true,
  "openai-codex-responses": true,
  "azure-openai-responses": true,
  "anthropic-messages": true,
  "bedrock-converse-stream": true,
  "google-generative-ai": true,
  "google-vertex": true,
  "openrouter-decisions": true,
  "openai-decisions": true,
  "google-decisions": true,
  "workers-ai-systemone": true,
  "liquid-systemone": true,
  "nace-systemone": true,
  "ollama-systemone": true,
  "subq-systemone": true,
  "stencil-systemone": true,
  typesafe: true,
};

type BuiltinProxyProvider =
  | { id: string; api: string; models: Array<{ id: string; api: string }> }
  | { id: string; wideScope: true; modelIds: string[] };

/** Describe a bundled omp provider block for proxy-mode models.yml. */
function builtinProxyProvider(
  runtimeId: string,
  usable: ReadonlyArray<{ api: string; baseUrl: string; models: readonly string[] }>,
): BuiltinProxyProvider {
  if (usable.every((lane) => OMP_MODELS_YML_APIS[lane.api] === true)) {
    const modelsById = new Map<string, string>();
    for (const lane of usable) {
      for (const modelId of lane.models) {
        if (!modelsById.has(modelId)) modelsById.set(modelId, lane.api);
      }
    }
    return {
      id: runtimeId,
      api: usable[0]!.api,
      models: [...modelsById].map(([id, api]) => ({ id, api })),
    };
  }
  // why: the provider's internal api is outside omp's models.yml enum, so a
  // models-less wide-scope block plus modelOverrides is the only valid shape.
  return {
    id: runtimeId,
    wideScope: true,
    modelIds: [...new Set(usable.flatMap((lane) => lane.models))],
  };
}

const BUILTIN_PROVIDER_IDS: Readonly<Record<string, true>> = Object.fromEntries(
  [
    ...Object.keys(PROVIDER_RUNTIME_IDS),
    ...Object.values(PROVIDER_RUNTIME_IDS),
    ...Object.keys(LEGACY_BUILTIN_RUNTIME_IDS),
    ...Object.values(LEGACY_BUILTIN_RUNTIME_IDS),
  ].map((id) => [id, true]),
);

function catalogLanes(entry: {
  api: string | null;
  baseUrl: string | null;
  models: readonly string[];
  protocols?: readonly { api: string; baseUrl: string | null; models: readonly string[] }[];
}): LegacyLane[] {
  return entry.protocols !== undefined && entry.protocols.length > 0
    ? entry.protocols.map((protocol) => ({
        api: protocol.api,
        baseUrl: protocol.baseUrl,
        models: protocol.models,
      }))
    : [{ api: entry.api, baseUrl: entry.baseUrl, models: entry.models }];
}

function usableLegacyLanes(
  lanes: readonly LegacyLane[],
): Array<{ api: string; baseUrl: string; models: readonly string[] }> {
  return lanes.filter(
    (lane): lane is { api: string; baseUrl: string; models: readonly string[] } =>
      lane.api !== null && lane.api !== "" && lane.baseUrl !== null && lane.baseUrl !== "",
  );
}

/** Why a legacy builtin provider cannot ride the LLM proxy, or undefined when
 * every lane it declares is supported. */
function legacyLaneSkipReason(
  runtimeId: string,
  lanes: readonly LegacyLane[],
): LegacyLaneSkipReason | undefined {
  if (runtimeId === "github-copilot") return "credential_envelope_auth";
  const usable = usableLegacyLanes(lanes);
  if (usable.length === 0) return "invalid_base_url";
  for (const lane of usable) {
    if (lane.baseUrl.includes("<") || lane.baseUrl.includes(">")) return "invalid_base_url";
    if (!validateUpstreamBaseUrl(lane.baseUrl).ok) return "invalid_base_url";
  }
  for (const lane of usable) {
    if (CAPABILITY_SUPPORTED_APIS[lane.api] !== true) return "unsupported_api";
  }
  return undefined;
}

function legacyProviderSkipReason(
  provider: string,
  runtimeId: string,
): LegacyLaneSkipReason | undefined {
  const entry = catalogEntryForProvider(provider, runtimeId);
  if (entry === undefined) return "missing_catalog_entry";
  return legacyLaneSkipReason(runtimeId, catalogLanes(entry));
}

/** The first legacy provider in the default chain or a role override that the
 * proxy refuses to expose, with its refusal reason, or null when supported. */
export function proxySupportRefusal(
  appCfg: RunnerAppConfig,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  modelOverrides?: Record<string, string>,
): { provider: string; reason: LegacyLaneSkipReason } | null {
  const { chain } = effectiveModelChain(appCfg);
  const chains: string[] = chain === undefined ? [] : [chain];
  for (const overrideChain of Object.values(modelOverrides ?? {})) {
    const trimmed = overrideChain.trim();
    if (trimmed !== "") chains.push(trimmed);
  }
  const customIds = new Set((customProviders ?? []).map((provider) => provider.provider_id));
  for (const candidate of chains) {
    for (const segment of candidate.split(",")) {
      const selector = segment.trim();
      if (selector === "") continue;
      const provider = selector.split("/")[0] ?? "";
      if (provider === "" || customIds.has(provider) || BUILTIN_PROVIDER_IDS[provider] !== true) continue;
      const reason = legacyProviderSkipReason(provider, runtimeProviderId(provider));
      if (reason !== undefined) return { provider, reason };
    }
  }
  return null;
}

/** Fail closed when the App's model chain or a role override names a legacy
 * provider the proxy refused to expose, naming the provider and the refusal reason. */
function assertCapabilityChainSupported(
  appCfg: RunnerAppConfig,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  attemptId: string,
  modelOverrides?: Record<string, string>,
): void {
  const refusal = proxySupportRefusal(appCfg, customProviders, modelOverrides);
  if (refusal !== null) {
    throw new ConfigUnresolvedError(
      `attempt ${attemptId}: provider ${refusal.provider} is not supported by the LLM proxy (${refusal.reason})`,
    );
  }
}

function toFrozenCustomProvider(provider: CustomProviderConsumerConfig): FrozenCustomProvider {
  const declaration = toRunnerCustomProvider(provider);
  return {
    provider_id: declaration.provider_id,
    base_url: declaration.base_url,
    api: declaration.api,
    model_ids: [...declaration.model_ids],
    ...(declaration.models_meta === undefined ? {} : { models_meta: declaration.models_meta }),
  };
}

type FallbackBotConfigRead = {
  appCfg: RunnerAppConfig;
  modelOverrides: Record<string, string>;
  customProviders: readonly CustomProviderConsumerConfig[];
};

type FallbackConfigReader = {
  getAppConfig(botId: string): Promise<{ keys: Record<string, string[]>; modelChain: string | null }>;
  getModelOverridesForConsumer(botId: string): Promise<Record<string, string>>;
  getCustomProvidersForConsumer(botId: string): Promise<CustomProviderConsumerConfig[]>;
};

/** Read one bot's non-secret config for the fallback plan; null on read error
 * or an empty model chain (never logs key material). */
async function readFallbackBotConfig(
  configStore: FallbackConfigReader,
  botId: string,
): Promise<FallbackBotConfigRead | null> {
  try {
    const appCfg = await configStore.getAppConfig(botId);
    const modelOverrides = await configStore.getModelOverridesForConsumer(botId);
    const customProviders = await configStore.getCustomProvidersForConsumer(botId);
    if (appCfg.modelChain === null || appCfg.modelChain.trim() === "") return null;
    return { appCfg, modelOverrides, customProviders };
  } catch {
    console.warn(`llm proxy fallback plan: bot ${botId} config read failed — skipped`);
    return null;
  }
}

/** Freeze one eligible bot's config: key ids in pool order, no plaintext keys. */
async function freezeFallbackBot(
  bot: ChainBot,
  config: FallbackBotConfigRead,
  sandboxImageId: string,
): Promise<FallbackPlanBot> {
  const rawKeyIds: Record<string, string[]> = {};
  const addKeyIds = async (provider: string, keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      if (key.trim() === "") continue;
      (rawKeyIds[provider] ??= []).push(await providerKeyId(key));
    }
  };
  for (const [provider, keys] of Object.entries(config.appCfg.keys)) {
    if (providerEnvName(provider) === undefined && !Object.hasOwn(LEGACY_BUILTIN_RUNTIME_IDS, provider)) {
      continue;
    }
    await addKeyIds(provider, keys);
  }
  for (const decl of config.customProviders) {
    await addKeyIds(decl.provider_id, decl.api_keys);
  }
  const keyIds: Record<string, readonly string[]> = {};
  for (const provider of Object.keys(rawKeyIds).sort()) {
    const pool = rawKeyIds[provider]!;
    if (pool.length > 0) keyIds[provider] = pool;
  }
  const modelOverrides: Record<string, string> = {};
  for (const role of Object.keys(config.modelOverrides).sort()) {
    modelOverrides[role] = config.modelOverrides[role]!;
  }
  const customProviders = [...config.customProviders]
    .sort((a, b) => (a.provider_id < b.provider_id ? -1 : a.provider_id > b.provider_id ? 1 : 0))
    .map(toFrozenCustomProvider);
  const scope: "own" | "shared" = bot.scope === "shared" ? "shared" : "own";
  return {
    botId: bot.botId,
    position: bot.position,
    scope,
    workspaceId: bot.workspaceId,
    source: scope === "shared" ? "shared" : "byok",
    multiplier: bot.multiplier,
    modelChain: config.appCfg.modelChain!,
    modelOverrides,
    customProviders,
    keyIds,
    sandboxImageId,
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function canonicalModelsMeta(
  meta: Record<string, FrozenCustomProviderModelMeta> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (meta === undefined) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const modelId of Object.keys(meta).sort()) {
    const entry = meta[modelId]!;
    const canonical: Record<string, unknown> = {};
    if (entry.name !== undefined) canonical.name = entry.name;
    if (entry.reasoning !== undefined) canonical.reasoning = entry.reasoning;
    if (entry.input !== undefined) canonical.input = [...entry.input];
    if (entry.contextWindow !== undefined) canonical.contextWindow = entry.contextWindow;
    if (entry.maxTokens !== undefined) canonical.maxTokens = entry.maxTokens;
    out[modelId] = canonical;
  }
  return out;
}

/** Deterministic JSON for the bots array: fixed field order, sorted keys. */
function canonicalFallbackPlanJson(bots: readonly FallbackPlanBot[]): string {
  return JSON.stringify(
    bots.map((bot) => {
      const modelOverrides: Record<string, string> = {};
      for (const role of Object.keys(bot.modelOverrides).sort()) {
        modelOverrides[role] = bot.modelOverrides[role]!;
      }
      const customProviders = [...bot.customProviders]
        .sort((a, b) => (a.provider_id < b.provider_id ? -1 : a.provider_id > b.provider_id ? 1 : 0))
        .map((provider) => {
          const modelsMeta = canonicalModelsMeta(provider.models_meta);
          return {
            provider_id: provider.provider_id,
            base_url: provider.base_url,
            api: provider.api,
            model_ids: [...provider.model_ids],
            ...(modelsMeta === undefined ? {} : { models_meta: modelsMeta }),
          };
        });
      const keyIds: Record<string, readonly string[]> = {};
      for (const provider of Object.keys(bot.keyIds).sort()) {
        keyIds[provider] = [...bot.keyIds[provider]!];
      }
      return {
        botId: bot.botId,
        position: bot.position,
        scope: bot.scope,
        workspaceId: bot.workspaceId,
        source: bot.source,
        multiplier: bot.multiplier,
        modelChain: bot.modelChain,
        modelOverrides,
        customProviders,
        keyIds,
        sandboxImageId: bot.sandboxImageId,
      };
    }),
  );
}

/**
 * Freeze the ordered eligible bot chain into a fallback plan at admission.
 * Candidates are skipped deterministically when their image is not an enabled
 * omp image, they are not setup-ready, their config cannot be read, or a chain
 * provider is unsupported by the proxy. An empty result refuses.
 */
export async function buildFallbackPlan(input: {
  db: D1Like;
  mode: "saas" | "self-hosted";
  appId: string;
  workspaceId: string;
  level: ReviewLevel;
  now: Date;
  encryptionKey: string | undefined;
  attemptId: string;
  admissionBotId?: string;
}): Promise<
  { kind: "planned"; plan: FallbackPlan } | { kind: "refused"; refusal: RelayRefusal | { kind: "no-proxy-supported-bot" } }
> {
  const { db, mode, appId, workspaceId, level, now, encryptionKey, attemptId, admissionBotId } = input;
  const chainOutcome = await selectReviewBotChain({
    db: db as unknown as DashboardD1,
    mode,
    target: { app_id: appId, workspace_id: workspaceId } as ReviewTargetRow,
    now,
    level,
  });
  if (chainOutcome.kind === "refused") return { kind: "refused", refusal: chainOutcome.refusal };

  const botsStore = createReviewBotsStore(db as unknown as Parameters<typeof createReviewBotsStore>[0]);
  const configStore = createAppConfigStore(db as unknown as AppConfigD1, encryptionKey);
  if (admissionBotId !== undefined) {
    const admissionConfig = await readFallbackBotConfig(configStore, admissionBotId);
    if (admissionConfig !== null) {
      const refusal = proxySupportRefusal(
        admissionConfig.appCfg,
        admissionConfig.customProviders,
        admissionConfig.modelOverrides,
      );
      if (refusal !== null) {
        throw new ConfigUnresolvedError(
          `attempt ${attemptId}: provider ${refusal.provider} is not supported by the LLM proxy (${refusal.reason})`,
        );
      }
    }
  }
  const bots: FallbackPlanBot[] = [];
  for (const chainBot of chainOutcome.bots) {
    const imageId = await botsStore.getSandboxImageId(chainBot.botId);
    if (imageId === null) continue;
    const image = getSandboxImage(imageId);
    if (image === undefined || !image.enabled || image.runtime !== "omp") continue;
    const readiness = await readBotSetupReadiness(
      db as unknown as AppConfigD1,
      workspaceId,
      [chainBot.botId],
    );
    if (readiness.get(chainBot.botId)?.ready !== true) continue;
    const config = await readFallbackBotConfig(configStore, chainBot.botId);
    if (config === null) continue;
    if (proxySupportRefusal(config.appCfg, config.customProviders, config.modelOverrides) !== null) continue;
    bots.push(await freezeFallbackBot(chainBot, config, imageId));
  }
  if (bots.length === 0) {
    return { kind: "refused", refusal: { kind: "no-proxy-supported-bot" } };
  }
  const configDigest = await sha256Hex(canonicalFallbackPlanJson(bots));
  return { kind: "planned", plan: { attemptId, workspaceId, appId, bots, configDigest } };
}

/**
 * Re-check a frozen plan against live state: every bot must still be in the
 * chain with the same scope/owner/multiplier, still on an enabled omp image,
 * and its rebuilt config must reproduce the frozen digest.
 */
export async function revalidateFallbackPlanDigest(input: {
  db: D1Like;
  encryptionKey: string | undefined;
  plan: FallbackPlan;
}): Promise<{ ok: true } | { ok: false; reason: "bot_missing" | "bot_not_omp" | "config_changed" }> {
  const { db, encryptionKey, plan } = input;
  const chain = await readChain(db as unknown as DashboardD1, plan.appId, plan.workspaceId);
  const chainById = new Map(chain.map((row) => [row.botId, row]));
  const botsStore = createReviewBotsStore(db as unknown as Parameters<typeof createReviewBotsStore>[0]);
  const configStore = createAppConfigStore(db as unknown as AppConfigD1, encryptionKey);
  const rebuilt: FallbackPlanBot[] = [];
  for (const frozen of plan.bots) {
    const row = chainById.get(frozen.botId);
    if (row === undefined) return { ok: false, reason: "bot_missing" };
    const scope: "own" | "shared" = row.scope === "shared" ? "shared" : "own";
    if (scope !== frozen.scope || row.workspaceId !== frozen.workspaceId || row.multiplier !== frozen.multiplier) {
      return { ok: false, reason: "bot_missing" };
    }
    const imageId = await botsStore.getSandboxImageId(frozen.botId);
    const image = imageId === null ? undefined : getSandboxImage(imageId);
    if (image === undefined || !image.enabled || image.runtime !== "omp") {
      return { ok: false, reason: "bot_not_omp" };
    }
    const config = await readFallbackBotConfig(configStore, frozen.botId);
    if (config === null) return { ok: false, reason: "config_changed" };
    rebuilt.push(await freezeFallbackBot(row, config, imageId!));
  }
  const digest = await sha256Hex(canonicalFallbackPlanJson(rebuilt));
  return digest === plan.configDigest ? { ok: true } : { ok: false, reason: "config_changed" };
}

export type AliasPlan = {
  aliases: ProxyAliasRecord[];
  aliasProviders: ModelsProxyAliasProvider[];
  aliasIds: string[];
  defaultChain: string;
  roleOverrides: Record<string, string>;
};

function aliasChainForBot(
  chain: string,
  bot: FallbackPlanBot,
  botAliases: Readonly<Record<string, string>>,
  attemptId: string,
): string[] {
  const customIds = new Set(bot.customProviders.map((provider) => provider.provider_id));
  const selectors: string[] = [];
  for (const segment of chain.split(",")) {
    const selector = segment.trim();
    if (selector === "") continue;
    const provider = selector.split("/")[0] ?? "";
    const mappedProvider = customIds.has(provider) ? provider : runtimeProviderId(provider);
    const alias = botAliases[mappedProvider];
    if (alias === undefined) {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: bot ${bot.botId} provider ${provider} has no proxy alias — nothing was launched`,
      );
    }
    selectors.push(alias + selector.slice(provider.length));
  }
  return selectors;
}

/** Strip query and fragment so secret-bearing URL parts never reach runner input. */
function stripUrlQueryAndFragment(raw: string): string {
  const query = raw.indexOf("?");
  const fragment = raw.indexOf("#");
  const end = query === -1 ? fragment : fragment === -1 ? query : Math.min(query, fragment);
  return end === -1 ? raw : raw.slice(0, end);
}

/**
 * Build the logical alias table and Bot-major selector chains from a frozen
 * multi-bot fallback plan: one alias per bot/provider with keys, and default
 * chain + role overrides mapped provider-segment by provider-segment.
 */
export function buildAliasPlan(plan: FallbackPlan): AliasPlan {
  const aliases: ProxyAliasRecord[] = [];
  const aliasProviders: ModelsProxyAliasProvider[] = [];
  const usedAliases = new Set<string>();
  const aliasByBotProvider: Array<Record<string, string>> = [];
  const allocateAlias = (botIndex: number, providerId: string): string => {
    const base = fallbackProviderAlias(botIndex, providerId);
    let alias = base;
    let suffix = 2;
    while (usedAliases.has(alias)) {
      alias = `${base}-${suffix}`;
      suffix += 1;
    }
    usedAliases.add(alias);
    return alias;
  };
  const pushAlias = (
    botIndex: number,
    bot: FallbackPlanBot,
    botAliases: Record<string, string>,
    record: Omit<ProxyAliasRecord, "alias" | "configDigest" | "workspaceId">,
    provider: Omit<ModelsProxyAliasProvider, "alias">,
  ): void => {
    const alias = allocateAlias(botIndex, record.providerId);
    botAliases[record.providerId] = alias;
    aliases.push({
      ...record,
      alias,
      configDigest: plan.configDigest,
      workspaceId: plan.workspaceId,
    });
    aliasProviders.push({ alias, ...provider });
  };

  for (const bot of plan.bots) {
    const botIndex = aliasByBotProvider.length;
    const botAliases: Record<string, string> = Object.create(null) as Record<string, string>;
    aliasByBotProvider.push(botAliases);
    const seenBuiltin = new Set<string>();
    for (const [provider, keyIds] of Object.entries(bot.keyIds)) {
      if (!keyIds.some((keyId) => keyId.trim() !== "")) continue;
      if (providerEnvName(provider) === undefined && !Object.hasOwn(LEGACY_BUILTIN_RUNTIME_IDS, provider)) {
        continue;
      }
      const runtimeId = runtimeProviderId(provider);
      if (seenBuiltin.has(runtimeId)) continue;
      seenBuiltin.add(runtimeId);
      const entry = catalogEntryForProvider(provider, runtimeId);
      if (entry === undefined) continue;
      const lanes = catalogLanes(entry);
      if (legacyLaneSkipReason(runtimeId, lanes) !== undefined) continue;
      const usable = usableLegacyLanes(lanes);
      const builtin = builtinProxyProvider(runtimeId, usable);
      const models = [...new Set(usable.flatMap((lane) => lane.models))];
      const sharedBaseUrl = usable.every((lane) => lane.baseUrl === usable[0]!.baseUrl)
        ? usable[0]!.baseUrl
        : undefined;
      const aliasProvider: Omit<ModelsProxyAliasProvider, "alias"> =
        "wideScope" in builtin
          ? {
              api: null,
              wideScopeModelIds: [...builtin.modelIds],
              upstreamProvider: runtimeId,
              upstreamBaseUrl: stripUrlQueryAndFragment(sharedBaseUrl ?? usable[0]!.baseUrl),
            }
          : {
              api: builtin.api,
              upstreamProvider: runtimeId,
              ...(sharedBaseUrl !== undefined
                ? { upstreamBaseUrl: stripUrlQueryAndFragment(sharedBaseUrl) }
                : {}),
              models: builtin.models.map(({ id, api }) => {
                const model: ModelsProxyAliasModel = { id, api };
                if (sharedBaseUrl === undefined) {
                  const lane = usable.find((candidate) => candidate.models.includes(id));
                  if (lane !== undefined) {
                    model.upstreamBaseUrl = stripUrlQueryAndFragment(lane.baseUrl);
                  }
                }
                return model;
              }),
            };
      pushAlias(
        botIndex,
        bot,
        botAliases,
        {
          botId: bot.botId,
          providerId: runtimeId,
          runtimeId,
          custom: false,
          lanes: usable.map((lane) => ({ api: lane.api, baseUrl: lane.baseUrl })),
          models,
          scope: bot.scope,
          source: bot.source,
          multiplier: bot.multiplier,
        },
        aliasProvider,
      );
    }
    for (const decl of bot.customProviders) {
      const keyIds = bot.keyIds[decl.provider_id];
      if (keyIds === undefined || !keyIds.some((keyId) => keyId.trim() !== "")) continue;
      const check = validateUpstreamBaseUrl(decl.base_url);
      if (!check.ok) {
        throw new ConfigUnresolvedError(
          `attempt ${plan.attemptId}: custom provider ${decl.provider_id} upstream base URL is not allowed (${check.reason}) — nothing was launched`,
        );
      }
      const models: ModelsProxyAliasModel[] = decl.model_ids.map((id) => {
        const model: ModelsProxyAliasModel = { id };
        const meta = decl.models_meta?.[id];
        if (meta?.name !== undefined) model.name = meta.name;
        if (meta?.reasoning !== undefined) model.reasoning = meta.reasoning;
        if (meta?.input !== undefined) model.input = [...meta.input];
        if (meta?.contextWindow !== undefined) model.contextWindow = meta.contextWindow;
        if (meta?.maxTokens !== undefined) model.maxTokens = meta.maxTokens;
        return model;
      });
      pushAlias(
        botIndex,
        bot,
        botAliases,
        {
          botId: bot.botId,
          providerId: decl.provider_id,
          runtimeId: decl.provider_id,
          custom: true,
          lanes: [{ api: decl.api, baseUrl: decl.base_url }],
          models: [...decl.model_ids],
          scope: bot.scope,
          source: bot.source,
          multiplier: bot.multiplier,
        },
        {
          api: decl.api,
          models,
          upstreamProvider: decl.provider_id,
          upstreamBaseUrl: stripUrlQueryAndFragment(decl.base_url),
        },
      );
    }
  }

  const defaultSelectors: string[] = [];
  const roleNames = new Set<string>();
  plan.bots.forEach((bot, index) => {
    defaultSelectors.push(...aliasChainForBot(bot.modelChain, bot, aliasByBotProvider[index]!, plan.attemptId));
    for (const role of Object.keys(bot.modelOverrides)) roleNames.add(role);
  });
  const roleOverrides: Record<string, string> = {};
  for (const role of [...roleNames].sort()) {
    const selectors: string[] = [];
    plan.bots.forEach((bot, index) => {
      const chain = bot.modelOverrides[role] ?? bot.modelChain;
      selectors.push(...aliasChainForBot(chain, bot, aliasByBotProvider[index]!, plan.attemptId));
    });
    roleOverrides[role] = selectors.join(",");
  }
  return {
    aliases,
    aliasProviders,
    aliasIds: aliases.map((alias) => alias.alias),
    defaultChain: defaultSelectors.join(","),
    roleOverrides,
  };
}

/** Freeze the per-lane upstream table the DO proxy will allow for one attempt. */
function buildCapabilityProviders(
  appCfg: RunnerAppConfig,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  attemptId: string,
  log: AttemptLog,
  fields: AttemptLogFields,
): {
  providers: ProxyProviderRecord[];
  builtinProviders: BuiltinProxyProvider[];
  skippedRuntimeIds: Set<string>;
} {
  const providers: ProxyProviderRecord[] = [];
  const builtinProviders: BuiltinProxyProvider[] = [];
  const skippedRuntimeIds = new Set<string>();
  const seenBuiltin = new Set<string>();
  for (const [provider, keys] of Object.entries(appCfg.keys)) {
    if (providerEnvName(provider) === undefined && !Object.hasOwn(LEGACY_BUILTIN_RUNTIME_IDS, provider)) {
      continue;
    }
    if (!keys.some((key) => key.trim() !== "")) continue;
    const runtimeId = runtimeProviderId(provider);
    if (seenBuiltin.has(runtimeId)) continue;
    seenBuiltin.add(runtimeId);
    const entry = catalogEntryForProvider(provider, runtimeId);
    if (entry === undefined) {
      skippedRuntimeIds.add(runtimeId);
      log.warn(
        { ...fields, provider, reason: "missing_catalog_entry" },
        "llm proxy: legacy provider lane unsupported — skipped",
      );
      continue;
    }
    const lanes = catalogLanes(entry);
    const skipReason = legacyLaneSkipReason(runtimeId, lanes);
    if (skipReason !== undefined) {
      skippedRuntimeIds.add(runtimeId);
      log.warn(
        { ...fields, provider, reason: skipReason },
        "llm proxy: legacy provider lane unsupported — skipped",
      );
      continue;
    }
    const usable = usableLegacyLanes(lanes);
    builtinProviders.push(builtinProxyProvider(runtimeId, usable));
    const models = [...new Set(usable.flatMap((lane) => lane.models))];
    const seenApi = new Set<string>();
    for (const lane of usable) {
      if (seenApi.has(lane.api)) continue;
      seenApi.add(lane.api);
      providers.push({
        id: runtimeId,
        runtimeId,
        api: lane.api,
        baseUrl: lane.baseUrl,
        models,
        custom: false,
      });
    }
  }
  for (const decl of customProviders ?? []) {
    const check = validateUpstreamBaseUrl(decl.base_url);
    if (!check.ok) {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: custom provider ${decl.provider_id} upstream base URL is not allowed (${check.reason}) — nothing was launched`,
      );
    }
    providers.push({
      id: decl.provider_id,
      runtimeId: decl.provider_id,
      api: decl.api,
      baseUrl: decl.base_url,
      models: [...decl.model_ids],
      custom: true,
    });
  }
  return { providers, builtinProviders, skippedRuntimeIds };
}

type CapabilityPlan = {
  token: string;
  record: CapabilityRecord;
  builtinProviders: BuiltinProxyProvider[];
  credentialProviderIds: string[];
  aliasPlan?: AliasPlan;
};

type CapabilityFallback = {
  plan: FallbackPlan;
  workspaceId: string;
  appId: string;
  reviewId: string;
  level: ReviewLevel;
  deploymentMode: "saas" | "self-hosted";
};

async function prepareCapabilityPlan(
  appCfg: RunnerAppConfig,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
  fields: AttemptLogFields,
  attemptId: string,
  deadlineMs: number,
  log: AttemptLog,
  botId: string | undefined,
  policy: LlmProxyPolicy,
  modelOverrides?: Record<string, string>,
  fallback?: CapabilityFallback,
): Promise<CapabilityPlan> {
  if (fallback !== undefined) {
    const aliasPlan = buildAliasPlan(fallback.plan);
    const recordBotId =
      typeof botId === "string" && botId !== "" ? botId : fallback.plan.bots[0]?.botId;
    if (recordBotId === undefined) {
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: the LLM proxy fallback plan names no bot — nothing was launched`,
      );
    }
    const { token, digest } = await mintCapabilityToken();
    const models = [...new Set(aliasPlan.aliases.flatMap((alias) => alias.models))];
    const record: CapabilityRecord = {
      attemptId,
      botId: recordBotId,
      tokenDigest: digest,
      providers: [],
      models,
      maxCalls: policy.maxCallsPerAttempt,
      expiresAt: deadlineMs + CAPABILITY_EXPIRY_SKEW_MS,
      policy,
      workspaceId: fallback.workspaceId,
      appId: fallback.appId,
      reviewId: fallback.reviewId,
      level: fallback.level,
      deploymentMode: fallback.deploymentMode,
      bots: fallback.plan.bots.map((bot) => {
        const customIds = new Set(bot.customProviders.map((provider) => provider.provider_id));
        const keyIds: Record<string, readonly string[]> = {};
        for (const [provider, ids] of Object.entries(bot.keyIds)) {
          keyIds[customIds.has(provider) ? provider : runtimeProviderId(provider)] = ids;
        }
        return {
          botId: bot.botId,
          workspaceId: bot.workspaceId,
          scope: bot.scope,
          source: bot.source,
          multiplier: bot.multiplier,
          configDigest: fallback.plan.configDigest,
          keyIds,
        };
      }),
      aliases: aliasPlan.aliases,
      configDigest: fallback.plan.configDigest,
    };
    return {
      token,
      record,
      builtinProviders: [],
      credentialProviderIds: aliasPlan.aliasIds,
      aliasPlan,
    };
  }
  if (typeof botId !== "string" || botId === "") {
    throw new ConfigUnresolvedError(
      `attempt ${attemptId}: the LLM proxy needs the selected bot id — nothing was launched`,
    );
  }
  const { providers, builtinProviders, skippedRuntimeIds } = buildCapabilityProviders(
    appCfg,
    customProviders,
    attemptId,
    log,
    fields,
  );
  assertCapabilityChainSupported(appCfg, customProviders, attemptId, modelOverrides);
  const credentialProviderIds = capabilityCredentialProviderIds(
    appCfg,
    customProviders,
    skippedRuntimeIds,
  );
  const models = [...new Set(providers.flatMap((provider) => provider.models))];
  const { token, digest } = await mintCapabilityToken();
  const record: CapabilityRecord = {
    attemptId,
    botId,
    tokenDigest: digest,
    providers,
    models,
    maxCalls: policy.maxCallsPerAttempt,
    policy,
    expiresAt: deadlineMs + CAPABILITY_EXPIRY_SKEW_MS,
  };
  return { token, record, builtinProviders, credentialProviderIds };
}

/**
 * Build the runner's credential transport: the versioned stdin payload
 * (packages/shared/src/credential-payload.ts) plus the exact key VALUES it carries — the
 * SEC-01 exact-redaction list. ONE resolution serves both, so the recorded
 * secret list can never drift from the keys the session actually saw.
 *
 * Provider id (the App-config key space) → ordered pool, in store order: the
 * allowlisted BYOK ids first, then the App's custom declarations. Blank values
 * never ride, and a pool with none left is not transported at all. `payload`
 * is `undefined` when nothing was transported (the keyless run shape). Key
 * values live only in this payload and are never logged.
 */
async function buildRunnerCredentials(
  appCfg: RunnerAppConfig,
  log?: AttemptLog,
  fields?: AttemptLogFields,
  customProviders?: readonly CustomProviderConsumerConfig[],
  attemptId?: string,
  capability?: { token: string; providerIds: readonly string[] },
): Promise<{ payload: string | undefined; keyValues: string[] }> {
  if (capability !== undefined) {
    const tokens: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const provider of capability.providerIds) tokens[provider] = capability.token;
    return {
      payload: Object.keys(tokens).length === 0 ? undefined : encodeCapabilityPayload(tokens),
      keyValues: [],
    };
  }
  const emit = log !== undefined && fields !== undefined;
  // Own-key-only dictionary: a declarable custom id may be `constructor`, and a
  // plain object would resolve that to Object.prototype.constructor instead of
  // this App's pool. (F-002)
  const pools: CredentialPools = Object.create(null) as CredentialPools;
  const keyValues: string[] = [];
  let appKeys = 0;
  const addPool = async (
    provider: string,
    rawKeys: readonly string[],
    source: "app" | "custom",
  ): Promise<number> => {
    const keys = rawKeys.filter((key) => key.trim() !== "");
    if (keys.length === 0) return 0;
    // Two stored ids can canonicalize to one runtime id: their pools merge
    // rather than overwrite.
    (pools[provider] ??= []).push(...keys);
    keyValues.push(...keys);
    if (emit) {
      log.info(
        { ...fields, provider, key_source: source },
        `provider key pool from App config: ${provider} (${keys.length} key(s))`,
      );
    }
    bufferAttemptEvent(attemptId, {
      source: "workflow",
      event: "workflow_credential_pool",
      phase: "prepare",
      data: {
        provider,
        key_source: source,
        state: "accepted",
        key_count: keys.length,
        key_ids: await Promise.all(keys.map(providerKeyId)),
      },
    });
    return keys.length;
  };
  for (const [provider, keys] of Object.entries(appCfg.keys)) {
    // Admitted: a current builtin or a product id the builtin tier retired.
    // Anything else is an arbitrary id and stays out of the builtin pools.
    if (providerEnvName(provider) === undefined && !Object.hasOwn(LEGACY_BUILTIN_RUNTIME_IDS, provider)) {
      if (emit) {
        log.warn(
          { ...fields, provider },
          "stored provider key id is not on the PROVIDERS allowlist — row skipped",
        );
      }
      bufferAttemptEvent(attemptId, {
        source: "workflow",
        event: "workflow_credential_pool",
        phase: "prepare",
        data: { provider, key_source: null, state: "dropped", key_count: null },
      });
      continue;
    }
    appKeys += await addPool(runtimeProviderId(provider), keys, "app");
  }
  for (const decl of customProviders ?? []) {
    // A declaration's pool stays under its own id: its models.yml provider is
    // that id, and rewriting it would smuggle a custom id into a builtin pool.
    if ((await addPool(decl.provider_id, decl.api_keys, "custom")) === 0 && emit) {
      log.warn(
        { ...fields, provider: decl.provider_id, key_source: "custom" },
        "custom provider key pool is empty — no keys transported",
      );
      bufferAttemptEvent(attemptId, {
        source: "workflow",
        event: "workflow_credential_pool",
        phase: "prepare",
        data: { provider: decl.provider_id, key_source: "custom", state: "empty", key_count: 0 },
      });
    }
  }
  if (emit) {
    const customCount = customProviders?.length ?? 0;
    const chainConfigured = effectiveModelChain(appCfg).chain !== undefined;
    log.info(
      { ...fields, config_source: "app" },
      `per-App credential payload: ${appKeys} provider key(s) from App config, ${customCount} custom` +
        `${chainConfigured ? ", model chain from App config" : ""}`,
    );
    // The catalog says BOOLEAN: whether a chain is configured. The selector
    // itself is user-controlled text and never belongs in this diagnostic.
    bufferAttemptEvent(attemptId, {
      source: "workflow",
      event: "workflow_credentials_assembled",
      phase: "prepare",
      data: {
        config_source: "app",
        app_key_count: appKeys,
        custom_count: customCount,
        model_chain: chainConfigured,
      },
    });
  }
  return {
    payload: Object.keys(pools).length === 0 ? undefined : encodeCredentialPayload(pools),
    keyValues,
  };
}

const RUNNER_EXEC_ENV_PASSTHROUGH_NAMES: readonly string[] = [
  "OMP_REVIEW_MODEL",
  "HARNESS_PLUGIN_ROOT",
  "PI_CODING_AGENT_DIR",
  "MSTAR_ATTEMPT_ID",
  "NODE_EXTRA_CA_CERTS",
  "GIT_SSL_CAINFO",
  "SSL_CERT_FILE",
];

/**
 * The ACTUAL secret values one review session carried (SEC-01 exact-value
 * defense): every provider key the credential payload transported — the values
 * a prompt-injected model could echo verbatim — plus the installation token
 * minted for the session. `redactExactSecrets` removes them even when they
 * evade every shape pattern. The key list is the SAME resolution the runner
 * exec used (no re-resolution split-brain). The exec env adds nothing here: it
 * carries only the names in `RUNNER_EXEC_ENV_PASSTHROUGH_NAMES`.
 */
function sessionSecretValues(runnerEnv: Record<string, string>, keyValues: readonly string[], token: string): string[] {
  const values: string[] = [token, ...keyValues];
  for (const [name, value] of Object.entries(runnerEnv)) {
    if (RUNNER_EXEC_ENV_PASSTHROUGH_NAMES.includes(name)) continue;
    if (value !== "") values.push(value);
  }
  return values;
}

/** Characters of an exec's stderr tail carried by its failure message. */
export const STDERR_TAIL_MAX = 600;

const STAGE_NAME_MAX_CHARS = 60;

/**
 * The LAST `{"event":"review_stage","stage":"…"}` line the runner wrote, or
 * `undefined` when it wrote none. This is the one answer to "where did the
 * review stop?" that needs no dashboard: the runner traces each stage to
 * stderr, and a budget stop or a lost reply otherwise says only that time ran
 * out.
 *
 * Read line by line, last match wins: a stage line is one JSON object on its
 * own line, and the LAST one is the last stage the runner ENTERED — the trace
 * marks entry, not completion, so a failure inside that stage (or after it)
 * names the stage that started last, never one proven to have been running.
 * A malformed line, a non-string stage or an empty one is skipped rather than
 * ending the scan — the earlier stage is still better evidence than nothing.
 *
 * The stage is runner-controlled text, so it gets the SAME two-layer redaction
 * the stderr tail gets: shape patterns (`redactSecrets`) AND every exact session
 * secret the exec carried (`secretValues`). A stage that happens to BE a
 * credential — or to contain one verbatim — cannot leak through this field. The
 * result is bounded, because the line is attacker-influenced text.
 */
export function lastRunnerStage(stderr: string, secretValues: readonly string[] = []): string | undefined {
  let stage: string | undefined;
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.includes("review_stage")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const { event, stage: candidate } = parsed as { event?: unknown; stage?: unknown };
    if (event !== "review_stage" || typeof candidate !== "string") continue;
    const bounded = redactExactSecrets(redactSecrets(candidate), secretValues).trim().slice(0, STAGE_NAME_MAX_CHARS);
    if (bounded !== "") stage = bounded;
  }
  return stage;
}

/**
 * The text a failure message appends for an already-redacted stage. Derived from
 * the ONE parse above: a caller that needs both the field and the sentence reads
 * stderr once and passes the result here, so the two can never disagree. The
 * sentence says "last stage", not "running stage": the trace marks entry.
 */
export function lastStageNote(stage: string | undefined): string {
  return stage === undefined ? "" : ` (last stage: ${stage})`;
}

/**
 * The `last_stage` log field, spreadable into every settlement line. Absent
 * when no stage was traced: an empty field would claim a stage nobody observed.
 * The value is shape-redacted again HERE because a throw site can carry a stage
 * it did not obtain from `lastRunnerStage`, and this is the last boundary before
 * the field reaches a durable log line.
 */
export function lastStageField(stage: string | undefined): { last_stage?: string } {
  return stage === undefined ? {} : { last_stage: redactSecrets(stage) };
}

function runnerFailureDetail(
  run: { stdout: string; stderr: string; exitCode: number },
  secretValues: readonly string[],
  lastStage: string | undefined,
): string {
  const base = `runner failed: exit ${run.exitCode}, stdout ${new TextEncoder().encode(run.stdout).length}B`;
  const tail = redactExactSecrets(redactSecrets(run.stderr), secretValues).trim().slice(-STDERR_TAIL_MAX);
  const detail = tail === "" ? `${base}, stderr empty` : `${base}, stderr tail: ${tail}`;
  return `${detail}${lastStageNote(lastStage)}`;
}

function lostReplyCause(read: { kind: string; cause?: string }): string {
  return read.cause === undefined ? "" : ` — ${read.cause}`;
}

/**
 * Run one marker-guarded command and hand back the RAW outcome. The three
 * callers below map the same closed set differently because the D1 row gives
 * each of them a different entitlement (prepare: nothing paid; review entry:
 * nothing paid yet; paid exec: row `launched`).
 */
async function markedCommand(
  sandbox: ReviewSandbox,
  marker: string,
  command: ShellCommand,
  opts?: { env?: Record<string, string>; cwd?: string; timeout?: number; deadlineEpochMs?: number; stdin?: string },
  observe?: ExecObserve,
): Promise<MarkedRun> {
  const openedAtMs = Date.now();
  try {
    return await sandbox.runMarked(marker, command, opts, observe);
  } catch (err) {
    return { kind: "reply-lost", cause: execCause(err, openedAtMs, execSensitiveValues(command, opts)) };
  }
}

/**
 * A prepare-phase command on the slot `provision` just declared. UNGUARDED on
 * purpose: provision ran inside the DO's exclusive gate and is the only thing
 * that speaks for the slot's disk, so a plain exec is enough. A slot that
 * stopped since then is a TRANSIENT `ContainerNotRunningError` — the next entry
 * re-provisions from scratch, and the D1 row still proves nothing paid can be
 * lost. A read fault is an ordinary error, which the platform retries too
 * (docs/specs/architecture/review-budget.md).
 */
async function runPreparedCommand(
  sandbox: ReviewSandbox,
  command: ShellCommand,
  opts?: { env?: Record<string, string>; cwd?: string; timeout?: number; deadlineEpochMs?: number; stdin?: string },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return sandbox.runCommand(command, opts);
}

/**
 * The PAID exec. The marker proof precedes the exec, so every proof outcome
 * proves the paid exec was never issued: that is a confirmed no-result, not a
 * lost reply. Only `reply-lost` leaves the child possibly alive, and only
 * `deadline-spent` is a cap stop (docs/specs/architecture/review-budget.md).
 */
async function runPaidCommand(
  sandbox: ReviewSandbox,
  marker: string,
  command: ShellCommand | undefined,
  opts:
    | { env?: Record<string, string>; cwd?: string; timeout?: number; deadlineEpochMs?: number; stdin?: string }
    | undefined,
  log: AttemptLog,
  fields: AttemptLogFields,
  observe: ExecObserve,
  detached?: MarkedRun | "absent",
): Promise<PaidRun> {
  const read: MarkedRun =
    detached === undefined
      ? await markedCommand(sandbox, marker, command!, opts, observe)
      : detached === "absent"
        ? { kind: "reply-lost", cause: "the detached drain was lost before it was collected" }
        : detached;
  switch (read.kind) {
    case "ran":
      return { stdout: read.stdout, stderr: read.stderr, exitCode: read.exitCode };
    case "deadline-spent":
      throw new ExecDeadlineRefusedError(read.remainingMs);
    case "not-running":
    case "marker-mismatch":
    case "marker-unreadable":
    case "retired":
      throw new ContainerLostAfterClaimError(
        `the attempt container was lost after its launch was claimed (${read.kind}) — the paid exec was never sent`,
      );
    case "reply-lost": {
      const recovery = await recoverPaidRun(sandbox, marker, observe, opts?.deadlineEpochMs);
      if (recovery.kind === "recovered") {
        log.info(
          { ...fields, exit_code: recovery.run.exitCode },
          "paid exec reply lost — the same attempt's process evidence answered",
        );
        return recovery.run;
      }
      log.warn(
        read.cause === undefined
          ? { ...fields }
          : { ...fields, exec_cause: read.cause },
        "paid exec reply lost — the process may still be running",
      );
      throw new PaidExecReplyLostError(
        `the paid exec was issued and its reply was lost${lostReplyCause(read)} — ${recovery.cause}`,
        read.cause,
        { observation: recovery.observation, stopReason: recovery.reason },
      );
    }
    default:
      return noMarkedOutcome(read);
  }
}

/** How long one observation lane waits between probes; the attempt deadline still ends it. */
const RECOVERY_POLL_MS = 500;

function pause(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** What the paid step hands on; a recovered result also reports what it omitted. */
type PaidRun = {
  stdout: string;
  stderr: string;
  exitCode: number;
  omittedFindings?: number;
  /** This run was reconstructed from process evidence, not a live reply. */
  recovered?: true;
  /** That process's FINAL observation; teardown's input, never a fresh probe. */
  observation?: SandboxObservation;
};

type PaidRecovery =
  | { kind: "recovered"; run: PaidRun }
  | {
      kind: "unknown";
      cause: string;
      /** The last observation the lane reached, or null when it never answered. */
      observation: SandboxTeardownObservation | null;
      /** Why the lane stopped: the teardown input's own account. */
      reason: SandboxStopReason;
    };

const stepEncoder = new TextEncoder();

function serializedBytes(value: unknown): number {
  return stepEncoder.encode(JSON.stringify(value)).byteLength;
}

/**
 * Follow the paid process that outlived its reply (ADR sandbox-observation).
 * The paid call already ran on the container this attempt claimed, so the ONE
 * thing that can still answer is that attempt's own process evidence: probe it
 * immediately, then at `RECOVERY_POLL_MS` until it exits or the SAME absolute
 * deadline is spent. No second paid command is issued here, and no fresh
 * deadline is derived — a probe that cannot answer in this window leaves the
 * outcome unknown exactly as a lost reply always did.
 *
 * This launch's NONCE gates every answer: a directory left by an earlier launch
 * can hold a same-boot PID, start time and exit code that look internally
 * consistent, so an observation that does not carry the nonce minted for THIS
 * paid call — including one that carries none — is never evidence about it.
 */
async function recoverPaidRun(
  sandbox: ReviewSandbox,
  marker: string,
  observe: ExecObserve,
  deadlineEpochMs: number | undefined,
): Promise<PaidRecovery> {
  const launchNonce = observe.launchNonce;
  if (launchNonce === undefined || launchNonce === "") {
    return {
      kind: "unknown",
      cause: "this paid call carries no launch nonce — its evidence cannot be attributed",
      observation: null,
      reason: "unavailable",
    };
  }
  if (deadlineEpochMs === undefined) {
    return {
      kind: "unknown",
      cause: "the attempt carries no exec deadline",
      observation: null,
      reason: "unavailable",
    };
  }
  let last: SandboxTeardownObservation | null = null;
  for (;;) {
    if (deadlineEpochMs - Date.now() <= 0) {
      return {
        kind: "unknown",
        cause: "the exec deadline was spent while the process was still unobserved",
        observation: last,
        reason: "deadline_exhausted",
      };
    }
    let observation: SandboxObservation;
    try {
      observation = await sandbox.observeProcess(marker, observe.attemptId, {
        deadlineEpochMs,
        redact: observe.redact,
      });
    } catch (err) {
      const detail = redactExactSecrets(redactSecrets(err instanceof Error ? err.message : String(err)), observe.redact);
      return {
        kind: "unknown",
        cause: `the process could not be observed (${detail})`,
        observation: last,
        reason: "unavailable",
      };
    }
    // The probe may legitimately drain past the deadline (bounded by the host
    // grace), but its ANSWER is evidence only while the frozen clock still
    // holds. A late answer is unknown even when it reports `exited`/exit 0.
    if (Date.now() > deadlineEpochMs) {
      return {
        kind: "unknown",
        cause: "the process observation answered after the exec deadline",
        // Only this launch's own answer may describe this launch; a late answer
        // that does not carry its nonce is foreign evidence like any other.
        observation: observation.launchNonce === launchNonce ? sandboxTeardownObservation(observation) : null,
        reason: "deadline_exhausted",
      };
    }
    if (observation.state === "unavailable") {
      // The probe refuses a marker, directory or boot identity it cannot vouch
      // for — including a REPLACED boot, so a reused PID never inherits this
      // attempt. Nothing about the paid child may be concluded from that.
      return {
        kind: "unknown",
        cause: "the process evidence could not be read for this attempt",
        observation: observation.launchNonce === launchNonce ? sandboxTeardownObservation(observation) : null,
        reason: "unavailable",
      };
    }
    if (observation.launchNonce !== launchNonce) {
      return {
        kind: "unknown",
        cause: "the process evidence belongs to another launch (launch nonce mismatch)",
        observation: null,
        reason: "unavailable",
      };
    }
    if (observation.state === "lost") {
      return {
        kind: "unknown",
        cause: "the process disappeared without publishing an exit code",
        observation: sandboxTeardownObservation(observation),
        reason: "lost",
      };
    }
    if (observation.state === "exited") {
      const exitCode = observation.exitCode;
      if (exitCode === null) {
        return {
          kind: "unknown",
          cause: "the process exit published no exit code",
          observation: sandboxTeardownObservation(observation),
          reason: "result_uncollectible",
        };
      }
      // A non-zero exit is classified by the caller exactly as the normal path
      // classifies it (124 included) and needs no result document.
      if (exitCode !== 0) {
        return {
          kind: "recovered",
          run: {
            stdout: "",
            stderr: observation.stderrTail ?? "",
            exitCode,
            recovered: true,
            observation,
          },
        };
      }
      return collectRecoveredResult(sandbox, marker, observe, deadlineEpochMs, observation);
    }
    last = sandboxTeardownObservation(observation);
    await pause(Math.min(RECOVERY_POLL_MS, Math.max(0, deadlineEpochMs - Date.now())));
  }
}

/**
 * The retained REVIEW document's credential transform: every raw, escaped and
 * encoded form of each session secret, applied to the COMPLETE document. The
 * uninterrupted path runs it after the runner; recovery runs it before its own
 * body clamp, so an encoded credential is removed whole instead of being cut
 * into a prefix the later matcher no longer recognises. Both paths call this,
 * so their order cannot drift.
 */
function redactRetainedRun<T>(value: T, secrets: readonly string[]): T {
  return redactDocument(value, secrets, "run").value;
}

/**
 * Reconstruct the paid result from this attempt's COMPLETE result document.
 * Exit code 0 alone is never a result: the launcher publishes the child's
 * byte-exact stdout as `<dir>/result` (or `result.overflow` instead of a cut
 * document), and only a document the review parser accepts — normalized in the
 * collect path's own order — becomes the run. An absent, over-cap, unreadable
 * or unparsable document stays unknown, and a bounded observation tail is never
 * read here.
 *
 * Ownership is proven twice: the observation that reached `exited` carried this
 * launch's nonce, and the read itself re-checks the recorded nonce inside the
 * same shell invocation, so a directory replaced between the two answers absent
 * instead of an earlier launch's document.
 */
async function collectRecoveredResult(
  sandbox: ReviewSandbox,
  marker: string,
  observe: ExecObserve,
  deadlineEpochMs: number,
  observation: SandboxObservation,
): Promise<PaidRecovery> {
  const launchNonce = observe.launchNonce;
  if (launchNonce === undefined || launchNonce === "") {
    return {
      kind: "unknown",
      cause: "this paid call carries no launch nonce — its result cannot be attributed",
      observation: null,
      reason: "unavailable",
    };
  }
  const command = processResultReadCommand(observe.attemptId, launchNonce);
  // Executed real; recorded with a fixed placeholder so the nonce never
  // becomes command-event content.
  const diagnosticCommand = processResultReadDiagnosticCommand(observe.attemptId);
  const openedAtMs = Date.now();
  let read: MarkedRun;
  try {
    read = await sandbox.runMarked(marker, command, { deadlineEpochMs, probeOnly: true, diagnosticCommand });
  } catch (err) {
    return {
      kind: "unknown",
      cause: `the result document could not be read (${execCause(err, openedAtMs, execSensitiveValues(command))})`,
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  // The read may be admitted in the final second and answer later (the wrapper's
  // grace only bounds the DRAIN). Its document is evidence only while the frozen
  // deadline still holds: a late `ran` is unknown and is never parsed.
  if (Date.now() > deadlineEpochMs) {
    return {
      kind: "unknown",
      cause: "the result read answered after the exec deadline",
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  if (read.kind !== "ran" || read.exitCode !== 0) {
    return {
      kind: "unknown",
      cause: "the result document could not be read for this attempt",
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  const document = parseBoundedRead(read.stdout, true);
  if (document.text === null) {
    return {
      kind: "unknown",
      cause: `the process published no complete result (${document.failure})`,
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  const envelope = parseReviewOutput(document.text);
  const budgetSignal = envelope.ok ? { ok: false as const } : parseBudgetExhaustedSignal(document.text);
  let stdout: string;
  let omittedFindings: number | undefined;
  if (envelope.ok) {
    // The SAME retained-document credential transform the uninterrupted path
    // applies, and BEFORE this path's destructive normalization: shape
    // redaction, the caller's exact secrets, then whole redacted-suggestion
    // removal, and only then the size clamp and merge-class cap. Capping first
    // would cut a body before an encoded credential could be removed, leaving
    // a prefix the later matcher (and the publish gate) no longer recognises.
    const scrubbed = redactRetainedRun(envelope.output, observe.redact);
    const redacted = redactReviewOutputExact(redactReviewOutput(scrubbed), observe.redact);
    const suggestionsDropped = {
      ...redacted,
      findings: redacted.findings.map((finding) => ({
        ...finding,
        body: dropRedactedSuggestions(finding.body),
      })),
    };
    const capped = capFindings(clampFindingSizes(suggestionsDropped));
    const normalized =
      envelope.coverage === null ? capped.output : { ...capped.output, coverage: envelope.coverage };
    stdout = JSON.stringify(normalized);
    // The cap here is what keeps a >1 MiB raw document transportable; the count
    // it dropped rides the execution so publication still states it (the collect
    // path's second cap can no longer see those findings).
    omittedFindings = capped.omitted;
  } else if (budgetSignal.ok) {
    // A run that signalled budget exhaustion exits 0 with its own document, and
    // the caller's existing classifier reads that document off stdout.
    stdout = document.text;
  } else {
    return {
      kind: "unknown",
      cause: "the process published a result document the review parser refused",
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  // EARLY guard on the document alone: a payload that cannot fit even with no
  // side documents is refused without reading them. The ACTUAL execution (with
  // the recheck/report documents and the omitted count attached) is measured
  // once it exists, before anything is persisted.
  const stepBytes = serializedBytes({
    run: { stdout, exitCode: 0 },
    recheck: null,
    report: null,
    appliedProvider: null,
  });
  if (stepBytes > STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES) {
    return {
      kind: "unknown",
      cause: `the recovered document is ${stepBytes} bytes, above the review step budget`,
      observation: sandboxTeardownObservation(observation),
      reason: "result_uncollectible",
    };
  }
  return {
    kind: "recovered",
    run: {
      stdout,
      stderr: "",
      exitCode: 0,
      recovered: true,
      observation,
      ...(omittedFindings === undefined ? {} : { omittedFindings }),
    },
  };
}

function noMarkedOutcome(outcome: never): never {
  throw new Error(`review sandbox: unhandled marked outcome ${JSON.stringify(outcome)}`);
}

/**
 * The purpose-scoped sandbox read credential, mintable by ANY phase: a step
 * that re-derives its live objects after a restart needs the same repository-
 * scoped, read-only grant the preparing invocation received, and the adapter's
 * own installation-token cache makes the repeat call free.
 */
export async function mintSandboxReadToken(input: {
  payload: ReviewJobPayload;
  commenter: Pick<ReviewCommenter, "getInstallationToken">;
}): Promise<string> {
  const grant = await input.commenter.getInstallationToken({
    scope: {
      appId: input.payload.botRef.appId,
      installationId: input.payload.installation_id,
      owner: input.payload.owner,
      repo: input.payload.repo,
      prNumber: input.payload.pr_number,
    },
    purpose: "sandbox-read",
  });
  assertSandboxGrant(grant, input.payload.repo);
  return grant.token;
}

/**
 * The Check attempt key for a delivery: the attempt identity frozen on the
 * launch row. `null` when the delivery carries no reusable head yet (an
 * issue-comment delivery), in which case the row's key is frozen at the
 * checkout instead.
 */
export function checkKeyOf(payload: ReviewJobPayload, headSha: string | null): string | null {
  if (headSha === null) return null;
  const scope = scopeOfPayload(payload);
  if (scope === undefined) return null;
  return attemptKey({
    appId: scope.appId,
    installationId: scope.installationId,
    owner: scope.owner,
    repo: scope.repo,
    prNumber: scope.pr_number,
    headSha,
    triggeredBy: payload.triggered_by,
    action: payload.action,
    rerunCheckRunId: payload.rerun_check_run_id,
    rerunRequestId: payload.rerun_request_id,
  });
}

function scopeOfPayload(payload: ReviewJobPayload): { appId: string; installationId: number; owner: string; repo: string; pr_number: number } | undefined {
  const bot = payload.botRef as { appId?: string } | undefined;
  if (bot?.appId === undefined) return undefined;
  return {
    appId: bot.appId,
    installationId: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
  };
}

/**
 * The attempt's observed head is not the head its identity was frozen for. The
 * old attempt is settled as SKIPPED and this error starts a new one (the queue
 * redelivers under a fresh attempt id); nothing is reviewed under the old
 * identity.
 */
export class MovedHeadError extends Error {
  constructor(
    readonly attemptId: string,
    readonly frozenKey: string,
    readonly observedKey: string,
  ) {
    super(
      `attempt ${attemptId}: the observed head is not the frozen one (${frozenKey} ≠ ${observedKey}) — settled as skipped, a new attempt owns this head`,
    );
    this.name = "MovedHeadError";
  }
}

/** The review id every usage row, hold and capability record binds to. */
export function reviewIdForPayload(payload: ReviewJobPayload): string {
  const key = {
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    head_sha: payload.head_sha || "no-sha",
  };
  return payload.rerun_request_id !== undefined
    ? manualRerunIdemKey(key, payload.rerun_request_id)
    : idemKey(key);
}

/**
 * Acquire the attempt's container, mint its purpose-scoped read credential,
 * clone the PR head and resolve the AUTHORITATIVE checkout SHA. The caller's
 * failure path reads `progress.failureStage` and `progress.secretValues`, so
 * both are updated in place as the steps advance.
 *
 * EVERY entry provisions from scratch. The D1 row is the authority to start —
 * `provisioned`, `launched_at_ms IS NULL`, `revoked_ms IS NULL` — and that row
 * proves nothing paid can be lost, so a stopped or undeclared slot is a free
 * retry rather than an unknown. A fresh disk means every retry re-clones; the
 * marker is written by `provision` and is never repaired by a later step.
 *
 * `runnerCutoffMs` is the attempt's derived pre-runner cutoff: one absolute
 * deadline bounds start + inactivity setting + readiness + marker write, capped
 * by the existing git step bound.
 */
export async function prepareReviewAttempt(input: {
  payload: ReviewJobPayload;
  deps: {
    env: { SANDBOX: unknown; DB: D1Like };
    getSandbox: (binding: unknown, id: string) => Promise<ReviewSandbox>;
  };
  commenter: Pick<ReviewCommenter, "getInstallationToken">;
  attemptId: string;
  identity: AttemptIdentity | null;
  sandbox: ReviewSandbox | null;
  onSandbox: (sandbox: ReviewSandbox) => void;
  progress: ReviewAttemptProgress;
  /** One flag/policy snapshot read by the caller; absent reads the DB here. */
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy; plan?: FallbackPlan };
  /**
   * The attempt's derived pre-runner cutoff. REQUIRED: provisioning is the one
   * step that must not invent its own window, or a cold start can overrun the
   * preparation budget and still be reported as provisioned.
   */
  runnerCutoffMs: number;
}): Promise<PreparedReviewAttempt> {
  const { payload, deps, commenter, attemptId, progress } = input;
  let sandbox = input.sandbox;
  try {
    const provisioning = await claimReviewAttempt(deps.env.DB, attemptId, Date.now(), input.identity);
    if (provisioning === "already-claimed" && input.identity !== null) {
      const existing = await readAttemptIdentity(deps.env.DB, attemptId);
      if (existing === null) {
        if (!(await freezeAttemptIdentity(deps.env.DB, attemptId, input.identity))) {
          const winner = await readAttemptIdentity(deps.env.DB, attemptId);
          throw new MovedHeadError(
            attemptId,
            winner?.key ?? "another caller's head",
            input.identity.key,
          );
        }
      } else if (
        existing.key !== input.identity.key ||
        existing.generation !== input.identity.generation
      ) {
        throw new MovedHeadError(attemptId, existing.key, input.identity.key);
      }
    }
  } catch (err) {
    if (err instanceof MovedHeadError) throw err;
    const detail = redactExactSecrets(
      redactSecrets(err instanceof Error ? err.message : String(err)),
      progress.secretValues,
    );
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the provisioning claim could not be read back (${detail}) — nothing is provisioned for it`,
      "review.container.unavailable",
    );
  }
  const gate = await readProvisionGate(deps.env.DB, attemptId);
  if (gate === "retired") {
    throw new AttemptRetiredError(
      `attempt ${attemptId}: its slot is retired — nothing may ever start on it`,
    );
  }
  if (gate !== "may-provision") {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: its launch row is ${gate}, so no container may be provisioned for it`,
      "review.container.unavailable",
    );
  }
  if (sandbox === null) {
    progress.failureStage = "sandbox";
    sandbox = await reviewAttemptSandbox(deps, attemptId, { attemptId, progress });
    input.onSandbox(sandbox);
  }
  const marker = attemptMarker(attemptId);
  const provisionMs = boundedStepTimeout(
    input.runnerCutoffMs ?? Date.now() + EXEC_TIMEOUT_GIT_MS,
    EXEC_TIMEOUT_GIT_MS,
    "container provisioning",
    "preparation",
  );
  progress.failureStage = "sandbox";
  const llmProxy = input.llmProxy ?? {
    enabled: (await getLlmProxyEnabled(deps.env.DB)).value,
    policy: (await getLlmProxyPolicy(deps.env.DB)).value,
  };
  const provisioned = await sandbox.provision(marker, {
    deadlineEpochMs: Date.now() + provisionMs,
    ...(llmProxy.enabled ? { llmProxy: { host: LLM_PROXY_HOST } } : {}),
  });
  if (provisioned.kind === "retired") {
    throw new AttemptRetiredError(
      `attempt ${attemptId}: its slot is retired — nothing may ever start on it`,
    );
  }
  if (provisioned.kind === "misconfigured") {
    const message =
      provisioned.reason === "proxy_gateway_missing"
        ? `attempt ${attemptId}: the LLM proxy gateway binding is unavailable — nothing was started`
        : provisioned.reason === "proxy_intercept_failed"
          ? `attempt ${attemptId}: the LLM proxy outbound intercept could not be registered — nothing was started`
          : provisioned.reason === "egress_mode_mismatch"
            ? `attempt ${attemptId}: its running container was started with the other egress posture — refusing to reuse it`
            : `attempt ${attemptId}: no container image is bound for its slot — nothing was started`;
    throw new ConfigUnresolvedError(message);
  }
  if (provisioned.kind === "unavailable") {
    throw new ContainerUnavailableError(
      `attempt ${attemptId}: its container could not be provisioned inside ${provisionMs}ms — nothing is proven, the next entry re-provisions it`,
    );
  }
  progress.failureStage = "pipeline";
  const token = await mintSandboxReadToken({ payload, commenter });
  progress.secretValues = [token];
  progress.failureStage = "sandbox";
  const cmds = buildGitOpsCommands({
    owner: payload.owner,
    repo: payload.repo,
    prNumber: payload.pr_number,
    cloneDir: CLONE_DIR,
    diffPath: DIFF_PATH,
  });

  const clone = await runPreparedCommand(sandbox, cmds.clone, {
    env: gitTransportEnv(token, llmProxy.enabled ? { caInfo: LLM_PROXY_CA_CERT_PATH } : undefined),
    timeout: EXEC_TIMEOUT_GIT_MS,
  });
  if (clone.exitCode !== 0) {
    throw new Error(`clone failed: exit ${clone.exitCode}, stdout ${clone.stdout.length}B`);
  }

  const rev = await runPreparedCommand(sandbox, cmds.checkedOutSha, {
    timeout: EXEC_TIMEOUT_GIT_MS,
  });
  if (rev.exitCode !== 0 || rev.stdout.trim() === "") {
    throw new Error(`cannot resolve head sha: git exit ${rev.exitCode}, stdout ${rev.stdout.length}B`);
  }
  return { sandbox, token, cmds, headSha: rev.stdout.trim(), llmProxy };
}

/**
 * The provider configuration the runner document carries: converted model chains
 * and custom declarations, exactly as they are serialized into the document.
 */
export function runnerProviderConfig(
  modelOverrides: Record<string, string> | undefined,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
): {
  modelOverrides: Record<string, string> | undefined;
  customProviders: CustomProviderDeclaration[] | undefined;
} {
  const customProviderIds: ReadonlySet<string> = new Set(
    (customProviders ?? []).map((provider) => provider.provider_id),
  );
  return {
    modelOverrides:
      modelOverrides === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(modelOverrides).map(([role, chain]) => [
              role,
              runtimeModelChain(chain, customProviderIds),
            ]),
          ),
    customProviders:
      customProviders === undefined ? undefined : customProviders.map(toRunnerCustomProvider),
  };
}

/**
 * The provider-configuration members the runner document adds outside the
 * artifact, serialized exactly as the document carries them.
 */
export function runnerProviderConfigJson(
  modelOverrides: Record<string, string> | undefined,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
): string {
  const config = runnerProviderConfig(modelOverrides, customProviders);
  return JSON.stringify({
    ...(config.modelOverrides !== undefined ? { modelOverrides: config.modelOverrides } : {}),
    ...(config.customProviders !== undefined ? { customProviders: config.customProviders } : {}),
  });
}

/**
 * The UTF-8 size of those members. Measured before admission, because model
 * overrides have no fixed bound: an assembled configuration that cannot fit the
 * transport must be refused as oversize input rather than fail after the charge.
 */
export function runnerProviderConfigDocumentBytes(
  modelOverrides: Record<string, string> | undefined,
  customProviders: readonly CustomProviderConsumerConfig[] | undefined,
): number {
  return new TextEncoder().encode(runnerProviderConfigJson(modelOverrides, customProviders)).byteLength;
}

/**
 * `runReviewAttempt` takes the prepared checkout, writes the runner input,
 * makes the blocking paid call at the attempt's absolute deadline and collects
 * the result documents. The caller's failure path reads the same
 * `progress` object, so a throw still carries the runner stage, its start
 * instant and the session's exact secret values.
 *
 * The attempt's row fences the paid step: this function claims `launched` in
 * one conditional statement before the call, so a lost reply, a retried entry
 * or a restart finds the row already launched and refuses a second launch as
 * `unknown`. After the paid call returns, the collected result and the
 * completion are written in ONE statement; a result that cannot be made durable
 * leaves the attempt `launched` and refuses to confirm completion.
 */
export type RunReviewAttemptInput = {
  deps: {
    log: AttemptLog;
    env: {
      DB: D1Like;
      DASHBOARD_ENCRYPTION_KEY?: string;
      REVIEW_INPUT_ACCOUNT_ID?: string;
      REVIEW_INPUT_BUCKET_NAME?: string;
      R2_PRESIGN_ACCESS_KEY_ID?: string;
      R2_PRESIGN_SECRET_ACCESS_KEY?: string;
    };
    reviewInputUrls?: ReviewInputUrlSigner;
  };
  sandbox: ReviewSandbox;
  token: string;
  level: ReviewLevel;
  appCfg: RunnerAppConfig;
  fields: AttemptLogFields;
  /** The selected review bot whose credentials the proxy resolves. */
  botId?: string;
  modelOverrides: Record<string, string> | undefined;
  customProviders: readonly CustomProviderConsumerConfig[] | undefined;
  runnerAnchor: RunnerBudgetAnchor;
  progress: ReviewAttemptProgress;
  attemptId: string;
  /** The small control fields persisted with the admission. */
  summary?: ReviewExecutionSummary;
  /** The stored artifact's exact identity: the runner validates it end to end. */
  artifact?: ArtifactRef;
  /** Legacy/direct-call fields, used only when `summary` is absent. */
  deadlineMs?: number;
  headSha?: string;
  reconFacts?: readonly string[];
  recheckInput?: RecheckInput;
  recheckAssignmentMaxBytes?: number;
  prContext?: PrContext;
  prChangedPaths?: readonly string[];
  ciStatus?: CiStatus;
  priorFindings?: PriorFinding[];
  contextIncomplete?: boolean;
  observedChangedLines?: number | null;
  seats?: number;
  reviewPolicy?: ReviewPolicyInput;
  /** Legacy admissions keep the whole-document write until they are re-prepared. */
  legacy?: {
    recheckInput: RecheckInput | undefined;
    recheckAssignmentMaxBytes: number | undefined;
    prContext: PrContext | undefined;
    priorFindings?: PriorFinding[];
    reviewPolicy?: ReviewPolicyInput;
    prChangedPaths?: readonly string[];
    ciStatus?: CiStatus;
    seats: number | undefined;
    contextIncomplete?: boolean;
  };
  /**
   * The admitted provider decision this callback resolved. Present on every
   * attempt with a decision row; the launch claim is then a CAS on it.
   */
  decision?: { providerConfigDigest: string };
  targetId?: string;
  usageWorkspaceId?: string;
  /** Billing identity the multi-bot fallback capability record binds to. */
  reviewId?: string;
  deploymentMode?: "saas" | "self-hosted";
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy };
  fallback?: {
    plan: FallbackPlan;
    reviewId: string;
    deploymentMode: "saas" | "self-hosted";
  };
};

export type PaidLaunch = {
  kind: "launched";
  launchNonce: string;
  gateSecretsEnc: string;
  /** The open-time reply-lost cause, when the exec may still be running. */
  cause?: string;
};

function reviewRunSummary(input: RunReviewAttemptInput): ReviewExecutionSummary {
  const runnerAnchor = input.runnerAnchor;
  return (
    input.summary ?? {
      headSha: input.headSha ?? "",
      runnerDeadlineMs: input.deadlineMs ?? Date.now(),
      runnerRequestedMs: runnerAnchor.requestedBudgetMs,
      runnerEffectiveMs: runnerAnchor.effectiveBudgetMs,
      runnerLimitedBy: runnerAnchor.limitedBy,
      budget: {
        requested_ms: runnerAnchor.requestedBudgetMs,
        effective_ms: runnerAnchor.effectiveBudgetMs,
        cutoff_ms: runnerAnchor.execDeadlineMs,
        deadline_ms: runnerAnchor.execDeadlineMs,
        work_units: null,
      },
      observedChangedLines: input.observedChangedLines ?? null,
      reconFacts: [...(input.reconFacts ?? [])],
      recheckPresent: input.recheckInput !== undefined,
      prContextPresent: input.prContext !== undefined,
      ...(input.seats === undefined ? {} : { seats: input.seats }),
      ...(input.recheckAssignmentMaxBytes === undefined
        ? {}
        : { recheckAssignmentMaxBytes: input.recheckAssignmentMaxBytes }),
    }
  );
}

function reviewRunLegacyInput(input: RunReviewAttemptInput): RunReviewAttemptInput["legacy"] {
  return (
    input.legacy ??
    (input.summary === undefined
      ? {
          recheckInput: input.recheckInput,
          recheckAssignmentMaxBytes: input.recheckAssignmentMaxBytes,
          prContext: input.prContext,
          priorFindings: input.priorFindings,
          reviewPolicy: input.reviewPolicy,
          ...(input.prChangedPaths === undefined ? {} : { prChangedPaths: input.prChangedPaths }),
          ...(input.ciStatus === undefined ? {} : { ciStatus: input.ciStatus }),
          seats: input.seats,
          ...(input.contextIncomplete === true ? { contextIncomplete: true } : {}),
        }
      : undefined)
  );
}

/** Everything the old `runReviewAttempt` did up to the paid exec OPEN. */
export async function launchReviewRunner(
  input: RunReviewAttemptInput,
): Promise<PaidLaunch | ReviewAttemptExecution> {
  const {
    deps,
    sandbox,
    token,
    level,
    appCfg,
    fields,
    botId,
    modelOverrides,
    customProviders,
    runnerAnchor,
    progress,
    attemptId,
    legacy,
    targetId,
    usageWorkspaceId,
  } = input;
  const summary = reviewRunSummary(input);
  const legacyInput = reviewRunLegacyInput(input);
  const { headSha, reconFacts, runnerDeadlineMs: deadlineMs } = summary;
  const observedChangedLines = summary.observedChangedLines;
  const recheckInput = legacyInput?.recheckInput;
  let entry: LaunchVerdict;
  try {
    entry = launchVerdict(await readReviewLaunch(deps.env.DB, attemptId));
  } catch (err) {
    if (err instanceof AttemptUnknownError) throw err;
    const detail = redactExactSecrets(
      redactSecrets(err instanceof Error ? err.message : String(err)),
      progress.secretValues,
    );
    deps.log.warn({ ...fields, error: detail }, "launch row unreadable — the paid step is not taken");
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the launch row could not be read — the paid step is not taken`,
      "review.container.unavailable",
    );
  }
  switch (entry.kind) {
    case "persisted":
      progress.runnerReturned = true;
      return entry.execution;
    case "never-paid":
      break;
    case "paid-unknown":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: its paid step was already launched and its result is not durable — refusing a second launch`,
        "review.paid.reply_lost",
      );
    case "paid-failed":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: its paid step returned a failure — refusing a second launch`,
        "review.container.lost_after_claim",
      );
    case "owned-by-cleanup":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: a cleanup owns this container's destruction — refusing to run the paid step on it`,
        "review.container.lost_before_paid",
      );
    case "unrecognised":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: its launch row is in a state this build cannot interpret — refusing the paid step`,
        "review.container.lost_before_paid",
      );
    case "never-claimed":
      throw new AttemptUnknownError(
        `attempt ${attemptId}: it holds no provisioning claim — nothing was launched for it`,
        "review.container.lost_before_paid",
      );
    default:
      return noLaunchState(entry);
  }
  // One nonce for the whole paid attempt: the runner stamps it into its
  // token-usage document and the launcher writes it into the process evidence
  // before the exec, so a preemption can prove the document belongs to THIS
  // launch — two independently minted values refuse every settlement.
  const tokenUsageNonce = crypto.randomUUID();
  const customProviderIds: ReadonlySet<string> = new Set(
    (customProviders ?? []).map((provider) => provider.provider_id),
  );
  const llmProxy =
    input.llmProxy ?? {
      enabled: (await getLlmProxyEnabled(deps.env.DB)).value,
      policy: (await getLlmProxyPolicy(deps.env.DB)).value,
    };
  const fallback = input.fallback;
  let capability: CapabilityPlan | undefined;
  if (llmProxy.enabled) {
    let capabilityFallback: CapabilityFallback | undefined;
    if (fallback !== undefined) {
      const reviewId = input.reviewId;
      const deploymentMode = input.deploymentMode;
      if (
        typeof reviewId !== "string" ||
        reviewId === "" ||
        deploymentMode === undefined ||
        typeof usageWorkspaceId !== "string" ||
        usageWorkspaceId === ""
      ) {
        throw new ConfigUnresolvedError(
          `attempt ${attemptId}: the LLM proxy multi-bot fallback needs its billing identity — nothing was launched`,
        );
      }
      const appId =
        typeof fields.app_id === "string" && fields.app_id !== ""
          ? fields.app_id
          : fallback.plan.appId;
      capabilityFallback = {
        plan: fallback.plan,
        workspaceId: usageWorkspaceId,
        appId,
        reviewId,
        level,
        deploymentMode,
      };
    }
    capability = await prepareCapabilityPlan(
      appCfg,
      customProviders,
      fields,
      attemptId,
      deadlineMs,
      deps.log,
      botId,
      llmProxy.policy,
      modelOverrides,
      capabilityFallback,
    );
  }
  const aliasPlan = capability?.aliasPlan;
  const runnerProvider =
    aliasPlan === undefined
      ? runnerProviderConfig(modelOverrides, customProviders)
      : {
          modelOverrides:
            Object.keys(aliasPlan.roleOverrides).length === 0
              ? undefined
              : aliasPlan.roleOverrides,
          customProviders: undefined,
        };
  const runnerModelOverrides = runnerProvider.modelOverrides;
  const runnerCustomProviders = runnerProvider.customProviders;
  const runnerProxyCustomProviders =
    capability === undefined || runnerCustomProviders === undefined
      ? runnerCustomProviders
      : runnerCustomProviders.map((declaration) => ({
          ...declaration,
          base_url: proxyBaseUrl(declaration.provider_id),
        }));
  const proxyMode =
    capability === undefined
      ? undefined
      : aliasPlan !== undefined
        ? { host: LLM_PROXY_HOST, aliases: aliasPlan.aliasProviders }
        : { host: LLM_PROXY_HOST, builtinProviders: capability.builtinProviders };
  const runtimeInput = {
    worktreePath: CLONE_DIR,
    reconFacts,
    capabilityHosts: [],
    outerDeadlineEpochMs: deadlineMs,
    ...(runnerModelOverrides !== undefined ? { modelOverrides: runnerModelOverrides } : {}),
    ...(runnerProxyCustomProviders !== undefined
      ? { customProviders: runnerProxyCustomProviders }
      : {}),
    ...(proxyMode !== undefined ? { proxyMode } : {}),
    ...(capability !== undefined
      ? { poolManifest: buildPoolManifest(capability.credentialProviderIds) }
      : {}),
    tokenUsageNonce,
  };
  // NEW admissions fetch the snapshot themselves from short-lived private URLs:
  // the Worker writes only this small descriptor. A legacy admission (no summary)
  // keeps the whole-document write until it is re-prepared.
  const manifestBound = summary.manifestBytes !== undefined && summary.manifestDigest !== undefined;
  let runnerInputBytes: Uint8Array;
  if (manifestBound) {
    try {
    const db = deps.env.DB;
    const source = await describeStoredReviewInput(db, attemptId);
    if (source === null) throw new Error("the admitted artifact has no stored pointer — refusing the paid step");
    const expires = reviewInputUrlExpirySeconds(deadlineMs);
    const signer = deps.reviewInputUrls ?? reviewInputUrlSigner(deps.env);
    // Every bearer URL is a secret from the instant it exists: register it
    // before any later fallible step so no log/failure formatter can print it.
    const sign = async (key: string): Promise<string> => {
      const url = await signer.sign(key, expires);
      progress.secretValues.push(url);
      return url;
    };
    const admitted =
      input.artifact ??
      (await readInputAdmission(deps.env.DB, attemptId)) ?? {
        attemptId,
        headSha,
        bytes: 0,
        digest: "",
      };
    const identity = {
      attemptId,
      headSha,
      bytes: admitted.bytes,
      digest: admitted.digest,
      recheckPresent: summary.recheckPresent,
      prContextPresent: summary.prContextPresent,
      ...(summary.seats === undefined ? {} : { seats: summary.seats }),
      ...(summary.recheckAssignmentMaxBytes === undefined
        ? {}
        : { recheckAssignmentMaxBytes: summary.recheckAssignmentMaxBytes }),
    };
    const runnerInput =
      source.kind === "manifest"
        ? {
            ...runtimeInput,
            artifact: {
              ...identity,
              kind: "manifest" as const,
              url: await sign(source.key),
              manifestBytes: summary.manifestBytes,
              manifestDigest: summary.manifestDigest,
              chunks: await Promise.all(
                Array.from(new Map(source.chunks.map((chunk) => [chunk.key, chunk])).values()).map(
                  async (chunk) => ({ ...chunk, url: await sign(chunk.key) }),
                ),
              ),
            },
          }
        : {
            ...runtimeInput,
            artifact: {
              ...identity,
              kind: "object" as const,
              url: await sign(source.key),
            },
          };
    // The descriptor is provider configuration + ordered chunk URLs, and the
    // admission already proved that combination fits the document ceiling.
    // A second, smaller cap here would reject an admitted configuration AFTER
    // the charge, so none is applied.
    runnerInputBytes = new TextEncoder().encode(JSON.stringify(runnerInput));
    } catch (error) {
      // Signing/descriptor errors may quote a URL; strip every URL before the
      // message becomes a phase failure, log line or diagnostic.
      throw new Error(redactReviewInputUrls(error instanceof Error ? error.message : String(error)));
    }
  } else {
    const runnerInput = {
      ...runtimeInput,
      ...(legacyInput?.recheckInput !== undefined ? { recheck: legacyInput.recheckInput } : {}),
      ...(legacyInput?.recheckAssignmentMaxBytes !== undefined
        ? { recheckAssignmentMaxBytes: legacyInput.recheckAssignmentMaxBytes }
        : {}),
      ...(legacyInput?.prContext !== undefined ? { prContext: legacyInput.prContext } : {}),
      ...priorFindingsSnapshotField(legacyInput?.priorFindings, [token, ...progress.secretValues]),
      ...(legacyInput?.reviewPolicy !== undefined ? { reviewPolicy: legacyInput.reviewPolicy } : {}),
      ...(legacyInput?.prChangedPaths !== undefined ? { prChangedPaths: legacyInput.prChangedPaths } : {}),
      ...(legacyInput?.ciStatus !== undefined ? { ciStatus: legacyInput.ciStatus } : {}),
      ...(legacyInput?.seats !== undefined ? { seats: legacyInput.seats } : {}),
      ...(legacyInput?.contextIncomplete === true ? { contextIncomplete: true } : {}),
    };
    runnerInputBytes = new TextEncoder().encode(JSON.stringify(runnerInput));
    if (runnerInputBytes.byteLength > RUNNER_DOCUMENT_MAX_BYTES) {
      throw new Error(
        `the runner input document is ${runnerInputBytes.byteLength} bytes, above its ${RUNNER_DOCUMENT_MAX_BYTES}-byte file transport bound`,
      );
    }
  }
  // A fresh path per execution: a write the SDK aborts can never touch the file
  // a later retry uses, even if the old shim's process is not yet quiescent.
  const runnerInputPath = `${RUNNER_INPUT_PATH}.${crypto.randomUUID()}`;
  const inputWriteWindowMs = deadlineMs - Date.now();
  const inputWriteTimeoutMs = boundedStepTimeout(
    deadlineMs,
    EXEC_TIMEOUT_GIT_MS,
    "runner input write",
    "runner",
    deadlineMs - inputWriteWindowMs,
  );
  const writeStartedAt = Date.now();
  let writeInput: Awaited<ReturnType<ReviewSandbox["writeFile"]>>;
  try {
    writeInput = await sandbox.writeFile(attemptMarker(attemptId), runnerInputPath, runnerInputBytes, {
      deadlineEpochMs: Math.min(deadlineMs, Date.now() + inputWriteTimeoutMs),
    });
  } catch {
    const cause = constantCause("the runner input file RPC failed", writeStartedAt);
    throw new AttemptUnknownError(
      `the attempt container could not be read at the review step (reply-lost) — ${cause} — nothing may be concluded`,
      "review.paid.reply_lost",
      cause,
    );
  }
  switch (writeInput.kind) {
    case "written":
      break;
    case "deadline-spent":
      if (inputWriteWindowMs <= EXEC_TIMEOUT_GIT_MS) {
        throw new BudgetExhaustedError(
          {
            kind: "budget-exhausted",
            cause: "sandbox-kill",
            tier: level,
            budgetWindow: "runner",
            limitedBy: runnerAnchor.limitedBy,
            budgetMs: runnerAnchor.effectiveBudgetMs,
            seatsDispatched: 0,
            seatsStopped: 0,
            changedLines: observedChangedLines,
          },
          "runner input write killed at the anchored runner deadline",
        );
      }
      throw new Error("runner input write failed: the write deadline was spent");
    case "not-running":
    case "marker-mismatch":
      throw new ContainerLostBeforePaidError(
        `the attempt container did not carry this attempt's preparation (${writeInput.kind}) — nothing was charged, a new attempt runs`,
      );
    case "marker-unreadable":
      throw new AttemptUnknownError(
        "the attempt container could not be read at the review step (marker-unreadable) — nothing may be concluded",
        "review.paid.reply_lost",
      );
    case "retired":
      throw new AttemptUnknownError(
        "the attempt's slot is retired — nothing may run on it and nothing is charged",
        "review.container.retired",
      );
    case "failed":
      throw new Error(`runner input write failed: ${writeInput.cause}`);
  }

  progress.failureStage = "runner";
  const runnerEnv = buildRunnerEnv(
    appCfg,
    customProviderIds,
    attemptId,
    capability === undefined
      ? undefined
      : aliasPlan === undefined
        ? { llmProxy: true }
        : { llmProxy: true, aliasModelChain: aliasPlan.defaultChain },
  );
  const credentials = await buildRunnerCredentials(
    appCfg,
    deps.log,
    fields,
    customProviders,
    attemptId,
    capability === undefined
      ? undefined
      : { token: capability.token, providerIds: capability.credentialProviderIds },
  );
  // MERGE, never replace: signed review-input URLs are bearer secrets and were
  // registered before this point. Replacing would drop them from every later
  // redaction and sealed-secret set.
  progress.secretValues = [
    ...new Set([
      ...progress.secretValues,
      ...sessionSecretValues(runnerEnv, credentials.keyValues, token),
      // The container-held capability token is redacted like any other secret;
      // it is not a BYOK key, so the zero-key gate contract still holds.
      ...(capability === undefined ? [] : [capability.token]),
    ]),
  ];
  const gateSecretsEnc = await sealGateSecrets(
    deps.env.DASHBOARD_ENCRYPTION_KEY,
    attemptId,
    progress.secretValues,
  );
  const recheckExpectation: RecheckExpectation | null =
    recheckInput !== undefined
      ? {
          headSha: recheckInput.headSha,
          rowIds: new Set(recheckInput.targets.map((target) => target.rowId)),
          full: recheckInput,
        }
      : summary.recheckPresent && summary.recheckHeadSha !== undefined && summary.recheckRowIds !== undefined
        ? { headSha: summary.recheckHeadSha, rowIds: new Set(summary.recheckRowIds), full: null }
        : null;
  const runnerCmd = runnerCommand(
    RUNNER_PATH,
    level,
    runnerInputPath,
    recheckExpectation !== null ? RECHECK_OUTPUT_PATH : undefined,
    summary.prContextPresent ? REPORT_OUTPUT_PATH : undefined,
  );
  const beforeClaimMs = deadlineMs - Date.now();
  if (beforeClaimMs <= 0) {
    throw new RoundBudgetSpent(
      `round budget spent: runner declined — the exec deadline is spent (${beforeClaimMs}ms left for it)`,
      "runner",
    );
  }
  let launch: LaunchClaim;
  try {
    launch = await claimReviewLaunch(
      deps.env.DB,
      attemptId,
      Date.now(),
      input.decision === undefined ? undefined : { providerConfigDigest: input.decision.providerConfigDigest },
    );
  } catch (err) {
    if (err instanceof AttemptUnknownError) throw err;
    const detail = redactExactSecrets(
      redactSecrets(err instanceof Error ? err.message : String(err)),
      progress.secretValues,
    );
    deps.log.warn({ ...fields, error: detail }, "launch claim failed — the paid step is not taken");
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the launch claim could not be read back — the paid step is not taken`,
      "review.container.unavailable",
    );
  }
  if (!launch.ok) {
    if (launch.reason === "persisted") {
      progress.runnerReturned = true;
      return launch.execution;
    }
    if (launch.reason === "decision-moved") {
      // Payment is proven only by the attempt's own durable usage row; a lost
      // read means "cannot prove a charge", so the honest wording is used.
      const charged = await hasUsageEventForAttempt(deps.env.DB, attemptId).catch((err) => {
        const detail = redactExactSecrets(
          redactSecrets(err instanceof Error ? err.message : String(err)),
          progress.secretValues,
        );
        deps.log.warn(
          { ...fields, attempt_id: attemptId, error: detail },
          "attempt charge lookup failed after decision-moved launch claim — treating charge as unproven",
        );
        return false;
      });
      throw new ConfigDecisionMovedError(attemptId, charged);
    }
    throw new AttemptUnknownError(
      `attempt ${attemptId}: another entry owns the paid step (${launch.reason}) — refusing a second launch`,
      launch.reason === "failed"
        ? "review.container.lost_after_claim"
        : launch.reason === "already-launched"
          ? "review.paid.reply_lost"
          : "review.container.lost_before_paid",
    );
  }
  const capStop = (reason: string): BudgetExhaustedError =>
    new BudgetExhaustedError(
      {
        kind: "budget-exhausted",
        cause: "consumer-deadline",
        tier: level,
        budgetWindow: "runner",
        limitedBy: runnerAnchor.limitedBy,
        budgetMs: runnerAnchor.effectiveBudgetMs,
        seatsDispatched: 0,
        seatsStopped: 0,
        changedLines: observedChangedLines,
      },
      reason,
    );
  const runnerTimeout = Math.max(0, deadlineMs - Date.now());
  if (runnerTimeout === 0) {
    await recordReviewFailure(deps.env.DB, attemptId, Date.now());
    throw capStop("runner declined after the launch claim — the deadline was spent by the claim");
  }
  if (capability !== undefined) {
    if (sandbox.armLlmProxy === undefined) {
      await recordReviewFailure(deps.env.DB, attemptId, Date.now());
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: the sandbox cannot arm the LLM proxy — refusing to start the runner`,
      );
    }
    try {
      await sandbox.armLlmProxy(capability.record);
    } catch {
      await recordReviewFailure(deps.env.DB, attemptId, Date.now());
      throw new ConfigUnresolvedError(
        `attempt ${attemptId}: the sandbox could not arm the LLM proxy — refusing to start the runner`,
      );
    }
  }
  progress.runnerStartedAt = Date.now();
  const marker = attemptMarker(attemptId);
  const observe: ExecObserve = { attemptId, redact: progress.secretValues, launchNonce: tokenUsageNonce };
  const paidOpts = {
    cwd: CLONE_DIR,
    env: runnerEnv,
    ...(credentials.payload === undefined ? {} : { stdin: credentials.payload }),
    deadlineEpochMs: deadlineMs,
  };
  const paidLaunch: PaidLaunch = {
    kind: "launched",
    launchNonce: tokenUsageNonce,
    gateSecretsEnc,
  };
  if (sandbox.runDetached === undefined || sandbox.takeRun === undefined) {
    // A sandbox double without the detached pair: the blocking call answers in place.
    const read = await markedCommand(sandbox, marker, runnerCmd, paidOpts, observe);
    if (read.kind === "deadline-spent") {
      progress.runnerStartedAt = undefined;
      await recordReviewFailure(deps.env.DB, attemptId, Date.now());
      throw capStop(
        `runner declined inside the container — the deadline was spent before the exec started (${read.remainingMs}ms left)`,
      );
    }
    if (
      read.kind === "not-running" ||
      read.kind === "marker-mismatch" ||
      read.kind === "marker-unreadable" ||
      read.kind === "retired"
    ) {
      progress.runnerStartedAt = undefined;
      await recordReviewFailure(deps.env.DB, attemptId, Date.now());
      throw new ContainerLostAfterClaimError(
        `the attempt container was lost after its launch was claimed (${read.kind}) — the paid exec was never sent`,
      );
    }
    return settleReviewRunner({ ...input, launch: paidLaunch, read });
  }
  const openedAtMs = Date.now();
  let started: DetachedStart;
  try {
    started = await sandbox.runDetached(marker, runnerCmd, paidOpts, observe);
  } catch (err) {
    started = {
      kind: "reply-lost",
      cause: execCause(err, openedAtMs, execSensitiveValues(runnerCmd, paidOpts)),
    };
  }
  if (started.kind === "started") return paidLaunch;
  if (started.kind === "reply-lost") {
    deps.log.warn(
      started.cause === undefined ? { ...fields } : { ...fields, exec_cause: started.cause },
      "paid exec reply lost — the process may still be running",
    );
    return started.cause === undefined ? paidLaunch : { ...paidLaunch, cause: started.cause };
  }
  if (started.kind === "deadline-spent") {
    progress.runnerStartedAt = undefined;
    await recordReviewFailure(deps.env.DB, attemptId, Date.now());
    throw capStop(
      `runner declined inside the container — the deadline was spent before the exec started (${started.remainingMs}ms left)`,
    );
  }
  progress.runnerStartedAt = undefined;
  await recordReviewFailure(deps.env.DB, attemptId, Date.now());
  throw new ContainerLostAfterClaimError(
    `the attempt container was lost after its launch was claimed (${started.kind}) — the paid exec was never sent`,
  );
}

/** The exit classification, side documents and `completeReviewLaunch` of `runReviewAttempt`. */
export async function settleReviewRunner(
  input: RunReviewAttemptInput & { launch: PaidLaunch; read: MarkedRun | "absent" },
): Promise<ReviewAttemptExecution> {
  const {
    deps,
    sandbox,
    level,
    fields,
    runnerAnchor,
    progress,
    attemptId,
    targetId,
    usageWorkspaceId,
    launch,
    read,
  } = input;
  const summary = reviewRunSummary(input);
  const legacyInput = reviewRunLegacyInput(input);
  const { headSha, runnerDeadlineMs: deadlineMs } = summary;
  const observedChangedLines = summary.observedChangedLines;
  const recheckInput = legacyInput?.recheckInput;
  const tokenUsageNonce = launch.launchNonce;
  const gateSecretsEnc = launch.gateSecretsEnc;
  progress.failureStage = "runner";
  progress.secretValues = await openGateSecrets(
    deps.env.DASHBOARD_ENCRYPTION_KEY,
    attemptId,
    launch.gateSecretsEnc,
  );
  const recheckExpectation: RecheckExpectation | null =
    recheckInput !== undefined
      ? {
          headSha: recheckInput.headSha,
          rowIds: new Set(recheckInput.targets.map((target) => target.rowId)),
          full: recheckInput,
        }
      : summary.recheckPresent && summary.recheckHeadSha !== undefined && summary.recheckRowIds !== undefined
        ? { headSha: summary.recheckHeadSha, rowIds: new Set(summary.recheckRowIds), full: null }
        : null;
  const runnerTimeout = Math.max(0, deadlineMs - Date.now());
  progress.runnerStartedAt = Date.now();
  const detachedRead: MarkedRun | "absent" =
    launch.cause !== undefined &&
    (read === "absent" || (read.kind === "reply-lost" && read.cause === undefined))
      ? { kind: "reply-lost", cause: launch.cause }
      : read;
  let run: PaidRun;
  try {
    run = await runPaidCommand(
      sandbox,
      attemptMarker(attemptId),
      undefined,
      { deadlineEpochMs: deadlineMs },
      deps.log,
      fields,
      { attemptId, redact: progress.secretValues, launchNonce: tokenUsageNonce },
      detachedRead,
    );
  } catch (err) {
    if (err instanceof ContainerLostAfterClaimError) {
      progress.runnerStartedAt = undefined;
      await recordReviewFailure(deps.env.DB, attemptId, Date.now());
      throw err;
    }
    if (!(err instanceof ExecDeadlineRefusedError)) throw err;
    progress.runnerStartedAt = undefined;
    await recordReviewFailure(deps.env.DB, attemptId, Date.now());
    throw new BudgetExhaustedError(
      {
        kind: "budget-exhausted",
        cause: "consumer-deadline",
        tier: level,
        budgetWindow: "runner",
        limitedBy: runnerAnchor.limitedBy,
        budgetMs: runnerAnchor.effectiveBudgetMs,
        seatsDispatched: 0,
        seatsStopped: 0,
        changedLines: observedChangedLines,
      },
      `runner declined inside the container — the deadline was spent before the exec started (${err.remainingMs}ms left)`,
    );
  }
  progress.runnerReturned = true;
  const runnerElapsedMs = Date.now() - progress.runnerStartedAt;
  const lastStage = lastRunnerStage(run.stderr, progress.secretValues);
  progress.lastStage = lastStage;
  // A recovered run's process evidence belongs to the teardown input on EVERY
  // failure path below: the process is known exited even when its outcome is
  // not a usable result.
  // The durable handoff carries the nonce-free teardown projection, never the
  // in-memory comparison value.
  const recoveredEvidence =
    run.observation === undefined
      ? undefined
      : { observation: sandboxTeardownObservation(run.observation), stopReason: "exited" as const };
  const readFailureUsage = async (): Promise<TokenUsageBucket[] | undefined> =>
    targetId !== undefined && usageWorkspaceId !== undefined
      ? (
          await readTokenUsage(sandbox, attemptMarker(attemptId), tokenUsageNonce, deps.log, {
            ...fields,
            failure_path: true,
          })
        ).doc?.buckets
      : undefined;
  if (run.exitCode === 124) {
    deps.log.warn(
      {
        ...fields,
        stderr_tail: redactExactSecrets(redactSecrets(run.stderr), progress.secretValues).slice(-STDERR_TAIL_MAX),
        ...(lastStage === undefined ? {} : { last_stage: lastStage }),
      },
      "runner exec killed at the anchored deadline (provider stderr on this line only)",
    );
    const failureUsage = await readFailureUsage();
    throw new BudgetExhaustedError(
      {
        kind: "budget-exhausted",
        cause: "sandbox-kill",
        tier: level,
        budgetWindow: "runner",
        limitedBy: runnerAnchor.limitedBy,
        budgetMs: runnerAnchor.effectiveBudgetMs,
        seatsDispatched: null,
        seatsStopped: null,
        changedLines: observedChangedLines,
      },
      `runner exec killed at its deadline: exit 124, stdout ${new TextEncoder().encode(run.stdout).length}B${lastStageNote(lastStage)}`,
      lastStage,
      recoveredEvidence,
      failureUsage,
    );
  }
  if (run.exitCode !== 0) {
    const failureUsage = await readFailureUsage();
    const detail = runnerFailureDetail(run, progress.secretValues, lastStage);
    const failure = new Error(detail);
    if (lastStage !== undefined) (failure as Error & { lastStage?: string }).lastStage = lastStage;
    if (recoveredEvidence !== undefined) Object.assign(failure, recoveredEvidence);
    if (failureUsage !== undefined) Object.assign(failure, { tokenUsage: failureUsage });
    throw failure;
  }
  deps.log.info(
    {
      ...fields,
      elapsed_ms: runnerElapsedMs,
      ...(lastStage === undefined ? {} : { last_stage: lastStage }),
    },
    `runner finished in ${runnerElapsedMs}ms (budget ${runnerTimeout}ms)`,
  );

  const budgetSignal = parseBudgetExhaustedSignal(run.stdout);
  if (budgetSignal.ok) {
    const failureUsage = await readFailureUsage();
    throw new BudgetExhaustedError(
      {
        kind: "budget-exhausted",
        cause: "runner-deadline",
        tier: level,
        budgetWindow: "runner",
        limitedBy: runnerAnchor.limitedBy,
        budgetMs: runnerAnchor.effectiveBudgetMs,
        seatsDispatched: budgetSignal.signal.seatsDispatched,
        seatsStopped: budgetSignal.signal.seatsStopped,
        changedLines: observedChangedLines,
      },
      `runner signalled budget exhaustion (seats ${budgetSignal.signal.seatsStopped}/${budgetSignal.signal.seatsDispatched})${lastStageNote(lastStage)}`,
      lastStage,
      recoveredEvidence,
      failureUsage,
    );
  }

  progress.failureStage = "pipeline";

  const marker = attemptMarker(attemptId);
  const recheck = recheckExpectation !== null ? await readRecheckDoc(sandbox, marker, recheckExpectation) : null;

  const report: ReportDoc | null =
    summary.prContextPresent
      ? await readReportDoc(sandbox, marker, progress.secretValues, headSha, deps.log, fields, attemptId)
      : null;

  const [appliedProvider, tokenUsage] = await Promise.all([
    readAppliedProvider(sandbox, marker, progress.secretValues, deps.log, fields, attemptId),
    targetId !== undefined && usageWorkspaceId !== undefined
      ? readTokenUsage(sandbox, marker, tokenUsageNonce, deps.log, fields)
      : Promise.resolve<TokenUsageRead>({ doc: null, status: null, detail: null }),
  ]);
  // The side document is read by a later command, after `runner_result` was
  // already emitted: this is where the applied model and the buckets land. The
  // event is buffered, never awaited here — diagnostics may not spend the
  // attempt — and every string is redacted now because the drained batch
  // crosses the Workflow step boundary without the exact secret values.
  try {
    const redact = (text: string | null): string | null =>
      text === null ? null : redactExactSecrets(redactSecrets(text), progress.secretValues);
    enqueueSandboxDiagnostics(attemptId, [
      {
        source: "runner",
        event: "runner_token_usage",
        attempt_id: attemptId,
        workflow_instance: attemptId,
        stage: progress.failureStage,
        data: {
          applied_provider: redact(appliedProvider),
          buckets: (tokenUsage.doc?.buckets ?? []).map((bucket) => ({
            provider: redact(bucket.provider),
            model: redact(bucket.model),
            total: bucket.total,
            requests: bucket.requests,
            cost_usd: bucket.costUsd,
          })),
          status: tokenUsage.status,
          detail: redact(tokenUsage.detail),
        },
      },
    ]);
  } catch {
    // A diagnostic must never change the paid result.
  }

  const secretValues = progress.secretValues;
  const stdoutRedaction = redactRetainedRun(run.stdout, secretValues);
  const recheckRedaction = redactDocument(recheck, secretValues, "recheck");
  const reportRedaction = redactDocument(report, secretValues, "report");
  const providerRedaction = redactDocument(appliedProvider, secretValues, "text");
  const execution = {
    run: { stdout: stdoutRedaction, stderr: "", exitCode: run.exitCode },
    recheck: recheckRedaction.value,
    report: reportRedaction.value,
    appliedProvider: providerRedaction.value,
    // A recovered result was already capped to cross the step boundary; the
    // count it dropped must survive collection so publication still states it.
    ...(run.omittedFindings === undefined ? {} : { omitted_findings: run.omittedFindings }),
    // The recovered process's final observation rides the durable result so
    // teardown reads it instead of probing a container it is about to destroy.
    // Only the nonce-free teardown projection crosses this boundary.
    ...(run.observation === undefined ? {} : { observation: sandboxTeardownObservation(run.observation) }),
  };
  // A RECOVERED result must fit the ACTUAL serialized execution — the exact
  // shape `encodeExecution` persists, now carrying the post-runner side
  // documents and the omitted count. The early guard could only measure the
  // document alone, so a document that fit there together with a near-bound
  // recheck/report record would otherwise be persisted (and returned) as a
  // success larger than the step budget.
  if (run.recovered === true) {
    const executionBytes = stepEncoder.encode(encodeExecution(execution)).byteLength;
    if (executionBytes > STEP_RESULT_MAX_BYTES - STEP_RESULT_SAFETY_BYTES) {
      throw new PaidExecReplyLostError(
        `the paid execution is ${executionBytes} bytes, above the review step budget — the recovered result is not persisted`,
        undefined,
        {
          observation: run.observation === undefined ? null : sandboxTeardownObservation(run.observation),
          stopReason: "result_uncollectible",
        },
      );
    }
  }
  let recorded = false;
  try {
    const completedAtMs = Date.now();
    const usageWrite: ReviewTokenUsageWrite | null =
      targetId !== undefined &&
      usageWorkspaceId !== undefined &&
      tokenUsage.doc !== null &&
      tokenUsage.doc.buckets.length > 0
        ? {
            attemptId,
            targetId,
            workspaceId: usageWorkspaceId,
            occurredAt: new Date(completedAtMs).toISOString(),
            buckets: tokenUsage.doc.buckets,
          }
        : null;
    recorded = await completeReviewLaunch(deps.env.DB, attemptId, execution, completedAtMs, gateSecretsEnc, usageWrite);
  } catch (err) {
    const detail = redactExactSecrets(
      redactSecrets(err instanceof Error ? err.message : String(err)),
      progress.secretValues,
    );
    deps.log.warn(
      { ...fields, error: detail },
      "launch completion write failed — the result is not confirmed durable",
    );
    bufferAttemptEvent(attemptId, {
      source: "workflow",
      event: "side_store_fault",
      phase: "review",
      data: { store: "launch", op: "write", detail },
    });
  }
  if (!recorded) {
    throw new AttemptUnknownError(
      `attempt ${attemptId}: the paid result could not be recorded as durable — completion is not confirmed`,
      "review.paid.reply_lost",
      undefined,
      recoveredEvidence,
    );
  }
  // No diagnostic wait here: the buffered events are drained by the Workflow's
  // own post-review step, outside this step's timeout.
  return execution;
}

/** Direct-call composition of the detached pair; the Workflow drives the two steps itself. */
export async function runReviewAttempt(input: RunReviewAttemptInput): Promise<ReviewAttemptExecution> {
  const launched = await launchReviewRunner(input);
  if (!("kind" in launched)) return launched;
  const taken = await input.sandbox
    .takeRun?.(attemptMarker(input.attemptId), input.attemptId)
    .catch(() => ({ kind: "absent" as const }));
  const read = taken === undefined || taken.kind === "absent" ? "absent" : taken;
  return settleReviewRunner({ ...input, launch: launched, read });
}
