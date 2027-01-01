import { ATTRIBUTION_EXCLUDED_STAGES, sqlStageList } from "../contracts/failure-stages";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { FINDING_SEVERITIES, MUST_FIX_SEVERITY } from "../contracts/finding-severity";
import { CHAIN_MULTIPLIER_MAX, isBotMultiplier, isRpCeiling } from "../contracts/rp-limits";
import { getSandboxImage } from "../contracts/sandbox-images";
import { DEFAULT_CHECK_MIN_SCORE } from "../contracts/review-gate";
import {
  FREE_PLAN_ID,
  PRO_PLAN_ID,
  isFreeTierPlan,
  resolveWorkspacePlan,
  type FreeSharedBotEligibility,
  type PlanLimits,
} from "./entitlement";
import {
  OFFICIAL_WORKSPACE_KEY,
  getProAppLimit,
} from "./runtime-config-store";
import {
  REVIEW_CONFIG_OVERRIDE_ALL,
  REVIEW_CONFIG_OVERRIDE_BITS,
  classifyCreateTargetFacts,
  createTargetStatements,
  repoAdmissionSql,
  type CreateTargetFacts,
  type CreateTargetInput,
  type CreateTargetOutcome,
  type CreateTargetWriteGuard,
  type ReviewTargetRow,
} from "./targets-store";
import { readBotSetupReadiness } from "./bot-setup-readiness";
import { pendingUnknownPredicate } from "../store/inflight-store";
import { runD1Batch } from "../store/d1-batch";
import type { DeploymentMode } from "../worker/env";
import type { WorkspaceRole } from "./workspace-store";

/** A row of `github_apps` (D1 column names, snake_case; migrations 0004/0036). */
export type GithubAppRow = {
  id: string;
  github_app_id: number;
  name: string;
  private_key_enc: string;
  webhook_secret_enc: string;
  /** Migration 0130: the public OAuth client id; NULL until configured. */
  client_id: string | null;
  /** Migration 0130: the OAuth client secret, sealed under this App's AAD. */
  client_secret_enc: string | null;
  created_by: string;
  status: GithubAppStatus;
  deleted_at: string | null;
  review_enabled: number;
  github_visibility: GithubVisibility | null;
  last_webhook_at: string | null;
  github_name: string | null;
  github_description: string | null;
  github_html_url: string | null;
  github_avatar_url: string | null;
  github_slug: string | null;
  github_metadata_synced_at: string | null;
  github_metadata_attempted_at: string | null;
  created_at: string;
  updated_at: string;
  scope: BotScope;
  workspace_id?: string;
};

export type GithubAppStatus = "active" | "disabled";

/**
 * The guarded credential write's five answers: `set` wrote the row,
 * `not_creator` found a live App owned by another login, `not_owner_workspace`
 * found the request workspace is not the one that owns the App,
 * `not_manager` found the creator no longer holding a live owner/admin
 * membership of that workspace, and `unknown_app` found none (absent or
 * retired). The four refusals write nothing.
 */
export type AppClientCredentialsOutcome =
  | "set"
  | "not_creator"
  | "not_owner_workspace"
  | "not_manager"
  | "unknown_app";

/**
 * An execution-facing App row: the two resolutions INNER JOIN `app_workspaces`,
 * so `workspace_id` is present by construction. Typing it here (instead of at
 * the call sites with `!`) keeps the invariant where SQL enforces it — a future
 * LEFT JOIN breaks the read's type rather than binding `undefined`.
 */
export type GithubAppTenantRow = GithubAppRow & { workspace_id: string };

/**
 * One row of a workspace's visible-App set (`WORKSPACE_APPS_SQL`): the App's
 * columns, the workspace that OWNS it, and whether this workspace installed
 * it. An install-only App answers `workspace_id` NULL — this workspace neither
 * owns nor maps it — so the type keeps the nullability the SQL can produce.
 */
export type WorkspaceAppRow = Omit<GithubAppTenantRow, "workspace_id"> & {
  workspace_id: string | null;
  installed: number;
};

/**
 * A bot-scoped read (SCOPED_BOT_SQL / VISIBLE_BOT_SQL): the BOT's own columns
 * and nothing else. D5/D34 — no App owns a bot: authorization reads
 * `workspace_id` and the bot's own `scope`, never a same-id App row. App
 * fields a surface needs (the mount list) arrive with `install-state-chain`
 * reading `app_install_bots`; until then the mount list is empty.
 */
export type BotScopedRow = {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  scope: BotScope;
  shared_at: string | null;
  sandbox_image_id: string;
  multiplier: number;
  monthly_rp: number | null;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Cached GitHub App visibility (migration 0045, the `github_visibility`
 * column value domain). `unknown` is also what a NULL column reads as. The
 * anonymous `GET /apps/{slug}` probe answers public/404 and `null` to a
 * no-answer; both callers keep the last stored value on `null`.
 */
export type GithubVisibility = "public" | "private" | "unknown";

/** Input for createApp — encrypted payloads are built by the caller. */
export type CreateAppInput = {
  id: string;
  githubSlug: string | null;
  githubAppId: number;
  name: string;
  privateKeyEnc: string;
  webhookSecretEnc: string;
  /**
   * The manifest conversion's OAuth pair (migration 0130). Omitted by test
   * fixtures — an App without them reads NULL and is filled in later by its
   * creator. See docs/specs/feature/bot-scope-and-claiming.md.
   */
  clientId?: string | null;
  clientSecretEnc?: string | null;
  createdBy: string;
  workspaceId: string;
  /**
   * The cap the caller resolved before this call; null means no cap. Ignored
   * when `mode` is set: the guarded insert then resolves the live plan and cap
   * itself, inside its transaction.
   */
  maxApps: number | null;
  /**
   * The deployment mode for a write-time plan + App-cap resolution. Set by the
   * manifest commit, whose start-time verdict may be stale by commit time.
   */
  mode?: DeploymentMode;
};

/**
 * Thrown by {@link createApp} when the guarded insert wrote no row because the
 * workspace already owns `maxApps` live Apps. The cap is decided BY the write,
 * so a concurrent pair cannot both land. Callers map it onto the existing
 * refusal surface; it is not a database fault and must not be retried as one.
 */
export class AppCountExceededError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`apps-store: createApp refused — the workspace already owns ${limit} live Apps`);
    this.name = "AppCountExceededError";
    this.limit = limit;
  }
}

/**
 * Thrown by {@link createApp} when its write-time plan resolution found the
 * workspace on the Free tier. Free owns no App at all, so this is the plan rule
 * with no cap number — never an App-count refusal with a `0`.
 */
export class AppPlanRefusedError extends Error {
  constructor() {
    super("apps-store: createApp refused — the Free plan owns no App");
    this.name = "AppPlanRefusedError";
  }
}

export type UpsertInstallationInput = {
  appId: string;
  installationId: number;
  accountLogin?: string | null;
  authoritative?: boolean;
};

/**
 * The GitHub profile fields cached by migrations 0019/0036 — the input
 * (and result) shape of the single metadata write entry `saveGithubMetadata`.
 * src/dashboard/github-app-metadata.ts builds it from `GET /app`'s public
 * profile; the settings read path persists it verbatim. Field names mirror
 * the D1 columns; every field is nullable (per-item upstream degradation).
 */
export type GithubAppMetadataInput = {
  githubName: string | null;
  githubDescription: string | null;
  githubHtmlUrl: string | null;
  githubAvatarUrl: string | null;
  githubSlug: string | null;
};

/**
 * A `github_app_installations` row as the settings health panel reads it
 * (DDL = migration 0004). The `id` PK is deliberately not projected —
 * the panel keys installations by installation_id.
 */
export type AppInstallationRow = {
  installation_id: number;
  account_login: string | null;
  seen_at: string;
};

export type AppInstallationSetupFacts = {
  connected: boolean;
  botSelectionConfirmedAt: string | null;
  botIds: string[];
};

export const INSTALL_CHAIN_WIRE_MAX_BOTS = 100;

export type ReplaceInstallChainInput = {
  appId: string;
  workspaceId: string;
  botIds: readonly string[];
  sharedBotEligibility: Pick<FreeSharedBotEligibility, "allowed">;
} & ({ confirmInstallation: true; actorUserId: string } | { confirmInstallation?: false });

export type ReplaceInstallChainOutcome =
  | "ok"
  | "not_installer"
  | "bot_unavailable"
  | "chain_too_large"
  | "not_manager"
  | "not_connected"
  | "invalid_selection"
  | "bot_not_ready"
  | "shared_bot_not_in_plan";

/**
 * The outcome of binding one installation to a workspace. `app_unavailable` is
 * the App losing its live+shared state between the route's admission and this
 * write: the write refuses, and the route answers the same `unknown app` it
 * answers for an App that was never there.
 */
export type BindInstallationOutcome =
  | "bound"
  | "bound_elsewhere"
  | "unknown"
  | "app_unavailable"
  | "not_manager";

/**
 * One repository a caller wants to add: the identity GitHub gave it plus the
 * names GitHub reported. The names are display text — `repo_id` is the identity
 * a rename cannot move.
 */
export type RepositoryRef = { repoId: number; owner: string; name: string };

/**
 * One installation INCLUDING a removed one — the bound-state read. Unlike
 * `AppInstallationRow` (the install-health panel's PRESENT rows), a removed
 * installation is exactly what this answers: a target keeps its binding
 * through an uninstall, and the settings block says reviews stopped.
 */
export type AppInstallationState = {
  installation_id: number;
  account_login: string | null;
  removed_at: string | null;
};

/**
 * The producer-side delivery-outcome vocabulary (AL-20-1;
 * 0010 FAILURE_STAGES precedent; 0011 webhook_deliveries is current):
 * `ok` = job enqueued, `paused` = the App's
 * review switch is off (2xx ignore, zero enqueue), `ignored` = verified but
 * not a reviewable event (e.g. ping), `rejected` = the classifier refused
 * the delivery (400|401|500 — "sent but refused" is the R2 visibility
 * core), `skipped` = verified and admitted by every switch, then refused by
 * the shared-bot capability (200, zero enqueue — neither `ok`, which would
 * claim a job, nor `paused`, which would blame a switch that is on),
 * `refused` = verified and classified as a job, then refused at acceptance
 * by a platform gate (200, zero enqueue — `rejected` would claim an HTTP
 * refusal the sender saw as 200).
 * Enforced producer-side: an off-vocabulary outcome throws BEFORE
 * any row is written; the schema has no CHECK (0010 precedent).
 */
export const DELIVERY_OUTCOMES: readonly string[] = Object.freeze([
  "ok",
  "paused",
  "ignored",
  "rejected",
  "skipped",
  "refused",
]);

export type DeliveryOutcome =
  | "ok"
  | "paused"
  | "ignored"
  | "rejected"
  | "skipped"
  | "refused";

const DELIVERY_VERDICT_TIER_SQL = `CASE WHEN outcome IN ('ok', 'paused', 'rejected', 'refused') THEN 0 ELSE 1 END`;

const DELIVERY_SUMMARY_CHUNK = 90;

const DELIVERY_WORKSPACE_REPO_SQL = `EXISTS (SELECT 1 FROM review_targets t
  WHERE t.app_id = webhook_deliveries.app_id AND t.workspace_id = ? AND t.deleted_at IS NULL
    AND t.repo_owner IS NOT NULL AND t.repo_name IS NOT NULL
    AND webhook_deliveries.repository_full_name = (t.repo_owner || '/' || t.repo_name) COLLATE NOCASE)`;

/**
 * Persist bound for the x-github-event header (QC wave 1, seat2
 * hygiene pin): the header is attacker-influenced on the unauthenticated
 * reject path, and the DDL has no length constraint — store the bounded
 * prefix, never the raw blob (GitHub's longest real event names sit well
 * under this; 64 chars is headroom, not a truncation risk for them).
 */
export const EVENT_NAME_MAX_LENGTH = 64;

/**
 * Persist bound for the source repository name (`owner/name`, migration 0043).
 * A verified-body field: `repository.full_name` rides in the BODY of an
 * HMAC-verified delivery, and the signature check runs before classification,
 * so an unverified request never reaches the read that produces it — this is
 * not attacker-supplied. The bound is therefore defence-in-depth against
 * GitHub's own ceilings (39-char owner + 100-char repo = 139), and the DDL has
 * no length constraint. 160 is headroom, never a truncation risk for a real
 * delivery. The `event_name` bound next to it is the other case: that value is
 * a HEADER, which the unauthenticated reject path really does hand us.
 */
export const REPOSITORY_FULL_NAME_MAX_LENGTH = 160;

/**
 * Persist bound for a delivery's refusal reason (migration 0074). The text is
 * composed by this Worker's own classifier from fixed strings
 * (`src/worker/webhooks.ts` WebhookOutcome's `reject.reason`), never echoed
 * from a request body, so the bound is headroom for a future longer sentence
 * rather than a payload limit — the DDL has no length constraint.
 */
export const DELIVERY_REASON_MAX_LENGTH = 200;

/**
 * Bound on `listPullRequests`. Any third party who opens a PR mints a ledger
 * row and only TERMINAL rows are swept, so the live set grows with every open
 * PR across every installed repo. 200 is the newest window an operator can
 * act on (a review queue is read at its head, not its tail) and keeps one tab
 * open to a bounded payload; a longer history stays queryable through the
 * ledger itself rather than through this face.
 */
export const PULL_REQUEST_LIST_LIMIT = 200;

/**
 * Ledger retention, read from the operator sweep settings: TERMINAL rows
 * (`closed` / `merged`) whose last activity is older than `days` are swept, at
 * most `cap` per run. Open PRs are never swept — a PR that is still open is
 * still a live review target, however old — which is why the predicate keys on
 * `state`, not age alone.
 */
export type PullRequestRetention = { days: number; cap: number };

const PULL_REQUEST_LEDGER_ORDER = "last_seen_at DESC, pr_number DESC";

const reviewScoreSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.scorePct') = 'integer' AND json_extract(${a}.envelope, '$.tally.scorePct') BETWEEN 0 AND 100 THEN json_extract(${a}.envelope, '$.tally.scorePct') ELSE NULL END`;
const reviewConfidencePctSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.confidence.pct') = 'integer' AND json_extract(${a}.envelope, '$.tally.confidence.pct') BETWEEN 0 AND 100 THEN json_extract(${a}.envelope, '$.tally.confidence.pct') ELSE NULL END`;
const reviewConfidenceTierSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.confidence.tier') = 'text' AND json_extract(${a}.envelope, '$.tally.confidence.tier') IN ('high', 'medium', 'low') THEN json_extract(${a}.envelope, '$.tally.confidence.tier') ELSE NULL END`;
const reviewCalibrationStatusSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.calibration_status') = 'text' AND json_extract(${a}.envelope, '$.tally.calibration_status') IN ('beta', 'calibrated') THEN json_extract(${a}.envelope, '$.tally.calibration_status') ELSE NULL END`;
const reviewDimensionsSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.dimensions') = 'object' THEN json_extract(${a}.envelope, '$.tally.dimensions') ELSE NULL END`;
const reviewCapsSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.caps') = 'array' THEN json_extract(${a}.envelope, '$.tally.caps') ELSE NULL END`;
const reviewScoreVersionSql = (a: string) =>
  `CASE WHEN json_valid(${a}.envelope) AND json_type(${a}.envelope, '$.tally.score_version') = 'text' AND TRIM(json_extract(${a}.envelope, '$.tally.score_version'), ' ' || char(9) || char(10) || char(13)) <> '' THEN json_extract(${a}.envelope, '$.tally.score_version') ELSE NULL END`;
const findingResolutionSummarySql = (a: string) =>
  `CASE
     WHEN json_valid(${a}.last_assessment_json)
      AND json_type(${a}.last_assessment_json, '$.disposition') = 'text'
      AND TRIM(json_extract(${a}.last_assessment_json, '$.disposition'), ' ' || char(9) || char(10) || char(13)) <> ''
     THEN CASE
       WHEN json_type(${a}.last_assessment_json, '$.reason') = 'text'
        AND TRIM(json_extract(${a}.last_assessment_json, '$.reason'), ' ' || char(9) || char(10) || char(13)) <> ''
       THEN json_extract(${a}.last_assessment_json, '$.disposition') || ': ' || json_extract(${a}.last_assessment_json, '$.reason')
       ELSE json_extract(${a}.last_assessment_json, '$.disposition')
     END
     WHEN json_valid(${a}.last_assessment_json)
      AND json_type(${a}.last_assessment_json, '$.reason') = 'text'
      AND TRIM(json_extract(${a}.last_assessment_json, '$.reason'), ' ' || char(9) || char(10) || char(13)) <> ''
     THEN json_extract(${a}.last_assessment_json, '$.reason')
     ELSE NULL
   END`;
const pullRequestCheckMinScoreSql = `CASE
     WHEN rt.id IS NULL THEN NULL
     WHEN ((CASE
       WHEN rt.review_config_override_mask IS NOT NULL THEN (rt.review_config_override_mask & ${REVIEW_CONFIG_OVERRIDE_ALL})
       WHEN rt.follow_workspace_defaults = 1 THEN 0
       ELSE ${REVIEW_CONFIG_OVERRIDE_ALL}
     END) & ${REVIEW_CONFIG_OVERRIDE_BITS.check_min_score}) <> 0
     THEN CASE
       WHEN typeof(rt.check_min_score) = 'integer' AND rt.check_min_score BETWEEN 0 AND 100 THEN rt.check_min_score
       ELSE ${DEFAULT_CHECK_MIN_SCORE}
     END
     ELSE CASE
       WHEN typeof(w.check_min_score) = 'integer' AND w.check_min_score BETWEEN 0 AND 100 THEN w.check_min_score
       ELSE ${DEFAULT_CHECK_MIN_SCORE}
     END
   END`;
const findingOriginalJsonSql = (a: string) =>
  `CASE WHEN json_valid(${a}.original_json) THEN ${a}.original_json ELSE NULL END`;

const PULL_REQUEST_REPO_PREDICATE = " AND owner = ? AND repo = ?";

const PULL_REQUEST_HEAD_FAILURE_SQL = `AND f.head_sha <> '' AND f.head_sha = (
    SELECT p.head_sha FROM pull_requests p
    WHERE p.target_id = f.target_id AND p.owner = f.owner AND p.repo = f.repo AND p.pr_number = f.pr_number)`;

/**
 * The tenant scope every ledger read binds: ONE repository target, or every
 * live target of a workspace (which spans bots, so no bot rides here). The
 * route resolves both from the session.
 *
 * The workspace arm is a SUBQUERY, never an id list: the bind count must be a
 * property of the scope KIND, not of how many targets the tenant happens to
 * own. D1 caps a statement's parameters, so a spliced list turns "this
 * workspace has many repositories" into a runtime failure.
 *
 * The target arm re-checks the target/workspace pair in the SAME statement, so
 * a route bug cannot leak another tenant's rows; the workspace arm carries the
 * same re-check as its subquery's own predicate. An empty workspace reads
 * nothing (the subquery matches no id) — an empty payload, not an error.
 */
export type LedgerScope =
  | { kind: "target"; targetId: string; workspaceId: string }
  | { kind: "workspace"; workspaceId: string };

function ledgerScopeSql(alias: string, scope: LedgerScope): string {
  const target = `${alias}.target_id`;
  if (scope.kind === "workspace") {
    return `${target} IN (SELECT t.id FROM review_targets t WHERE t.workspace_id = ? AND t.deleted_at IS NULL)`;
  }
  return `${target} = ? AND EXISTS (SELECT 1 FROM review_targets t WHERE t.id = ${target} AND t.workspace_id = ? AND t.deleted_at IS NULL)`;
}

function ledgerScopeBinds(scope: LedgerScope): string[] {
  return scope.kind === "workspace" ? [scope.workspaceId] : [scope.targetId, scope.workspaceId];
}

/**
 * The pending-unknown window: one dashboard page. A pending settlement is not a
 * record section, so it is never paged away by the failures pager.
 */
const PENDING_UNKNOWN_SETTLEMENT_LIMIT = 25;

/** One row of the pending-unknown projection (see `pendingUnknownSettlementsSql`). */
type PendingUnknownSettlementRow = {
  attempt_id: string;
  observation_code: string | null;
  observation_message: string | null;
  observation_cause: string | null;
  launched_at_ms: number | null;
  deadline_ms: number | null;
  settling_ms: number | null;
  inflight_expires_at: string | null;
};

/**
 * Handoffs carry no `target_id`, so the payload's `targetId` — the target that
 * owned the review at admission — binds the row and the scope predicate is
 * applied to THAT target. Never the current App/repository identity: a
 * soft-deleted target re-added under another workspace would inherit the old
 * pending observation and capacity hold. A payload without `targetId` (legacy)
 * joins nothing and is excluded under every scope.
 */
function pendingUnknownSettlementsSql(scope: LedgerScope): string {
  const targetScope =
    scope.kind === "workspace"
      ? "t.workspace_id = ? AND t.deleted_at IS NULL"
      : "t.id = ? AND t.workspace_id = ? AND t.deleted_at IS NULL";
  return `SELECT h.attempt_id,
                 json_extract(h.payload_json, '$.attemptObservation.code') AS observation_code,
                 json_extract(h.payload_json, '$.attemptObservation.message') AS observation_message,
                 json_extract(h.payload_json, '$.attemptObservation.cause') AS observation_cause,
                 l.launched_at_ms,
                 h.deadline_ms,
                 h.settling_ms,
                 i.expires_at AS inflight_expires_at
            FROM review_attempt_handoffs h
            JOIN review_launches l ON l.attempt_id = h.attempt_id
            JOIN review_targets t ON t.id = json_extract(h.payload_json, '$.targetId')
            LEFT JOIN review_inflight i
              ON i.installation_id = json_extract(h.payload_json, '$.installation_id')
             AND lower(i.owner) = lower(json_extract(h.payload_json, '$.owner'))
             AND lower(i.repo) = lower(json_extract(h.payload_json, '$.repo'))
             AND i.pr_number = json_extract(h.payload_json, '$.pr_number')
             AND i.attempt_id = h.attempt_id
           WHERE ${pendingUnknownPredicate("h")}
             AND h.settling_ms IS NOT NULL AND h.settled_ms IS NULL
             AND json_extract(h.payload_json, '$.owner') = ?
             AND json_extract(h.payload_json, '$.repo') = ?
             AND json_extract(h.payload_json, '$.pr_number') = ?
             AND ${targetScope}
           ORDER BY h.deadline_ms, h.attempt_id
           LIMIT ?`;
}

function pendingUnknownSettlementStatement(
  db: AppsStoreD1,
  scope: LedgerScope,
  owner: string,
  repo: string,
  prNumber: number,
  limit: number,
): AppsStoreStatement {
  return db
    .prepare(pendingUnknownSettlementsSql(scope))
    .bind(owner, repo, prNumber, ...ledgerScopeBinds(scope), limit);
}

function toPendingUnknownSettlements(
  rows: PendingUnknownSettlementRow[],
  settle: { settleMs: number; settleDegraded: boolean },
): PendingUnknownSettlement[] {
  return rows.map((row) => ({
    attempt_id: row.attempt_id,
    observation_code: row.observation_code ?? "",
    observation_message: row.observation_message ?? "",
    observation_cause: row.observation_cause ?? null,
    launched_at_ms: row.launched_at_ms ?? null,
    deadline_ms: row.deadline_ms ?? null,
    settling_ms: row.settling_ms ?? null,
    settle_ms: settle.settleMs,
    settle_degraded: settle.settleDegraded,
    settlement_eligible_at_ms: row.deadline_ms === null ? null : row.deadline_ms + settle.settleMs,
    capacity_held: row.inflight_expires_at !== null,
    inflight_expires_at: row.inflight_expires_at ?? null,
  }));
}

function pullRequestExistsSql(scope: LedgerScope): string {
  return `SELECT 1 AS found FROM pull_requests p
  WHERE ${ledgerScopeSql("p", scope)} AND p.owner = ? AND p.repo = ? AND p.pr_number = ? LIMIT 1`;
}

function truncateBounded(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Input for recordDelivery — one VERIFIED per-App webhook delivery. */
export type RecordDeliveryInput = {
  appId: string;
  eventName: string | null;
  outcome: DeliveryOutcome;
  statusCode: number | null;
  repositoryFullName: string | null;
  reason: string | null;
};

/** A row of `webhook_deliveries` (D1 column names, snake_case; migration 0011). */
export type WebhookDeliveryRow = {
  id: string;
  app_id: string;
  event_name: string | null;
  outcome: DeliveryOutcome;
  status_code: number | null;
  repository_full_name: string | null;
  reason: string | null;
  created_at: string;
};

/**
 * The dashboard health read face: the App's
 * newest review-verdict delivery row (outcome tier — see deliverySummaries)
 * + the count of `rejected` rows inside the trailing
 * 24h window (`created_at > datetime('now', '-24 hours')` — the sweep
 * window convention). ignored/paused/ok are healthy states and are
 * deliberately NOT counted (AL-20-2).
 */
export type DeliverySummary = {
  latest: WebhookDeliveryRow | null;
  rejected24h: number;
};

/**
 * The delivery-status filters, already validated by the route: `null` means
 * "no filter", never "empty string matches nothing". `sinceDays` is the
 * caller's closed window in whole days, `eventName` the delivery TYPE (the
 * `x-github-event` name the log stores).
 */
export type DeliveryFilters = {
  repo: string | null;
  sinceDays: number | null;
  eventName: string | null;
  limit: number;
  offset: number;
  includeFacets?: boolean;
};

/** One filtered page of deliveries plus the unpaged, matching total. */
export type DeliveryPage = {
  rows: WebhookDeliveryRow[];
  total: number;
  repos: string[];
  types: string[];
};

/** Input for upsertPullRequest — one VERIFIED `pull_request` delivery. */
export type UpsertPullRequestInput = {
  appId: string;
  targetId: string;
  owner: string;
  repo: string;
  prNumber: number;
  title?: string | null;
  state: string;
  headSha?: string | null;
  /** The PR author login; NULL when unknown. Later omitting payloads keep the stored value. */
  authorLogin?: string | null;
  /** 1 private, 0 public, NULL unknown; later omitting payloads keep the stored value. */
  repoPrivate?: number | null;
  updatedAt?: string | null;
};

/**
 * The per-PR live-inflight projection (compass D11/D16). `live` means the
 * PR's `review_inflight` row is held right now — the pipeline's own
 * `expires_at > now` predicate, evaluated HERE — and carries the holding
 * attempt's head sha (`""` for a comment trigger) and its acquisition
 * instant. `none` is a successful read with no active review: no row, released,
 * expired, queued or superseded before admission, abandoned after release, or
 * a live row whose attempt is a pending unknown settlement holding capacity.
 * `unknown` is a failed read, which a client must never render as idle. No
 * stage, attempt id or expiry crosses this boundary.
 */
export type PullRequestReviewing =
  | { state: "live"; head_sha: string; acquired_at: string }
  | { state: "none" }
  | { state: "unknown" };

/** The PR-ledger read row (`pull_requests` + its newest review, migration 0039). */
export type PullRequestRow = {
  number: number;
  owner: string;
  repo: string;
  title: string | null;
  state: string;
  head_sha: string | null;
  author_login: string | null;
  first_seen_at: string;
  last_seen_at: string;
  latest_review: {
    verdict: string;
    reviewed_at: string;
    round: number | null;
    score: number | null;
    confidence_pct?: number | null;
    confidence_tier?: "high" | "medium" | "low" | null;
    calibration_status?: "beta" | "calibrated" | null;
    severity_counts: {
      must_fix: number;
      should_fix: number;
      may_fix: number;
      nit: number;
    } | null;
  } | null;
  failure_count: number;
  reviewing: PullRequestReviewing;
};

type AppsStoreStatement = {
  bind(...values: unknown[]): AppsStoreStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run<T = Record<string, unknown>>(): Promise<{
    results: T[];
    meta: { changes: number; last_row_id: number };
  }>;
};

type AppsStoreBatchResult = {
  results: unknown[];
  meta: { changes: number; last_row_id: number };
};

type AppsStoreD1 = {
  prepare(query: string): AppsStoreStatement;
  batch(statements: AppsStoreStatement[]): Promise<AppsStoreBatchResult[]>;
};

type CountRow = { n: number };

function countOf(result: AppsStoreBatchResult): number {
  const [row] = result.results as CountRow[];
  return row?.n ?? 0;
}

/**
 * The legacy installation-wide bind: the secret-less compatibility path, which
 * admits every repository of the installation to its bound workspace. The first
 * binder of a live installation wins (the `bound_workspace_id` guard below); a
 * later attachment of the same installation by another workspace does not undo
 * that binding — the walk filters an installation bound elsewhere.
 */
function bindUpdate(
  db: AppsStoreD1,
  appId: string,
  installationId: number,
  workspaceId: string,
  actorUserId: string,
): AppsStoreStatement {
  return db
    .prepare(
      `UPDATE github_app_installations SET bound_workspace_id = ?3
        WHERE app_id = ?1 AND installation_id = ?2 AND removed_at IS NULL
          AND (bound_workspace_id IS NULL OR bound_workspace_id = ?3
               OR NOT EXISTS (SELECT 1 FROM workspaces w
                               WHERE w.id = github_app_installations.bound_workspace_id AND w.deleted_at IS NULL))
          AND EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ?1 AND ${APP_CLAIMABLE_SQL})
          AND EXISTS (SELECT 1 FROM workspaces ws WHERE ws.id = ?3 AND ws.deleted_at IS NULL)
          AND EXISTS (SELECT 1 FROM workspace_members wm
                       WHERE wm.workspace_id = ?3 AND wm.user_id = ?4
                         AND wm.role IN ('owner', 'admin'))`,
    )
    .bind(appId, installationId, workspaceId, actorUserId);
}

/**
 * The claim's INSERT for an installation the `installation` webhook has not
 * written yet. The caller mints the row id, so the compensating DELETE can name
 * exactly this row by PRIMARY KEY — never by a timestamp a webhook row could
 * share. Stamped with the caller's single clock read and deliberately unbound.
 */
function installRecordIfMissing(
  db: AppsStoreD1,
  id: string,
  appId: string,
  installationId: number,
  accountLogin: string | null,
  stamp: string,
): AppsStoreStatement {
  return db
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL)
       ON CONFLICT (app_id, installation_id) DO NOTHING`,
    )
    .bind(id, appId, installationId, accountLogin, stamp);
}

/**
 * Undo the row `installRecordIfMissing` inserted when the bind did not land.
 * The PRIMARY KEY names this call's insert alone, so a webhook row written in
 * the same millisecond, a row claimed elsewhere, and a row removed in the
 * meantime can never match; a conflicted (no-op) insert leaves nothing to match.
 */
function installRecordCompensate(db: AppsStoreD1, id: string): AppsStoreStatement {
  return db
    .prepare(
      `DELETE FROM github_app_installations
        WHERE id = ?1 AND bound_workspace_id IS NULL AND removed_at IS NULL`,
    )
    .bind(id);
}

function installStateInsert(
  db: AppsStoreD1,
  appId: string,
  workspaceId: string,
  guard: string,
): AppsStoreStatement {
  return db
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       SELECT g.id, ?2, datetime('now')
         FROM github_apps g
        WHERE g.id = ?1 AND g.deleted_at IS NULL${guard}
          AND EXISTS (SELECT 1 FROM workspaces ws
                       WHERE ws.id = ?2 AND ws.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM app_installations a
                           WHERE a.github_app_id = g.id AND a.workspace_id = ?2)`,
    )
    .bind(appId, workspaceId);
}

/**
 * The install-state guard both claim paths share: `changes()` is the affected
 * count of the statement immediately before the insert, so the state and the
 * chain are created only when that write actually landed — a bind or a claim
 * batch that was refused or fully skipped writes none.
 */
const WROTE_GUARD = " AND changes() > 0";

async function isWorkspaceManager(
  db: AppsStoreD1,
  workspaceId: string,
  actorUserId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM workspace_members wm
         JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
        WHERE wm.workspace_id = ?1 AND wm.user_id = ?2 AND wm.role IN ('owner', 'admin')`,
    )
    .bind(workspaceId, actorUserId)
    .first<{ present: number }>();
  return row !== null;
}

function installChainCopy(
  db: AppsStoreD1,
  appId: string,
  workspaceId: string,
): AppsStoreStatement {
  return db
    .prepare(
      `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
       SELECT oc.github_app_id, ?2, oc.position, oc.bot_id
         FROM app_install_bots oc
         JOIN app_workspaces aw ON aw.app_id = oc.github_app_id
         JOIN review_bots rb ON rb.id = oc.bot_id AND rb.deleted_at IS NULL
        WHERE oc.github_app_id = ?1
          AND oc.workspace_id = aw.workspace_id
          AND changes() > 0
          AND rb.archived_at IS NULL
          AND (rb.scope = 'shared' OR rb.workspace_id = ?2)
          AND NOT EXISTS (SELECT 1 FROM app_install_bots ib
                           WHERE ib.github_app_id = oc.github_app_id
                             AND ib.workspace_id = ?2)`,
    )
    .bind(appId, workspaceId);
}

/**
 * The canonical App claimability rule (AC-4): an App this workspace owns, or a
 * shared App it may reach, and only ever for a LIVE requesting workspace. `?3`
 * is the claiming workspace: a retired or unknown id admits nothing, so an App
 * it cannot reach answers 404 instead of sending the caller through a login
 * redirect. The shared branch keeps every requirement of `APP_BINDABLE_SQL`
 * (including a LIVE owner association), and `g.deleted_at IS NULL` applies to
 * both branches. The claim batch, the callback's step 4 and the legacy bind's
 * write all ride this ONE text.
 */
const APP_BINDABLE_SQL = `g.deleted_at IS NULL AND g.scope = 'shared'
          AND EXISTS (SELECT 1 FROM app_workspaces aw
                        JOIN workspaces ws ON ws.id = aw.workspace_id AND ws.deleted_at IS NULL
                       WHERE aw.app_id = g.id)`;
function appClaimableSql(workspace: string): string {
  return `g.deleted_at IS NULL AND ((${APP_BINDABLE_SQL})
          OR EXISTS (SELECT 1 FROM app_workspaces aw
                       JOIN workspaces ws ON ws.id = aw.workspace_id AND ws.deleted_at IS NULL
                      WHERE aw.app_id = g.id AND aw.workspace_id = ${workspace}))
          AND EXISTS (SELECT 1 FROM workspaces rws
                       WHERE rws.id = ${workspace} AND rws.deleted_at IS NULL)`;
}
const APP_CLAIMABLE_SQL = appClaimableSql("?3");

function installationConnectedSql(app: string, workspace: string): string {
  return `(EXISTS (SELECT 1 FROM github_app_installations i
                    WHERE i.app_id = ${app} AND i.bound_workspace_id = ${workspace} AND i.removed_at IS NULL)
           OR EXISTS (SELECT 1 FROM workspace_installations wi
                        LEFT JOIN github_app_installations i
                          ON i.app_id = wi.app_id AND i.installation_id = wi.installation_id
                       WHERE wi.app_id = ${app} AND wi.workspace_id = ${workspace} AND i.removed_at IS NULL))`;
}

/**
 * The live installer fact the App-detail capability and the ordinary chain
 * write both read: an install state row, a live installation binding, or a
 * live attachment. A target alone is none of them.
 */
export function liveInstallerSql(app: string, workspace: string): string {
  return `(EXISTS (SELECT 1 FROM app_installations s
                    WHERE s.github_app_id = ${app} AND s.workspace_id = ${workspace})
           OR ${installationConnectedSql(app, workspace)})`;
}

/** Why one requested installation was not attached. */
export type AttachRefusalReason = "not_manager" | "app_unavailable" | "removed" | "legacy_bound";

/**
 * One attach batch's outcome: the installations this workspace holds NOW and
 * every requested candidate left out, with the guard that refused it. A
 * refusal is a VALUE (as in `AttachInstallationsOutcome`) and a per-candidate guard never
 * undoes a sibling. Eligibility is evaluated at READ-BACK, never remembered: an
 * existing fact authorizes nothing on its own, so a demoted actor, an App that
 * stopped being reachable, a removal tombstone or a competing live binding
 * refuses the replay too — and writes no state.
 */
export type AttachInstallationsOutcome = {
  attached: number[];
  refused: Array<{ installationId: number; reason: AttachRefusalReason }>;
};

/**
 * The attach batch's INSERT: every candidate in one statement over a JSON
 * array, so the whole request is one write whose guards see one snapshot. The
 * guards restate what the callback proved — the App is still claimable by a
 * live workspace, the actor is still its manager — plus the two per-candidate
 * facts that make an installation attachable at all: it is not a removal
 * tombstone, and no OTHER live workspace holds it through a legacy
 * `bound_workspace_id` (compass D9: one installation, one live claim surface).
 * An ABSENT installation row admits, like the claim path: the browser can
 * attach before the `installation` webhook lands.
 *
 * Conflict on the composite key is a replay: same workspace, same installation,
 * same instant, so `DO NOTHING` leaves the fact (and its stamp) alone.
 */
function attachInsert(
  db: AppsStoreD1,
  input: { appId: string; workspaceId: string; actorUserId: string; stamp: string; installationIdsJson: string },
): AppsStoreStatement {
  return db
    .prepare(
      `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
       SELECT ?1, json_extract(j.value, '$'), ?2, ?3
         FROM json_each(?4) AS j
        WHERE EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ?1 AND ${appClaimableSql("?2")})
          AND EXISTS (SELECT 1 FROM workspace_members wm
                       WHERE wm.workspace_id = ?2 AND wm.user_id = ?5 AND wm.role IN ('owner','admin'))
          AND NOT EXISTS (SELECT 1 FROM github_app_installations i
                           WHERE i.app_id = ?1 AND i.installation_id = json_extract(j.value, '$')
                             AND i.removed_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM github_app_installations i
                           JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
                          WHERE i.app_id = ?1 AND i.installation_id = json_extract(j.value, '$')
                            AND i.bound_workspace_id <> ?2)
       ON CONFLICT (app_id, installation_id, workspace_id) DO NOTHING`,
    )
    .bind(input.appId, input.workspaceId, input.stamp, input.installationIdsJson, input.actorUserId);
}

/**
 * The request-wide attach guards, in their own placeholder numbering (`?1`
 * App, `?2` workspace, `?3` actor): the App is still claimable by this live
 * workspace, and the actor is still its owner/admin. They refuse every
 * candidate alike, so the success read-back and the state/chain creation read
 * them before anything per candidate.
 */
function attachRequestGuardSql(app: string, workspace: string, actor: string): string {
  return `(EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ${app} AND ${appClaimableSql(workspace)})
          AND EXISTS (SELECT 1 FROM workspace_members wm
                       WHERE wm.workspace_id = ${workspace} AND wm.user_id = ${actor}
                         AND wm.role IN ('owner','admin')))`;
}

/**
 * The per-candidate guards a HELD fact must still pass, for one
 * `workspace_installations` row (`wi`, correlated): the installation is not a
 * removal tombstone, and no OTHER live workspace holds it through a legacy
 * `bound_workspace_id` (compass D9). An absent installation row passes, like
 * the write.
 */
function attachedFactUsableSql(wi: string, workspace: string): string {
  return `NOT EXISTS (SELECT 1 FROM github_app_installations i
                       WHERE i.app_id = ${wi}.app_id AND i.installation_id = ${wi}.installation_id
                         AND i.removed_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM github_app_installations i
                       JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
                      WHERE i.app_id = ${wi}.app_id AND i.installation_id = ${wi}.installation_id
                        AND i.bound_workspace_id <> ${workspace})`;
}

/**
 * The attach batch's install state, guarded by an ELIGIBLE requested fact
 * rather than by this batch's row count: a replay — or an attach after a
 * reconcile swept the state — repairs it, while a request every guard refuses
 * writes nothing even though an older fact for another candidate remains.
 */
function attachStateInsert(
  db: AppsStoreD1,
  input: { appId: string; workspaceId: string; actorUserId: string; stamp: string; installationIdsJson: string },
): AppsStoreStatement {
  return db
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       SELECT g.id, ?2, ?5
         FROM github_apps g
        WHERE g.id = ?1 AND g.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM workspaces ws WHERE ws.id = ?2 AND ws.deleted_at IS NULL)
          AND ${attachRequestGuardSql("?1", "?2", "?3")}
          AND EXISTS (SELECT 1 FROM workspace_installations wi
                        JOIN json_each(?4) AS j ON j.value = wi.installation_id
                       WHERE wi.app_id = ?1 AND wi.workspace_id = ?2
                         AND ${attachedFactUsableSql("wi", "?2")})
          AND NOT EXISTS (SELECT 1 FROM app_installations a
                           WHERE a.github_app_id = g.id AND a.workspace_id = ?2)`,
    )
    .bind(input.appId, input.workspaceId, input.actorUserId, input.installationIdsJson, input.stamp);
}

/**
 * The batch's success read: the requested candidates this workspace holds AND
 * whose facts still pass every current guard. A stale fact — demoted actor,
 * unreachable App, tombstoned installation, competing binding — is NOT success,
 * and a candidate a sibling guard refused is absent.
 */
function attachReadBack(
  db: AppsStoreD1,
  input: { appId: string; workspaceId: string; actorUserId: string; installationIdsJson: string },
): AppsStoreStatement {
  return db
    .prepare(
      `SELECT wi.installation_id FROM workspace_installations wi
        WHERE wi.app_id = ?1 AND wi.workspace_id = ?2
          AND wi.installation_id IN (SELECT value FROM json_each(?4))
          AND ${attachRequestGuardSql("?1", "?2", "?3")}
          AND ${attachedFactUsableSql("wi", "?2")}
        ORDER BY wi.installation_id`,
    )
    .bind(input.appId, input.workspaceId, input.actorUserId, input.installationIdsJson);
}

/**
 * The per-candidate verdict, taken from the same guards the write applied: the
 * request-wide pair refuses every candidate alike, then the tombstone, then the
 * competing binding. `eligible` here and absent from the read-back is a bug —
 * the caller throws rather than reporting either half.
 */
function attachVerdicts(
  db: AppsStoreD1,
  input: { appId: string; workspaceId: string; actorUserId: string; installationIdsJson: string },
): AppsStoreStatement {
  return db
    .prepare(
      `SELECT CAST(j.value AS INTEGER) AS installation_id,
              CASE
                WHEN NOT EXISTS (SELECT 1 FROM workspace_members wm
                                  WHERE wm.workspace_id = ?2 AND wm.user_id = ?3
                                    AND wm.role IN ('owner','admin')) THEN 'not_manager'
                WHEN NOT EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ?1 AND ${appClaimableSql("?2")}) THEN 'app_unavailable'
                WHEN EXISTS (SELECT 1 FROM github_app_installations i
                              WHERE i.app_id = ?1 AND i.installation_id = CAST(j.value AS INTEGER)
                                AND i.removed_at IS NOT NULL) THEN 'removed'
                WHEN EXISTS (SELECT 1 FROM github_app_installations i
                              JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
                             WHERE i.app_id = ?1 AND i.installation_id = CAST(j.value AS INTEGER)
                               AND i.bound_workspace_id <> ?2) THEN 'legacy_bound'
                ELSE 'eligible'
              END AS verdict
         FROM json_each(?4) AS j
        ORDER BY installation_id`,
    )
    .bind(input.appId, input.workspaceId, input.actorUserId, input.installationIdsJson);
}

/** One workspace installation with the account it is installed on. */
export type WorkspaceInstallationRow = {
  installation_id: number;
  account_login: string | null;
  seen_at: string | null;
  removed_at: string | null;
  installed_at: string;
};

/**
 * This workspace's installations of one App: the attached facts plus the live
 * legacy binding, which is the secret-less App's install path and never writes
 * a `workspace_installations` row. A bound installation already attached is
 * listed once.
 */
const WORKSPACE_INSTALLATIONS_SQL = `SELECT wi.installation_id, i.account_login, i.seen_at,
              i.removed_at, wi.installed_at
         FROM workspace_installations wi
         LEFT JOIN github_app_installations i
           ON i.app_id = wi.app_id AND i.installation_id = wi.installation_id
        WHERE wi.app_id = ?1 AND wi.workspace_id = ?2
        UNION
        SELECT i.installation_id, i.account_login, i.seen_at,
               i.removed_at, i.seen_at AS installed_at
          FROM github_app_installations i
         WHERE i.app_id = ?1 AND i.bound_workspace_id = ?2 AND i.removed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM workspace_installations wi
                            WHERE wi.app_id = i.app_id
                              AND wi.installation_id = i.installation_id
                              AND wi.workspace_id = i.bound_workspace_id)
        ORDER BY installed_at DESC, installation_id`;

function confirmationScopeSql(app: string, workspace: string, actor: string): string {
  return `CASE
    WHEN NOT EXISTS (SELECT 1 FROM workspace_members wm
                       JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
                      WHERE wm.workspace_id = ${workspace} AND wm.user_id = ${actor}
                        AND wm.role IN ('owner', 'admin')) THEN 'not_manager'
    WHEN NOT EXISTS (SELECT 1 FROM app_installations s
                       JOIN github_apps g ON g.id = s.github_app_id AND g.deleted_at IS NULL
                      WHERE s.github_app_id = ${app} AND s.workspace_id = ${workspace}) THEN 'not_installer'
    WHEN NOT ${installationConnectedSql(app, workspace)} THEN 'not_connected'
    ELSE 'ok' END`;
}

async function readClock(db: AppsStoreD1): Promise<string> {
  const row = await db.prepare(`SELECT strftime('%Y-%m-%d %H:%M:%f','now') AS now`).first<{ now: string }>();
  if (!row) throw new Error("D1 returned no clock row");
  return row.now;
}

/**
 * The workspace's effective plan id, stated as SQL so the App insert can read
 * it in its own transaction. THE resolution lives in `resolveWorkspacePlans`;
 * this is that rule's one SQL spelling (`self-hosted` is applied beside it).
 */
const effectivePlanIdSql = (workspaceRef: string): string => `COALESCE(
             (SELECT s.plan_id FROM workspace_subscriptions s
               WHERE s.workspace_id = ${workspaceRef} AND s.status = 'active'),
             '${FREE_PLAN_ID}')`;

/**
 * The live App cap as SQL: NULL is uncapped, `free` is `0`, `pro` is the
 * caller's trusted integer (`getProAppLimit` — never a CAST of the stored
 * string), every other plan keeps its catalogue column — an existing NULL
 * column stays uncapped while a plan id with NO catalogue row is `0`, never
 * uncapped. The twin of `withAppCap` in `entitlement.ts`; the two spellings are
 * one rule and must change together.
 */
const effectiveAppCapSql = (
  workspaceRef: string,
  selfHostedRef: string,
  proCapRef: string,
): string => `CASE
             WHEN ${selfHostedRef} = 1 THEN NULL
             WHEN ${effectivePlanIdSql(workspaceRef)} = '${FREE_PLAN_ID}' THEN 0
             WHEN ${effectivePlanIdSql(workspaceRef)} = '${PRO_PLAN_ID}' THEN ${proCapRef}
             ELSE CASE
               WHEN EXISTS (SELECT 1 FROM plans p
                             WHERE p.id = ${effectivePlanIdSql(workspaceRef)})
               THEN (SELECT p.apps_per_workspace FROM plans p
                      WHERE p.id = ${effectivePlanIdSql(workspaceRef)})
               ELSE 0
             END
           END`;

/**
 * Classifies a zero-change App insert from the batch's OWN final statement, so
 * the reason is the plan/cap snapshot the insert tested — never a later read.
 */
const APP_WRITE_FACTS_SQL = `
  SELECT ${effectiveAppCapSql("?1", "?2", "?3")} AS app_cap,
         ${effectivePlanIdSql("?1")} AS plan_id`;

function installStateFromInstallations(
  db: AppsStoreD1,
  appId: string,
  installationId: number | null,
  stamp: string,
): AppsStoreStatement {
  const scope = installationId === null ? "" : " AND i.installation_id = ?3";
  return db
    .prepare(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
       SELECT DISTINCT g.id, i.bound_workspace_id, ?2
         FROM github_app_installations i
         JOIN github_apps g ON g.id = i.app_id AND g.deleted_at IS NULL
         JOIN workspaces ws ON ws.id = i.bound_workspace_id AND ws.deleted_at IS NULL
        WHERE i.app_id = ?1 AND i.removed_at IS NULL AND i.bound_workspace_id IS NOT NULL${scope}
          AND NOT EXISTS (SELECT 1 FROM app_installations a
                           WHERE a.github_app_id = g.id AND a.workspace_id = i.bound_workspace_id)`,
    )
    .bind(appId, stamp, ...(installationId === null ? [] : [installationId]));
}

function installChainForCreatedStates(
  db: AppsStoreD1,
  appId: string,
  installationId: number | null,
  stamp: string,
): AppsStoreStatement {
  const scope =
    installationId === null
      ? ""
      : ` AND s.workspace_id = (SELECT i.bound_workspace_id FROM github_app_installations i
                                 WHERE i.app_id = ?1 AND i.installation_id = ?3)`;
  return db
    .prepare(
      `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
       SELECT DISTINCT oc.github_app_id, s.workspace_id, oc.position, oc.bot_id
         FROM app_installations s
         JOIN app_install_bots oc ON oc.github_app_id = s.github_app_id
         JOIN app_workspaces aw ON aw.app_id = oc.github_app_id AND aw.workspace_id = oc.workspace_id
         JOIN review_bots rb ON rb.id = oc.bot_id AND rb.deleted_at IS NULL
        WHERE s.github_app_id = ?1 AND s.created_at = ?2${scope}
          AND rb.archived_at IS NULL
          AND (rb.scope = 'shared' OR rb.workspace_id = s.workspace_id)
          AND NOT EXISTS (SELECT 1 FROM app_install_bots ib
                           WHERE ib.github_app_id = oc.github_app_id
                             AND ib.workspace_id = s.workspace_id)`,
    )
    .bind(appId, stamp, ...(installationId === null ? [] : [installationId]));
}
/**
 * An install state survives while its workspace OWNS the App, attached a live
 * installation of it, or holds a live bound installation of it. Absent all
 * three it is an orphan. The `NOT EXISTS` clauses read as "none of …": an
 * owner's state, written by `createApp` with zero physical installations, is
 * legal; a consumer's state bound to another workspace's shared App is legal;
 * and an installation-only consumer — which `attachInstallations` creates
 * before any repository exists, and a reconcile must never sweep — survives on
 * its live `workspace_installations` rows alone. An attachment of a RETIRED
 * workspace is not a reason either, and an attachment whose installation is
 * gone is as dead as a removed binding: keeping it would preserve installer
 * authority forever after the ordinary save repaired the legacy row.
 * Exported so the sweep below and the split-integrity report delete and count by
 * ONE predicate.
 */
export function orphanInstallStateSql(s: string): string {
  return `NOT EXISTS (SELECT 1 FROM app_workspaces w
                     WHERE w.app_id = ${s}.github_app_id AND w.workspace_id = ${s}.workspace_id)
     AND NOT EXISTS (SELECT 1 FROM workspace_installations wi
                       JOIN workspaces wiw ON wiw.id = wi.workspace_id AND wiw.deleted_at IS NULL
                       LEFT JOIN github_app_installations i
                         ON i.app_id = wi.app_id AND i.installation_id = wi.installation_id
                      WHERE wi.app_id = ${s}.github_app_id
                        AND wi.workspace_id = ${s}.workspace_id
                        AND i.removed_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM github_app_installations i
                      WHERE i.app_id = ${s}.github_app_id
                        AND i.bound_workspace_id = ${s}.workspace_id
                        AND i.removed_at IS NULL)`;
}


function installStateSweep(db: AppsStoreD1, appId: string): AppsStoreStatement[] {
  const orphaned = (row: string): string => `EXISTS (
      SELECT 1 FROM app_installations s
       WHERE s.github_app_id = ?1
         AND s.github_app_id = ${row}.github_app_id
         AND s.workspace_id = ${row}.workspace_id
         AND ${orphanInstallStateSql("s")})`;
  return [
    db.prepare(`DELETE FROM app_install_bots WHERE ${orphaned("app_install_bots")}`).bind(appId),
    db
      .prepare(`DELETE FROM app_installations WHERE ${orphaned("app_installations")}`)
      .bind(appId),
  ];
}


/**
 * One verified delivery row. The outcome is checked here, in the builder, so a
 * refusal leaves the whole bookkeeping batch unwritten.
 */
function deliveryInsertStatement(db: AppsStoreD1, input: RecordDeliveryInput): AppsStoreStatement {
  if (!DELIVERY_OUTCOMES.includes(input.outcome)) {
    throw new Error(
      `apps-store: outcome ${JSON.stringify(input.outcome)} is not on the producer vocabulary (${DELIVERY_OUTCOMES.join(" | ")}) — zero rows written`,
    );
  }
  const eventName = input.eventName === null ? null : truncateBounded(input.eventName, EVENT_NAME_MAX_LENGTH);
  const repositoryFullName =
    input.repositoryFullName === null
      ? null
      : truncateBounded(input.repositoryFullName, REPOSITORY_FULL_NAME_MAX_LENGTH);
  const reason = input.reason === null ? null : truncateBounded(input.reason, DELIVERY_REASON_MAX_LENGTH);
  return db
    .prepare(
      `INSERT INTO webhook_deliveries (id, app_id, event_name, outcome, status_code, repository_full_name, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.appId,
      eventName,
      input.outcome,
      input.statusCode,
      repositoryFullName,
      reason,
    );
}

function pullRequestUpsertStatement(db: AppsStoreD1, input: UpsertPullRequestInput): AppsStoreStatement {
  if (typeof input.targetId !== "string" || input.targetId === "") {
    throw new Error("upsertPullRequest: targetId is required — the ledger key is (target_id, owner, repo, pr_number)");
  }
  const seenAt = normalizeRfc3339(input.updatedAt) ?? null;
  const headAt = input.headSha === undefined || input.headSha === null ? null : seenAt;
  return db
    .prepare(
      `INSERT INTO pull_requests
         (id, app_id, target_id, owner, repo, pr_number, title, state, author_login, repo_private, head_sha, head_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(?), datetime('now')))
       ON CONFLICT (target_id, owner, repo, pr_number) DO UPDATE SET
         title = COALESCE(excluded.title, title),
         state = CASE
           WHEN pull_requests.state = 'merged' THEN 'merged'
           WHEN excluded.last_seen_at >= pull_requests.last_seen_at THEN excluded.state
           ELSE pull_requests.state
         END,
         author_login = COALESCE(excluded.author_login, pull_requests.author_login),
         repo_private = COALESCE(excluded.repo_private, pull_requests.repo_private),
         head_sha = CASE
           WHEN excluded.head_at IS NULL THEN COALESCE(head_sha, excluded.head_sha)
           WHEN head_at IS NULL OR excluded.head_at >= head_at THEN excluded.head_sha
           ELSE head_sha
         END,
         head_at = CASE
           WHEN excluded.head_at IS NULL THEN head_at
           WHEN head_at IS NULL OR excluded.head_at >= head_at THEN excluded.head_at
           ELSE head_at
         END,
         last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`,
    )
    .bind(
      crypto.randomUUID(),
      input.appId,
      input.targetId,
      input.owner,
      input.repo,
      input.prNumber,
      input.title ?? null,
      input.state,
      input.authorLogin ?? null,
      input.repoPrivate ?? null,
      input.headSha ?? null,
      headAt,
      seenAt,
    );
}

function touchLastWebhookStatement(db: AppsStoreD1, appId: string): AppsStoreStatement {
  return db
    .prepare(`UPDATE github_apps SET last_webhook_at = datetime('now') WHERE id = ?`)
    .bind(appId);
}

/** The installation write plus, when authoritative, the install-state pair. */
async function installationUpsertStatements(
  db: AppsStoreD1,
  input: UpsertInstallationInput,
): Promise<AppsStoreStatement[]> {
  const sql = input.authoritative ? UPSERT_INSTALLATION_SQL.authoritative : UPSERT_INSTALLATION_SQL.inferred;
  const upsert = db
    .prepare(sql)
    .bind(crypto.randomUUID(), input.appId, input.installationId, input.accountLogin ?? null);
  if (!input.authoritative) return [upsert];
  const stamp = await readClock(db);
  return [
    upsert,
    installStateFromInstallations(db, input.appId, input.installationId, stamp),
    installChainForCreatedStates(db, input.appId, input.installationId, stamp),
  ];
}

/**
 * The webhook's four best-effort writes as ONE grouped database operation:
 * delivery record, PR ledger row, `last_webhook_at` touch and installation
 * upsert. `db.batch` is a transaction, so a fault leaves every part unwritten —
 * the caller reports it per pending write and never lets it change the webhook
 * response.
 */
export type WebhookBookkeepingInput = {
  delivery: RecordDeliveryInput;
  pullRequest: UpsertPullRequestInput | null;
  installation: UpsertInstallationInput | null;
};

async function runWebhookBookkeeping(
  db: AppsStoreD1,
  input: WebhookBookkeepingInput,
): Promise<void> {
  const statements: AppsStoreStatement[] = [deliveryInsertStatement(db, input.delivery)];
  if (input.pullRequest !== null) statements.push(pullRequestUpsertStatement(db, input.pullRequest));
  statements.push(touchLastWebhookStatement(db, input.delivery.appId));
  if (input.installation !== null) {
    statements.push(...(await installationUpsertStatements(db, input.installation)));
  }
  await db.batch(statements);
}

/**
 * The two execution-facing App resolutions plus the operator list. FROZEN —
 * do not reword them; call sites and tests assert these exact strings.
 * `listApps` deliberately does NOT filter on `workspaces.deleted_at`: it is
 * the operator read-only list with no execution face, and retiring a tenant
 * must not hide its Apps from operators.
 */
export const APP_READ_SQL = {
  getAppById: `SELECT g.*, w.workspace_id FROM github_apps g INNER JOIN app_workspaces w ON w.app_id = g.id INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL WHERE g.id = ?`,
  getAppForWebhook: `SELECT g.*, w.workspace_id FROM github_apps g INNER JOIN app_workspaces w ON w.app_id = g.id INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL WHERE g.id = ? AND w.workspace_id = ?`,
  listApps: `SELECT g.*, w.workspace_id FROM github_apps g INNER JOIN app_workspaces w ON w.app_id = g.id WHERE g.deleted_at IS NULL ORDER BY g.created_at DESC, g.id`,
} as const;

const SCOPED_APP_SQL = `SELECT g.*, w.workspace_id FROM github_apps g INNER JOIN app_workspaces w ON w.app_id = g.id INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL WHERE g.github_app_id = ?1 AND g.deleted_at IS NULL AND (w.workspace_id = ?2 OR EXISTS (SELECT 1 FROM review_targets t WHERE t.app_id = g.id AND t.workspace_id = ?2 AND t.deleted_at IS NULL) OR EXISTS (SELECT 1 FROM app_installations ai WHERE ai.github_app_id = g.id AND ai.workspace_id = ?2) OR EXISTS (SELECT 1 FROM workspace_installations wi JOIN workspaces wiw ON wiw.id = wi.workspace_id AND wiw.deleted_at IS NULL WHERE wi.app_id = g.id AND wi.workspace_id = ?2)) ORDER BY (w.workspace_id = ?2) DESC, w.workspace_id LIMIT 1`;

const SCOPED_BOT_SQL = `SELECT r.* FROM review_bots r INNER JOIN workspaces ws ON ws.id = r.workspace_id AND ws.deleted_at IS NULL WHERE r.id = ?1 AND r.deleted_at IS NULL AND (r.workspace_id = ?2 OR EXISTS (SELECT 1 FROM review_targets t WHERE t.app_id = r.id AND t.workspace_id = ?2 AND t.deleted_at IS NULL)) LIMIT 1`;
const VISIBLE_BOT_SQL = `SELECT r.* FROM review_bots r INNER JOIN workspaces ws ON ws.id = r.workspace_id AND ws.deleted_at IS NULL WHERE r.id = ?1 AND r.deleted_at IS NULL AND (r.workspace_id = ?2 OR r.scope = 'shared') LIMIT 1`;

/**
 * The Apps list's visible set for one workspace: an App mapped to it (owned)
 * or installed in it (consumed). One row per App — the install-only arm is
 * excluded whenever the App is ALSO mapped here — and the set starts from the
 * tenant's own `app_workspaces` / `app_installations` rows, never from a
 * whole-table `github_apps` scan. An install-only App answers `workspace_id`
 * NULL: this workspace neither owns nor maps it.
 */
const WORKSPACE_APPS_SQL = `SELECT g.*, w.workspace_id,
              EXISTS (SELECT 1 FROM app_installations ai
                       WHERE ai.github_app_id = g.id AND ai.workspace_id = ?1) AS installed
         FROM app_workspaces w
         JOIN github_apps g ON g.id = w.app_id AND g.deleted_at IS NULL
        WHERE w.workspace_id = ?1
       UNION ALL
       SELECT g.*, NULL AS workspace_id, 1 AS installed
         FROM app_installations ai
         JOIN github_apps g ON g.id = ai.github_app_id AND g.deleted_at IS NULL
        WHERE ai.workspace_id = ?1
          AND NOT EXISTS (SELECT 1 FROM app_workspaces m
                           WHERE m.app_id = ai.github_app_id AND m.workspace_id = ?1)
        ORDER BY created_at DESC, id`;

/**
 * The `installation` webhook's writes. `authoritative` is a created/confirmed
 * event. It deliberately does NOT clear `removed_at`: GitHub mints a new
 * installation id on reinstall, so a created event for an id the removal webhook
 * already tombstoned is OUT-OF-ORDER delivery — reviving it would let a claim
 * bind an installation GitHub no longer has. `seen_at` still advances, the
 * account login still fills in, and a live row stays live.
 *
 * The invariant is about DELAYED EVENTS only. `reconcileInstallations` may still
 * clear `removed_at`, because a fresh GitHub installation listing is current
 * evidence rather than a message that may have overtaken the removal.
 * `inferred` records a claim-time sighting without claiming authority over
 * either timestamp.
 */
const UPSERT_INSTALLATION_SQL = {
  authoritative: `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
    VALUES (?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f','now'))
    ON CONFLICT (app_id, installation_id) DO UPDATE SET
      account_login = COALESCE(excluded.account_login, account_login),
      seen_at = strftime('%Y-%m-%d %H:%M:%f','now')`,
  inferred: `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
    VALUES (?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f','now'))
    ON CONFLICT (app_id, installation_id) DO UPDATE SET
      account_login = COALESCE(account_login, excluded.account_login),
      seen_at = strftime('%Y-%m-%d %H:%M:%f','now')`,
} as const;

/** F9: one shared App as the marketplace chooser renders it. */
export type SharedAppCardRow = {
  id: string;
  github_app_id: number;
  github_avatar_url: string | null;
  github_slug: string | null;
  name: string;
  github_description: string | null;
  owner_workspace_id: string | null;
  owner_workspace_name: string | null;
  capability: string | null;
  target_count: number;
};

export type SharedBotRow = {
  id: string;
  github_slug: string | null;
  name: string;
  github_description?: string | null;
  owner_workspace_id?: string | null;
  owner_workspace_name?: string | null;
  capability?: string | null;
  target_count: number;
};

/**
 * One "Bots I can use" row (D6): the bot's own columns plus its providing
 * workspace's display name, so the list never needs a second lookup.
 */
export type UsableBotListRow = {
  id: string;
  name: string;
  description: string | null;
  workspace_id: string;
  workspace_name: string;
  scope: BotScope;
  shared_at: string | null;
  multiplier: number;
  monthly_rp: number | null;
  effective_ceiling: number | null;
  archived_at: string | null;
};

const USABLE_BOT_LIST_SQL = `
  SELECT r.id, r.name, r.description, r.workspace_id, r.scope, r.shared_at, r.multiplier, r.monthly_rp,
         r.archived_at, ws.name AS workspace_name,
         COALESCE((SELECT o.monthly_rp FROM bot_quota_overrides o
                    WHERE o.bot_id = r.id AND o.workspace_id = ?1), r.monthly_rp)
           AS effective_ceiling
    FROM review_bots r
    JOIN workspaces ws ON ws.id = r.workspace_id AND ws.deleted_at IS NULL
   WHERE r.deleted_at IS NULL AND (r.workspace_id = ?1 OR r.scope = 'shared')
   ORDER BY (r.workspace_id = ?1) DESC, LOWER(r.name) ASC, r.id ASC`;

const SHARED_BOT_LIST_SQL = `
  SELECT r.id, b.github_slug, r.name,
         (SELECT COUNT(*) FROM review_targets t
           WHERE t.app_id = r.id AND t.workspace_id = ?1 AND t.deleted_at IS NULL) AS target_count
    FROM review_bots r
    JOIN github_apps b ON b.id = r.id AND b.deleted_at IS NULL
   WHERE r.scope = 'shared' AND r.deleted_at IS NULL
   ORDER BY r.name, r.id`;

const SHARED_APP_LIST_SQL = `
  SELECT b.id, b.github_app_id, b.github_avatar_url, b.github_slug,
         COALESCE(b.github_name, b.github_slug, CAST(b.github_app_id AS TEXT)) AS name,
         b.github_description, w.workspace_id AS owner_workspace_id,
         ws.name AS owner_workspace_name,
         (SELECT group_concat(cap, ' · ') FROM (
            SELECT rb.name || ': ' ||
                   COALESCE((SELECT bc.chain FROM bot_model_chains bc
                              WHERE bc.bot_id = rb.id AND bc.name = 'default'), '—') AS cap
              FROM app_install_bots ib
              JOIN review_bots rb ON rb.id = ib.bot_id AND rb.deleted_at IS NULL
             WHERE ib.github_app_id = b.id AND ib.workspace_id = w.workspace_id
             ORDER BY ib.position)) AS capability,
         (SELECT COUNT(*) FROM review_targets t
           WHERE t.app_id = b.id AND t.workspace_id = ?1 AND t.deleted_at IS NULL) AS target_count
    FROM github_apps b
    JOIN app_workspaces w ON w.app_id = b.id
    LEFT JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
   WHERE b.scope = 'shared' AND b.deleted_at IS NULL
   ORDER BY name, b.id`;

/**
 * The acting-user and App-claimability predicates the callback's target writes
 * carry: a demotion or an App that stopped being reachable between the
 * callback's manager check and the write refuses the row inside the same batch.
 * Placeholders are the caller's (the INSERT and the revival number them
 * differently).
 */
function targetActorGateSql(app: string, workspace: string, actor: string): string {
  return managerGateSql(workspace, actor) + ` AND ${appGateSql(app, workspace)}`;
}

function managerGateSql(workspace: string, actor: string): string {
  return `(EXISTS (SELECT 1 FROM workspace_members wm
                     JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
                    WHERE wm.workspace_id = ${workspace} AND wm.user_id = ${actor}
                      AND wm.role IN ('owner','admin')))`;
}

function appGateSql(app: string, workspace: string): string {
  return `(EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ${app} AND ${appClaimableSql(workspace)}))`;
}

/** The batch's read of those same two guards, so a zero-change write names its refuser. */
function targetActorProbe(
  db: AppsStoreD1,
  appId: string,
  workspaceId: string,
  actorUserId: string,
): AppsStoreStatement {
  return db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM workspace_members wm
                        JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
                       WHERE wm.workspace_id = ?2 AND wm.user_id = ?3 AND wm.role IN ('owner','admin')) AS manager,
              EXISTS (SELECT 1 FROM github_apps g WHERE g.id = ?1 AND ${appClaimableSql("?2")}) AS claimable`,
    )
    .bind(appId, workspaceId, actorUserId);
}

/** `create`'s outcomes plus the two guards the callback's writes re-check. */
export type GuardedCreateOutcome =
  | CreateTargetOutcome
  | { outcome: "not_manager" }
  | { outcome: "app_unavailable" };

/** The live target a created/revived write landed, read back in the same request. */
async function readCreatedTarget(
  db: AppsStoreD1,
  workspaceId: string,
  appId: string,
  repoId: number,
): Promise<ReviewTargetRow> {
  const row = await db
    .prepare(
      `SELECT * FROM review_targets
        WHERE workspace_id = ? AND app_id = ? AND repo_id = ? AND deleted_at IS NULL`,
    )
    .bind(workspaceId, appId, repoId)
    .first<ReviewTargetRow>();
  if (!row) throw new Error("apps-store: guarded target write left no live row on read-back");
  return row;
}

export function createReviewBotsStore(db: AppsStoreD1) {
  async function sweepTerminalPullRequests({ days, cap }: PullRequestRetention): Promise<number> {
    const res = await db
      .prepare(
        `DELETE FROM pull_requests WHERE id IN (
           SELECT id FROM pull_requests
           WHERE state IN ('closed', 'merged')
             AND last_seen_at < datetime('now', ?)
           LIMIT ?
         )`,
      )
      .bind(`-${days} days`, cap)
      .run();
    return res.meta.changes;
  }

  async function hasNamedTarget(appId: string, workspaceId: string): Promise<boolean> {
    const row = await db
      .prepare(
        `SELECT 1 AS hit FROM review_targets
         WHERE app_id = ? AND workspace_id = ? AND deleted_at IS NULL
           AND repo_owner IS NOT NULL AND repo_name IS NOT NULL
         LIMIT 1`,
      )
      .bind(appId, workspaceId)
      .first<{ hit: number }>();
    return row !== null;
  }

  function deliverySummariesChunkStatements(
    appIds: string[],
    workspaceId: string | null,
  ): [AppsStoreStatement, AppsStoreStatement] {
    const placeholders = appIds.map(() => "?").join(", ");
    const scopeSql = workspaceId === null ? "" : `AND ${DELIVERY_WORKSPACE_REPO_SQL}`;
    const scopeBinds = workspaceId === null ? [] : [workspaceId];
    return [
      db
        .prepare(
          `WITH requested(app_id) AS (VALUES ${appIds.map(() => "(?)").join(", ")})
           SELECT app_id, id, event_name, outcome, status_code, repository_full_name, created_at
           FROM webhook_deliveries WHERE rowid IN (
             SELECT (SELECT rowid FROM webhook_deliveries
                     WHERE app_id = requested.app_id ${scopeSql}
                     ORDER BY ${DELIVERY_VERDICT_TIER_SQL}, created_at DESC, rowid DESC
                     LIMIT 1)
             FROM requested
           )`,
        )
        .bind(...appIds, ...scopeBinds),
      db
        .prepare(
          `SELECT app_id, COUNT(*) AS n FROM webhook_deliveries
           WHERE app_id IN (${placeholders}) AND outcome = 'rejected'
             AND created_at > datetime('now', '-24 hours') ${scopeSql}
           GROUP BY app_id`,
        )
        .bind(...appIds, ...scopeBinds),
    ];
  }

  function deliverySummariesPairPlan(
    ownedAppIds: string[],
    consumedAppIds: string[],
    workspaceId: string | null,
  ): {
    statements: AppsStoreStatement[];
    decode: (results: readonly { results: unknown[] }[]) => Record<string, DeliverySummary>;
  } {
    const allIds = [...ownedAppIds, ...consumedAppIds];
    if (allIds.length === 0) {
      return { statements: [], decode: () => ({}) };
    }
    const chunkList = (ids: string[], ws: string | null) => {
      const out: Array<{ ids: string[]; ws: string | null }> = [];
      for (let at = 0; at < ids.length; at += DELIVERY_SUMMARY_CHUNK) {
        out.push({ ids: ids.slice(at, at + DELIVERY_SUMMARY_CHUNK), ws });
      }
      return out;
    };
    const chunks = [...chunkList(ownedAppIds, null), ...chunkList(consumedAppIds, workspaceId)];
    const statements = chunks.flatMap((c) => deliverySummariesChunkStatements(c.ids, c.ws));
    return {
      statements,
      decode(results) {
        const byApp: Record<string, DeliverySummary> = {};
        for (const appId of allIds) {
          byApp[appId] = { latest: null, rejected24h: 0 };
        }
        for (let i = 0; i < chunks.length; i += 1) {
          const latestRows = results[i * 2]!.results as WebhookDeliveryRow[];
          const rejectedRows = results[i * 2 + 1]!.results as Array<{ app_id: string; n: number }>;
          for (const row of latestRows) {
            const entry = byApp[row.app_id];
            if (entry) entry.latest = row;
          }
          for (const row of rejectedRows) {
            const entry = byApp[row.app_id];
            if (entry) entry.rejected24h = row.n;
          }
        }
        return byApp;
      },
    };
  }

  async function deliverySummariesPair(
    ownedAppIds: string[],
    consumedAppIds: string[],
    workspaceId: string,
  ): Promise<Record<string, DeliverySummary>> {
    const plan = deliverySummariesPairPlan(ownedAppIds, consumedAppIds, workspaceId);
    if (plan.statements.length === 0) return {};
    const results = await runD1Batch(db, plan.statements);
    return plan.decode(results);
  }

  async function deliverySummaries(
    appIds: string[],
    workspaceId: string | null = null,
  ): Promise<Record<string, DeliverySummary>> {
    const plan =
      workspaceId === null
        ? deliverySummariesPairPlan(appIds, [], null)
        : deliverySummariesPairPlan([], appIds, workspaceId);
    if (plan.statements.length === 0) return {};
    const results = await runD1Batch(db, plan.statements);
    return plan.decode(results);
  }

  async function liveReviewLocks(
    workspaceId: string,
  ): Promise<Map<string, PullRequestLockRow> | null> {
    try {
      const { results } = await db
        .prepare(
          `SELECT r.owner, r.repo, r.pr_number, r.head_sha, r.acquired_at
           FROM review_inflight r
           WHERE r.workspace_id = ? AND r.expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM review_attempt_handoffs h
                              WHERE h.attempt_id = r.attempt_id
                                AND h.settling_ms IS NOT NULL AND h.settled_ms IS NULL
                                AND ${pendingUnknownPredicate("h")})`,
        )
        .bind(workspaceId, new Date().toISOString())
        .all<PullRequestLockRow>();
      return new Map(results.map((row) => [pullRequestKey(row.owner, row.repo, row.pr_number), row]));
    } catch {
      console.warn(JSON.stringify({ event: "dashboard_live_lock_read_failed", workspace_id: workspaceId }));
      return null;
    }
  }

  return {
    async createApp(input: CreateAppInput): Promise<GithubAppRow> {
      const id = input.id;
      if (isAllDigitsId(id)) {
        throw new Error(
          "apps-store: createApp refuses an all-digits id — it could collide with a numeric GitHub App id at the route boundary",
        );
      }
      const liveWorkspace = await db
        .prepare(`SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL`)
        .bind(input.workspaceId)
        .first<{ id: string }>();
      if (!liveWorkspace) {
        throw new Error("apps-store: createApp target workspace is not live");
      }
      const selfHosted = input.mode === "self-hosted" ? 1 : 0;
      // With `mode`, the guard reads the LIVE plan inside the batch, while the
      // Pro cap comes from its ONE trusted parser (a bound integer, never a
      // CAST of the stored string). The caller's start-time verdict cannot hold
      // across the GitHub round trip; without `mode`, `maxApps` is the guard.
      // Read→insert window: a cap change landing here applies to the next request; the count check stays atomic.
      const proCap =
        input.mode === undefined || selfHosted === 1 ? null : (await getProAppLimit(db)).value;
      const capGuard =
        input.mode !== undefined
          ? `
              AND (${effectiveAppCapSql("?10", "?11", "?12")} IS NULL
                   OR (SELECT COUNT(*)
                         FROM app_workspaces w
                         JOIN github_apps b ON b.id = w.app_id
                        WHERE w.workspace_id = ?10 AND b.deleted_at IS NULL)
                      < ${effectiveAppCapSql("?10", "?11", "?12")})`
          : input.maxApps === null
            ? ""
            : `
              AND (SELECT COUNT(*)
                     FROM app_workspaces w
                     JOIN github_apps b ON b.id = w.app_id
                    WHERE w.workspace_id = ?10 AND b.deleted_at IS NULL) < ?11`;
      const capBind =
        input.mode !== undefined
          ? [selfHosted, proCap]
          : input.maxApps === null
            ? []
            : [input.maxApps];
      const results = await db.batch([
        db
          .prepare(
            `INSERT INTO github_apps
               (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
                client_id, client_secret_enc,
                created_by, status, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active', datetime('now'), datetime('now')
              WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?10 AND deleted_at IS NULL)${capGuard}`,
          )
          .bind(
            id,
            input.githubSlug,
            input.githubAppId,
            input.name,
            input.privateKeyEnc,
            input.webhookSecretEnc,
            input.clientId ?? null,
            input.clientSecretEnc ?? null,
            input.createdBy,
            input.workspaceId,
            ...capBind,
          ),
        db
          .prepare(
            `INSERT INTO app_workspaces (app_id, workspace_id)
             SELECT id, ?2 FROM github_apps WHERE id = ?1 AND changes() > 0`,
          )
          .bind(id, input.workspaceId),
        db
          .prepare(
            `INSERT INTO review_bots
               (id, workspace_id, name, multiplier, created_at, updated_at)
             SELECT id, ?2, name, 1, datetime('now'), datetime('now')
              FROM github_apps
             WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM review_bots b WHERE b.id = ?1)`,
          )
          .bind(id, input.workspaceId),
        installStateInsert(
          db,
          id,
          input.workspaceId,
          " AND EXISTS (SELECT 1 FROM app_workspaces w WHERE w.app_id = g.id AND w.workspace_id = ?2)",
        ),
        db
          .prepare(
            `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
             SELECT a.github_app_id, a.workspace_id, 1, a.github_app_id
               FROM app_installations a
              WHERE a.github_app_id = ?1 AND a.workspace_id = ?2
                AND changes() > 0
                AND NOT EXISTS (SELECT 1 FROM app_install_bots ib
                                 WHERE ib.github_app_id = a.github_app_id
                                   AND ib.workspace_id = a.workspace_id)`,
          )
          .bind(id, input.workspaceId),
        ...(input.mode === undefined
          ? []
          : [db.prepare(APP_WRITE_FACTS_SQL).bind(input.workspaceId, selfHosted, proCap)]),
      ]);
      if (results[0]!.meta.changes === 0) {
        const stillLive = await db
          .prepare(`SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL`)
          .bind(input.workspaceId)
          .first<{ id: string }>();
        if (!stillLive) {
          throw new Error("apps-store: createApp target workspace is not live");
        }
        // The batch's own trailing facts row: the insert's refusal reason.
        const facts = results[5]?.results[0] as
          | { app_cap: number | null; plan_id: string }
          | undefined;
        if (facts !== undefined) {
          if (isFreeTierPlan(facts.plan_id)) throw new AppPlanRefusedError();
          if (facts.app_cap !== null) throw new AppCountExceededError(facts.app_cap);
        }
        if (input.maxApps === null) {
          throw new Error("apps-store: createApp row vanished on read-back");
        }
        throw new AppCountExceededError(input.maxApps);
      }
      const row = await db.prepare(`SELECT * FROM github_apps WHERE id = ?`).bind(id).first<GithubAppRow>();
      if (!row) {
        throw new Error("apps-store: createApp row vanished on read-back");
      }
      return row;
    },

    async createBot(input: {
      id: string;
      workspaceId: string;
      name: string;
      description: string | null;
    }): Promise<boolean> {
      const res = await db
        .prepare(
          `INSERT INTO review_bots
             (id, workspace_id, name, description, scope, sandbox_image_id,
              multiplier, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, 'owned', 'omp', 1, datetime('now'), datetime('now')
            WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?2 AND deleted_at IS NULL)`,
        )
        .bind(input.id, input.workspaceId, input.name, input.description)
        .run();
      return res.meta.changes > 0;
    },

    async countLiveApps(workspaceId: string): Promise<number> {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM app_workspaces w
             JOIN github_apps b ON b.id = w.app_id
            WHERE w.workspace_id = ? AND b.deleted_at IS NULL`,
        )
        .bind(workspaceId)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },

    async getAppForWebhook(
      workspaceId: string,
      appId: string,
    ): Promise<GithubAppTenantRow | null> {
      return db
        .prepare(APP_READ_SQL.getAppForWebhook)
        .bind(appId, workspaceId)
        .first<GithubAppTenantRow>();
    },

    async getBindableAppByGithubId(githubAppId: number): Promise<GithubAppTenantRow | null> {
      return db
        .prepare(
          `SELECT g.*, w.workspace_id FROM github_apps g
             INNER JOIN app_workspaces w ON w.app_id = g.id
             INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
            WHERE g.github_app_id = ?1 AND ${APP_BINDABLE_SQL}
            LIMIT 1`,
        )
        .bind(githubAppId)
        .first<GithubAppTenantRow>();
    },

    async getLiveSharedAppById(appId: string): Promise<GithubAppTenantRow | null> {
      return db
        .prepare(
          `SELECT g.*, w.workspace_id FROM github_apps g
             INNER JOIN app_workspaces w ON w.app_id = g.id
             INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
            WHERE g.id = ?1 AND ${APP_BINDABLE_SQL}
            LIMIT 1`,
        )
        .bind(appId)
        .first<GithubAppTenantRow>();
    },

    async getScopedAppByGithubId(
      githubAppId: number,
      workspaceId: string,
    ): Promise<GithubAppTenantRow | null> {
      return db
        .prepare(SCOPED_APP_SQL)
        .bind(githubAppId, workspaceId)
        .first<GithubAppTenantRow>();
    },

    async chainNeedsSharedBot(appId: string, workspaceId: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT
             NOT EXISTS (SELECT 1 FROM app_install_bots ib
                           JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL
                          WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2
                            AND r.workspace_id = ?2)
             AND EXISTS (SELECT 1 FROM app_install_bots ib
                           JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL
                          WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2
                            AND r.scope = 'shared' AND r.workspace_id <> ?2) AS needs_shared_bot`,
        )
        .bind(appId, workspaceId)
        .first<{ needs_shared_bot: number }>();
      return row?.needs_shared_bot === 1;
    },

    async getScopedBotById(botId: string, workspaceId: string): Promise<BotScopedRow | null> {
      if (isAllDigitsId(botId)) return null;
      return db.prepare(SCOPED_BOT_SQL).bind(botId, workspaceId).first<BotScopedRow>();
    },

    async getVisibleBotById(botId: string, workspaceId: string): Promise<BotScopedRow | null> {
      if (isAllDigitsId(botId)) return null;
      return db.prepare(VISIBLE_BOT_SQL).bind(botId, workspaceId).first<BotScopedRow>();
    },

    async readMultiplierDistribution(): Promise<
      Array<{ multiplier: number; bots: Array<{ botId: string; name: string; workspaceId: string }> }>
    > {
      const res = await db
        .prepare(
          `SELECT multiplier,
                  json_group_array(json_object('botId', id, 'name', name, 'workspaceId', workspace_id)) AS bots_json
             FROM review_bots
            WHERE deleted_at IS NULL
            GROUP BY multiplier
            ORDER BY multiplier ASC`,
        )
        .all<{ multiplier: number; bots_json: string }>();
      return res.results.map((row) => ({
        multiplier: row.multiplier,
        bots: JSON.parse(row.bots_json) as Array<{ botId: string; name: string; workspaceId: string }>,
      }));
    },

    listSharedBotsStatement(workspaceId: string): AppsStoreStatement {
      return db.prepare(SHARED_BOT_LIST_SQL).bind(workspaceId);
    },

    async listSharedBots(workspaceId: string): Promise<SharedBotRow[]> {
      const res = await db.prepare(SHARED_BOT_LIST_SQL).bind(workspaceId).all<SharedBotRow>();
      return res.results;
    },

    listSharedAppsStatement(workspaceId: string): AppsStoreStatement {
      return db.prepare(SHARED_APP_LIST_SQL).bind(workspaceId);
    },

    async listSharedApps(workspaceId: string): Promise<SharedAppCardRow[]> {
      const res = await db
        .prepare(SHARED_APP_LIST_SQL)
        .bind(workspaceId)
        .all<SharedAppCardRow>();
      return res.results;
    },

    async listUsableBots(workspaceId: string): Promise<UsableBotListRow[]> {
      const res = await db
        .prepare(USABLE_BOT_LIST_SQL)
        .bind(workspaceId)
        .all<UsableBotListRow>();
      return res.results;
    },

    async getAppById(id: string): Promise<GithubAppTenantRow | null> {
      return db.prepare(APP_READ_SQL.getAppById).bind(id).first<GithubAppTenantRow>();
    },

    /**
     * The creator-only credential write. All three authorization rules live in
     * the statement's WHERE — the App's `created_by`, the request workspace
     * being the App's OWNING workspace (`app_workspaces`), and the actor's
     * CURRENT live membership there as owner/admin — so neither a consumer
     * workspace nor a role change nor a demotion that lands between the route's
     * check and this write can store a credential.
     * `COALESCE` keeps a stored Client ID immutable. A zero-change write is
     * classified by a follow-up read, never guessed.
     */
    async setAppClientCredentials(
      appId: string,
      workspaceId: string,
      input: { clientId: string | null; clientSecretEnc: string },
      actorLogin: string,
    ): Promise<AppClientCredentialsOutcome> {
      const res = await db
        .prepare(
          `UPDATE github_apps
              SET client_id = COALESCE(client_id, ?1), client_secret_enc = ?2,
                  updated_at = datetime('now')
            WHERE id = ?3 AND deleted_at IS NULL AND created_by = ?4 COLLATE NOCASE
              AND EXISTS (SELECT 1 FROM app_workspaces aw
                           WHERE aw.app_id = github_apps.id AND aw.workspace_id = ?5)
              AND EXISTS (SELECT 1 FROM workspace_members m
                            JOIN users u ON u.id = m.user_id
                           WHERE m.workspace_id = ?5
                             AND u.github_login = ?4 COLLATE NOCASE
                             AND m.role IN ('owner', 'admin'))`,
        )
        .bind(input.clientId, input.clientSecretEnc, appId, actorLogin, workspaceId)
        .run();
      if (res.meta.changes > 0) return "set";
      const row = await db
        .prepare(
          `SELECT g.created_by, g.deleted_at,
                  (SELECT aw.workspace_id FROM app_workspaces aw WHERE aw.app_id = g.id
                    ORDER BY aw.workspace_id LIMIT 1) AS owner_workspace_id
             FROM github_apps g WHERE g.id = ?`,
        )
        .bind(appId)
        .first<{ created_by: string; deleted_at: string | null; owner_workspace_id: string | null }>();
      if (row === null || row.deleted_at !== null) return "unknown_app";
      if (row.created_by.toLowerCase() !== actorLogin.toLowerCase()) return "not_creator";
      if (row.owner_workspace_id !== workspaceId) return "not_owner_workspace";
      return "not_manager";
    },

    /**
     * The App a bot is MOUNTED from in one workspace — `app_install_bots` is
     * the only record of that, so a same-id guess never stands in for it. A
     * retired App is no answer: its credential is not a surface anyone may act
     * on. `null` = no mount, several mounts naming different live Apps, or a
     * mount whose App is gone: either way the caller cannot know whose
     * credentials it would be reading.
     */
    mountedAppForBotStatement(botId: string, workspaceId: string): AppsStoreStatement {
      return db
        .prepare(
          `SELECT g.*, w.workspace_id
             FROM app_install_bots ib
             JOIN github_apps g ON g.id = ib.github_app_id AND g.deleted_at IS NULL
             JOIN app_workspaces w ON w.app_id = g.id
             JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
            WHERE ib.bot_id = ?1 AND ib.workspace_id = ?2
            GROUP BY g.id, w.workspace_id`,
        )
        .bind(botId, workspaceId);
    },

    listWorkspaceAppsStatement(workspaceId: string): AppsStoreStatement {
      return db.prepare(WORKSPACE_APPS_SQL).bind(workspaceId);
    },

    async listWorkspaceApps(workspaceId: string): Promise<WorkspaceAppRow[]> {
      const res = await db
        .prepare(WORKSPACE_APPS_SQL)
        .bind(workspaceId)
        .all<WorkspaceAppRow>();
      return res.results;
    },

    async listApps(): Promise<GithubAppRow[]> {
      const res = await db.prepare(APP_READ_SQL.listApps).all<GithubAppRow>();
      return res.results;
    },

    async getSandboxImageId(appId: string): Promise<string | null> {
      const row = await db
        .prepare(`SELECT sandbox_image_id FROM review_bots WHERE id = ? AND deleted_at IS NULL`)
        .bind(appId)
        .first<{ sandbox_image_id: string }>();
      return row?.sandbox_image_id ?? null;
    },

    async getBotScope(botId: string): Promise<BotScope | null> {
      const row = await db
        .prepare(`SELECT scope FROM review_bots WHERE id = ? AND deleted_at IS NULL`)
        .bind(botId)
        .first<{ scope: BotScope }>();
      return row?.scope ?? null;
    },

    async readExecutorNames(
      appId: string,
      botId: string | null,
    ): Promise<{ appName: string; botName: string | null } | null> {
      const row = await db
        .prepare(
          `SELECT COALESCE(g.github_name, g.github_slug, g.name,
                           CAST(g.github_app_id AS TEXT)) AS app_name,
                  b.name AS bot_name
             FROM github_apps g
             LEFT JOIN review_bots b ON b.id = ?2 AND b.deleted_at IS NULL
            WHERE g.id = ?1`,
        )
        .bind(appId, botId)
        .first<{ app_name: string; bot_name: string | null }>();
      return row === null ? null : { appName: row.app_name, botName: row.bot_name };
    },

    async getGithubVisibility(appId: string): Promise<GithubVisibility | null> {
      const row = await db
        .prepare(`SELECT github_visibility FROM github_apps WHERE id = ?`)
        .bind(appId)
        .first<{ github_visibility: GithubVisibility | null }>();
      if (!row) return null;
      return row.github_visibility ?? "unknown";
    },

    async setAppStatus(id: string, status: GithubAppStatus): Promise<AppStatusOutcome> {
      // Disabling the platform App's source is refused inside the mutation, like
      // the delete/unshare guards; the trailing facts classify a zero change.
      const guard =
        status === "disabled" ? ` AND NOT ${officialDefaultAppConditionSql("?1")}` : "";
      const [write, facts] = await db.batch([
        db
          .prepare(
            `UPDATE github_apps SET status = ?2, updated_at = datetime('now')
             WHERE id = ?1 AND deleted_at IS NULL${guard}`,
          )
          .bind(id, status),
        db.prepare(DELETE_APP_FACTS_SQL).bind(id),
      ]);
      if ((write?.meta.changes ?? 0) > 0) return { outcome: "ok" };
      const row = facts?.results[0] as { live: number; official_default: number } | undefined;
      if (row === undefined || row.live !== 1) return { outcome: "not_found" };
      if (row.official_default === 1) return { outcome: "official_default_app" };
      throw new Error("apps-store: the App status write changed no row although every guard held");
    },

    async setReviewEnabled(id: string, enabled: boolean): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE github_apps SET review_enabled = ?, updated_at = datetime('now')
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .bind(enabled ? 1 : 0, id)
        .run();
      return res.meta.changes > 0;
    },

    async saveGithubVisibility(id: string, visibility: GithubVisibility): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE github_apps SET github_visibility = ?
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .bind(visibility, id)
        .run();
      return res.meta.changes > 0;
    },

    async setSandboxImage(id: string, imageId: string): Promise<boolean> {
      const image = getSandboxImage(imageId);
      if (!image || !image.enabled) {
        throw new Error(
          `apps-store: sandbox image ${JSON.stringify(imageId)} is not an enabled registry entry — zero rows written`,
        );
      }
      if (image.runtime !== "omp") {
        throw new Error(
          `apps-store: sandbox image ${JSON.stringify(imageId)} is not an omp runtime entry — zero rows written`,
        );
      }
      const res = await db
        .prepare(
          `UPDATE review_bots SET sandbox_image_id = ?, updated_at = datetime('now')
           WHERE id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
        )
        .bind(image.id, id)
        .run();
      return res.meta.changes > 0;
    },

    async softDeleteApp(id: string): Promise<AppDeleteOutcome> {
      // ONE atomic batch: D1 runs it in one transaction, so there is no
      // interrupted-delete window and this code cannot leave orphans. The
      // cascade statements run FIRST, each carrying the whole delete decision
      // as a condition, so they write only when this call really deletes the
      // App — a refusal (last App, official default) and a repeat delete of an
      // App an earlier request already stamped both leave every bot, target
      // and stored default untouched. The App's own stamp then states the same
      // decision again; nothing can change between them in one transaction.
      const deletable = appDeletableConditionSql("?1");
      const results = await db.batch([
        db
          .prepare(
            `UPDATE review_bots SET deleted_at = datetime('now'), updated_at = datetime('now')
             WHERE id = ?1 AND deleted_at IS NULL AND ${deletable}`,
          )
          .bind(id),
        db
          .prepare(
            `UPDATE review_targets SET deleted_at = datetime('now'), updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE app_id = ?1 AND deleted_at IS NULL AND ${deletable}`,
          )
          .bind(id),
        db
          .prepare(`UPDATE workspaces SET default_app_id = NULL WHERE default_app_id = ?1 AND ${deletable}`)
          .bind(id),
        db
          .prepare(
            `UPDATE github_apps SET deleted_at = datetime('now'), updated_at = datetime('now')
             WHERE id = ?1 AND deleted_at IS NULL
               AND NOT ${officialDefaultAppConditionSql("?1")}
               AND NOT ${lastVisibleAppConditionSql("?1")}`,
          )
          .bind(id),
        db.prepare(DELETE_APP_FACTS_SQL).bind(id),
      ]);
      if ((results[3]?.meta.changes ?? 0) > 0) return { outcome: "deleted" };

      // Zero changes: the trailing statement names the reason in refusal
      // precedence order. Its facts came from inside the refusing batch, so a
      // later write cannot turn a live App into `not_found`.
      const facts = results[4]?.results[0] as
        | { live: number; official_default: number }
        | undefined;
      if (facts === undefined || facts.live !== 1) return { outcome: "not_found" };
      if (facts.official_default === 1) return { outcome: "official_default_app" };
      // Live, unguarded by the official default, and still not stamped: the
      // last-App veto is the only guard the stamp could have hit.
      return { outcome: "last_app" };
    },

    async touchLastWebhook(id: string): Promise<void> {
      await touchLastWebhookStatement(db, id).run();
    },

    async saveGithubMetadata(id: string, metadata: GithubAppMetadataInput): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE github_apps
           SET github_name = ?, github_description = ?, github_html_url = ?,
               github_avatar_url = ?, github_slug = COALESCE(?, github_slug),
               github_metadata_synced_at = datetime('now')
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .bind(
          metadata.githubName,
          metadata.githubDescription,
          metadata.githubHtmlUrl,
          metadata.githubAvatarUrl,
          metadata.githubSlug,
          id,
        )
        .run();
      return res.meta.changes > 0;
    },

    async touchGithubMetadataAttempt(id: string): Promise<void> {
      await db
        .prepare(
          `UPDATE github_apps SET github_metadata_attempted_at = datetime('now')
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .bind(id)
        .run();
    },

    async upsertInstallation(input: UpsertInstallationInput): Promise<void> {
      const statements = await installationUpsertStatements(db, input);
      if (statements.length === 1) {
        await statements[0]!.run();
        return;
      }
      await db.batch(statements);
    },

    async listInstallations(appId: string): Promise<AppInstallationRow[]> {
      const res = await db
        .prepare(
          `SELECT installation_id, account_login, seen_at FROM github_app_installations
           WHERE app_id = ? AND removed_at IS NULL ORDER BY seen_at DESC, installation_id`,
        )
        .bind(appId)
        .all<AppInstallationRow>();
      return res.results;
    },

    async listInstallationsBoundTo(appId: string, workspaceId: string): Promise<AppInstallationRow[]> {
      const res = await db
        .prepare(
          `SELECT installation_id, account_login, seen_at FROM github_app_installations
           WHERE app_id = ? AND bound_workspace_id = ? AND removed_at IS NULL
           ORDER BY seen_at DESC, installation_id`,
        )
        .bind(appId, workspaceId)
        .all<AppInstallationRow>();
      return res.results;
    },

    /**
     * The App's live installations that `workspaceId` may act on when the App is
     * NOT shared: its own claim plus the rows nobody live has claimed. A row
     * claimed by another LIVE workspace is excluded — after an unshare the owner
     * must not mint an installation token for a consumer's claim. A claim by a
     * retired workspace reads as unclaimed, the same rule every other read uses.
     */
    async listInstallationsClaimedOrUnclaimed(
      appId: string,
      workspaceId: string,
    ): Promise<Array<AppInstallationRow & { bound_workspace_id: string | null }>> {
      const res = await db
        .prepare(
          `SELECT i.installation_id, i.account_login, i.seen_at,
                  CASE
                    WHEN i.bound_workspace_id = ?2 THEN ?2
                    WHEN i.bound_workspace_id IS NOT NULL
                     AND EXISTS (SELECT 1 FROM workspaces w
                                  WHERE w.id = i.bound_workspace_id AND w.deleted_at IS NULL)
                    THEN i.bound_workspace_id
                    ELSE NULL
                  END AS bound_workspace_id
             FROM github_app_installations i
            WHERE i.app_id = ?1 AND i.removed_at IS NULL
              AND (i.bound_workspace_id IS NULL
                   OR i.bound_workspace_id = ?2
                   OR NOT EXISTS (SELECT 1 FROM workspaces w
                                   WHERE w.id = i.bound_workspace_id AND w.deleted_at IS NULL))
            ORDER BY i.seen_at DESC, i.installation_id`,
        )
        .bind(appId, workspaceId)
        .all<AppInstallationRow & { bound_workspace_id: string | null }>();
      return res.results;
    },

    async getInstallationBinding(
      appId: string,
      installationId: number,
    ): Promise<{ bound_workspace_id: string | null; removed_at: string | null } | null> {
      return db
        .prepare(
          `SELECT w.id AS bound_workspace_id, i.removed_at FROM github_app_installations i
             LEFT JOIN workspaces w ON w.id = i.bound_workspace_id AND w.deleted_at IS NULL
           WHERE i.app_id = ? AND i.installation_id = ?`,
        )
        .bind(appId, installationId)
        .first<{ bound_workspace_id: string | null; removed_at: string | null }>();
    },

    /**
     * Bind ONE installation to `workspaceId`. `recordIfMissing` makes the claim
     * atomic: a row with the caller's `id` is inserted in the SAME batch,
     * immediately before the bind, and a compensating DELETE removes that id when
     * the bind did not land. Without it, nothing is inserted and no row is deleted.
     */
    async bindInstallation(
      appId: string,
      installationId: number,
      workspaceId: string,
      actorUserId: string,
      recordIfMissing?: { id: string; accountLogin: string | null; stamp: string },
    ): Promise<BindInstallationOutcome> {
      const record = recordIfMissing;
      const bind = bindUpdate(db, appId, installationId, workspaceId, actorUserId);
      const results = await db.batch([
        ...(record === undefined
          ? []
          : [
              installRecordIfMissing(
                db,
                record.id,
                appId,
                installationId,
                record.accountLogin,
                record.stamp,
              ),
            ]),
        bind,
        installStateInsert(db, appId, workspaceId, WROTE_GUARD),
        installChainCopy(db, appId, workspaceId),
        ...(record === undefined ? [] : [installRecordCompensate(db, record.id)]),
      ]);
      // The bind's own statement result: the record (when supplied) precedes it.
      const bindResult = results[record === undefined ? 0 : 1]!;
      if (bindResult.meta.changes > 0) return "bound";
      if (!(await isWorkspaceManager(db, workspaceId, actorUserId))) return "not_manager";
      const binding = await db
        .prepare(
          `SELECT i.removed_at, w.id AS bound_workspace_id FROM github_app_installations i
             LEFT JOIN workspaces w ON w.id = i.bound_workspace_id AND w.deleted_at IS NULL
            WHERE i.app_id = ? AND i.installation_id = ?`,
        )
        .bind(appId, installationId)
        .first<{ removed_at: string | null; bound_workspace_id: string | null }>();
      if (binding === null || binding.removed_at !== null) return "unknown";
      if (binding.bound_workspace_id !== null && binding.bound_workspace_id !== workspaceId) {
        return "bound_elsewhere";
      }
      return "app_unavailable";
    },

    /**
     * Attach installations to a workspace in ONE batch: the guarded fact write
     * (`workspace_installations`), the install state and the owner's chain copy
     * — and nothing else. No repository claim and no target: installation is a
     * fact, admission is a separate authorization.
     *
     * Both the outcome and the state are decided by the guards as they are NOW,
     * never by "this workspace has a fact": a replay whose actor was demoted,
     * whose App became unreachable, whose installation was tombstoned or bound
     * to another live workspace attaches nothing, repairs no state, and reports
     * the candidate as refused. The state/chain are written when at least one
     * requested installation is ELIGIBLE and held — written now or already.
     */
    async attachInstallations(input: {
      appId: string;
      installationIds: readonly number[];
      workspaceId: string;
      actorUserId: string;
      stamp: string;
    }): Promise<AttachInstallationsOutcome> {
      if (input.installationIds.length === 0) return { attached: [], refused: [] };
      const batchInput = { ...input, installationIdsJson: JSON.stringify(input.installationIds) };
      const results = await db.batch([
        attachInsert(db, batchInput),
        attachStateInsert(db, batchInput),
        installChainCopy(db, input.appId, input.workspaceId),
        attachReadBack(db, batchInput),
        attachVerdicts(db, batchInput),
      ]);
      const attached = new Set(
        (results[3]!.results as Array<{ installation_id: number }>).map((row) => row.installation_id),
      );
      const refused: AttachInstallationsOutcome["refused"] = [];
      for (const row of results[4]!.results as Array<{
        installation_id: number;
        verdict: AttachRefusalReason | "eligible";
      }>) {
        if (row.verdict === "eligible") {
          if (!attached.has(row.installation_id)) {
            throw new Error("apps-store: attach judged a candidate eligible and left no fact");
          }
          continue;
        }
        refused.push({ installationId: row.installation_id, reason: row.verdict });
      }
      return { attached: [...attached], refused };
    },

    async getClaimableAppById(
      appId: string,
      githubAppId: number,
      workspaceId: string,
    ): Promise<GithubAppTenantRow | null> {
      return db
        .prepare(
          `SELECT g.*, w.workspace_id FROM github_apps g
             INNER JOIN app_workspaces w ON w.app_id = g.id
             INNER JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
            WHERE g.id = ?1 AND g.github_app_id = ?2 AND ${APP_CLAIMABLE_SQL}
            LIMIT 1`,
        )
        .bind(appId, githubAppId, workspaceId)
        .first<GithubAppTenantRow>();
    },

    /**
     * The workspaces this login could claim `appId`'s installations for: live
     * workspaces where the login is owner/admin AND the App is `shared` or owned
     * by that workspace. The setup URL names no workspace (one GitHub App has
     * one setup URL), so this read is what decides which one the caller may
     * claim into — and it is the only source of truth for an offered choice.
     */
    async listClaimableWorkspacesForUser(
      appId: string,
      login: string,
    ): Promise<Array<{ id: string; name: string }>> {
      const res = await db
        .prepare(
          `SELECT w.id, w.name FROM workspaces w
             JOIN workspace_members wm ON wm.workspace_id = w.id
             JOIN users u ON u.id = wm.user_id
             JOIN github_apps g ON g.id = ?1
            WHERE u.github_login = ?2 COLLATE NOCASE
              AND wm.role IN ('owner', 'admin')
              AND w.deleted_at IS NULL
              AND g.deleted_at IS NULL
              AND (${APP_BINDABLE_SQL}
                   OR EXISTS (SELECT 1 FROM app_workspaces aw
                               WHERE aw.app_id = g.id AND aw.workspace_id = w.id))
            ORDER BY w.name COLLATE NOCASE, w.id`,
        )
        .bind(appId, login)
        .all<{ id: string; name: string }>();
      return res.results;
    },

    /**
     * The App's physical installation roster — every live installation GitHub
     * reports, with the live workspaces that attached it. Only the App's owner
     * reads this: an installation is the owner's own fact, and the joining
     * workspaces are what the owner needs to see.
     */
    installationsStatement(appId: string): AppsStoreStatement {
      return db
        .prepare(
          `SELECT i.installation_id, i.account_login, i.seen_at,
                  (SELECT group_concat(name, ', ') FROM (
                     SELECT w.name AS name FROM workspace_installations wi
                       JOIN workspaces w ON w.id = wi.workspace_id AND w.deleted_at IS NULL
                      WHERE wi.app_id = i.app_id AND wi.installation_id = i.installation_id
                     UNION
                     SELECT w.name AS name FROM workspaces w
                      WHERE w.id = i.bound_workspace_id AND w.deleted_at IS NULL
                     ORDER BY name COLLATE NOCASE)) AS installed_workspaces
             FROM github_app_installations i
            WHERE i.app_id = ?1 AND i.removed_at IS NULL
            ORDER BY i.seen_at DESC, i.installation_id`,
        )
        .bind(appId);
    },

    boundInstallationForWorkspaceStatement(appId: string, workspaceId: string): AppsStoreStatement {
      return db
        .prepare(
          `SELECT i.installation_id, i.account_login, i.removed_at
             FROM github_app_installations i
             JOIN workspaces w ON w.id = i.bound_workspace_id AND w.deleted_at IS NULL
            WHERE i.app_id = ?1 AND i.bound_workspace_id = ?2
            ORDER BY i.removed_at IS NULL DESC, i.seen_at DESC, i.installation_id
            LIMIT 1`,
        )
        .bind(appId, workspaceId);
    },

    async getBoundInstallationForWorkspace(
      appId: string,
      workspaceId: string,
    ): Promise<{ installation_id: number; account_login: string | null; removed_at: string | null } | null> {
      return db
        .prepare(
          `SELECT i.installation_id, i.account_login, i.removed_at
             FROM github_app_installations i
             JOIN workspaces w ON w.id = i.bound_workspace_id AND w.deleted_at IS NULL
            WHERE i.app_id = ?1 AND i.bound_workspace_id = ?2
            ORDER BY i.removed_at IS NULL DESC, i.seen_at DESC, i.installation_id
            LIMIT 1`,
        )
        .bind(appId, workspaceId)
        .first<{ installation_id: number; account_login: string | null; removed_at: string | null }>();
    },

    /**
     * ONE repository after its authorization: the shared target write pair, its
     * classifier and the actor probe. The route established the repository with
     * GitHub's repository-admin answer, so `repositoryProven` drops the
     * owner/legacy admission gate; duplicate, plan, ambiguity and tenant gates
     * still hold inside the batch, so a demotion or an unshared App between the
     * route's checks and this write refuses the row itself.
     */
    async createAdmittedTarget(input: {
      appId: string;
      installationId: number;
      workspaceId: string;
      actorUserId: string;
      actorLogin: string;
      repo: RepositoryRef;
      mode: DeploymentMode;
      /** Re-check the App's claimability too (callback); the route holds the actor guard alone. */
      recheckAppClaimability?: boolean;
      /** GitHub proved this repository's admin for the caller: no owner/legacy admission is owed. */
      repositoryProven?: boolean;
    }): Promise<GuardedCreateOutcome> {
      const createInput: CreateTargetInput = {
        workspaceId: input.workspaceId,
        botId: input.appId,
        repoId: input.repo.repoId,
        repoOwner: input.repo.owner,
        repoName: input.repo.name,
        createdBy: input.actorLogin,
        installationId: input.installationId,
        mode: input.mode,
      };
      const guard: CreateTargetWriteGuard = {
        insert:
          input.recheckAppClaimability === false
            ? managerGateSql("?2", "?10")
            : targetActorGateSql("?3", "?2", "?10"),
        revive:
          input.recheckAppClaimability === false
            ? managerGateSql("?1", "?7")
            : targetActorGateSql("?2", "?1", "?7"),
        bind: [input.actorUserId],
      };
      const { write, classify } = createTargetStatements(db, createInput, guard, {
        repositoryProven: input.repositoryProven === true,
      });
      const results = await db.batch([
        ...write,
        classify,
        targetActorProbe(db, input.appId, input.workspaceId, input.actorUserId),
      ]);
      if ((results[0]!.meta.changes ?? 0) + (results[1]!.meta.changes ?? 0) > 0) {
        return {
          outcome: "created",
          target: await readCreatedTarget(db, input.workspaceId, input.appId, input.repo.repoId),
        };
      }
      const probe = results[3]!.results?.[0] as { manager: number; claimable: number } | undefined;
      if (probe?.manager !== 1) return { outcome: "not_manager" };
      if (input.recheckAppClaimability !== false && probe?.claimable !== 1) {
        return { outcome: "app_unavailable" };
      }
      const facts = results[2]!.results?.[0] as CreateTargetFacts | undefined;
      return classifyCreateTargetFacts(facts);
    },

    /**
     * Legacy name-only targets another workspace holds on this App (its
     * non-deleted rows, including a retired workspace's), keyed lower-case
     * `owner/name`. They name no repository id, so the walk must
     * match them against the walked row's canonical identity (case-insensitively)
     * — otherwise a foreign legacy target would reappear as available and a
     * submit would race another workspace's row. See
     * docs/specs/feature/bot-scope-and-claiming.md.
     */
    async listTakenRepoNames(appId: string, workspaceId: string): Promise<Set<string>> {
      const res = await db
        .prepare(
          `SELECT DISTINCT lower(repo_owner) AS owner, lower(repo_name) AS name
             FROM review_targets
            WHERE app_id = ?1 AND workspace_id <> ?2 AND deleted_at IS NULL
              AND repo_id IS NULL AND repo_owner IS NOT NULL AND repo_name IS NOT NULL`,
        )
        .bind(appId, workspaceId)
        .all<{ owner: string; name: string }>();
      return new Set(res.results.map((row) => `${row.owner}/${row.name}`));
    },

    /**
     * The installations of this App a DIFFERENT live workspace holds through a
     * legacy `bound_workspace_id`. The walk subtracts them: the binding admits
     * every repository installation-wide, and it names no repository, so only
     * the installation id can exclude it.
     */
    async listInstallationsBoundElsewhere(appId: string, workspaceId: string): Promise<Set<number>> {
      const res = await db
        .prepare(
          `SELECT DISTINCT i.installation_id FROM github_app_installations i
             JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
            WHERE i.app_id = ?1 AND i.bound_workspace_id <> ?2`,
        )
        .bind(appId, workspaceId)
        .all<{ installation_id: number }>();
      return new Set(res.results.map((row) => row.installation_id));
    },

    /**
     * The installations this workspace attached to this App, with the account
     * each is installed on and whether GitHub has since removed it. A removed
     * row is answered, not hidden: the workspace installed it and the surface
     * says reviews stopped there.
     */
    async listWorkspaceInstallations(
      appId: string,
      workspaceId: string,
    ): Promise<WorkspaceInstallationRow[]> {
      const res = await db
        .prepare(WORKSPACE_INSTALLATIONS_SQL)
        .bind(appId, workspaceId)
        .all<WorkspaceInstallationRow>();
      return res.results;
    },

    /** The same read as a batch statement (the App detail payload batches it). */
    workspaceInstallationsStatement(appId: string, workspaceId: string): AppsStoreStatement {
      return db.prepare(WORKSPACE_INSTALLATIONS_SQL).bind(appId, workspaceId);
    },

    /**
     * The installation ids this workspace has attached and GitHub still has —
     * the add-repository walk's list. A known-removed installation drops out
     * (its repository list is gone), while an attachment with no webhook row
     * yet keeps admitting, the same race tolerance the claim read applies.
     */
    async listWorkspaceInstallationIds(appId: string, workspaceId: string): Promise<number[]> {
      const res = await db
        .prepare(
          `SELECT DISTINCT wi.installation_id FROM workspace_installations wi
             LEFT JOIN github_app_installations i
               ON i.app_id = wi.app_id AND i.installation_id = wi.installation_id
            WHERE wi.app_id = ?1 AND wi.workspace_id = ?2 AND i.removed_at IS NULL
            ORDER BY wi.installation_id`,
        )
        .bind(appId, workspaceId)
        .all<{ installation_id: number }>();
      return res.results.map((row) => row.installation_id);
    },

    /**
     * The repositories some OTHER workspace holds on this App: the live
     * `review_targets` row is the ownership fact. It does not move between
     * workspaces, so a retired holder still counts — the write gates refuse
     * those writes anyway, and offering the repository would only produce a
     * refusal. An installation legacy-bound to another live workspace is
     * excluded by installation id, since the binding names no repository.
     */
    async listTakenRepoIds(appId: string, workspaceId: string): Promise<Set<number>> {
      const res = await db
        .prepare(
          `SELECT repo_id FROM review_targets
            WHERE app_id = ?1 AND workspace_id <> ?2
              AND deleted_at IS NULL AND repo_id IS NOT NULL`,
        )
        .bind(appId, workspaceId)
        .all<{ repo_id: number }>();
      return new Set(res.results.map((row) => row.repo_id));
    },

    /**
     * Live repository occupancy on this App, split by holder: THIS workspace
     * (`ownIds`/`ownNames`) and other LIVE workspaces (`otherIds`/`otherNames`).
     * A retired workspace's target holds nothing; a name-only legacy target
     * matches by lower-case owner/name.
     */
    async listRepoOccupancy(
      appId: string,
      workspaceId: string,
    ): Promise<{
      ownIds: Set<number>;
      ownNames: Set<string>;
      otherIds: Set<number>;
      otherNames: Set<string>;
    }> {
      const res = await db
        .prepare(
          `SELECT t.workspace_id AS workspace_id, t.repo_id AS repo_id,
                  lower(t.repo_owner) AS owner, lower(t.repo_name) AS name
             FROM review_targets t
             JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
            WHERE t.app_id = ?1 AND t.deleted_at IS NULL
              AND (t.repo_id IS NOT NULL
                   OR (t.repo_owner IS NOT NULL AND t.repo_name IS NOT NULL))`,
        )
        .bind(appId)
        .all<{
          workspace_id: string;
          repo_id: number | null;
          owner: string | null;
          name: string | null;
        }>();
      const occupancy = {
        ownIds: new Set<number>(),
        ownNames: new Set<string>(),
        otherIds: new Set<number>(),
        otherNames: new Set<string>(),
      };
      for (const row of res.results) {
        const own = row.workspace_id === workspaceId;
        if (row.repo_id !== null) (own ? occupancy.ownIds : occupancy.otherIds).add(row.repo_id);
        if (row.owner !== null && row.name !== null) {
          (own ? occupancy.ownNames : occupancy.otherNames).add(`${row.owner}/${row.name}`);
        }
      }
      return occupancy;
    },

    /**
     * THE delivery predicate: may `workspaceId` review this delivery's
     * repository through `installationId`. One SELECT: a LIVE target row of
     * that workspace matching the repository identity, AND the delivery
     * admission — this workspace's attachment of that installation, a live
     * legacy full-claim binding of it, or App ownership. A retired workspace's
     * own facts admit nothing, and a KNOWN-REMOVED current installation refuses
     * every branch. The target check keeps a delivery for another repository of
     * the same workspace from riding on a live target it does not own.
     *
     * Identity rows differ: a target that already carries the numeric id, or a
     * name-only row this workspace added, is matched by that identity — an
     * attachment is enough there. The bot's single all-NULL placeholder is NOT
     * a repository anyone added, so it admits a first delivery only through
     * standing admission (App ownership or a live legacy binding): a bare
     * attachment must never let a delivery claim a repository the workspace
     * never explicitly added.
     */
    async canUseRepo(
      appId: string,
      workspaceId: string,
      repo: { id: number | null; owner: string; name: string },
      installationId: number | null,
    ): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT (${repoAdmissionSql("?1", "?4", "?5")}
             AND EXISTS (SELECT 1 FROM review_targets t
                     WHERE t.app_id = ?1 AND t.workspace_id = ?5 AND t.deleted_at IS NULL
                       AND ((?2 IS NOT NULL AND t.repo_id = ?2)
                         OR (t.repo_id IS NULL AND t.repo_owner IS NOT NULL AND t.repo_name IS NOT NULL
                             AND lower(t.repo_owner) = lower(?3) AND lower(t.repo_name) = lower(?6))
                         OR (t.repo_id IS NULL AND t.repo_owner IS NULL AND t.repo_name IS NULL
                             AND (EXISTS (SELECT 1 FROM app_workspaces aw
                                            JOIN workspaces ow ON ow.id = aw.workspace_id AND ow.deleted_at IS NULL
                                           WHERE aw.app_id = ?1 AND aw.workspace_id = ?5)
                               OR (?4 IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations i
                                            JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
                                           WHERE i.app_id = ?1 AND i.installation_id = ?4
                                             AND i.bound_workspace_id = ?5 AND i.removed_at IS NULL)))))))
               AS admitted`,
        )
        .bind(appId, repo.id, repo.owner, installationId, workspaceId, repo.name)
        .first<{ admitted: number }>();
      return row?.admitted === 1;
    },

    /**
     * Standing admission WITHOUT a target row: App ownership or a live legacy
     * binding of this installation. Used where a repository is about to be
     * CREATED (an existing target cannot exist yet) to decide whether the
     * caller's GitHub repository-admin proof is still owed — so an installation
     * ATTACHMENT deliberately does not answer here.
     */
    async hasStandingAdmission(
      appId: string,
      workspaceId: string,
      installationId: number | null,
    ): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT (EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?2 AND w.deleted_at IS NULL)
             AND NOT (?3 IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations ri
                      WHERE ri.app_id = ?1 AND ri.installation_id = ?3 AND ri.removed_at IS NOT NULL))
             AND (EXISTS (SELECT 1 FROM app_workspaces aw
                            JOIN workspaces ow ON ow.id = aw.workspace_id AND ow.deleted_at IS NULL
                           WHERE aw.app_id = ?1 AND aw.workspace_id = ?2)
               OR (?3 IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations i
                            JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
                           WHERE i.app_id = ?1 AND i.installation_id = ?3
                             AND i.bound_workspace_id = ?2 AND i.removed_at IS NULL)))) AS admitted`,
        )
        .bind(appId, workspaceId, installationId)
        .first<{ admitted: number }>();
      return row?.admitted === 1;
    },

    installationSetupFactsStatements(
      workspaceId: string,
    ): [AppsStoreStatement, AppsStoreStatement] {
      return [
        db
          .prepare(
            `SELECT g.id, s.bot_selection_confirmed_at,
                    ${installationConnectedSql("g.id", "?1")} AS connected
               FROM github_apps g
               LEFT JOIN app_installations s ON s.github_app_id = g.id AND s.workspace_id = ?1
              WHERE g.deleted_at IS NULL
                AND EXISTS (SELECT 1 FROM workspaces ws WHERE ws.id = ?1 AND ws.deleted_at IS NULL)
                AND (s.github_app_id IS NOT NULL OR ${appClaimableSql("?1")})`,
          )
          .bind(workspaceId),
        db
          .prepare(
            `SELECT github_app_id, bot_id FROM app_install_bots
              WHERE workspace_id = ?1 ORDER BY github_app_id, position`,
          )
          .bind(workspaceId),
      ];
    },

    decodeInstallationSetupFacts(
      results: readonly AppsStoreBatchResult[],
    ): Map<string, AppInstallationSetupFacts> {
      const [apps, mounts] = results;
      const facts = new Map<string, AppInstallationSetupFacts>();
      for (const row of apps!.results as Array<{
        id: string;
        connected: number;
        bot_selection_confirmed_at: string | null;
      }>) {
        facts.set(row.id, {
          connected: row.connected === 1,
          botSelectionConfirmedAt: row.bot_selection_confirmed_at,
          botIds: [],
        });
      }
      for (const row of mounts!.results as Array<{ github_app_id: string; bot_id: string }>) {
        facts.get(row.github_app_id)?.botIds.push(row.bot_id);
      }
      return facts;
    },

    async readInstallationSetupFacts(workspaceId: string): Promise<Map<string, AppInstallationSetupFacts>> {
      const [apps, mounts] = await db.batch([
        db.prepare(
          `SELECT g.id, s.bot_selection_confirmed_at,
                  ${installationConnectedSql("g.id", "?1")} AS connected
             FROM github_apps g
             LEFT JOIN app_installations s ON s.github_app_id = g.id AND s.workspace_id = ?1
            WHERE g.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM workspaces ws WHERE ws.id = ?1 AND ws.deleted_at IS NULL)
              AND (s.github_app_id IS NOT NULL OR ${appClaimableSql("?1")})`,
        ).bind(workspaceId),
        db.prepare(
          `SELECT github_app_id, bot_id FROM app_install_bots
            WHERE workspace_id = ?1 ORDER BY github_app_id, position`,
        ).bind(workspaceId),
      ]);
      const facts = new Map<string, AppInstallationSetupFacts>();
      for (const row of apps!.results as Array<{ id: string; connected: number; bot_selection_confirmed_at: string | null }>) {
        facts.set(row.id, { connected: row.connected === 1, botSelectionConfirmedAt: row.bot_selection_confirmed_at,
          botIds: [] });
      }
      for (const row of mounts!.results as Array<{ github_app_id: string; bot_id: string }>) {
        facts.get(row.github_app_id)?.botIds.push(row.bot_id);
      }
      return facts;
    },

    async listInstalledBotIds(workspaceId: string): Promise<string[]> {
      const res = await db
        .prepare(
          `SELECT s.github_app_id AS bot_id
             FROM app_installations s
             JOIN github_apps g ON g.id = s.github_app_id AND g.deleted_at IS NULL
             JOIN workspaces ws ON ws.id = s.workspace_id AND ws.deleted_at IS NULL
            WHERE s.workspace_id = ?1
            ORDER BY s.github_app_id`,
        )
        .bind(workspaceId)
        .all<{ bot_id: string }>();
      return res.results.map((row) => row.bot_id);
    },

    async setBotQuotaOverride(input: {
      botId: string;
      workspaceId: string;
      ownerWorkspaceId: string;
      monthlyRp: number | null;
      now: string;
    }): Promise<"ok" | "not_owner" | "invalid" | "archived"> {
      const owner = await db
        .prepare("SELECT workspace_id, archived_at FROM review_bots WHERE id = ?1 AND deleted_at IS NULL")
        .bind(input.botId)
        .first<{ workspace_id: string; archived_at: string | null }>();
      if (owner === null || owner.workspace_id !== input.ownerWorkspaceId) return "not_owner";
      if (owner.archived_at !== null) return "archived";
      if (input.monthlyRp !== null && !isRpCeiling(input.monthlyRp)) {
        return "invalid";
      }
      const live = "EXISTS (SELECT 1 FROM review_bots r WHERE r.id = ?1 AND r.deleted_at IS NULL AND r.archived_at IS NULL)";
      const probe = db
        .prepare(
          `SELECT ${live} AS live,
                  EXISTS (SELECT 1 FROM review_bots r WHERE r.id = ?2 AND r.deleted_at IS NULL) AS present`,
        )
        .bind(input.botId, input.botId);
      const write =
        input.monthlyRp === null
          ? db
              .prepare(`DELETE FROM bot_quota_overrides WHERE bot_id = ?1 AND workspace_id = ?2 AND ${live}`)
              .bind(input.botId, input.workspaceId)
          : db
              .prepare(
                `INSERT INTO bot_quota_overrides (bot_id, workspace_id, monthly_rp, updated_at)
                 SELECT ?1, ?2, ?3, ?4 WHERE ${live}
                 ON CONFLICT (bot_id, workspace_id) DO UPDATE SET
                   monthly_rp = excluded.monthly_rp, updated_at = excluded.updated_at`,
              )
              .bind(input.botId, input.workspaceId, input.monthlyRp, input.now);
      const [probed, written] = await db.batch([probe, write]);
      const state = targetStateOf(probed);
      if (state === "gone") return "not_owner";
      if (state === "archived") return "archived";
      return (written?.meta.changes ?? 0) > 0 || input.monthlyRp === null ? "ok" : "archived";
    },

    listBotQuotaOverridesStatement(botId: string): AppsStoreStatement {
      return db
        .prepare("SELECT workspace_id AS workspaceId, monthly_rp AS monthlyRp FROM bot_quota_overrides WHERE bot_id = ?1 ORDER BY workspace_id")
        .bind(botId);
    },

    async listBotQuotaOverrides(botId: string): Promise<Array<{ workspaceId: string; monthlyRp: number }>> {
      const res = await db
        .prepare("SELECT workspace_id AS workspaceId, monthly_rp AS monthlyRp FROM bot_quota_overrides WHERE bot_id = ?1 ORDER BY workspace_id")
        .bind(botId)
        .all<{ workspaceId: string; monthlyRp: number }>();
      return res.results;
    },

    async replaceInstallChain(input: ReplaceInstallChainInput): Promise<ReplaceInstallChainOutcome> {
      if (input.botIds.length > INSTALL_CHAIN_WIRE_MAX_BOTS) return "invalid_selection";
      if (input.confirmInstallation) {
        if (input.botIds.length === 0 || new Set(input.botIds).size !== input.botIds.length ||
            input.botIds.some((id) => typeof id !== "string" || id.trim() === "")) return "invalid_selection";
        if (!await isWorkspaceManager(db, input.workspaceId, input.actorUserId)) return "not_manager";
      }
      const own = await db
        .prepare(`SELECT 1 AS present WHERE ${liveInstallerSql("?1", "?2")}`)
        .bind(input.appId, input.workspaceId)
        .first<{ present: number }>();
      if (own === null) return "not_installer";

      const sharedBotAllowed = input.sharedBotEligibility.allowed;
      if (!sharedBotAllowed) {
        const unownedShared = await db
          .prepare(
            `SELECT 1 AS present FROM json_each(?3) j
               JOIN review_bots b ON b.id = j.value
              WHERE b.scope = 'shared' AND b.workspace_id <> ?2
                AND NOT EXISTS (SELECT 1 FROM app_install_bots ib
                                 WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2
                                   AND ib.bot_id = j.value)
              LIMIT 1`,
          )
          .bind(input.appId, input.workspaceId, JSON.stringify(input.botIds))
          .first<{ present: number }>();
        if (unownedShared !== null) return "shared_bot_not_in_plan";
      }

      const scopeProbe = input.confirmInstallation
        ? db.prepare(`SELECT ${confirmationScopeSql("?1", "?2", "?3")} AS outcome`)
          .bind(input.appId, input.workspaceId, input.actorUserId)
        : null;
      if (scopeProbe !== null) {
        const scope = await scopeProbe.first<{ outcome: ReplaceInstallChainOutcome }>();
        if (scope?.outcome !== "ok") return scope!.outcome;
        const readiness = await readBotSetupReadiness(db, input.workspaceId, input.botIds);
        if (input.botIds.some((id) => readiness.get(id)?.ready !== true)) return "bot_not_ready";
      }

      const requested = JSON.stringify(input.botIds);
      const scopeGuard = input.confirmInstallation
        ? ` AND (${confirmationScopeSql("?1", "?2", "?4")}) = 'ok'`
        : "";
      const actorBind = input.confirmInstallation ? [input.actorUserId] : [];
      const retained = input.confirmInstallation ? "" : `j.value IN (
        SELECT ib.bot_id FROM app_install_bots ib WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2) OR `;
      const sharedBotFlag = input.confirmInstallation ? "?5" : "?4";
      const liveBotOwner = input.confirmInstallation
        ? " AND EXISTS (SELECT 1 FROM workspaces bw WHERE bw.id = b.workspace_id AND bw.deleted_at IS NULL)"
        : "";
      const unchanged = `(SELECT json_group_array(bot_id) FROM (
        SELECT bot_id FROM app_install_bots WHERE github_app_id = ?1 AND workspace_id = ?2 ORDER BY position
      )) = json(?3)`;
      try {
        const results = await db.batch([
          ...(input.confirmInstallation
            ? []
            : [installStateInsert(
                db, input.appId, input.workspaceId, ` AND ${liveInstallerSql("?1", "?2")}`,
              )]),
          ...(scopeProbe === null ? [] : [scopeProbe]),
          db
            .prepare("DELETE FROM app_install_chain_guard WHERE github_app_id = ?1 AND workspace_id = ?2")
            .bind(input.appId, input.workspaceId),
          db
            .prepare(
              `WITH unadmitted AS (
                 SELECT COUNT(*) AS n FROM json_each(?3) j
                  WHERE NOT (${retained}EXISTS (SELECT 1 FROM review_bots b
                                         WHERE b.id = j.value AND b.deleted_at IS NULL
                                           AND b.archived_at IS NULL${liveBotOwner}
                                           AND (b.workspace_id = ?2
                                                OR (b.scope = 'shared'
                                                    AND (${sharedBotFlag} = 1
                                                         OR EXISTS (SELECT 1 FROM app_install_bots ib
                                                                     WHERE ib.github_app_id = ?1
                                                                       AND ib.workspace_id = ?2
                                                                       AND ib.bot_id = b.id))))))
               )
               INSERT INTO app_install_chain_guard (github_app_id, workspace_id, n)
               SELECT ?1, ?2, n FROM unadmitted WHERE n <> 0${scopeGuard}`,
            )
            .bind(input.appId, input.workspaceId, requested, ...actorBind, sharedBotAllowed ? 1 : 0),
          db
            .prepare(
              `WITH RECURSIVE step(i, p) AS (
                 SELECT -1, 1.0
                 UNION ALL
                 SELECT j.key, step.p * COALESCE((SELECT CASE
                                                     WHEN b.archived_at IS NULL
                                                      AND (b.scope = 'shared' OR b.workspace_id = ?2)
                                                     THEN b.multiplier ELSE 1 END
                                                   FROM review_bots b
                                                   WHERE b.id = j.value AND b.deleted_at IS NULL), 1)
                   FROM step JOIN json_each(?3) j ON j.key = step.i + 1
               ),
               chain(product) AS (
                 SELECT p FROM step ORDER BY i DESC LIMIT 1
               )
               INSERT INTO app_install_chain_guard (github_app_id, workspace_id)
               SELECT ?1, ?2 FROM chain
                WHERE (product <= 0 OR product > ?${input.confirmInstallation ? 5 : 4})${scopeGuard}
                  ${input.confirmInstallation ? "" : `AND EXISTS (SELECT 1 FROM json_each(?3) j
                               WHERE j.value NOT IN (SELECT ib.bot_id FROM app_install_bots ib
                                                      WHERE ib.github_app_id = ?1 AND ib.workspace_id = ?2))`}`,
            )
            .bind(input.appId, input.workspaceId, requested, ...actorBind, CHAIN_MULTIPLIER_MAX),
          db
            .prepare(
              `UPDATE app_installations SET bot_selection_confirmed_at = ${input.confirmInstallation
                ? `CASE WHEN ${unchanged} THEN COALESCE(bot_selection_confirmed_at, datetime('now')) ELSE datetime('now') END`
                : "NULL"}
                WHERE github_app_id = ?1 AND workspace_id = ?2${scopeGuard}
                  ${input.confirmInstallation ? "" : `AND NOT (${unchanged})`}`,
            )
            .bind(input.appId, input.workspaceId, requested, ...actorBind),
          db
            .prepare(`DELETE FROM app_install_bots WHERE github_app_id = ?1 AND workspace_id = ?2${scopeGuard}`)
            .bind(input.appId, input.workspaceId, ...(input.confirmInstallation ? [requested, ...actorBind] : [])),
          db
            .prepare(
              `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
               SELECT ?1, ?2, j.key + 1, j.value FROM json_each(?3) j WHERE 1 = 1${scopeGuard}`,
            )
            .bind(input.appId, input.workspaceId, requested, ...actorBind),
        ]);
        if (scopeProbe !== null) return (results[0]!.results[0] as { outcome: ReplaceInstallChainOutcome }).outcome;
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        if (/NOT NULL/.test(err.message) && /app_install_chain_guard/.test(err.message)) return "chain_too_large";
        if (!/CHECK constraint failed: app_install_chain_guard/.test(err.message)) throw err;
        return "bot_unavailable";
      }
      return "ok";
    },

    listInstallChainBotsStatement(workspaceId: string, appId?: string): AppsStoreStatement {
      const available = `(r.scope = 'shared' OR r.workspace_id = ?1)`;
      const appFilter = appId === undefined ? "" : " AND ib.github_app_id = ?2";
      return db
        .prepare(
          `SELECT ib.github_app_id AS app_id, ib.position, ib.bot_id, r.name, r.description,
                  r.workspace_id AS bot_workspace_id, r.scope, ws.name AS provider_workspace,
                  r.archived_at,
                  CASE WHEN ${available} THEN r.multiplier ELSE 1 END AS multiplier,
                  CASE WHEN ${available} AND r.archived_at IS NULL THEN r.sandbox_image_id END
                    AS sandbox_image_id,
                  CASE WHEN ${available} AND r.archived_at IS NULL
                       THEN (SELECT bc.chain FROM bot_model_chains bc
                              WHERE bc.bot_id = r.id AND bc.name = 'default') END AS default_chain,
                  CASE WHEN ${available}
                       THEN COALESCE((SELECT o.monthly_rp FROM bot_quota_overrides o
                                       WHERE o.bot_id = r.id AND o.workspace_id = ?1), r.monthly_rp) END
                    AS effective_monthly_rp
             FROM app_install_bots ib
             JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL
             JOIN workspaces ws ON ws.id = r.workspace_id AND ws.deleted_at IS NULL
            WHERE ib.workspace_id = ?1${appFilter}
            ORDER BY ib.github_app_id, ib.position`,
        )
        .bind(...(appId === undefined ? [workspaceId] : [workspaceId, appId]));
    },

    decodeInstallChainBots(
      workspaceId: string,
      results: readonly unknown[],
    ): Map<
      string,
      Array<{
        position: number;
        botId: string;
        name: string;
        description: string | null;
        providerWorkspace: string;
        owned: boolean;
        available: boolean;
        scope: BotScope;
        multiplier: number;
        effectiveMonthlyRp: number | null;
        archived: boolean;
        defaultChain: string | null;
        runtime: string | null;
      }>
    > {
      const byApp = new Map<
        string,
        Array<{
          position: number;
          botId: string;
          name: string;
          description: string | null;
          providerWorkspace: string;
          owned: boolean;
          available: boolean;
          scope: BotScope;
          multiplier: number;
          effectiveMonthlyRp: number | null;
          archived: boolean;
          defaultChain: string | null;
          runtime: string | null;
        }>
      >();
      for (const row of results as Array<{
        app_id: string;
        position: number;
        bot_id: string;
        name: string;
        description: string | null;
        bot_workspace_id: string;
        scope: BotScope;
        provider_workspace: string;
        multiplier: number;
        archived_at: string | null;
        sandbox_image_id: string | null;
        default_chain: string | null;
        effective_monthly_rp: number | null;
      }>) {
        const list = byApp.get(row.app_id) ?? [];
        list.push({
          position: row.position,
          botId: row.bot_id,
          name: row.name,
          description: row.description,
          providerWorkspace: row.provider_workspace,
          owned: row.bot_workspace_id === workspaceId,
          available: row.scope === "shared" || row.bot_workspace_id === workspaceId,
          scope: row.scope,
          multiplier: row.multiplier,
          effectiveMonthlyRp: row.effective_monthly_rp,
          archived: row.archived_at !== null,
          defaultChain: row.default_chain,
          runtime: row.sandbox_image_id,
        });
        byApp.set(row.app_id, list);
      }
      return byApp;
    },

    async listInstallChainBots(
      workspaceId: string,
    ): Promise<
      Map<
        string,
        Array<{
          position: number;
          botId: string;
          name: string;
          description: string | null;
          providerWorkspace: string;
          owned: boolean;
          available: boolean;
          scope: BotScope;
          multiplier: number;
          effectiveMonthlyRp: number | null;
          archived: boolean;
          defaultChain: string | null;
          runtime: string | null;
        }>
      >
    > {
      const available = `(r.scope = 'shared' OR r.workspace_id = ?1)`;
      const res = await db
        .prepare(
          `SELECT ib.github_app_id AS app_id, ib.position, ib.bot_id, r.name, r.description,
                  r.workspace_id AS bot_workspace_id, r.scope, ws.name AS provider_workspace,
                  r.archived_at,
                  CASE WHEN ${available} THEN r.multiplier ELSE 1 END AS multiplier,
                  CASE WHEN ${available} AND r.archived_at IS NULL THEN r.sandbox_image_id END
                    AS sandbox_image_id,
                  CASE WHEN ${available} AND r.archived_at IS NULL
                       THEN (SELECT bc.chain FROM bot_model_chains bc
                              WHERE bc.bot_id = r.id AND bc.name = 'default') END AS default_chain,
                  CASE WHEN ${available}
                       THEN COALESCE((SELECT o.monthly_rp FROM bot_quota_overrides o
                                       WHERE o.bot_id = r.id AND o.workspace_id = ?1), r.monthly_rp) END
                    AS effective_monthly_rp
             FROM app_install_bots ib
             JOIN review_bots r ON r.id = ib.bot_id AND r.deleted_at IS NULL
             JOIN workspaces ws ON ws.id = r.workspace_id AND ws.deleted_at IS NULL
            WHERE ib.workspace_id = ?1
            ORDER BY ib.github_app_id, ib.position`,
        )
        .bind(workspaceId)
        .all<{
          app_id: string;
          position: number;
          bot_id: string;
          name: string;
          description: string | null;
          bot_workspace_id: string;
          scope: BotScope;
          provider_workspace: string;
          multiplier: number;
          archived_at: string | null;
          sandbox_image_id: string | null;
          default_chain: string | null;
          effective_monthly_rp: number | null;
        }>();
      const byApp = new Map<
        string,
        Array<{
          position: number;
          botId: string;
          name: string;
          description: string | null;
          providerWorkspace: string;
          owned: boolean;
          available: boolean;
          scope: BotScope;
          multiplier: number;
          effectiveMonthlyRp: number | null;
          archived: boolean;
          defaultChain: string | null;
          runtime: string | null;
        }>
      >();
      for (const row of res.results) {
        const list = byApp.get(row.app_id) ?? [];
        list.push({
          position: row.position,
          botId: row.bot_id,
          name: row.name,
          description: row.description,
          providerWorkspace: row.provider_workspace,
          owned: row.bot_workspace_id === workspaceId,
          available: row.scope === "shared" || row.bot_workspace_id === workspaceId,
          scope: row.scope,
          multiplier: row.multiplier,
          effectiveMonthlyRp: row.effective_monthly_rp,
          archived: row.archived_at !== null,
          defaultChain: row.default_chain,
          runtime: row.sandbox_image_id,
        });
        byApp.set(row.app_id, list);
      }
      return byApp;
    },

    listBoundInstallationsByWorkspaceStatement(workspaceId: string): AppsStoreStatement {
      return db
        .prepare(
          `SELECT i.app_id, i.installation_id, i.account_login, i.seen_at
             FROM github_app_installations i
             JOIN github_apps g ON g.id = i.app_id AND g.deleted_at IS NULL
             JOIN workspaces ws ON ws.id = i.bound_workspace_id AND ws.deleted_at IS NULL
            WHERE i.bound_workspace_id = ?1 AND i.removed_at IS NULL
            ORDER BY i.app_id, i.seen_at DESC, i.installation_id`,
        )
        .bind(workspaceId);
    },

    decodeBoundInstallationsByWorkspace(
      results: readonly unknown[],
    ): Map<string, AppInstallationRow[]> {
      const byApp = new Map<string, AppInstallationRow[]>();
      for (const row of results as Array<AppInstallationRow & { app_id: string }>) {
        const list = byApp.get(row.app_id) ?? [];
        list.push({
          installation_id: row.installation_id,
          account_login: row.account_login,
          seen_at: row.seen_at,
        });
        byApp.set(row.app_id, list);
      }
      return byApp;
    },

    async listBoundInstallationsByWorkspace(
      workspaceId: string,
    ): Promise<Map<string, AppInstallationRow[]>> {
      const res = await db
        .prepare(
          `SELECT i.app_id, i.installation_id, i.account_login, i.seen_at
             FROM github_app_installations i
             JOIN github_apps g ON g.id = i.app_id AND g.deleted_at IS NULL
             JOIN workspaces ws ON ws.id = i.bound_workspace_id AND ws.deleted_at IS NULL
            WHERE i.bound_workspace_id = ?1 AND i.removed_at IS NULL
            ORDER BY i.app_id, i.seen_at DESC, i.installation_id`,
        )
        .bind(workspaceId)
        .all<AppInstallationRow & { app_id: string }>();
      const byApp = new Map<string, AppInstallationRow[]>();
      for (const row of res.results) {
        const list = byApp.get(row.app_id) ?? [];
        list.push({
          installation_id: row.installation_id,
          account_login: row.account_login,
          seen_at: row.seen_at,
        });
        byApp.set(row.app_id, list);
      }
      return byApp;
    },

    platformAppStatement(): AppsStoreStatement {
      return db.prepare(PLATFORM_APP_SQL);
    },

    botMountedAppsStatement(workspaceId: string, botId: string): AppsStoreStatement {
      return db
        .prepare(
          `SELECT DISTINCT m.github_app_id AS id,
                  g.github_app_id AS github_app_id,
                  COALESCE(g.github_name, g.github_slug, CAST(g.github_app_id AS TEXT)) AS name
             FROM app_install_bots m
             LEFT JOIN github_apps g ON g.id = m.github_app_id AND g.deleted_at IS NULL
            WHERE m.workspace_id = ?1 AND m.bot_id = ?2
            ORDER BY m.github_app_id`,
        )
        .bind(workspaceId, botId);
    },

    botEffectiveOverrideStatement(botId: string, workspaceId: string): AppsStoreStatement {
      return db
        .prepare(`SELECT monthly_rp FROM bot_quota_overrides WHERE bot_id = ? AND workspace_id = ?`)
        .bind(botId, workspaceId);
    },

    readDefaultChainSummaryStatement(botId: string): AppsStoreStatement {
      return db
        .prepare(`SELECT chain FROM bot_model_chains WHERE bot_id = ? AND name = 'default'`)
        .bind(botId);
    },

    async getInstallation(
      appId: string,
      installationId: number,
    ): Promise<AppInstallationState | null> {
      return db
        .prepare(
          `SELECT installation_id, account_login, removed_at FROM github_app_installations
           WHERE app_id = ? AND installation_id = ?`,
        )
        .bind(appId, installationId)
        .first<AppInstallationState>();
    },

    async currentTimestamp(): Promise<string> {
      return readClock(db);
    },

    /**
     * Stamp one installation removed. An UPSERT: a removal webhook that arrives
     * before any `installation.created` row exists must still leave a MARKER, or
     * a later claim's probe would find "no row" and bind an installation GitHub
     * no longer has. The tombstone carries `account_login` NULL and the removal
     * stamp in both `seen_at` and `removed_at`; `bindUpdate` requires
     * `removed_at IS NULL`, so a later claim conflicts on the insert (DO NOTHING)
     * and the bind fails closed as `unknown`.
     */
    async markInstallationRemoved(appId: string, installationId: number): Promise<void> {
      await db.batch([
        db
          .prepare(
            `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
             VALUES (?1, ?2, ?3, NULL, strftime('%Y-%m-%d %H:%M:%f','now'), strftime('%Y-%m-%d %H:%M:%f','now'))
             ON CONFLICT (app_id, installation_id) DO UPDATE SET
               removed_at = strftime('%Y-%m-%d %H:%M:%f','now')`,
          )
          .bind(crypto.randomUUID(), appId, installationId),
        ...installStateSweep(db, appId),
      ]);
    },

    async reconcileInstallations(
      appId: string,
      liveInstallationIds: readonly number[],
      observedAt: string,
    ): Promise<void> {
      const snapshot = JSON.stringify({ ids: liveInstallationIds, observedAt });
      const stamp = await readClock(db);
      await db.batch([
        db
          .prepare(
            `WITH snapshot(body) AS (SELECT ?)
             UPDATE github_app_installations SET removed_at = strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE app_id = ?
               AND removed_at IS NULL
               AND seen_at <= (SELECT json_extract(body, '$.observedAt') FROM snapshot)
               AND installation_id NOT IN (
                 SELECT value FROM json_each((SELECT body FROM snapshot), '$.ids')
               )`,
          )
          .bind(snapshot, appId),
        db
          .prepare(
            `WITH snapshot(body) AS (SELECT ?)
             UPDATE github_app_installations SET removed_at = NULL
             WHERE app_id = ?
               AND removed_at IS NOT NULL
               AND removed_at < (SELECT json_extract(body, '$.observedAt') FROM snapshot)
               AND installation_id IN (
                 SELECT value FROM json_each((SELECT body FROM snapshot), '$.ids')
               )`,
          )
          .bind(snapshot, appId),
        installStateFromInstallations(db, appId, null, stamp),
        installChainForCreatedStates(db, appId, null, stamp),
        ...installStateSweep(db, appId),
      ]);
    },

    async recordDelivery(input: RecordDeliveryInput): Promise<void> {
      await deliveryInsertStatement(db, input).run();
    },

    /** The webhook's four bookkeeping writes as one grouped operation. */
    async recordWebhookBookkeeping(input: WebhookBookkeepingInput): Promise<void> {
      await runWebhookBookkeeping(db, input);
    },

    deliverySummaryStatements(
      appId: string,
      workspaceId: string | null = null,
    ): [AppsStoreStatement, AppsStoreStatement] {
      if (workspaceId === null) {
        return deliverySummariesChunkStatements([appId], null);
      }
      return [
        db
          .prepare(
            `SELECT * FROM webhook_deliveries
             WHERE app_id = ? AND ${DELIVERY_WORKSPACE_REPO_SQL}
             ORDER BY ${DELIVERY_VERDICT_TIER_SQL}, created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .bind(appId, workspaceId),
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM webhook_deliveries
             WHERE app_id = ? AND outcome = 'rejected'
               AND created_at > datetime('now', '-24 hours')
               AND ${DELIVERY_WORKSPACE_REPO_SQL}`,
          )
          .bind(appId, workspaceId),
      ];
    },

    decodeDeliverySummary(
      latestResult: AppsStoreBatchResult,
      rejectedResult: AppsStoreBatchResult,
    ): DeliverySummary {
      const latest = (latestResult.results[0] as WebhookDeliveryRow | undefined) ?? null;
      const rejected = (rejectedResult.results[0] as { n: number } | undefined)?.n ?? 0;
      return { latest, rejected24h: rejected };
    },

    async deliverySummary(appId: string, workspaceId: string | null = null): Promise<DeliverySummary> {
      if (workspaceId === null) return (await deliverySummaries([appId]))[appId]!;
      if (!(await hasNamedTarget(appId, workspaceId))) return { latest: null, rejected24h: 0 };
      const [latestRes, rejectedRes] = await runD1Batch(
        db,
        this.deliverySummaryStatements(appId, workspaceId),
      );
      return this.decodeDeliverySummary(
        { results: latestRes!.results, meta: { changes: 0, last_row_id: 0 } },
        { results: rejectedRes!.results, meta: { changes: 0, last_row_id: 0 } },
      );
    },

    deliverySummaries,
    deliverySummariesPair,
    deliverySummariesPairPlan,

    sweepTerminalPullRequests,

    async listDeliveries(
      appId: string,
      filters: DeliveryFilters,
      workspaceId: string | null = null,
    ): Promise<DeliveryPage> {
      const includeFacets = filters.includeFacets ?? true;
      const scopePredicates = ["app_id = ?"];
      const scopeBinds: string[] = [appId];
      if (workspaceId !== null) {
        scopePredicates.push(
          `EXISTS (SELECT 1 FROM review_targets nt WHERE nt.app_id = ? AND nt.workspace_id = ? AND nt.deleted_at IS NULL AND nt.repo_owner IS NOT NULL AND nt.repo_name IS NOT NULL)`,
          DELIVERY_WORKSPACE_REPO_SQL,
        );
        scopeBinds.push(appId, workspaceId, workspaceId);
      }
      const scopeWhere = scopePredicates.join(" AND ");
      const predicates = [...scopePredicates];
      const binds: (string | number)[] = [...scopeBinds];
      if (filters.repo !== null) {
        predicates.push("repository_full_name = ?");
        binds.push(filters.repo);
      }
      if (filters.sinceDays !== null) {
        predicates.push("created_at > datetime('now', ?)");
        binds.push(`-${filters.sinceDays} days`);
      }
      if (filters.eventName !== null) {
        predicates.push("event_name = ?");
        binds.push(filters.eventName);
      }
      const where = predicates.join(" AND ");
      const statements: AppsStoreStatement[] = [
        db
          .prepare(
            `SELECT * FROM webhook_deliveries
             WHERE ${where}
             ORDER BY ${DELIVERY_VERDICT_TIER_SQL}, created_at DESC, rowid DESC
             LIMIT ? OFFSET ?`,
          )
          .bind(...binds, filters.limit, filters.offset),
        db
          .prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE ${where}`)
          .bind(...binds),
      ];
      if (includeFacets) {
        statements.push(
          db
            .prepare(
              `SELECT DISTINCT repository_full_name AS name FROM webhook_deliveries
               WHERE ${scopeWhere} AND repository_full_name IS NOT NULL
               ORDER BY repository_full_name`,
            )
            .bind(...scopeBinds),
          db
            .prepare(
              `SELECT DISTINCT event_name AS name FROM webhook_deliveries
               WHERE ${scopeWhere} AND event_name IS NOT NULL
               ORDER BY event_name`,
            )
            .bind(...scopeBinds),
        );
      }
      const results = await runD1Batch(db, statements);
      return {
        rows: results[0]!.results as WebhookDeliveryRow[],
        total: ((results[1]!.results[0] as { n: number } | undefined)?.n) ?? 0,
        repos: includeFacets ? (results[2]!.results as Array<{ name: string }>).map((row) => row.name) : [],
        types: includeFacets ? (results[3]!.results as Array<{ name: string }>).map((row) => row.name) : [],
      };
    },

    async upsertPullRequest(input: UpsertPullRequestInput): Promise<void> {
      await pullRequestUpsertStatement(db, input).run();
    },

    async selectPrHead(input: {
      targetId: string;
      owner: string;
      repo: string;
      prNumber: number;
    }): Promise<{ headSha: string | null; headAt: string | null } | null> {
      const row = await db
        .prepare(
          `SELECT head_sha, head_at FROM pull_requests
           WHERE target_id = ? AND owner = ? AND repo = ? AND pr_number = ?`,
        )
        .bind(input.targetId, input.owner, input.repo, input.prNumber)
        .first<{ head_sha: string | null; head_at: string | null }>();
      return row === null ? null : { headSha: row.head_sha, headAt: row.head_at };
    },

    async listPullRequests(
      scope: LedgerScope,
      filter?: { owner: string; repo: string },
    ): Promise<{ rows: PullRequestRow[]; repos: string[] }> {
      const repoPredicate = filter === undefined ? "" : PULL_REQUEST_REPO_PREDICATE;
      const scopeBinds = ledgerScopeBinds(scope);
      const windowBinds = [
        ...scopeBinds,
        ...(filter === undefined ? [] : [filter.owner, filter.repo]),
        PULL_REQUEST_LIST_LIMIT,
      ];
      const failureHeadMatch =
        scope.kind === "target"
          ? "AND w.head_sha IS NOT NULL AND f.head_sha = w.head_sha"
          : `AND f.head_sha = COALESCE(
               (SELECT p2.head_sha FROM pull_requests p2
                 WHERE p2.target_id = f.target_id AND p2.owner = f.owner AND p2.repo = f.repo AND p2.pr_number = f.pr_number),
               ''
             )`;
      type PullRequestJoinedRow = PullRequestBaseRow & {
        latest_review_json: string | null;
        failure_count: number;
      };
      const [results, locks] = await Promise.all([
        db.batch([
          db
            .prepare(
              `WITH win AS (
                 SELECT owner, repo, pr_number, title, state, head_sha, author_login, first_seen_at, last_seen_at
                 FROM pull_requests WHERE ${ledgerScopeSql("pull_requests", scope)}${repoPredicate}
                 ORDER BY ${PULL_REQUEST_LEDGER_ORDER}
                 LIMIT ?
               )
               SELECT w.owner, w.repo, w.pr_number, w.title, w.state, w.head_sha, w.author_login, w.first_seen_at, w.last_seen_at,
                      (SELECT json_object(
                         'verdict', r.verdict,
                         'reviewed_at', r.reviewed_at,
                         'round', r.round,
                         'score', ${reviewScoreSql("r")},
                         'confidence_pct', ${reviewConfidencePctSql("r")},
                         'confidence_tier', ${reviewConfidenceTierSql("r")},
                         'calibration_status', ${reviewCalibrationStatusSql("r")},
                         'severity_counts',
                         (SELECT json_object(
                            'must_fix', COALESCE(SUM(CASE WHEN fd.severity = 'must-fix' THEN 1 ELSE 0 END), 0),
                            'should_fix', COALESCE(SUM(CASE WHEN fd.severity = 'should-fix' THEN 1 ELSE 0 END), 0),
                            'may_fix', COALESCE(SUM(CASE WHEN fd.severity = 'may-fix' THEN 1 ELSE 0 END), 0),
                            'nit', COALESCE(SUM(CASE WHEN fd.severity = 'nit' THEN 1 ELSE 0 END), 0)
                         ) FROM findings fd WHERE fd.review_id = r.id)
                       )
                       FROM reviews r
                       WHERE ${ledgerScopeSql("r", scope)}
                         AND r.owner = w.owner AND r.repo = w.repo AND r.pr_number = w.pr_number
                       ORDER BY r.reviewed_at DESC, r.rowid DESC
                       LIMIT 1) AS latest_review_json,
                      (SELECT COUNT(*)
                       FROM review_failures f
                       WHERE ${ledgerScopeSql("f", scope)}
                         AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})
                         AND f.owner = w.owner AND f.repo = w.repo AND f.pr_number = w.pr_number
                         AND f.head_sha <> ''
                         ${failureHeadMatch}) AS failure_count
               FROM win w`,
            )
            .bind(...windowBinds, ...scopeBinds, ...scopeBinds),
          db
            .prepare(
              `SELECT DISTINCT owner, repo FROM pull_requests
               WHERE ${ledgerScopeSql("pull_requests", scope)}
               ORDER BY owner, repo`,
            )
            .bind(...scopeBinds),
        ]),
        liveReviewLocks(scope.workspaceId),
      ]);
      const rows = (results[0]!.results as PullRequestJoinedRow[]).map((row) => ({
        number: row.pr_number,
        owner: row.owner,
        repo: row.repo,
        title: row.title,
        state: row.state,
        head_sha: row.head_sha,
        author_login: row.author_login ?? null,
        first_seen_at: row.first_seen_at,
        last_seen_at: row.last_seen_at,
        latest_review: parseLatestReview(row.latest_review_json),
        failure_count: Number(row.failure_count ?? 0),
        reviewing: reviewingOf(locks, row.owner, row.repo, row.pr_number),
      }));
      return {
        rows,
        repos: (results[1]!.results as Array<{ owner: string; repo: string }>).map(
          (row) => `${row.owner}/${row.repo}`,
        ),
      };
    },

    async getPullRequestHead(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
    ): Promise<PullRequestHeadRow | null> {
      const scopeBinds = ledgerScopeBinds(scope);
      const [results, locks] = await Promise.all([
        db.batch([
          db
            .prepare(
              `SELECT p.owner, p.repo, p.pr_number, p.title, p.state, p.head_sha, p.author_login,
                      p.first_seen_at, p.last_seen_at,
                      ${pullRequestCheckMinScoreSql} AS check_min_score
               FROM pull_requests p
               LEFT JOIN review_targets rt ON rt.id = p.target_id
               LEFT JOIN workspaces w ON w.id = rt.workspace_id AND w.deleted_at IS NULL
               WHERE ${ledgerScopeSql("p", scope)} AND p.owner = ? AND p.repo = ? AND p.pr_number = ?`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
          db
            .prepare(
              `SELECT verdict, model, provider, reviewed_at, head_sha, r.round,
                      ${reviewScoreSql("r")} AS score,
                      ${reviewConfidencePctSql("r")} AS confidence_pct,
                      ${reviewConfidenceTierSql("r")} AS confidence_tier,
                      ${reviewCalibrationStatusSql("r")} AS calibration_status,
                      ${reviewDimensionsSql("r")} AS dimensions,
                      ${reviewCapsSql("r")} AS caps,
                      ${reviewScoreVersionSql("r")} AS score_version
               FROM reviews r
               WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?
               ORDER BY reviewed_at DESC, rowid DESC LIMIT 1`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
        ]),
        liveReviewLocks(scope.workspaceId),
      ]);
      const row = results[0]!.results[0] as PullRequestHeadQueryRow | undefined;
      if (row === undefined) return null;
      return {
        ...row,
        latest_review:
          (results[1]!.results[0] as PullRequestHeadRow["latest_review"] | undefined) ?? null,
        reviewing: reviewingOf(locks, owner, repo, prNumber),
      };
    },

    async countPullRequestRecords(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
    ): Promise<PullRequestRecordCounts> {
      const scopeBinds = ledgerScopeBinds(scope);
      const results = await db.batch([
        db
          .prepare(
            `SELECT COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN json_extract(rf.original_json, '$.mergeClass') = ? THEN 1 ELSE 0 END), 0) AS must_fix
             FROM review_findings rf
             WHERE ${ledgerScopeSql("rf", scope)}
               AND rf.owner = ? AND rf.repo = ? AND rf.pr_number = ? AND rf.state = 'open'`,
          )
          .bind(MUST_FIX_SEVERITY, ...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM reviews r
             WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM review_failures f
             WHERE ${ledgerScopeSql("f", scope)}
               AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})
               ${PULL_REQUEST_HEAD_FAILURE_SQL}
               AND f.owner = ? AND f.repo = ? AND f.pr_number = ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber),
      ]);
      const findingsRow = results[0]!.results[0] as { total: number; must_fix: number } | undefined;
      return {
        findings: Number(findingsRow?.total ?? 0),
        reviews: countOf(results[1]!),
        failures: countOf(results[2]!),
        must_fix: Number(findingsRow?.must_fix ?? 0),
      };
    },

    async getPullRequestDetail(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
    ): Promise<{ head: PullRequestHeadRow; counts: PullRequestRecordCounts } | null> {
      const scopeBinds = ledgerScopeBinds(scope);
      const [results, locks] = await Promise.all([
        db.batch([
          db
            .prepare(
              `SELECT p.owner, p.repo, p.pr_number, p.title, p.state, p.head_sha, p.author_login,
                      p.first_seen_at, p.last_seen_at,
                      ${pullRequestCheckMinScoreSql} AS check_min_score
               FROM pull_requests p
               LEFT JOIN review_targets rt ON rt.id = p.target_id
               LEFT JOIN workspaces w ON w.id = rt.workspace_id AND w.deleted_at IS NULL
               WHERE ${ledgerScopeSql("p", scope)} AND p.owner = ? AND p.repo = ? AND p.pr_number = ?`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
          db
            .prepare(
              `SELECT verdict, model, provider, reviewed_at, head_sha, r.round,
                      ${reviewScoreSql("r")} AS score,
                      ${reviewConfidencePctSql("r")} AS confidence_pct,
                      ${reviewConfidenceTierSql("r")} AS confidence_tier,
                      ${reviewCalibrationStatusSql("r")} AS calibration_status,
                      ${reviewDimensionsSql("r")} AS dimensions,
                      ${reviewCapsSql("r")} AS caps,
                      ${reviewScoreVersionSql("r")} AS score_version
               FROM reviews r
               WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?
               ORDER BY reviewed_at DESC, rowid DESC LIMIT 1`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
          db
            .prepare(
              `SELECT COUNT(*) AS total,
                      COALESCE(SUM(CASE WHEN json_extract(rf.original_json, '$.mergeClass') = ? THEN 1 ELSE 0 END), 0) AS must_fix
               FROM review_findings rf
               WHERE ${ledgerScopeSql("rf", scope)}
                 AND rf.owner = ? AND rf.repo = ? AND rf.pr_number = ? AND rf.state = 'open'`,
            )
            .bind(MUST_FIX_SEVERITY, ...scopeBinds, owner, repo, prNumber),
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM reviews r
               WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM review_failures f
               WHERE ${ledgerScopeSql("f", scope)}
                 AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})
                 ${PULL_REQUEST_HEAD_FAILURE_SQL}
                 AND f.owner = ? AND f.repo = ? AND f.pr_number = ?`,
            )
            .bind(...scopeBinds, owner, repo, prNumber),
        ]),
        liveReviewLocks(scope.workspaceId),
      ]);
      const row = results[0]!.results[0] as PullRequestHeadQueryRow | undefined;
      if (row === undefined) return null;
      const findingsRow = results[2]!.results[0] as { total: number; must_fix: number } | undefined;
      return {
        head: {
          ...row,
          latest_review:
            (results[1]!.results[0] as PullRequestHeadRow["latest_review"] | undefined) ?? null,
          reviewing: reviewingOf(locks, owner, repo, prNumber),
        },
        counts: {
          findings: Number(findingsRow?.total ?? 0),
          reviews: countOf(results[3]!),
          failures: countOf(results[4]!),
          must_fix: Number(findingsRow?.must_fix ?? 0),
        },
      };
    },

    async listPullRequestFindings(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
      page: PullRequestPageRequest,
    ): Promise<PullRequestRecordPage<PullRequestFindingRow> | null> {
      const unclassified = page.unclassified === true;
      const rawJson = findingOriginalJsonSql("rf");
      const filter = unclassified
        ? ` AND (json_extract(${rawJson}, '$.mergeClass') IS NULL
                 OR json_extract(${rawJson}, '$.mergeClass') NOT IN (${FINDING_SEVERITIES.map(() => "?").join(", ")}))`
        : page.severity === undefined || page.severity === null
          ? ""
          : ` AND json_extract(${rawJson}, '$.mergeClass') = ?`;
      const filterBinds: string[] = unclassified
        ? [...FINDING_SEVERITIES]
        : page.severity === undefined || page.severity === null
          ? []
          : [page.severity];
      const scopeBinds = ledgerScopeBinds(scope);
      const statePredicate =
        page.includeResolved === true ? "rf.state IN ('open', 'addressed', 'dismissed')" : "rf.state = 'open'";
      const results = await db.batch([
        db.prepare(pullRequestExistsSql(scope)).bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM review_findings rf
             WHERE ${ledgerScopeSql("rf", scope)}
               AND rf.owner = ? AND rf.repo = ? AND rf.pr_number = ? AND ${statePredicate}${filter}`,
          )
          .bind(...scopeBinds, owner, repo, prNumber, ...filterBinds),
        db
          .prepare(
            `SELECT rf.id AS review_finding_id,
                    rf.finding_id,
                    json_extract(${findingOriginalJsonSql("rf")}, '$.mergeClass') AS severity,
                    json_extract(${findingOriginalJsonSql("rf")}, '$.title') AS title,
                    json_extract(${findingOriginalJsonSql("rf")}, '$.filePath') AS file_path,
                    json_extract(${findingOriginalJsonSql("rf")}, '$.lineStart') AS line,
                    json_extract(${findingOriginalJsonSql("rf")}, '$.body') AS body,
                    CASE
                      WHEN json_valid(rf.original_json)
                       AND json_type(rf.original_json, '$.fix') = 'text'
                       AND TRIM(json_extract(rf.original_json, '$.fix'), ' ' || char(9) || char(10) || char(13)) <> ''
                      THEN json_extract(rf.original_json, '$.fix')
                      ELSE NULL
                    END AS fix,
                    rf.first_seen_round AS review_round,
                    rf.state AS state,
                    rf.last_seen_round AS last_seen_round,
                    ${findingResolutionSummarySql("rf")} AS resolution_summary
             FROM review_findings rf
             WHERE ${ledgerScopeSql("rf", scope)}
               AND rf.owner = ? AND rf.repo = ? AND rf.pr_number = ? AND ${statePredicate}${filter}
             ORDER BY rf.rowid DESC
             LIMIT ? OFFSET ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber, ...filterBinds, page.limit, page.offset),
      ]);
      if (results[0]!.results.length === 0) return null;
      return {
        items: results[2]!.results as PullRequestFindingRow[],
        total: countOf(results[1]!),
      };
    },

    async listPullRequestReviews(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
      page: PullRequestPageRequest,
    ): Promise<PullRequestRecordPage<PullRequestReviewDetailRow> | null> {
      const scopeBinds = ledgerScopeBinds(scope);
      const results = await db.batch([
        db.prepare(pullRequestExistsSql(scope)).bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM reviews r
             WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT x.verdict, x.model, x.provider, x.reviewed_at, x.head_sha,
                    x.round, x.duration_ms,
                    x.score, x.confidence_pct, x.confidence_tier, x.calibration_status, x.dimensions,
                    x.caps, x.score_version,
                    (SELECT json_group_object(f.severity, f.n)
                       FROM (SELECT severity, COUNT(*) AS n FROM findings
                              WHERE review_id = x.id GROUP BY severity) f) AS severity_counts
             FROM (SELECT r.id, r.rowid AS rid, r.verdict, r.model, r.provider, r.reviewed_at,
                          r.head_sha, r.duration_ms,
                          ${reviewScoreSql("r")} AS score,
                          ${reviewConfidencePctSql("r")} AS confidence_pct,
                          ${reviewConfidenceTierSql("r")} AS confidence_tier,
                          ${reviewCalibrationStatusSql("r")} AS calibration_status,
                          ${reviewDimensionsSql("r")} AS dimensions,
                          ${reviewCapsSql("r")} AS caps,
                          ${reviewScoreVersionSql("r")} AS score_version,
                          COALESCE(
                            r.round,
                            ROW_NUMBER() OVER (ORDER BY r.reviewed_at ASC, r.rowid ASC)
                          ) AS round
                   FROM reviews r
                   WHERE ${ledgerScopeSql("r", scope)} AND r.owner = ? AND r.repo = ? AND r.pr_number = ?) x
             ORDER BY x.reviewed_at DESC, x.rid DESC
             LIMIT ? OFFSET ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber, page.limit, page.offset),
      ]);
      if (results[0]!.results.length === 0) return null;
      return {
        items: results[2]!.results as PullRequestReviewDetailRow[],
        total: countOf(results[1]!),
      };
    },

    async listPullRequestFailures(
      scope: LedgerScope,
      owner: string,
      repo: string,
      prNumber: number,
      page: PullRequestPageRequest,
      settle?: { settleMs: number; settleDegraded: boolean },
    ): Promise<PullRequestFailuresPage | null> {
      const headPredicate = page.history === true ? "" : ` ${PULL_REQUEST_HEAD_FAILURE_SQL}`;
      const scopeBinds = ledgerScopeBinds(scope);
      const statements = [
        db.prepare(pullRequestExistsSql(scope)).bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM review_failures f
             WHERE ${ledgerScopeSql("f", scope)}
               AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})${headPredicate}
               AND f.owner = ? AND f.repo = ? AND f.pr_number = ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber),
        db
          .prepare(
            `SELECT f.stage, f.error, f.message, f.error_code, f.track_id, f.created_at,
                    (SELECT SUM(u.total_tokens) FROM review_token_usage u WHERE u.attempt_id = f.id) AS token_total,
                    (SELECT SUM(u.cost_usd) FROM review_token_usage u WHERE u.attempt_id = f.id) AS cost_usd,
                    (SELECT e.rp FROM usage_events e WHERE e.execution_token = 'usage-attempt:' || f.id LIMIT 1) AS rp
             FROM review_failures f
             WHERE ${ledgerScopeSql("f", scope)}
               AND f.stage NOT IN (${sqlStageList(ATTRIBUTION_EXCLUDED_STAGES)})${headPredicate}
               AND f.owner = ? AND f.repo = ? AND f.pr_number = ?
             ORDER BY f.created_at DESC, f.rowid DESC
             LIMIT ? OFFSET ?`,
          )
          .bind(...scopeBinds, owner, repo, prNumber, page.limit, page.offset),
      ];
      if (settle !== undefined) {
        statements.push(
          pendingUnknownSettlementStatement(
            db,
            scope,
            owner,
            repo,
            prNumber,
            PENDING_UNKNOWN_SETTLEMENT_LIMIT,
          ),
        );
      }
      const results = await db.batch(statements);
      if (results[0]!.results.length === 0) return null;
      const failures: PullRequestFailuresPage = {
        items: results[2]!.results as PullRequestFailureDetailRow[],
        total: countOf(results[1]!),
      };
      if (settle !== undefined) {
        failures.pending = toPendingUnknownSettlements(
          results[3]!.results as PendingUnknownSettlementRow[],
          settle,
        );
      }
      return failures;
    },
  };
}


/**
 * The bot/App id disjointness rule (the split, task 4 F1): an App is
 * addressed on App routes by its numeric GitHub App id, so a row id that is
 * ALL DIGITS could collide with one. New rows therefore never get an
 * all-digit id — `createApp` is the only writer and rejects such an id; the
 * two route resolvers reject the wrong shape before any query (an all-digit
 * bot id and a non-digit App path segment both refuse, never fall back).
 * Migrated rows keep their inherited UUID ids, which satisfy the rule.
 */
export function isAllDigitsId(id: string): boolean {
  return /^[0-9]+$/.test(id);
}

/** A bot's scope: `owned` serves its workspace only, `shared` is offered platform-wide. */
export type BotScope = "owned" | "shared";

/**
 * The App named by the OFFICIAL workspace's stored default — the platform
 * App's source. Spelled once and reused by every guard that must keep that
 * reference alive (delete, unshare, unshare audit) and by the zero-change
 * classification. `w` is local to the subquery, so it nests anywhere.
 */
const officialDefaultAppConditionSql = (appRef: string) => `EXISTS (
           SELECT 1 FROM workspaces w
             JOIN review_runtime_settings s
               ON s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = w.id
            WHERE w.default_app_id = ${appRef} AND w.deleted_at IS NULL)`;

/**
 * The delete refusal: a live workspace that holds the App (owns or installs
 * it) and holds nothing else would be left with zero visible Apps. Stated over
 * the App being deleted so the guard rides INSIDE the same statement as the
 * mutation — a pre-read could not close the race it would guard.
 *
 * The holders come from the App's own keys — its `app_workspaces` owner row and
 * its `app_installations` rows — and each holder is then asked (by narrow-key
 * lookups on its own relations) whether it has a second, live visible App. The
 * driving set is the App's holders, never every workspace crossed with every
 * App.
 */
const lastVisibleAppConditionSql = (appRef: string) => `EXISTS (
           SELECT 1
             FROM (SELECT aw.workspace_id AS id
                     FROM app_workspaces aw
                    WHERE aw.app_id = ${appRef}
                    UNION
                   SELECT ai.workspace_id
                     FROM app_installations ai
                    WHERE ai.github_app_id = ${appRef}) holder
             JOIN workspaces w ON w.id = holder.id
            WHERE w.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1
                                FROM app_workspaces aw
                                JOIN github_apps g ON g.id = aw.app_id AND g.deleted_at IS NULL
                               WHERE aw.workspace_id = w.id AND aw.app_id <> ${appRef})
              AND NOT EXISTS (SELECT 1
                                FROM app_installations ai
                                JOIN github_apps g ON g.id = ai.github_app_id AND g.deleted_at IS NULL
                               WHERE ai.workspace_id = w.id AND ai.github_app_id <> ${appRef}))`;

/**
 * "This delete may proceed": the App is live and neither refusal holds. The
 * cascade statements carry it, because they run BEFORE the App row is stamped
 * — that ordering is what makes a refused or repeated delete write nothing
 * (an App an earlier request already deleted is not live, so the cascade skips
 * it and the delete below changes no row).
 */
const appDeletableConditionSql = (appRef: string) => `EXISTS (
           SELECT 1 FROM github_apps g
            WHERE g.id = ${appRef} AND g.deleted_at IS NULL
              AND NOT ${officialDefaultAppConditionSql(appRef)}
              AND NOT ${lastVisibleAppConditionSql(appRef)})`;

/**
 * The zero-change classification shared by the delete and disable guards, read
 * as the batch's LAST statement: the liveness and official-default facts a
 * refusal is made of, taken inside the transaction that refused, so no later
 * write can rewrite the reason. Only the facts the classifier reads are
 * selected — the last-App veto is answered by the stamp changing no row while
 * these two are clear.
 */
const DELETE_APP_FACTS_SQL = `
  SELECT EXISTS (SELECT 1 FROM github_apps WHERE id = ?1 AND deleted_at IS NULL) AS live,
         ${officialDefaultAppConditionSql("?1")} AS official_default`;

/**
 * The App delete's outcome. Refusals are VALUES, not thrown strings: the route
 * maps each one to its keyed 409 body. `last_app` and `official_default_app`
 * are the two states the guarded batch refuses to leave behind — a live
 * workspace with zero visible Apps, and the platform App's source.
 */
export type AppDeleteOutcome =
  | { outcome: "deleted" }
  | { outcome: "last_app" }
  | { outcome: "official_default_app" }
  | { outcome: "not_found" };

/**
 * The status transition's outcome. Refusals are VALUES like the delete's: the
 * route maps them to frozen status/body pairs. Disabling the App that is the
 * official workspace's stored default is refused — it would silently remove
 * the platform App every Free workspace reviews through.
 */
export type AppStatusOutcome =
  | { outcome: "ok" }
  | { outcome: "official_default_app" }
  | { outcome: "not_found" };

/**
 * The scope transition's outcome. Refusals are VALUES, not thrown strings: the
 * route maps each one to its frozen status/body pair and never parses a message.
 */
export type BotScopeOutcome =
  | { outcome: "ok"; scope: BotScope; sharedAt: string | null }
  | { outcome: "bot_not_found" }
  | { outcome: "outside_official_workspace" }
  | { outcome: "official_default_app" }
  | { outcome: "confirm_required" }
  | { outcome: "forbidden" }
  | { outcome: "archived" };

/**
 * A bot profile/pricing/archive write's outcome. Same value-not-message rule as
 * {@link BotScopeOutcome}: the route maps the value to a frozen status.
 */
export type BotWriteOutcome =
  | "ok"
  | "bot_not_found"
  | "forbidden"
  | "invalid"
  | "archived";

/**
 * One live App/bot pair as the operator console lists it (contract § 8.3).
 * Post-split the two scopes are independent columns: `scope`/`shared_at` are
 * the APP's share switch (`github_apps` — who may act through these
 * credentials); `bot_scope`/`bot_shared_at` are the BOT's (`review_bots` —
 * whose workspaces may consume this review configuration).
 */
export type BotScopeRow = {
  id: string;
  name: string;
  github_app_id: number | null;
  workspace_id: string | null;
  scope: BotScope | null;
  shared_at: string | null;
  bot_scope: BotScope | null;
  bot_shared_at: string | null;
  deleted_at: string | null;
  workspace_name: string | null;
  is_official: number;
  installation_count: number;
  live_target_count: number;
};

const APP_SCOPE_READ_SQL = `
  SELECT scope, shared_at, ${officialDefaultAppConditionSql("github_apps.id")} AS official_default
    FROM github_apps WHERE id = ? AND deleted_at IS NULL`;

const REVIEW_BOT_SCOPE_READ_SQL = `
  SELECT scope, shared_at, workspace_id, archived_at FROM review_bots WHERE id = ? AND deleted_at IS NULL`;

const LIVENESS_PROBE_SQL = `
  SELECT EXISTS (SELECT 1 FROM review_bots b
                  WHERE b.id = ? AND b.deleted_at IS NULL AND b.archived_at IS NULL) AS live,
         EXISTS (SELECT 1 FROM review_bots b WHERE b.id = ? AND b.deleted_at IS NULL) AS present`;

const APP_LIVENESS_PROBE_SQL = `
  SELECT EXISTS (SELECT 1 FROM github_apps b WHERE b.id = ? AND b.deleted_at IS NULL) AS live,
         EXISTS (SELECT 1 FROM github_apps b WHERE b.id = ? AND b.deleted_at IS NULL) AS present`;

type LivenessRow = { live: number; present: number };

/**
 * The probe's three states — the ONE mapping every guarded write reads:
 * `live` proceeds, `archived` is a refusal, `gone` is an absent target (a
 * deleted row or one that never existed). A refusal that cannot tell them
 * apart reports `archived` for a DELETED target, which is a different answer.
 */
export type TargetState = "live" | "archived" | "gone";

export function targetStateOf(result: { results: unknown[] } | undefined): TargetState {
  const [row] = (result?.results ?? []) as LivenessRow[];
  if (row === undefined || row.present !== 1) return "gone";
  return row.live === 1 ? "live" : "archived";
}

const BOT_SCOPE_LIST_UNION = `
  SELECT g.id AS id, g.name AS name, g.github_app_id AS github_app_id,
         w.workspace_id AS workspace_id, g.scope AS scope, g.shared_at AS shared_at,
         g.deleted_at AS deleted_at, rb.scope AS bot_scope, rb.shared_at AS bot_shared_at,
         ws.name AS workspace_name,
         EXISTS (SELECT 1
                   FROM review_runtime_settings s
                   JOIN workspaces live ON live.id = s.value AND live.deleted_at IS NULL
                  WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = w.workspace_id) AS is_official,
         (SELECT COUNT(*) FROM github_app_installations i
           WHERE i.app_id = g.id AND i.removed_at IS NULL) AS installation_count,
         (SELECT COUNT(*) FROM review_targets t
           WHERE t.app_id = g.id AND t.deleted_at IS NULL) AS live_target_count
    FROM github_apps g
    LEFT JOIN review_bots rb ON rb.id = g.id
    LEFT JOIN app_workspaces w ON w.app_id = g.id
    LEFT JOIN workspaces ws ON ws.id = w.workspace_id
   WHERE g.deleted_at IS NULL
  UNION ALL
  SELECT rb.id AS id, rb.name AS name, NULL AS github_app_id,
         rb.workspace_id AS workspace_id, NULL AS scope, NULL AS shared_at,
         rb.deleted_at AS deleted_at, rb.scope AS bot_scope, rb.shared_at AS bot_shared_at,
         ws.name AS workspace_name,
         EXISTS (SELECT 1
                   FROM review_runtime_settings s
                   JOIN workspaces live ON live.id = s.value AND live.deleted_at IS NULL
                  WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = rb.workspace_id) AS is_official,
         0 AS installation_count,
         (SELECT COUNT(*) FROM review_targets t
           WHERE t.app_id = rb.id AND t.deleted_at IS NULL) AS live_target_count
    FROM review_bots rb
    LEFT JOIN workspaces ws ON ws.id = rb.workspace_id
   WHERE rb.deleted_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM github_apps g WHERE g.id = rb.id)`;

/** `instr` on the lowercased bot name, never `LIKE` (D1 pattern-complexity 500). */
const botSearchSql = (ref: string) => `(${ref} = '' OR instr(lower(b.name), lower(${ref})) > 0)`;

const BOT_SCOPE_LIST_SQL = `SELECT * FROM (${BOT_SCOPE_LIST_UNION}) b
   WHERE ${botSearchSql("?1")}
   ORDER BY b.name, b.id
   LIMIT ?2 OFFSET ?3`;

const BOT_SCOPE_COUNT_SQL = `
  SELECT COUNT(*) AS n
    FROM (${BOT_SCOPE_LIST_UNION}) b
   WHERE ${botSearchSql("?1")}`;

const officialWorkspaceGuardSql = (botIdRef: string) => `EXISTS (
           SELECT 1 FROM app_workspaces w
             JOIN review_runtime_settings s
               ON s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = w.workspace_id
             JOIN workspaces ws ON ws.id = w.workspace_id AND ws.deleted_at IS NULL
            WHERE w.app_id = ${botIdRef})`;

const botOfficialWorkspaceGuardSql = `EXISTS (
           SELECT 1 FROM review_runtime_settings s
             JOIN workspaces ws ON ws.id = s.value AND ws.deleted_at IS NULL
            WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}'
              AND s.value = review_bots.workspace_id)`;

const APP_SCOPE_SHARE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.app_scope.set', 'app', ?3,
         json_object(
           'before', json_object('scope', (SELECT scope FROM github_apps WHERE id = ?3),
                                 'shared_at', (SELECT shared_at FROM github_apps WHERE id = ?3)),
           'after', json_object('scope', 'shared', 'shared_at', ?4)),
         ?5
   WHERE EXISTS (SELECT 1 FROM github_apps b
                  WHERE b.id = ?3 AND b.deleted_at IS NULL AND b.scope <> 'shared'
                    AND ${officialWorkspaceGuardSql("b.id")})`;

const APP_SCOPE_SHARE_SQL = `
  UPDATE github_apps SET scope = 'shared', shared_at = ?2
   WHERE id = ?1 AND deleted_at IS NULL AND scope <> 'shared'
     AND ${officialWorkspaceGuardSql("github_apps.id")}`;

/**
 * When the official workspace shares an active App and has no live, shared,
 * active `default_app_id`, seed it atomically in the same batch so the
 * platform App resolves immediately without overwriting an existing valid one.
 */
const APP_SCOPE_SHARE_SEED_DEFAULT_SQL = `
  UPDATE workspaces SET default_app_id = ?1
   WHERE id = (SELECT value FROM review_runtime_settings WHERE key = '${OFFICIAL_WORKSPACE_KEY}')
     AND deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM github_apps a
                   JOIN app_workspaces ao ON ao.app_id = a.id AND ao.workspace_id = workspaces.id
                  WHERE a.id = ?1 AND a.deleted_at IS NULL
                    AND a.scope = 'shared' AND a.status = 'active')
     AND NOT EXISTS (SELECT 1 FROM github_apps cur
                      WHERE cur.id = workspaces.default_app_id AND cur.deleted_at IS NULL
                        AND cur.scope = 'shared' AND cur.status = 'active')`;

const APP_SCOPE_UNSHARE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.app_scope.set', 'app', ?3,
         json_object(
           'before', json_object('scope', (SELECT scope FROM github_apps WHERE id = ?3),
                                 'shared_at', (SELECT shared_at FROM github_apps WHERE id = ?3)),
           'after', json_object('scope', 'owned', 'shared_at', NULL)),
         ?4
   WHERE EXISTS (SELECT 1 FROM github_apps b
                  WHERE b.id = ?3 AND b.deleted_at IS NULL AND b.scope <> 'owned'
                    AND NOT ${officialDefaultAppConditionSql("b.id")})`;

const APP_SCOPE_UNSHARE_SQL = `
  UPDATE github_apps SET scope = 'owned', shared_at = NULL
   WHERE id = ?1 AND deleted_at IS NULL AND scope <> 'owned'
     AND NOT ${officialDefaultAppConditionSql("?1")}`;

const REVIEW_BOT_SCOPE_SHARE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.bot_scope.set', 'bot', ?3,
         json_object(
           'before', json_object('scope', (SELECT scope FROM review_bots WHERE id = ?3),
                                 'shared_at', (SELECT shared_at FROM review_bots WHERE id = ?3)),
           'after', json_object('scope', 'shared', 'shared_at', ?4)),
         ?5
   WHERE EXISTS (SELECT 1 FROM review_bots b
                  WHERE b.id = ?3 AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.scope <> 'shared'
                    AND ${botOfficialWorkspaceGuardSql.replace("review_bots.workspace_id", "b.workspace_id")})`;

const REVIEW_BOT_SCOPE_SHARE_SQL = `
  UPDATE review_bots SET scope = 'shared', shared_at = ?2
   WHERE id = ?1 AND deleted_at IS NULL AND archived_at IS NULL AND scope <> 'shared'
     AND ${botOfficialWorkspaceGuardSql}`;

const REVIEW_BOT_SCOPE_UNSHARE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.bot_scope.set', 'bot', ?3,
         json_object(
           'before', json_object('scope', (SELECT scope FROM review_bots WHERE id = ?3),
                                 'shared_at', (SELECT shared_at FROM review_bots WHERE id = ?3)),
           'after', json_object('scope', 'owned', 'shared_at', NULL)),
         ?4
   WHERE EXISTS (SELECT 1 FROM review_bots b
                  WHERE b.id = ?3 AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.scope <> 'owned')`;

const REVIEW_BOT_SCOPE_UNSHARE_SQL = `
  UPDATE review_bots SET scope = 'owned', shared_at = NULL
   WHERE id = ?1 AND deleted_at IS NULL AND archived_at IS NULL AND scope <> 'owned'`;

async function scopeTransition(
  db: AppsStoreD1,
  input: { id: string; scope: BotScope; confirm?: boolean; actor: string; now: string },
  sql: {
    read: string;
    probe: string;
    shareAudit: string;
    share: string;
    shareSeedDefault?: string;
    unshareAudit: string;
    unshare: string;
  },
): Promise<BotScopeOutcome> {
  const { id, scope, actor, now } = input;
  const current = await db
    .prepare(sql.read)
    .bind(id)
    .first<{ scope: BotScope; shared_at: string | null; archived_at?: string | null }>();
  if (!current) return { outcome: "bot_not_found" };
  if (current.archived_at != null) return { outcome: "archived" };
  if (current.scope === scope) return { outcome: "ok", scope, sharedAt: current.shared_at };
  if (scope === "owned" && input.confirm !== true) return { outcome: "confirm_required" };

  const [probed, , write] =
    scope === "shared"
      ? await db.batch([
          db.prepare(sql.probe).bind(id, id),
          db.prepare(sql.shareAudit).bind(crypto.randomUUID(), actor, id, now, now),
          db.prepare(sql.share).bind(id, now),
          ...(sql.shareSeedDefault ? [db.prepare(sql.shareSeedDefault).bind(id)] : []),
        ])
      : await db.batch([
          db.prepare(sql.probe).bind(id, id),
          db.prepare(sql.unshareAudit).bind(crypto.randomUUID(), actor, id, now),
          db.prepare(sql.unshare).bind(id),
        ]);

  const state = targetStateOf(probed);
  if (state === "gone") return { outcome: "bot_not_found" };
  if (state === "archived") return { outcome: "archived" };
  if ((write?.meta.changes ?? 0) > 0) {
    return { outcome: "ok", scope, sharedAt: scope === "shared" ? now : null };
  }

  const persisted = await db
    .prepare(sql.read)
    .bind(id)
    .first<{
      scope: BotScope;
      shared_at: string | null;
      archived_at?: string | null;
      official_default?: number;
    }>();
  if (persisted === null) return { outcome: "bot_not_found" };
  if (persisted.scope === scope) return { outcome: "ok", scope, sharedAt: persisted.shared_at };
  if (persisted.official_default === 1) return { outcome: "official_default_app" };
  return { outcome: "outside_official_workspace" };
}

/**
 * The APP share switch: writes `github_apps.scope` — who may act through
 * these credentials — and audits it as `runtime.app_scope.set` on target
 * type `app`. `id` is the App row id.
 */
export async function setAppScope(
  db: AppsStoreD1,
  input: { appId: string; scope: BotScope; confirm?: boolean; actor: string; now: string },
): Promise<BotScopeOutcome> {
  return scopeTransition(
    db,
    { ...input, id: input.appId },
    {
      read: APP_SCOPE_READ_SQL,
      probe: APP_LIVENESS_PROBE_SQL,
      shareAudit: APP_SCOPE_SHARE_AUDIT_SQL,
      share: APP_SCOPE_SHARE_SQL,
      shareSeedDefault: APP_SCOPE_SHARE_SEED_DEFAULT_SQL,
      unshareAudit: APP_SCOPE_UNSHARE_AUDIT_SQL,
      unshare: APP_SCOPE_UNSHARE_SQL,
    },
  );
}

/**
 * The BOT share switch: writes `review_bots.scope` — which workspaces may
 * consume this review configuration — and audits it as
 * `runtime.bot_scope.set` on target type `bot`. `id` is the bot row id
 * (equal to the App's this release; keyed independently on purpose).
 */
export async function setReviewBotScope(
  db: AppsStoreD1,
  input: {
    botId: string;
    scope: BotScope;
    confirm?: boolean;
    actor: string;
    now: string;
    authority: { workspaceId: string; role: WorkspaceRole };
  },
): Promise<BotScopeOutcome> {
  const owner = await db
    .prepare(`SELECT workspace_id FROM review_bots WHERE id = ? AND deleted_at IS NULL`)
    .bind(input.botId)
    .first<{ workspace_id: string }>();
  if (owner === null) return { outcome: "bot_not_found" };
  if (owner.workspace_id !== input.authority.workspaceId) return { outcome: "forbidden" };
  if (input.authority.role !== "owner" && input.authority.role !== "admin") {
    return { outcome: "forbidden" };
  }
  return scopeTransition(
    db,
    { ...input, id: input.botId },
    {
      read: REVIEW_BOT_SCOPE_READ_SQL,
      probe: LIVENESS_PROBE_SQL,
      shareAudit: REVIEW_BOT_SCOPE_SHARE_AUDIT_SQL,
      share: REVIEW_BOT_SCOPE_SHARE_SQL,
      unshareAudit: REVIEW_BOT_SCOPE_UNSHARE_AUDIT_SQL,
      unshare: REVIEW_BOT_SCOPE_UNSHARE_SQL,
    },
  );
}

async function botWriteAuthority(
  db: AppsStoreD1,
  botId: string,
  authority: { workspaceId: string; role: WorkspaceRole },
  mode: "active" | "archive" = "active",
): Promise<BotWriteOutcome> {
  const owner = await db
    .prepare(`SELECT workspace_id, archived_at FROM review_bots WHERE id = ? AND deleted_at IS NULL`)
    .bind(botId)
    .first<{ workspace_id: string; archived_at: string | null }>();
  if (owner === null) return "bot_not_found";
  if (owner.workspace_id !== authority.workspaceId) return "forbidden";
  if (authority.role !== "owner" && authority.role !== "admin") return "forbidden";
  if (mode === "active" && owner.archived_at !== null) return "archived";
  return "ok";
}

async function writeBotFace(
  db: AppsStoreD1,
  botId: string,
  now: string,
  sets: string[],
  values: unknown[],
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE review_bots SET ${sets.join(", ")}, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
    )
    .bind(...values, now, botId)
    .run();
  return res.meta.changes > 0;
}

/**
 * The bot's profile face. An omitted `name` or `description` is untouched; an
 * explicit `null` description clears it.
 */
export async function updateBotProfile(
  db: AppsStoreD1,
  input: {
    botId: string;
    name?: string;
    description?: string | null;
    authority: { workspaceId: string; role: WorkspaceRole };
    now: string;
  },
): Promise<BotWriteOutcome> {
  const gate = await botWriteAuthority(db, input.botId, input.authority);
  if (gate !== "ok") return gate;
  const sets: string[] = [];
  const values: unknown[] = [];
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name.length === 0) return "invalid";
    sets.push("name = ?");
    values.push(name);
  }
  if (input.description !== undefined) {
    sets.push("description = ?");
    values.push(input.description);
  }
  if (sets.length === 0) return "invalid";
  return (await writeBotFace(db, input.botId, input.now, sets, values)) ? "ok" : "archived";
}

/**
 * The bot's price face: `multiplier` (> 0) and `monthly_rp` (NULL = no bot-level
 * ceiling). Each is written only when carried, so a multiplier-only edit never
 * restores or clears a ceiling another manager set at the same time.
 *
 * Both bounds come from `contracts/rp-limits` — the SAME domain the SPA parser
 * and the mounted-chain reader apply. A ceiling outside it would persist and
 * then make the whole App read fail to parse, and an unbounded multiplier would
 * price a review into a number no ceiling can be compared against.
 */
export async function updateBotPricing(
  db: AppsStoreD1,
  input: {
    botId: string;
    multiplier?: number;
    monthlyRp?: number | null;
    authority: { workspaceId: string; role: WorkspaceRole };
    now: string;
  },
): Promise<BotWriteOutcome> {
  const gate = await botWriteAuthority(db, input.botId, input.authority);
  if (gate !== "ok") return gate;
  const sets: string[] = [];
  const values: unknown[] = [];
  if (input.multiplier !== undefined) {
    if (!isBotMultiplier(input.multiplier)) return "invalid";
    sets.push("multiplier = ?");
    values.push(input.multiplier);
  }
  if (input.monthlyRp !== undefined) {
    if (input.monthlyRp !== null && !isRpCeiling(input.monthlyRp)) {
      return "invalid";
    }
    sets.push("monthly_rp = ?");
    values.push(input.monthlyRp);
  }
  if (sets.length === 0) return "invalid";
  return (await writeBotFace(db, input.botId, input.now, sets, values)) ? "ok" : "archived";
}

/**
 * Archive (`archived_at = now`) or restore (`NULL`). Archiving keeps the row
 * listed and auditable; the relay's chain read is what stops selecting it.
 */
export async function setBotArchived(
  db: AppsStoreD1,
  input: {
    botId: string;
    archived: boolean;
    authority: { workspaceId: string; role: WorkspaceRole };
    now: string;
  },
): Promise<BotWriteOutcome> {
  const gate = await botWriteAuthority(db, input.botId, input.authority, "archive");
  if (gate !== "ok") return gate;
  await db
    .prepare(
      `UPDATE review_bots SET archived_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(input.archived ? input.now : null, input.now, input.botId)
    .run();
  return "ok";
}

/**
 * F12: what a bot write is authorized against — the owning workspace and the
 * archive flag — read in ONE statement. `review_bots` has one reader module,
 * so this lookup lives here.
 */
export async function readBotWriteTarget(
  db: AppsStoreD1,
  botId: string,
): Promise<{ workspaceId: string; archived: boolean } | null> {
  const row = await db
    .prepare(`SELECT workspace_id, archived_at FROM review_bots WHERE id = ? AND deleted_at IS NULL`)
    .bind(botId)
    .first<{ workspace_id: string; archived_at: string | null }>();
  return row === null ? null : { workspaceId: row.workspace_id, archived: row.archived_at !== null };
}

/** The owning workspace alone, for callers that do not write configuration. */
export async function readBotOwnerWorkspace(
  db: AppsStoreD1,
  botId: string,
): Promise<string | null> {
  return (await readBotWriteTarget(db, botId))?.workspaceId ?? null;
}

const QUICK_SETUP_BOT_TABLES = [
  "bot_provider_models",
  "bot_provider_keys",
  "bot_custom_provider_keys",
  "bot_custom_providers",
  "bot_model_chains",
  "bot_model_chain_seats",
] as const;

/** Remove every row a failed Quick Setup write could have left behind. */
export async function deleteQuickSetupBot(db: AppsStoreD1, botId: string): Promise<void> {
  await db.batch([
    ...QUICK_SETUP_BOT_TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE bot_id = ?`).bind(botId)),
    db.prepare("DELETE FROM review_bots WHERE id = ?").bind(botId),
  ]);
}

/** One Admin page of live bots, plus the matching total the pager counts against. */
export async function listBotScopes(
  db: AppsStoreD1,
  query: { page: number; limit: number; q: string },
): Promise<{ rows: BotScopeRow[]; total: number }> {
  const [countResult, pageResult] = await db.batch([
    db.prepare(BOT_SCOPE_COUNT_SQL).bind(query.q),
    db
      .prepare(BOT_SCOPE_LIST_SQL)
      .bind(query.q, query.limit, (query.page - 1) * query.limit),
  ]);
  return {
    rows: (pageResult?.results ?? []) as BotScopeRow[],
    total: Number((countResult?.results[0] as { n?: number } | undefined)?.n ?? 0),
  };
}

/**
 * The platform App as the surfaces render it: enough to link its install page
 * and to name it, not the credentials. `slug` is the GitHub slug the install
 * URL needs; NULL when the App's profile was never synced.
 */
export type PlatformApp = { id: string; githubAppId: number; slug: string | null; name: string };

/**
 * What a workspace starts with, and the plan that decided it. `app` is the
 * platform App on Free, the stored-or-oldest-visible App on Pro/Unlimited, and
 * NULL only when the workspace has no App to start with at all.
 */
export type ResolvedDefaultApp = {
  plan: PlanLimits;
  /** The visible-App row the resolution picked; an install-only App carries `workspace_id` NULL. */
  app: (Omit<GithubAppRow, "workspace_id"> & { workspace_id?: string | null }) | null;
  platform: { app: PlatformApp; visible: boolean } | null;
};

/** The platform App as the write answer states it: link slug + usability here. */
export type DefaultAppPlatform = {
  id: string;
  github_app_id: number;
  name: string;
  slug: string | null;
  installed: boolean;
};

/**
 * The default-App write's outcome. Same value-not-message rule as
 * {@link BotScopeOutcome}: the route maps each value to its frozen status. The
 * `ok` value carries BOTH faces the response needs, read in the writing batch,
 * so the route never resolves again after commit.
 */
export type DefaultAppOutcome =
  | { outcome: "ok"; app: GithubAppRow; platform: DefaultAppPlatform | null; official: boolean }
  | { outcome: "plan_default_app_fixed" }
  | { outcome: "app_not_visible" }
  | { outcome: "official_app_not_shared" }
  | { outcome: "official_app_not_owned" }
  | { outcome: "official_app_disabled" }
  | { outcome: "app_row_missing_after_write" }
  | { outcome: "workspace_not_found" };

/**
 * The Apps a workspace can use — the ones it owns plus the ones its install
 * state names — live only, in ASCENDING order, because the first row is the
 * fallback every resolution ends at. The ownership join is restricted to the
 * caller, so `workspace_id` is NULL for an App the workspace only installs.
 * Deliberately not `listApps`' DESC page order.
 */
const VISIBLE_APPS_SQL = `SELECT g.*, w.workspace_id FROM github_apps g LEFT JOIN app_workspaces w ON w.app_id = g.id AND w.workspace_id = ?1 WHERE g.deleted_at IS NULL AND (w.workspace_id = ?1 OR EXISTS (SELECT 1 FROM app_installations ai WHERE ai.github_app_id = g.id AND ai.workspace_id = ?1)) ORDER BY g.created_at, g.id`;

/**
 * The visible set as a condition over `github_apps` alias `g` — the same set
 * `VISIBLE_APPS_SQL` returns, stated here so the writer can carry it INSIDE the
 * batch it mutates (a pre-read cannot close the race it guards).
 */
const visibleAppConditionSql = (appRef: string) => `EXISTS (
           SELECT 1 FROM github_apps g
            WHERE g.id = ${appRef} AND g.deleted_at IS NULL
              AND (EXISTS (SELECT 1 FROM app_workspaces w
                            WHERE w.app_id = g.id AND w.workspace_id = ?1)
                OR EXISTS (SELECT 1 FROM app_installations ai
                            WHERE ai.github_app_id = g.id AND ai.workspace_id = ?1)))`;

/** The workspace named by `platform.official_workspace_id` and still live. */
const officialWorkspaceConditionSql = (workspaceRef: string) => `EXISTS (
           SELECT 1 FROM review_runtime_settings s
             JOIN workspaces o ON o.id = s.value AND o.deleted_at IS NULL
            WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND o.id = ${workspaceRef})`;

const STORED_DEFAULT_APP_SQL = `
  SELECT default_app_id FROM workspaces WHERE id = ?1 AND deleted_at IS NULL`;

/**
 * The platform App: the official workspace's STORED default App while it is
 * live, `shared` and `active`. The oldest-visible fallback never stands in for
 * it — an unshared, disabled or deleted one is "no platform App", which is a
 * state the surfaces report. One statement, so no step can be half-true.
 */
const PLATFORM_APP_SQL = `
  SELECT a.*
    FROM review_runtime_settings s
    JOIN workspaces w ON w.id = s.value AND w.deleted_at IS NULL
    JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                       AND a.scope = 'shared' AND a.status = 'active'
   WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}'
   LIMIT 1`;

/**
 * Free-ness stated as SQL, for the guard that must run inside the mutation:
 * `saas` needs an ACTIVE subscription whose plan is not `free` (an absent row
 * resolves to Free), and `self-hosted` is unlimited by definition — `?3 = 1`.
 */
const paidPlanConditionSql = `(?3 = 1 OR EXISTS (
           SELECT 1 FROM workspace_subscriptions s
            WHERE s.workspace_id = ?1 AND s.status = 'active' AND s.plan_id <> 'free'))`;

/**
 * Everything the write decides on, in one statement: workspace liveness (no
 * row = gone), the plan gate, visible-set membership, and the official
 * workspace's requirements — the App is `shared`, owned by that workspace (an
 * installed-only App can never become the platform App) and `active`, each a
 * separate fact so the refusal names the one the operator must fix. The same
 * statement classifies a zero-change result inside the batch.
 */
const DEFAULT_APP_WRITE_FACTS_SQL = `
  SELECT ${officialWorkspaceConditionSql("w.id")} AS official,
         EXISTS (SELECT 1 FROM github_apps a
                  WHERE a.id = ?2 AND a.deleted_at IS NULL AND a.scope = 'shared') AS app_shared,
         EXISTS (SELECT 1 FROM github_apps a
                  WHERE a.id = ?2 AND a.deleted_at IS NULL AND a.status = 'active') AS app_active,
         EXISTS (SELECT 1 FROM app_workspaces ao
                  WHERE ao.app_id = ?2 AND ao.workspace_id = w.id) AS app_owned,
         ${visibleAppConditionSql("?2")} AS visible,
         ${paidPlanConditionSql} AS plan_open
    FROM workspaces w
   WHERE w.id = ?1 AND w.deleted_at IS NULL`;

const SET_DEFAULT_APP_SQL = `
  UPDATE workspaces SET default_app_id = ?2
   WHERE id = ?1 AND deleted_at IS NULL
     AND ${paidPlanConditionSql}
     AND ${visibleAppConditionSql("?2")}
     AND (NOT ${officialWorkspaceConditionSql("?1")}
          OR (EXISTS (SELECT 1 FROM github_apps a
                       WHERE a.id = ?2 AND a.deleted_at IS NULL
                         AND a.scope = 'shared' AND a.status = 'active')
              AND EXISTS (SELECT 1 FROM app_workspaces ao
                           WHERE ao.app_id = ?2 AND ao.workspace_id = ?1)))`;

/**
 * The row the success answer carries, selected INSIDE the batch that wrote it:
 * the App by id while it is live, with the caller's ownership marker attached
 * the way the visible-set read attaches it. Nothing can delete the row between
 * the UPDATE and this statement (one transaction), so a landed write always has
 * its payload — and a post-commit delete elsewhere cannot take it away.
 */
const DEFAULT_APP_PAYLOAD_SQL = `
  SELECT g.*, w.workspace_id
    FROM github_apps g
    LEFT JOIN app_workspaces w ON w.app_id = g.id AND w.workspace_id = ?1
   WHERE g.id = ?2 AND g.deleted_at IS NULL`;

/**
 * The platform App face of the same answer, read INSIDE the write's batch so a
 * committed write never depends on a post-commit resolution: the official
 * workspace's live, shared and active stored default, plus whether this
 * workspace can use it. `?1` is the writing workspace.
 */
const DEFAULT_APP_PLATFORM_SQL = `
  SELECT a.id, a.github_app_id, a.name, a.github_slug AS slug, ${visibleAppConditionSql("a.id")} AS installed
    FROM review_runtime_settings s
    JOIN workspaces w ON w.id = s.value AND w.deleted_at IS NULL
    JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                       AND a.scope = 'shared' AND a.status = 'active'
   WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}'
   LIMIT 1`;

function platformAppOf(row: GithubAppRow): PlatformApp {
  return { id: row.id, githubAppId: row.github_app_id, slug: row.github_slug, name: row.name };
}

/** The Apps a workspace owns or installs, live, oldest first — the visible set. */
export async function visibleApps(db: AppsStoreD1, workspaceId: string): Promise<GithubAppRow[]> {
  const res = await db.prepare(VISIBLE_APPS_SQL).bind(workspaceId).all<GithubAppRow>();
  return res.results;
}

/** The raw stored id — NULL for an absent column and for an absent workspace alike. */
export async function readStoredDefaultApp(
  db: AppsStoreD1,
  workspaceId: string,
): Promise<string | null> {
  const row = await db
    .prepare(STORED_DEFAULT_APP_SQL)
    .bind(workspaceId)
    .first<{ default_app_id: string | null }>();
  return row?.default_app_id ?? null;
}

/**
 * The platform App row — the official workspace's STORED default App while it
 * is live, `shared` and active. THE platform resolution: one statement over
 * `PLATFORM_APP_SQL`, shared by this reader and `platformAppStatement`, so the
 * answer cannot be half-true. See docs/specs/feature/bot-scope-and-claiming.md.
 */
async function platformAppRow(db: AppsStoreD1): Promise<GithubAppRow | null> {
  return db.prepare(PLATFORM_APP_SQL).first<GithubAppRow>();
}

/**
 * The App a workspace starts with. The plan decides first: Free always reviews
 * through the platform App and IGNORES any stored id (a stored one survives a
 * downgrade without effect); Pro/Unlimited honour the stored id only while it
 * is still visible and fall back to the oldest visible App otherwise. Neither
 * path fabricates one — zero visible Apps stays NULL.
 *
 * The platform row is read ONCE and feeds both faces: reducing it separately
 * would let an unshare between the two reads report a platform App next to no
 * resolved App.
 */
export async function resolveDefaultApp(
  db: AppsStoreD1,
  workspaceId: string,
  mode: DeploymentMode,
): Promise<ResolvedDefaultApp> {
  const [plan, visible, stored, platformRow] = await Promise.all([
    resolveWorkspacePlan(db, workspaceId, mode),
    visibleApps(db, workspaceId),
    readStoredDefaultApp(db, workspaceId),
    platformAppRow(db),
  ]);
  const platform =
    platformRow === null
      ? null
      : { app: platformAppOf(platformRow), visible: visible.some((app) => app.id === platformRow.id) };
  const app = isFreeTierPlan(plan.id)
    ? platformRow
    : (visible.find((candidate) => candidate.id === stored) ?? visible[0] ?? null);
  return { plan, app, platform };
}

/**
 * The add-repository verdict. The three refusals are plain codes, not i18n
 * keys: they are crafted-request backstops, the dialog explains both blocked
 * states from the payload before any submit.
 */
export type AddRepositoryAppVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: "platform_app_unavailable" | "platform_app_not_installed" | "platform_app_required";
    };

/**
 * The Free add-repository gate's ONE fact beyond the plan: the platform App id
 * and whether this workspace can use it. No visible-set read and no sort — a
 * paid workspace never pays for an unrelated Apps read, and a Free one asks
 * exactly this question.
 */
const PLATFORM_APP_INSTALL_SQL = `
  SELECT a.id,
         (EXISTS (SELECT 1 FROM app_workspaces aw
                   WHERE aw.app_id = a.id AND aw.workspace_id = ?1)
          OR EXISTS (SELECT 1 FROM app_installations ai
                      WHERE ai.github_app_id = a.id AND ai.workspace_id = ?1)) AS installed
    FROM review_runtime_settings s
    JOIN workspaces w ON w.id = s.value AND w.deleted_at IS NULL
    JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                       AND a.scope = 'shared' AND a.status = 'active'
   WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}'
   LIMIT 1`;

/**
 * Whether this workspace may add a repository through the named App. A Free
 * workspace reviews through the platform App: it must exist, be installed
 * here, and be the one the request names. Pro/Unlimited pass and keep the
 * route's own visibility check. Only the plan and the platform row are read —
 * never the full visible set, so an unrelated Apps read cannot block creation.
 */
export async function resolveAddRepositoryApp(
  db: AppsStoreD1,
  workspaceId: string,
  mode: DeploymentMode,
  requestedAppId: string,
): Promise<AddRepositoryAppVerdict> {
  const plan = await resolveWorkspacePlan(db, workspaceId, mode);
  if (!isFreeTierPlan(plan.id)) return { ok: true };
  const platform = await db
    .prepare(PLATFORM_APP_INSTALL_SQL)
    .bind(workspaceId)
    .first<{ id: string; installed: number }>();
  if (platform === null) return { ok: false, reason: "platform_app_unavailable" };
  if (platform.installed !== 1) return { ok: false, reason: "platform_app_not_installed" };
  if (requestedAppId !== platform.id) return { ok: false, reason: "platform_app_required" };
  return { ok: true };
}

/**
 * Choose the default App. EVERY refusal before the write is read from ONE facts
 * row — liveness, plan gate, visibility, share and ownership — in that
 * precedence, so no reason is assembled from two snapshots: a later visible-set
 * read could otherwise answer `app_not_visible` for a workspace that has since
 * gone Free, masking the higher-precedence plan refusal. The guarded UPDATE
 * then states the same facts as conditions, and the batch's trailing statement
 * re-reads them INSIDE the transaction that refused, so a change landing after
 * it cannot rewrite the reason either. `workspace_not_found` stays reserved for
 * a workspace that was genuinely absent when it refused. The success payload is
 * the batch's OWN trailing SELECT, so it is read in the transaction that wrote
 * it: a delete landing after the commit cannot turn a landed write into an
 * error, and a landed write without a row is an invariant violation, named
 * rather than reported as a refusal.
 */
export async function setDefaultApp(
  db: AppsStoreD1,
  input: { workspaceId: string; appId: string; mode: DeploymentMode },
): Promise<DefaultAppOutcome> {
  const { workspaceId, appId, mode } = input;
  const selfHosted = mode === "self-hosted" ? 1 : 0;
  type WriteFacts = {
    official: number;
    app_shared: number;
    app_active: number;
    app_owned: number;
    visible: number;
    plan_open: number;
  };
  const factsStatement = () =>
    db.prepare(DEFAULT_APP_WRITE_FACTS_SQL).bind(workspaceId, appId, selfHosted);

  const facts = await factsStatement().first<WriteFacts>();
  if (facts === null) return { outcome: "workspace_not_found" };
  if (facts.plan_open !== 1) return { outcome: "plan_default_app_fixed" };
  if (facts.visible !== 1) return { outcome: "app_not_visible" };
  if (facts.official === 1 && facts.app_shared !== 1) return { outcome: "official_app_not_shared" };
  if (facts.official === 1 && facts.app_owned !== 1) return { outcome: "official_app_not_owned" };
  if (facts.official === 1 && facts.app_active !== 1) return { outcome: "official_app_disabled" };

  const [write, payload, platform, trailing] = await db.batch([
    db.prepare(SET_DEFAULT_APP_SQL).bind(workspaceId, appId, selfHosted),
    db.prepare(DEFAULT_APP_PAYLOAD_SQL).bind(workspaceId, appId),
    db.prepare(DEFAULT_APP_PLATFORM_SQL).bind(workspaceId),
    factsStatement(),
  ]);
  if ((write?.meta.changes ?? 0) > 0) {
    const app = payload?.results[0] as GithubAppRow | undefined;
    if (app === undefined) return { outcome: "app_row_missing_after_write" };
    const platformRow = platform?.results[0] as (Omit<DefaultAppPlatform, "installed"> & { installed: number }) | undefined;
    const afterFacts = trailing?.results[0] as WriteFacts | undefined;
    return {
      outcome: "ok",
      app,
      official: afterFacts?.official === 1,
      platform:
        platformRow === undefined
          ? null
          : { id: platformRow.id, github_app_id: platformRow.github_app_id, name: platformRow.name,
              slug: platformRow.slug, installed: platformRow.installed === 1 },
    };
  }

  const refusal = trailing?.results[0] as WriteFacts | undefined;
  if (refusal === undefined) return { outcome: "workspace_not_found" };
  if (refusal.plan_open !== 1) return { outcome: "plan_default_app_fixed" };
  if (refusal.visible !== 1) return { outcome: "app_not_visible" };
  if (refusal.official === 1 && refusal.app_shared !== 1) {
    return { outcome: "official_app_not_shared" };
  }
  if (refusal.official === 1 && refusal.app_owned !== 1) {
    return { outcome: "official_app_not_owned" };
  }
  if (refusal.official === 1 && refusal.app_active !== 1) {
    return { outcome: "official_app_disabled" };
  }
  // Every guard the UPDATE states held in the same transaction, so the write
  // must have landed. Reaching here means the statement and this classifier
  // disagree — a bug, never a refusal a caller could act on.
  throw new Error("apps-store: the default-App write changed no row although every guard held");
}

type PullRequestBaseRow = {
  owner: string;
  repo: string;
  pr_number: number;
  title: string | null;
  state: string;
  head_sha: string | null;
  author_login: string | null;
  first_seen_at: string;
  last_seen_at: string;
};

type PullRequestHeadQueryRow = PullRequestBaseRow & { check_min_score: number | null };

export type PullRequestFindingRow = {
  review_finding_id: string;
  finding_id: string;
  severity: string | null;
  title: string | null;
  file_path: string | null;
  line: number | null;
  body: string | null;
  fix: string | null;
  review_round: number;
  state: "open" | "addressed" | "dismissed";
  last_seen_round: number | null;
  resolution_summary: string | null;
};

/** One `reviews` row as the detail face reads it — nullable columns honest. */
export type PullRequestReviewDetailRow = {
  verdict: string;
  model: string | null;
  provider: string | null;
  reviewed_at: string;
  head_sha: string;
  round: number;
  duration_ms: number | null;
  severity_counts: string;
  score: number | null;
  confidence_pct: number | null;
  confidence_tier: string | null;
  calibration_status: string | null;
  dimensions: string | null;
  caps: string | null;
  score_version: string | null;
};

/**
 * One `review_failures` row as the detail face reads it. `error` carries the
 * mechanism detail an operator needs; `error_code`/`track_id` are NULL on rows
 * recorded before 0106, which the UI renders exactly as it always did.
 */
export type PullRequestFailureDetailRow = {
  stage: string;
  error: string;
  message: string | null;
  error_code: string | null;
  track_id: string | null;
  created_at: string;
  token_total: number | null;
  cost_usd: number | null;
  rp: number | null;
};

/**
 * One pending unknown settlement: the paid launch is still `launched` with no
 * outcome, the settlement started and never marked, and its capacity stays held
 * until the lost-reply sweep reaches it. `settlement_eligible_at_ms` is the
 * deadline plus the window — the instant the sweep MAY settle it, never a
 * promise about when it will. A legacy attempt with no frozen deadline carries
 * `deadline_ms: null` and no eligible instant.
 */
export type PendingUnknownSettlement = {
  attempt_id: string;
  observation_code: string;
  observation_message: string;
  observation_cause: string | null;
  launched_at_ms: number | null;
  deadline_ms: number | null;
  settling_ms: number | null;
  settle_ms: number;
  settle_degraded: boolean;
  settlement_eligible_at_ms: number | null;
  capacity_held: boolean;
  inflight_expires_at: string | null;
};

/** The failures page: its records plus, when the window was supplied, the
 * pending settlements that hold this PR's slot. */
export type PullRequestFailuresPage = PullRequestRecordPage<PullRequestFailureDetailRow> & {
  pending?: PendingUnknownSettlement[];
};

/**
 * The detail head: the ledger row plus its newest review (whole row, nullable)
 * — the header's authoritative verdict and attribution — and the D11
 * live-inflight projection. The head read is ONE row plus one lookup, so it
 * carries the review columns alone: the round ordinal/findings tally belong
 * to the paged reviews section.
 */
export type PullRequestHeadRow = PullRequestBaseRow & {
  latest_review:
    | (Omit<PullRequestReviewDetailRow, "round" | "duration_ms" | "severity_counts"> & { round: number | null })
    | null;
  check_min_score: number | null;
  reviewing: PullRequestReviewing;
};

export function parseLatestReview(raw: string | null): PullRequestRow["latest_review"] {
  if (raw === null) return null;
  let parsed: Omit<
    NonNullable<PullRequestRow["latest_review"]>,
    "score" | "confidence_pct" | "confidence_tier" | "calibration_status"
  > & {
    severity_counts?: unknown;
    score?: unknown;
    confidence_pct?: unknown;
    confidence_tier?: unknown;
    calibration_status?: unknown;
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  // Some SQLite builds embed a nested json_object() result as JSON text rather
  // than a typed object; normalize both shapes to one object or null.
  const rawCounts = parsed.severity_counts;
  let severity_counts: NonNullable<PullRequestRow["latest_review"]>["severity_counts"];
  if (typeof rawCounts === "string") {
    try {
      severity_counts = JSON.parse(rawCounts) as NonNullable<PullRequestRow["latest_review"]>["severity_counts"];
    } catch {
      severity_counts = null;
    }
  } else {
    severity_counts = (rawCounts as NonNullable<PullRequestRow["latest_review"]>["severity_counts"]) ?? null;
  }
  const rawScore = parsed.score;
  const score =
    typeof rawScore === "number" && Number.isInteger(rawScore) && rawScore >= 0 && rawScore <= 100 ? rawScore : null;
  const rawConfidencePct = parsed.confidence_pct;
  const confidence_pct =
    typeof rawConfidencePct === "number" &&
    Number.isInteger(rawConfidencePct) &&
    rawConfidencePct >= 0 &&
    rawConfidencePct <= 100
      ? rawConfidencePct
      : null;
  const rawConfidenceTier = parsed.confidence_tier;
  const confidence_tier =
    rawConfidenceTier === "high" || rawConfidenceTier === "medium" || rawConfidenceTier === "low"
      ? rawConfidenceTier
      : null;
  const rawCalibrationStatus = parsed.calibration_status;
  const calibration_status =
    rawCalibrationStatus === "beta" || rawCalibrationStatus === "calibrated" ? rawCalibrationStatus : null;
  return {
    verdict: parsed.verdict,
    reviewed_at: parsed.reviewed_at,
    round: parsed.round ?? null,
    score,
    confidence_pct,
    confidence_tier,
    calibration_status,
    severity_counts,
  };
}

type PullRequestLockRow = {
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  acquired_at: string;
};

function pullRequestKey(owner: string, repo: string, prNumber: number): string {
  return `${owner.toLowerCase()}\u0000${repo.toLowerCase()}\u0000${prNumber}`;
}

function reviewingOf(
  locks: Map<string, PullRequestLockRow> | null,
  owner: string,
  repo: string,
  prNumber: number,
): PullRequestReviewing {
  if (locks === null) return { state: "unknown" };
  const lock = locks.get(pullRequestKey(owner, repo, prNumber));
  return lock === undefined
    ? { state: "none" }
    : { state: "live", head_sha: lock.head_sha, acquired_at: lock.acquired_at };
}

/**
 * The record totals (the detail payload's `counts`), plus the PR's own
 * must-fix tally — the family dot's source, independent of any severity filter
 * or loaded page.
 */
export type PullRequestRecordCounts = {
  findings: number;
  reviews: number;
  failures: number;
  must_fix: number;
};

/** One record section's page request — the route validates the bounds before this.
 * `history` is the failures section's only scope flag: `true` asks for the whole
 * row set (every head plus the headless ones); absent/false means the current head. */
export type PullRequestPageRequest = {
  offset: number;
  limit: number;
  severity?: string | null;
  unclassified?: boolean;
  history?: boolean;
  includeResolved?: boolean;
};

/** One record section's page: the rows plus the total the pager counts against. */
export type PullRequestRecordPage<T> = { items: T[]; total: number };
