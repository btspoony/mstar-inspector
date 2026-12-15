import { remoteObservedCheckPairSql } from "./check-pair-sql";
import type { D1Like, D1StatementLike } from "./types";

/**
 * The per-PR identity plus the tenant the caps are counted against. `owner` /
 * `repo` are accepted in any case: the store folds them to lower case before
 * binding (GitHub is case-insensitive, the row's PRIMARY KEY is not).
 */
export type InflightKey = {
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  workspace_id: string;
};

/** Why an acquire refused (spec §1.3). `error` = storage failure, always refused. */
export type InflightRefusal = "pr-held" | "system-cap" | "workspace-cap" | "error";

/**
 * Why an `error` refusal happened. Both answers stay fail-closed; the
 * distinction is what the operator needs, because a dead D1 binding and a
 * capacity released between the two statements are the same refusal code but
 * not the same problem.
 */
export type InflightErrorCause =
  | { kind: "fault"; detail: string }
  | { kind: "released-between-statements" };

export type InflightAcquireResult =
  | { ok: true }
  | { ok: false; reason: "system-cap" | "workspace-cap" }
  | {
      ok: false;
      reason: "pr-held";
      heldHeadSha: string;
      heldAttemptId: string;
      heldExpired: boolean;
      heldGeneration: number | null;
    }
  | { ok: false; reason: "error"; cause: InflightErrorCause };

/** The operator-facing text of an `error` refusal (log field, drop row). */
export function describeInflightError(cause: InflightErrorCause): string {
  return cause.kind === "fault"
    ? `fault: ${cause.detail}`
    : "capacity released between statements — no listed refusal reason applies";
}

export type AcquireInflightOptions = {
  systemCap: number;
  workspaceCap: number;
  attemptId: string;
  ttlSeconds: number;
  headSha: string | null;
  now: string;
  priorStopped?: { attemptId: string };
  generation?: number;
  workspaceCushion?: number;
};

/** A holder attempt's generation from its handoff row; NULL when absent or non-integer. */
function heldGenerationSql(attemptExpr: string): string {
  return `(SELECT CASE WHEN json_type(h.payload_json, '$.generation') = 'integer'
          THEN json_extract(h.payload_json, '$.generation') END
          FROM review_attempt_handoffs h WHERE h.attempt_id = ${attemptExpr})`;
}

/**
 * The paid state nothing observed: the launch row is still `launched` with no
 * outcome. `alias` names a relation carrying `attempt_id`; capacity and the
 * pending-settlement projection select by this one predicate.
 */
export function pendingUnknownPredicate(alias: string): string {
  return `EXISTS (SELECT 1 FROM review_launches l
           WHERE l.attempt_id = ${alias}.attempt_id
             AND l.state = 'launched' AND l.result_outcome IS NULL)`;
}

/** Whether the attempt behind `r` holds capacity with nothing observed. */
export const PAID_STATE_UNKNOWN = pendingUnknownPredicate("r");

/**
 * The hard stop a frozen deadline can prove: the deadline elapsed AND the
 * attempt's Check concluded under remote observation. Shared by
 * `readPriorHardStop` and the takeover guard so the two cannot drift. A
 * deadline alone is never a stop — only when a probe is due.
 */
export function priorHardStopSql(alias: string, nowBind: string): string {
  return `EXISTS (SELECT 1 FROM review_attempt_handoffs h
           WHERE h.attempt_id = ${alias}.attempt_id
             AND h.deadline_ms IS NOT NULL AND h.deadline_ms <= ${nowBind})
  AND ${remoteObservedCheckPairSql(alias)}`;
}

/**
 * Whether the prior attempt's hard stop is proven at `nowMs`. A failed read is
 * not a state: it answers `false`, so the probe stays not due and the guard
 * stays.
 */
export async function readPriorHardStop(db: D1Like, priorAttemptId: string, nowMs: number): Promise<boolean> {
  try {
    // Outer alias differs from the fragment's inner `h`, which would otherwise
    // shadow it and make the deadline conjunct match ANY attempt's handoff.
    const row = await db
      .prepare(
        `SELECT 1 FROM review_attempt_handoffs p
          WHERE p.attempt_id = ?1 AND ${priorHardStopSql("p", "?2")}`,
      )
      .bind(priorAttemptId, nowMs)
      .first<Record<string, unknown>>();
    return row !== null;
  } catch {
    return false;
  }
}

/** Whether this row still counts against the caps — see `docs/specs/architecture/review-budget.md` § Where it lives. */
const HOLDS_CAP_SQL = `(r.expires_at > ? OR ${PAID_STATE_UNKNOWN}
          OR (r.expires_at <= ? AND EXISTS (
                SELECT 1 FROM review_launches l
                 WHERE l.attempt_id = r.attempt_id
                   AND l.activated_ms IS NOT NULL
                   AND l.revoked_ms IS NULL
                   AND (l.result_outcome IS NULL OR l.result_outcome = 'persisted'))))`;

const ACQUIRE_SQL = `
INSERT INTO review_inflight
  (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
WHERE (SELECT COUNT(*) FROM review_inflight r
        WHERE ${HOLDS_CAP_SQL}) < ?
  AND (SELECT COUNT(*) FROM review_inflight r
        WHERE r.workspace_id = ? AND ${HOLDS_CAP_SQL}) < (
          ? + CASE WHEN ${heldGenerationSql(
            `(SELECT ri.attempt_id FROM review_inflight ri
               WHERE ri.installation_id = ? AND ri.owner = ? AND ri.repo = ? AND ri.pr_number = ?)`,
          )} < ? THEN ? ELSE 0 END
        )
ON CONFLICT (installation_id, owner, repo, pr_number) DO UPDATE SET
  workspace_id = excluded.workspace_id,
  attempt_id   = excluded.attempt_id,
  head_sha     = excluded.head_sha,
  acquired_at  = excluded.acquired_at,
  expires_at   = excluded.expires_at
WHERE (
       review_inflight.expires_at <= ?
       AND NOT ${pendingUnknownPredicate("review_inflight")}
       AND (review_inflight.attempt_id = ?
            OR (review_inflight.attempt_id = ?
                AND NOT EXISTS (SELECT 1 FROM review_launches l
                                 WHERE l.attempt_id = review_inflight.attempt_id
                                   AND l.revoked_ms IS NULL)))
      )
   OR (
       review_inflight.attempt_id = ?
       AND NOT EXISTS (SELECT 1 FROM review_launches l
                        WHERE l.attempt_id = review_inflight.attempt_id
                          AND l.revoked_ms IS NULL)
       AND ${priorHardStopSql("review_inflight", "?")}
      )
   OR (
       review_inflight.attempt_id <> ?
       AND ${heldGenerationSql("review_inflight.attempt_id")} < ?
      )
`;

const REFUSAL_SQL = `
SELECT
  (SELECT COUNT(*) FROM review_inflight r
    WHERE r.installation_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?
      AND (r.expires_at > ? OR ${PAID_STATE_UNKNOWN})) AS held,
  (SELECT r.head_sha FROM review_inflight r
    WHERE r.installation_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?) AS held_head_sha,
  (SELECT COUNT(*) FROM review_inflight r WHERE ${HOLDS_CAP_SQL}) AS total,
  (SELECT COUNT(*) FROM review_inflight r
    WHERE r.workspace_id = ? AND ${HOLDS_CAP_SQL}) AS workspace_total,
  (SELECT r.attempt_id FROM review_inflight r
    WHERE r.installation_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?) AS held_attempt_id,
  (SELECT r.expires_at FROM review_inflight r
    WHERE r.installation_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?) AS held_expires_at,
  ${heldGenerationSql(
    `(SELECT r.attempt_id FROM review_inflight r
       WHERE r.installation_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?)`,
  )} AS held_generation
`;

const RELEASE_SQL = `
DELETE FROM review_inflight
WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND attempt_id = ?
`;

/**
 * Where the previous purge stopped: the last (expires_at, key) it inspected.
 * A passing sweep deletes nothing, so the rotation — not deletion — is what
 * makes progress past a protected prefix.
 */
const PRUNE_CURSOR_SQL = `
  SELECT expires_at, installation_id, owner, repo, pr_number
    FROM inflight_prune_cursor
   WHERE id = 1
`;

/**
 * The next bounded slice of expired candidates: everything after the cursor,
 * then the wrap-around prefix, capped at the configured limit. Both ORDER BY
 * terms are served by `idx_review_inflight_prune`, so the seek starts where the
 * last sweep stopped instead of rescanning the protected prefix.
 *
 * The slice is chosen WITHOUT the stop-proof guards: a slice bounded by the
 * deletable set could never pass a prefix larger than the cap. The guards run
 * in {@link PRUNE_DELETE_SQL} instead, where they still decide every deletion.
 * Binds: `now`, cursor (5 values), limit.
 */
const PRUNE_CANDIDATES_SQL = `
  WITH after AS (
    SELECT rowid, expires_at, installation_id, owner, repo, pr_number
      FROM review_inflight
     WHERE expires_at <= ?1
       AND (expires_at, installation_id, owner, repo, pr_number) > (?2, ?3, ?4, ?5, ?6)
     ORDER BY expires_at, installation_id, owner, repo, pr_number
     LIMIT ?7
  ), head AS (
    SELECT rowid, expires_at, installation_id, owner, repo, pr_number
      FROM review_inflight
     WHERE expires_at <= ?1
       AND (expires_at, installation_id, owner, repo, pr_number) <= (?2, ?3, ?4, ?5, ?6)
     ORDER BY expires_at, installation_id, owner, repo, pr_number
     LIMIT ?7 - (SELECT COUNT(*) FROM after)
  )
  SELECT rowid, expires_at, installation_id, owner, repo, pr_number FROM after
  UNION ALL
  SELECT rowid, expires_at, installation_id, owner, repo, pr_number FROM head
`;

/**
 * Delete the inspected candidates that hold NOTHING: the row's lease passed,
 * its attempt has no unobserved paid launch (`PAID_STATE_UNKNOWN`), and no
 * unrevoked launch lock remains. Those two facts are the container's stop proof,
 * so a row carrying either one stays — deleting it would delete the evidence a
 * successor's stop-proof refusal is answered from. The guards are re-evaluated
 * HERE, after selection, so a row that became protected in between survives.
 * The lease is re-checked for the same reason: `ACQUIRE_SQL` renews a row in
 * place, so a takeover between selection and this batch must keep it.
 * Binds: the selected rowids, then the sweep's `now`.
 */
const PRUNE_DELETE_SQL = `
DELETE FROM review_inflight
 WHERE rowid IN (SELECT value FROM json_each(?1))
   AND expires_at <= ?2
   AND NOT ${pendingUnknownPredicate("review_inflight")}
   AND NOT EXISTS (SELECT 1 FROM review_launches l
                    WHERE l.attempt_id = review_inflight.attempt_id AND l.revoked_ms IS NULL)
`;

const PRUNE_CURSOR_UPSERT_SQL = `
INSERT INTO inflight_prune_cursor (id, expires_at, installation_id, owner, repo, pr_number)
VALUES (1, ?1, ?2, ?3, ?4, ?5)
ON CONFLICT (id) DO UPDATE SET
  expires_at = excluded.expires_at,
  installation_id = excluded.installation_id,
  owner = excluded.owner,
  repo = excluded.repo,
  pr_number = excluded.pr_number
`;

type PruneCursor = {
  expires_at: string;
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
};

type PruneCandidate = PruneCursor & { rowid: number };

function isoInstant(ms: number): string {
  return new Date(ms).toISOString();
}

function normalizeKey(key: InflightKey): InflightKey {
  return { ...key, owner: key.owner.toLowerCase(), repo: key.repo.toLowerCase() };
}

export async function acquireInflight(
  db: D1Like,
  rawKey: InflightKey,
  opts: AcquireInflightOptions,
): Promise<InflightAcquireResult> {
  const key = normalizeKey(rawKey);
  try {
    const nowMs = Date.parse(opts.now);
    const ttlMs = opts.ttlSeconds * 1000;
    if (!Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      return {
        ok: false,
        reason: "error",
        cause: { kind: "fault", detail: "malformed now or non-positive/non-finite TTL" },
      };
    }
    const now = isoInstant(nowMs);
    const expiresAt = isoInstant(nowMs + ttlMs);
    const acquire = db
      .prepare(ACQUIRE_SQL)
      .bind(
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        key.workspace_id,
        opts.attemptId,
        opts.headSha ?? "",
        now,
        expiresAt,
        now,
        now,
        opts.systemCap,
        key.workspace_id,
        now,
        now,
        opts.workspaceCap,
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        opts.generation ?? null,
        opts.workspaceCushion ?? 0,
        now,
        opts.attemptId,
        opts.priorStopped?.attemptId ?? "",
        opts.priorStopped?.attemptId ?? "",
        nowMs,
        opts.attemptId,
        opts.generation ?? null,
      );
    const written = await acquire.run();
    if (written.meta.changes === 1) return { ok: true };

    const row = await db
      .prepare(REFUSAL_SQL)
      .bind(
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        now,
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        now,
        now,
        key.workspace_id,
        now,
        now,
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
        key.installation_id,
        key.owner,
        key.repo,
        key.pr_number,
      )
      .first<{
        held: number;
        held_head_sha: string | null;
        total: number;
        workspace_total: number;
        held_attempt_id: string | null;
        held_expires_at: string | null;
        held_generation: number | null;
      }>();
    if (row === null) {
      return { ok: false, reason: "error", cause: { kind: "fault", detail: "refusal read returned no row" } };
    }
    if (row.held > 0 || row.held_attempt_id !== null) {
      return {
        ok: false,
        reason: "pr-held",
        heldHeadSha: row.held_head_sha ?? "",
        heldAttemptId: row.held_attempt_id ?? "",
        heldExpired: row.held_expires_at !== null && Date.parse(row.held_expires_at) <= nowMs,
        heldGeneration: row.held_generation,
      };
    }
    if (row.total >= opts.systemCap) return { ok: false, reason: "system-cap" };
    if (row.workspace_total >= opts.workspaceCap) return { ok: false, reason: "workspace-cap" };
    return { ok: false, reason: "error", cause: { kind: "released-between-statements" } };
  } catch (err) {
    return {
      ok: false,
      reason: "error",
      cause: { kind: "fault", detail: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Extend the lease of the row THIS attempt wrote (scoped by `attempt_id`, so a
 * newer owner's row is never touched). Needed when the attempt ends up
 * executing under a LATER settled instant than the candidate its admission was
 * sized from: the lease and the attempt's hard stop must cover one value.
 * Monotonic — an already-longer row is left alone, so a replay never shortens a
 * lease.
 */
export async function extendInflightTtl(
  db: D1Like,
  rawKey: InflightKey,
  attemptId: string,
  ttlSeconds: number,
): Promise<void> {
  const key = normalizeKey(rawKey);
  const nowMs = Date.now();
  const expiresAt = isoInstant(nowMs + ttlSeconds * 1000);
  await db
    .prepare(
      `UPDATE review_inflight SET expires_at = ?
        WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND attempt_id = ?
          AND expires_at < ?`,
    )
    .bind(expiresAt, key.installation_id, key.owner, key.repo, key.pr_number, attemptId, expiresAt)
    .run();
}

/**
 * End this attempt's lease as part of the settlement that recorded its outcome:
 * the release shortens `expires_at` to now, so the row stops counting against
 * the caps at once instead of holding a slot until a TTL nobody will shorten.
 *
 * The row is NOT deleted. It still records who held the PR, so a successor on
 * the same pull request reaches the ordinary `pr-held` refusal and must provide
 * the container's stop proof before it takes over — the same guard the cleanup's
 * own `releaseInflight` removes along with the row.
 *
 * `extraGuard` is the caller's own precondition on `?1` (the attempt); the
 * release batch passes its launch condition, so a row whose launch was
 * terminalized another way keeps its full lease.
 */
export function expireInflightStatement(
  db: D1Like,
  key: Pick<InflightKey, "installation_id" | "owner" | "repo" | "pr_number">,
  attemptId: string,
  nowMs: number,
  extraGuard = "",
): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_inflight SET expires_at = ?2
        WHERE attempt_id = ?1 AND installation_id = ?3 AND owner = ?4 AND repo = ?5 AND pr_number = ?6
          ${extraGuard === "" ? "" : `AND ${extraGuard}`}`,
    )
    .bind(attemptId, isoInstant(nowMs), key.installation_id, key.owner.toLowerCase(), key.repo.toLowerCase(), key.pr_number);
}

/**
 * Release this attempt's row (spec §1.4). Scoped by `attempt_id`, so the
 * previous attempt can never delete a row a newer attempt reclaimed. A
 * storage failure propagates: the row still expires by TTL, and the caller's
 * `finally` owns the warn.
 */
export async function releaseInflight(
  db: D1Like,
  rawKey: InflightKey,
  attemptId: string,
): Promise<void> {
  const key = normalizeKey(rawKey);
  await db
    .prepare(RELEASE_SQL)
    .bind(key.installation_id, key.owner, key.repo, key.pr_number, attemptId)
    .run();
}

/**
 * Inspect at most `limit` expired leases and delete those nothing holds any
 * more (see {@link PRUNE_CANDIDATES_SQL} / {@link PRUNE_DELETE_SQL}). The
 * settlement path only SHORTENS `expires_at`, so this is what keeps
 * `review_inflight` from growing with rows no cap will ever release again.
 *
 * The slice rotates on its own cursor, so a protected prefix costs one
 * inspection pass per rotation rather than one per sweep. Returns the driver's
 * real `meta.changes` for the delete.
 */
export async function pruneExpiredInflight(db: D1Like, nowMs: number, limit: number): Promise<number> {
  if (limit <= 0) return 0;
  const cursor = await db.prepare(PRUNE_CURSOR_SQL).first<PruneCursor>();
  const candidates = await db
    .prepare(PRUNE_CANDIDATES_SQL)
    .bind(
      isoInstant(nowMs),
      cursor?.expires_at ?? "",
      cursor?.installation_id ?? -1,
      cursor?.owner ?? "",
      cursor?.repo ?? "",
      cursor?.pr_number ?? -1,
      limit,
    )
    .all<PruneCandidate>();
  const rows = candidates.results;
  if (rows.length === 0) return 0;
  const last = rows[rows.length - 1]!;
  const [deleted] = await db.batch([
    db.prepare(PRUNE_DELETE_SQL).bind(JSON.stringify(rows.map((row) => row.rowid)), isoInstant(nowMs)),
    db
      .prepare(PRUNE_CURSOR_UPSERT_SQL)
      .bind(last.expires_at, last.installation_id, last.owner, last.repo, last.pr_number),
  ]);
  return deleted!.meta.changes;
}
