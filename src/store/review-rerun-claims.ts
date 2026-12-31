import { REMOTE_OBSERVED_STATES_SQL } from "./check-pair-sql";
import type { D1Like } from "./types";

/**
 * Manual rerun claims (migration 0183): one active claim per PR head, taken
 * before a manual rerun is enqueued so concurrent clicks cannot start two
 * rounds for the same commit. `owner` / `repo` are folded to lower case before
 * binding, matching `review_inflight`'s key convention.
 */

export type ManualRerunClaimInput = {
  id: string;
  appId: string;
  targetId: string;
  workspaceId: string;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  requestedBy: string;
  nowMs: number;
  /** Absolute expiry instant in epoch ms; used when present. */
  expiresMs?: number;
  /** TTL in ms from `nowMs`; used when `expiresMs` is absent. */
  claimTtlMs?: number;
};

export type ManualRerunClaimOutcome =
  | { kind: "claimed"; id: string }
  | { kind: "already_running" };

export type ManualRerunClaimState = "active" | "completed" | "failed" | "superseded";

export type ReleaseManualRerunClaimInput = {
  id: string;
  state: "completed" | "failed" | "superseded";
  nowMs: number;
};

export type ReviewRerunClaimRow = {
  id: string;
  appId: string;
  targetId: string;
  workspaceId: string;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  state: ManualRerunClaimState;
  requestedBy: string;
  createdMs: number;
  updatedMs: number;
  expiresMs: number;
};

export type ReconcileOrphanedManualRerunClaimsInput = {
  nowMs: number;
  limit?: number;
  /** Absolute wall-clock deadline (ms); unexamined claims stay active for the next pass. */
  deadlineMs?: number;
  /** Injectable wall clock for tests; defaults to `Date.now`. */
  clockMs?: () => number;
};

export type ReconcileOrphanedManualRerunClaimsSummary = {
  examined: number;
  released: number;
};

const EXPIRE_STALE_SQL = `
UPDATE review_rerun_claims
   SET state = 'superseded', updated_ms = ?1
 WHERE installation_id = ?2 AND owner = ?3 AND repo = ?4 AND pr_number = ?5
   AND head_sha = ?6 AND state = 'active' AND expires_ms <= ?1
`;

// The live `review_inflight` check and the conditional insert are one
// statement so no inflight acquire can slip between the check and the claim.
const INSERT_CLAIM_SQL = `
INSERT INTO review_rerun_claims
  (id, app_id, target_id, workspace_id, installation_id, owner, repo, pr_number,
   head_sha, state, requested_by, created_ms, updated_ms, expires_ms)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active', ?10, ?11, ?11, ?12
 WHERE NOT EXISTS (
   SELECT 1 FROM review_inflight
    WHERE installation_id = ?5 AND owner = ?6 AND repo = ?7 AND pr_number = ?8
      AND head_sha = ?9 AND expires_at > ?13
 )
ON CONFLICT DO NOTHING
`;

const RELEASE_SQL = `
UPDATE review_rerun_claims
   SET state = ?1, updated_ms = ?2
 WHERE id = ?3 AND state = 'active'
`;

const DELETE_UNENQUEUED_SQL = `
DELETE FROM review_rerun_claims WHERE id = ?1 AND state = 'active'
`;

const FIND_SQL = `
SELECT id, app_id AS appId, target_id AS targetId, workspace_id AS workspaceId,
       installation_id AS installationId, owner, repo, pr_number AS prNumber,
       head_sha AS headSha, state, requested_by AS requestedBy,
       created_ms AS createdMs, updated_ms AS updatedMs, expires_ms AS expiresMs
  FROM review_rerun_claims
 WHERE id = ?1
`;

/**
 * Take the active claim for one PR head. Stale active rows for the same head
 * are expired first; a live `review_inflight` row for the same head, or an
 * already-held active claim, answers `already_running`.
 */
export async function claimManualRerun(
  db: D1Like,
  input: ManualRerunClaimInput,
): Promise<ManualRerunClaimOutcome> {
  const owner = input.owner.toLowerCase();
  const repo = input.repo.toLowerCase();
  const expiresMs =
    input.expiresMs ?? (input.claimTtlMs !== undefined ? input.nowMs + input.claimTtlMs : undefined);
  if (expiresMs === undefined || !Number.isFinite(expiresMs) || expiresMs <= input.nowMs) {
    throw new Error("claimManualRerun: expiresMs or a positive claimTtlMs is required");
  }
  const results = await db.batch([
    db
      .prepare(EXPIRE_STALE_SQL)
      .bind(input.nowMs, input.installationId, owner, repo, input.prNumber, input.headSha),
    db
      .prepare(INSERT_CLAIM_SQL)
      .bind(
        input.id,
        input.appId,
        input.targetId,
        input.workspaceId,
        input.installationId,
        owner,
        repo,
        input.prNumber,
        input.headSha,
        input.requestedBy,
        input.nowMs,
        expiresMs,
        new Date(input.nowMs).toISOString(),
      ),
  ]);
  const insert = results[1];
  return insert !== undefined && insert.meta.changes === 1
    ? { kind: "claimed", id: input.id }
    : { kind: "already_running" };
}

/** Transition an active claim to a terminal state; returns false if it was not active. */
export async function releaseManualRerunClaim(
  db: D1Like,
  input: ReleaseManualRerunClaimInput,
): Promise<boolean> {
  const result = await db
    .prepare(RELEASE_SQL)
    .bind(input.state, input.nowMs, input.id)
    .run();
  return result.meta.changes > 0;
}

/** Delete a claim whose enqueue failed or was refused; only an active claim can be deleted. */
export async function deleteUnenqueuedManualRerunClaim(db: D1Like, id: string): Promise<boolean> {
  const result = await db.prepare(DELETE_UNENQUEUED_SQL).bind(id).run();
  return result.meta.changes > 0;
}

export async function findReviewRerunClaim(
  db: D1Like,
  id: string,
): Promise<ReviewRerunClaimRow | null> {
  return db.prepare(FIND_SQL).bind(id).first<ReviewRerunClaimRow>();
}

const DEFAULT_RECONCILE_LIMIT = 50;
const MAX_RECONCILE_LIMIT = 50;

const LIST_ACTIVE_CLAIMS_SQL = `
SELECT id, app_id AS appId, target_id AS targetId, workspace_id AS workspaceId,
       installation_id AS installationId, owner, repo, pr_number AS prNumber,
       head_sha AS headSha, state, requested_by AS requestedBy,
       created_ms AS createdMs, updated_ms AS updatedMs, expires_ms AS expiresMs
  FROM review_rerun_claims
 WHERE state = 'active' AND created_ms <= ?2
 ORDER BY created_ms ASC, id ASC
 LIMIT ?1
`;

const REVIEW_FOR_RERUN_SQL = `
SELECT 1 AS present FROM reviews WHERE rerun_request_id = ?1 LIMIT 1
`;

const TERMINAL_MANUAL_CHECK_SQL = `
SELECT desired
  FROM review_checks
 WHERE app_id = ?1 AND installation_id = ?2
   AND LOWER(owner) = ?3 AND LOWER(repo) = ?4
   AND pr_number = ?5 AND head_sha = ?6
   AND triggered_by = 'manual_rerun'
   AND terminal_ms IS NOT NULL
   AND recovery_state IN (${REMOTE_OBSERVED_STATES_SQL})
   AND desired <> 'in_progress'
   AND substr(attempt_key, -length(?7)) = ?7
 ORDER BY terminal_ms DESC, generation DESC, id DESC
 LIMIT 1
`;

const FAILURES_FOR_HEAD_SQL = `
SELECT created_at AS createdAt
  FROM review_failures
 WHERE target_id = ?1 AND installation_id = ?2
   AND LOWER(owner) = ?3 AND LOWER(repo) = ?4
   AND pr_number = ?5 AND head_sha = ?6
`;

const LIVE_INFLIGHT_FOR_HEAD_SQL = `
SELECT 1 AS present
  FROM review_inflight
 WHERE installation_id = ?1 AND LOWER(owner) = ?2 AND LOWER(repo) = ?3
   AND pr_number = ?4 AND head_sha = ?5 AND expires_at > ?6
 LIMIT 1
`;

function parseFailureCreatedAtMs(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Number.NaN;
  const iso = trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed;
  const withZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  return Date.parse(withZone);
}

function claimStateForCheckDesired(desired: string): "completed" | "failed" | "superseded" | null {
  switch (desired) {
    case "success":
      return "completed";
    case "failure":
      return "failed";
    case "neutral":
      return "superseded";
    default:
      return null;
  }
}

async function claimTerminalState(
  db: D1Like,
  claim: ReviewRerunClaimRow,
  nowMs: number,
  nowIso: string,
): Promise<"completed" | "failed" | "superseded" | null> {
  if (claim.expiresMs <= nowMs) return "superseded";
  const reviewed = await db.prepare(REVIEW_FOR_RERUN_SQL).bind(claim.id).first<{ present: number }>();
  if (reviewed !== null) return "completed";
  const check = await db
    .prepare(TERMINAL_MANUAL_CHECK_SQL)
    .bind(
      claim.appId,
      claim.installationId,
      claim.owner,
      claim.repo,
      claim.prNumber,
      claim.headSha,
      `#manual:${claim.id}`,
    )
    .first<{ desired: string }>();
  if (check !== null) {
    const state = claimStateForCheckDesired(check.desired);
    if (state !== null) return state;
  }
  const { results: failures } = await db
    .prepare(FAILURES_FOR_HEAD_SQL)
    .bind(claim.targetId, claim.installationId, claim.owner, claim.repo, claim.prNumber, claim.headSha)
    .all<{ createdAt: string }>();
  const claimSecondMs = Math.floor(claim.createdMs / 1000) * 1000;
  const failedAfterClaim = failures.some((row) => {
    const at = parseFailureCreatedAtMs(row.createdAt);
    return Number.isFinite(at) && at >= claimSecondMs;
  });
  if (!failedAfterClaim) return null;
  const inflight = await db
    .prepare(LIVE_INFLIGHT_FOR_HEAD_SQL)
    .bind(claim.installationId, claim.owner, claim.repo, claim.prNumber, claim.headSha, nowIso)
    .first<{ present: number }>();
  return inflight === null ? "failed" : null;
}

/**
 * Deterministically release active manual rerun claims whose terminal outcome
 * is already recorded in D1 (or whose TTL has passed). Bounded by `limit`
 * (default and cap 50), ordered by creation time then id; `deadlineMs` stops
 * the pass before any further claim (or the initial read) once wall-clock
 * time is spent. Claims not reached stay active for the next pass.
 */
export async function reconcileOrphanedManualRerunClaims(
  db: D1Like,
  input: ReconcileOrphanedManualRerunClaimsInput,
): Promise<ReconcileOrphanedManualRerunClaimsSummary> {
  const requested = input.limit ?? DEFAULT_RECONCILE_LIMIT;
  if (!Number.isFinite(requested) || requested <= 0) return { examined: 0, released: 0 };
  const limit = Math.min(Math.floor(requested), MAX_RECONCILE_LIMIT);
  const clockMs = input.clockMs ?? Date.now;
  if (input.deadlineMs !== undefined && clockMs() >= input.deadlineMs) {
    return { examined: 0, released: 0 };
  }
  const { results: claims } = await db
    .prepare(LIST_ACTIVE_CLAIMS_SQL)
    .bind(limit, input.nowMs)
    .all<ReviewRerunClaimRow>();
  const nowIso = new Date(input.nowMs).toISOString();
  let examined = 0;
  let released = 0;
  for (const claim of claims) {
    if (input.deadlineMs !== undefined && clockMs() >= input.deadlineMs) break;
    examined += 1;
    const state = await claimTerminalState(db, claim, input.nowMs, nowIso);
    if (state === null) continue;
    if (await releaseManualRerunClaim(db, { id: claim.id, state, nowMs: input.nowMs })) released += 1;
  }
  return { examined, released };
}
