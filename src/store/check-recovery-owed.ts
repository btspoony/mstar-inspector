import type { D1Like } from "./types";

/**
 * Why an accepted trigger still owes its Check (§7.2). Each cause is a distinct
 * operational fact: no adapter is a credential/routing outage, `create-failed`
 * proves no remote run exists, `create-uncertain` may have created one,
 * `head-unresolved` means the accepted trigger's checkout never determined a
 * commit, `link-failed` means the Check handoff write faulted, and the
 * remaining causes mean the publication side could not give the Check an
 * answer, so M7 must conclude it from the linked proof.
 */
export type CheckRecoveryOwedCause =
  | "no-adapter"
  | "create-failed"
  | "create-uncertain"
  | "store-fault"
  | "coalesced"
  | "refused"
  | "head-unresolved"
  | "link-failed";

export type CheckRecoveryOwedCreateState = "not-sent" | "sending" | "known" | "unknown";

export type CheckRecoveryOwedRow = {
  id: string;
  /** Null until the exact publication is knowable (a null-head accepted trigger). */
  publicationId: string | null;
  triggerId: string;
  appId: string;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  /** Null until the PR head is knowable; the lane never guesses a commit. */
  headSha: string | null;
  triggeredBy: string;
  action: string;
  cause: CheckRecoveryOwedCause;
  createState: CheckRecoveryOwedCreateState;
  checkAttemptId: string | null;
  alert: string;
  attempts: number;
  nextAttemptMs: number;
};

type RawOwedRow = {
  id: string;
  publication_id: string | null;
  trigger_id: string;
  app_id: string;
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string | null;
  triggered_by: string;
  action: string;
  cause: CheckRecoveryOwedCause;
  create_state: CheckRecoveryOwedCreateState;
  check_attempt_id: string | null;
  alert: string;
  attempts: number;
  next_attempt_ms: number;
};

function toRow(raw: RawOwedRow): CheckRecoveryOwedRow {
  return {
    id: raw.id,
    publicationId: raw.publication_id,
    triggerId: raw.trigger_id,
    appId: raw.app_id,
    installationId: raw.installation_id,
    owner: raw.owner,
    repo: raw.repo,
    prNumber: raw.pr_number,
    headSha: raw.head_sha,
    triggeredBy: raw.triggered_by,
    action: raw.action,
    cause: raw.cause,
    createState: raw.create_state,
    checkAttemptId: raw.check_attempt_id,
    alert: raw.alert,
    attempts: raw.attempts,
    nextAttemptMs: raw.next_attempt_ms,
  };
}

const SELECT_COLUMNS = `id, publication_id, trigger_id, app_id, installation_id, owner, repo,
  pr_number, head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
  attempts, next_attempt_ms`;

/** The one stable row id: a trigger is unique per App, even before its publication is known. */
export function checkRecoveryOwedId(appId: string, triggerId: string): string {
  return `${appId}:${triggerId}`;
}

/**
 * Persist the obligation an accepted trigger still carries for its Check. One
 * row per (App, trigger): a redelivery updates the observed cause and alert but
 * can never clear a `known` create state, overwrite an already known exact
 * target, or resurrect a resolved row. Returns whether a row is now unresolved.
 */
export async function recordCheckRecoveryOwed(
  db: D1Like,
  input: {
    publicationId: string | null;
    triggerId: string;
    appId: string;
    installationId: number;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string | null;
    triggeredBy: string;
    action: string;
    cause: CheckRecoveryOwedCause;
    createState: CheckRecoveryOwedCreateState;
    checkAttemptId?: string | null;
    alert: string;
    nowMs: number;
    nextAttemptMs: number;
  },
): Promise<boolean> {
  const written = await db
    .prepare(
      `INSERT INTO check_recovery_owed
         (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
          head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
          attempts, next_attempt_ms, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(app_id, trigger_id) DO UPDATE SET
         publication_id = COALESCE(check_recovery_owed.publication_id, excluded.publication_id),
         head_sha = COALESCE(check_recovery_owed.head_sha, excluded.head_sha),
         cause = excluded.cause,
         create_state = CASE WHEN check_recovery_owed.create_state = 'known'
                             THEN 'known' ELSE excluded.create_state END,
         check_attempt_id = COALESCE(excluded.check_attempt_id, check_recovery_owed.check_attempt_id),
         alert = excluded.alert,
         next_attempt_ms = excluded.next_attempt_ms,
         updated_ms = excluded.updated_ms
       WHERE check_recovery_owed.resolved_ms IS NULL`,
    )
    .bind(
      checkRecoveryOwedId(input.appId, input.triggerId),
      input.publicationId,
      input.triggerId,
      input.appId,
      input.installationId,
      input.owner,
      input.repo,
      input.prNumber,
      input.headSha,
      input.triggeredBy,
      input.action,
      input.cause,
      input.createState,
      input.checkAttemptId ?? null,
      input.alert,
      input.nextAttemptMs,
      input.nowMs,
      input.nowMs,
    )
    .run();
  return written.meta.changes === 1;
}

export async function readCheckRecoveryOwed(
  db: D1Like,
  publicationId: string | null,
  triggerId: string,
): Promise<CheckRecoveryOwedRow | null> {
  const raw = await db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM check_recovery_owed
        WHERE publication_id IS ? AND trigger_id = ? AND resolved_ms IS NULL`,
    )
    .bind(publicationId, triggerId)
    .first<RawOwedRow>();
  return raw === null ? null : toRow(raw);
}

/** Read one unresolved row by its stable id (the handoff compatibility check). */
export async function readCheckRecoveryOwedById(
  db: D1Like,
  id: string,
): Promise<CheckRecoveryOwedRow | null> {
  const raw = await db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM check_recovery_owed WHERE id = ? AND resolved_ms IS NULL`)
    .bind(id)
    .first<RawOwedRow>();
  return raw === null ? null : toRow(raw);
}

/** The bounded M7 lane: unresolved rows whose next attempt is due. */
export async function listCheckRecoveryOwed(
  db: D1Like,
  nowMs: number,
  limit: number,
): Promise<CheckRecoveryOwedRow[]> {
  const raw = await db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM check_recovery_owed
        WHERE resolved_ms IS NULL AND next_attempt_ms <= ?
        ORDER BY attempts, next_attempt_ms, created_ms, id
        LIMIT ?`,
    )
    .bind(nowMs, limit)
    .all<RawOwedRow>();
  return raw.results.map(toRow);
}

/**
 * Fill in the exact target once it is knowable. Never overwrites a target that
 * is already recorded: a later observation is evidence, a guess is not.
 */
export async function upgradeCheckRecoveryOwedTarget(
  db: D1Like,
  id: string,
  input: { publicationId: string; headSha: string; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET publication_id = COALESCE(publication_id, ?),
              head_sha = COALESCE(head_sha, ?),
              updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(input.publicationId, input.headSha, input.nowMs, id)
    .run();
  return written.meta.changes === 1;
}

/**
 * Persist THIS obligation's Check identity BEFORE the remote create. A crash
 * between create/link/release and the debt resolution then replays this exact
 * row (including its terminal result) instead of minting a second run.
 */
export async function bindCheckRecoveryOwedCheckAttempt(
  db: D1Like,
  id: string,
  input: {
    checkAttemptId: string;
    publicationId?: string | null;
    headSha?: string | null;
    nowMs: number;
  },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET check_attempt_id = ?,
              create_state = CASE WHEN create_state = 'known' THEN 'known' ELSE 'sending' END,
              publication_id = COALESCE(publication_id, ?),
              head_sha = COALESCE(head_sha, ?),
              updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(
      input.checkAttemptId,
      input.publicationId ?? null,
      input.headSha ?? null,
      input.nowMs,
      id,
    )
    .run();
  return written.meta.changes === 1;
}

/**
 * Record one reconciliation attempt. A `known` create state is sticky: a later
 * uncertain observation must not make an existing Check look absent.
 */
export async function markCheckRecoveryOwedAttempt(
  db: D1Like,
  id: string,
  input: {
    createState: CheckRecoveryOwedCreateState;
    checkAttemptId?: string | null;
    alert: string;
    nextAttemptMs: number;
    nowMs: number;
  },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET attempts = attempts + 1,
              create_state = CASE WHEN create_state = 'known' THEN 'known' ELSE ? END,
              check_attempt_id = COALESCE(?, check_attempt_id),
              alert = ?, next_attempt_ms = ?, updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(
      input.createState,
      input.checkAttemptId ?? null,
      input.alert,
      input.nextAttemptMs,
      input.nowMs,
      id,
    )
    .run();
  return written.meta.changes === 1;
}

/**
 * The obligation is discharged. `checkAttemptId` is stamped when this call is
 * the one that created or adopted the Check, so a later pass reads it back
 * instead of creating a second run.
 */
export async function resolveCheckRecoveryOwed(
  db: D1Like,
  id: string,
  checkAttemptId: string | null,
  nowMs: number,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET resolved_ms = ?, check_attempt_id = COALESCE(?, check_attempt_id), updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(nowMs, checkAttemptId, nowMs, id)
    .run();
  return written.meta.changes === 1;
}

/**
 * The recorded Check cannot answer this obligation (its row is gone). Clear it
 * so the next pass mints a new generation, and keep the debt due: a broken
 * link is not a discharge.
 */
export async function releaseCheckRecoveryOwedAttempt(
  db: D1Like,
  id: string,
  input: { alert: string; nextAttemptMs: number; nowMs: number },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET attempts = attempts + 1,
              create_state = 'not-sent',
              check_attempt_id = NULL,
              alert = ?, next_attempt_ms = ?, updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(input.alert, input.nextAttemptMs, input.nowMs, id)
    .run();
  return written.meta.changes === 1;
}

/**
 * Record what a trigger-action retry observed, including its new cause. Used by
 * M7 to execute the persisted re-arm after a store fault instead of treating
 * the failed handoff as a completed one.
 */
export async function recordCheckRecoveryOwedRetry(
  db: D1Like,
  id: string,
  input: {
    cause: CheckRecoveryOwedCause;
    createState?: CheckRecoveryOwedCreateState;
    checkAttemptId?: string | null;
    alert: string;
    nextAttemptMs: number;
    nowMs: number;
  },
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE check_recovery_owed
          SET attempts = attempts + 1,
              cause = ?,
              create_state = CASE WHEN create_state = 'known' THEN 'known' ELSE ? END,
              check_attempt_id = COALESCE(?, check_attempt_id),
              alert = ?, next_attempt_ms = ?, updated_ms = ?
        WHERE id = ? AND resolved_ms IS NULL`,
    )
    .bind(
      input.cause,
      input.createState ?? "not-sent",
      input.checkAttemptId ?? null,
      input.alert,
      input.nextAttemptMs,
      input.nowMs,
      id,
    )
    .run();
  return written.meta.changes === 1;
}
