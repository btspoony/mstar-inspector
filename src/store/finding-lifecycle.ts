
import type { Assessment, Coverage, OriginalFinding, RecheckTarget, ThreadSnapshot } from "../../packages/shared/src/recheck-wire";
import { ASSESSMENT_TARGET_CAP } from "../../packages/shared/src/recheck-wire";
import type { ReviewCoverage } from "../../packages/shared/src/coverage-wire";
import { createArtifactStore, type ReviewArtifactDoc } from "./artifact-store";
import { settlementOpenSql } from "./review-route-store";
import type {
  D1BatchResult,
  D1Like,
  D1StatementLike,
  ReviewFindingRow,
  ReviewPublicationRow,
} from "./types";

/** The authenticated routing scope (spec §7.0) — wire copy lives in the
 *  recheck contract; re-exported here as the store's scope vocabulary. */
export type { Scope } from "../../packages/shared/src/recheck-wire";
import type { Scope } from "../../packages/shared/src/recheck-wire";

// note: §7.7 journal types — single normative copy lives in spec §7.7; this is the
// single CODE copy (the wire subset of §7.3 is exported from
// packages/shared/src/recheck-wire.ts instead — do not restate either).

/** Epoch-fenced lease (spec §7.7). A live lease requires holder + epoch +
 *  `untilMs > now`; claims always increment the epoch. */
export type Lease = { holder: string; epoch: number; untilMs: number };

export type PublicationProof = {
  publicationId: string; scope: Scope; headSha: string;
  kind: 'review' | 'degraded'; round: number; commentId: number;
  bodySha256: string; confirmedMs: number;
};

/**
 * §7.5 marker data shapes needed by the journal payload (`LineIntent` rides
 * `PublicationPayload.lineIntents`; `VerifiedResolution` rides
 * `LifecycleRound.resolutions`). The marker FUNCTIONS (`lineMarker` /
 * `parseLineMarker` / discovery / resolution) belong to
 * `src/pipeline/review-threads.ts`, which imports these type declarations —
 * a single code copy of the shapes.
 */
export type LineIntent = {
  associationId: string; findingRowId: string; publicationId: string;
  scope: Scope; originalSha: string; round: number;
  path: string; line: number; body: string; bodySha256: string;
  lineStart?: number | null;
};
export type VerifiedResolution = {
  assessment: Assessment; snapshot: ThreadSnapshot;
  issueDigest: string; issueCoverage: Coverage;
};

export type StoredOriginalFinding = OriginalFinding & { fix?: string | null };

export type LifecycleRound = {
  selectedRowIds: string[]; assessments: Assessment[];
  seen: { rowId: string; findingId: string; original: StoredOriginalFinding }[];
  resolutions: { associationId: string; verified: VerifiedResolution }[];
  coverage: { totalOpen: number; selected: number; assessed: number; omitted: number; capped: number; contextCoverage: Coverage };
};

export type PublicationPayload = {
  version: 1; scope: Scope; headSha: string; kind: 'review' | 'degraded';
  round: number; targetCommentId: number | null; body: string; bodySha256: string;
  artifact: ReviewArtifactDoc | null; lifecycle: LifecycleRound | null;
  lineIntents: LineIntent[];
  attemptId?: string;
  admittedAttemptId?: string;
  seatCoverage?: ReviewCoverage | null;
};

/** The phases a claimer may resume for: terminal rows are never claimable. */
export type PublicationClaimPhase = 'prepared' | 'sending' | 'unknown' | 'confirmed';

export type PublicationPhase = PublicationClaimPhase | 'applied' | 'failed' | 'superseded';

/**
 * The three-valued remote-publication fact (recovery architecture §1). It is
 * independent of `phase` and `recovery_state`: neither `local-error` nor an
 * empty read proves absence. Persisted proof always reads as `published`.
 */
export type PublicationEvidence = 'published' | 'confirmed-absent' | 'unconfirmable';

/** The bounded publication recovery action's durable state (§4.2). */
export type PublicationActionState =
  | 'idle' | 'discovering' | 'ready-to-send' | 'sending' | 'applying'
  | 'adopted' | 'republished' | 'blocked';

/**
 * The prior dispatch's quiescence evidence (§3.2). Only `zero-dispatch`,
 * `completed` and `timeout` are quiescent; lease expiry alone is `unknown`
 * authority, never absence.
 */
export type PublicationDispatchState = 'unknown' | 'zero-dispatch' | 'completed' | 'timeout' | 'possibly-sent';

export type PublicationRow = {
  id: string; payload: PublicationPayload; proof: PublicationProof | null;
  phase: 'prepared' | 'sending' | 'confirmed' | 'applied' | 'failed' | 'unknown' | 'superseded';
  lease: Lease | null; attempts: number; nextAttemptMs: number | null;
  recoveryState: 'pending' | 'done' | 'local-error' | 'suspended';
  evidence: PublicationEvidence; action: PublicationActionState;
  actionGeneration: number; actionReason: string | null;
  /** The pending terminal candidate (`republished` from the authorization,
   *  `adopted` from an observation). */
  actionSuccess: "adopted" | "republished" | null;
  /** When THIS certificate granted a send right. Independent of the adoption
   *  candidate, so a failed proof write or crash cannot erase it. */
  sendAuthorizedMs: number | null;
  /** When discovery observed the exact publication (proof not yet local). */
  adoptionCandidateMs: number | null;
  dispatchState: PublicationDispatchState;
  dispatchEvidence: string | null;
  actionEvidenceMs: number | null;
  /** The explicit-user lane's own persisted count and bound (null = the
   *  operator default). A lane settles against its OWN count, never the other's. */
  triggerAttempts: number;
  triggerMaxAttempts: number | null;
  triggerArmed: boolean;
};


/** Publication lease duration (spec §7.7 step 8: "120s, epoch-fenced"). */
export const PUBLICATION_LEASE_MS = 120_000;

/** `line_dispatch_ms` value for a row that predates the column: its intent is
 *  UNKNOWN (the batch may have been sent), so it is discovery-only forever. */
export const LINE_DISPATCH_UNKNOWN = -1;
/** Staged payload cap (spec §7.7: size ≤1 MiB UTF-8; reject, never truncate). */
export const PUBLICATION_MAX_BYTES = 1_048_576;
/**
 * Backoff after the Nth failed recovery attempt (spec §7.11.1: "1,2,4,8,16
 * minutes"); indexed by `attempts - 1` after the failure. The fifth failure
 * gives up (local-error) instead of scheduling a sixth attempt.
 */
export const LIFECYCLE_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000];
/** §7.11.1 apply budget: at most 25 row-transition statements per db.batch. */
export const LIFECYCLE_APPLY_BATCH_STATEMENTS = 25;
/** §7.11.1: a prepared publication older than this may be sent by recovery. */
export const PREPARED_SEND_MIN_AGE_MS = 60_000;


function leaseOf(row: { holder: string | null; lease_epoch: number; lease_until_ms: number | null }): Lease | null {
  if (row.holder === null || row.lease_until_ms === null) return null;
  return { holder: row.holder, epoch: row.lease_epoch, untilMs: row.lease_until_ms };
}

/** Persisted proof is the only positive-publication fact; it outranks the
 *  stored class so a legacy or racing writer can never make proof read as
 *  absent. A null class on a proofless row is `unconfirmable`, never absent. */
export function publicationEvidenceOf(row: { proof_json: string | null; publication_evidence: string | null }): PublicationEvidence {
  if (row.proof_json !== null) return 'published';
  return (row.publication_evidence as PublicationEvidence | null) ?? 'unconfirmable';
}

function publicationRowOf(row: ReviewPublicationRow): PublicationRow {
  return {
    id: row.id,
    payload: JSON.parse(row.payload_json) as PublicationPayload,
    proof: row.proof_json === null ? null : (JSON.parse(row.proof_json) as PublicationProof),
    phase: row.phase as PublicationRow["phase"],
    lease: leaseOf(row),
    attempts: row.attempts,
    nextAttemptMs: row.next_attempt_ms,
    recoveryState: row.recovery_state as PublicationRow["recoveryState"],
    evidence: publicationEvidenceOf(row),
    action: row.recovery_action as PublicationActionState,
    actionGeneration: row.action_generation,
    actionReason: row.action_reason,
    actionSuccess: (row.action_success ?? null) as PublicationRow["actionSuccess"],
    sendAuthorizedMs: row.send_authorized_ms ?? null,
    adoptionCandidateMs: row.adoption_candidate_ms ?? null,
    dispatchState: row.dispatch_state as PublicationDispatchState,
    dispatchEvidence: row.dispatch_evidence_json,
    actionEvidenceMs: row.action_evidence_ms,
    triggerAttempts: row.trigger_attempts,
    triggerMaxAttempts: row.trigger_max_attempts,
    triggerArmed: row.trigger_action_armed === 1,
  };
}

function threadScope(row: { id: string; app_id: string; installation_id: number; owner: string; repo: string; pr_number: number }): {
  associationId: string; scope: Scope;
} {
  return {
    associationId: row.id,
    scope: {
      appId: row.app_id, installationId: row.installation_id,
      owner: row.owner, repo: row.repo, prNumber: row.pr_number,
    },
  };
}


const RECHECKABLE_WHERE_SQL = `f.app_id = ? AND f.installation_id = ? AND f.owner = ? AND f.repo = ? AND f.pr_number = ?
         AND (
           f.state = 'open'
           OR (
             f.state = 'addressed'
             AND EXISTS (
               SELECT 1 FROM review_threads t
               WHERE t.app_id = ? AND t.installation_id = ? AND t.owner = ? AND t.repo = ? AND t.pr_number = ?
                 AND t.finding_row_id = f.id
                 AND t.superseded_by_publication_id IS NULL
                 AND t.resolution_state IN ('pending','retry','needs-recheck','local-error')
             )
           )
         )`;

function recheckableScopeBinds(scope: Scope): [string, number, string, string, number, string, number, string, string, number] {
  return [
    scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber,
    scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber,
  ];
}

/**
 * Recheckable-row selection for the recheck seat (spec §7.2): OPEN rows plus
 * ADDRESSED rows that still own a non-superseded association in a non-terminal
 * state (`pending`/`retry`/`needs-recheck`/`local-error`). The second class is
 * how a solved-but-unresolved conversation gets another real round: the seat
 * re-verifies the concern against the CURRENT head and discussion and the
 * ordinary resolution path (this round's own verified snapshot) resolves it.
 * Once that association reaches `resolved`/`abandoned` the finding drops back
 * out, so the rotation keeps only genuinely open rows.
 *
 * Ordered by `COALESCE(last_scheduled_ms, created_ms), id` (oldest waiting
 * first — no newest-updated or permanent never-assessed priority) and capped
 * at `ASSESSMENT_TARGET_CAP` (25) regardless of the caller's `limit` so a
 * misbehaving caller cannot break the rotation fairness. Every selected row
 * advances `last_scheduled_ms` when the publication applies, so a row that
 * can never be re-proved rotates out instead of starving the ones behind it.
 * Association IDs list the row's ACTIVE (non-superseded) thread associations
 * — superseded ones are dead and never offered again. Unselected rows are NOT
 * returned here; the caller represents them via the aggregate cap count in
 * the round coverage (spec §7.2/§7.4).
 */
export async function selectAssessmentTargets(db: D1Like, scope: Scope, limit: number): Promise<RecheckTarget[]> {
  const capped = Math.max(0, Math.min(limit, ASSESSMENT_TARGET_CAP));
  if (capped === 0) return [];
  const rows = await db
    .prepare(
      `SELECT f.* FROM review_findings f
       WHERE ${RECHECKABLE_WHERE_SQL}
       ORDER BY COALESCE(f.last_scheduled_ms, f.created_ms), f.id
       LIMIT ?`,
    )
    .bind(...recheckableScopeBinds(scope), capped)
    .all<ReviewFindingRow>();
  const found = rows.results;
  if (found.length === 0) return [];

  const placeholders = found.map(() => "?").join(",");
  const threads = await db
    .prepare(
      `SELECT id, finding_row_id FROM review_threads
       WHERE finding_row_id IN (${placeholders}) AND superseded_by_publication_id IS NULL`,
    )
    .bind(...found.map((row) => row.id))
    .all<{ id: string; finding_row_id: string }>();

  const associations = new Map<string, string[]>();
  for (const thread of threads.results) {
    const list = associations.get(thread.finding_row_id);
    if (list === undefined) associations.set(thread.finding_row_id, [thread.id]);
    else list.push(thread.id);
  }

  return found.map((row) => {
    const { fix: _fix, ...recheckOriginal } = JSON.parse(row.original_json) as StoredOriginalFinding;
    return {
      rowId: row.id,
      findingId: row.finding_id,
      original: recheckOriginal,
      firstSeenSha: row.first_seen_sha,
      lastAssessment: row.last_assessment_json === null
        ? null
        : (JSON.parse(row.last_assessment_json) as Assessment),
      associationIds: associations.get(row.id) ?? [],
    };
  });
}

/**
 * Aggregate count of RECHECKABLE rows for the scope — the `totalOpen` the
 * round coverage reports (spec §7.4). It binds the SAME predicate as
 * `selectAssessmentTargets`, so `selected <= totalOpen` always holds and
 * `capped` stays the honest remainder instead of going negative.
 */
export async function countRecheckableFindings(db: D1Like, scope: Scope): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM review_findings f WHERE ${RECHECKABLE_WHERE_SQL}`)
    .bind(...recheckableScopeBinds(scope))
    .first<{ n: number }>();
  return row?.n ?? 0;
}
export type ReviewThreadLookup = {
  findingRowId: string;
  findingId: string;
  workspaceId: string;
  targetId: string;
};

/**
 * Resolve a published inline review comment to its finding and tenant by the
 * existing `UNIQUE(app_id, installation_id, comment_id)` identity. Read-only;
 * owner/repo compare case-insensitively and only a live target and workspace
 * qualify.
 */
export async function findReviewThreadByCommentId(
  db: D1Like,
  input: {
    appId: string;
    installationId: number;
    owner: string;
    repo: string;
    prNumber: number;
    commentId: number;
  },
): Promise<ReviewThreadLookup | null> {
  return await db
    .prepare(
      `SELECT t.finding_row_id AS findingRowId,
              rf.finding_id AS findingId,
              rf.target_id AS targetId,
              rt.workspace_id AS workspaceId
         FROM review_threads t
         JOIN review_findings rf ON rf.id = t.finding_row_id
         JOIN review_targets rt ON rt.id = rf.target_id
         JOIN workspaces w ON w.id = rt.workspace_id
        WHERE t.app_id = ?
          AND t.installation_id = ?
          AND t.comment_id = ?
          AND lower(t.owner) = lower(?)
          AND lower(t.repo) = lower(?)
          AND t.pr_number = ?
          AND rt.deleted_at IS NULL
          AND w.deleted_at IS NULL
        LIMIT 1`,
    )
    .bind(
      input.appId,
      input.installationId,
      input.commentId,
      input.owner,
      input.repo,
      input.prNumber,
    )
    .first<ReviewThreadLookup>();
}



/**
 * Stage the COMPLETE private payload before any primary GitHub mutation
 * (spec §7.7 step 7). Serializes the entire validated redacted payload —
 * over the 1 MiB UTF-8 cap throws (reject, never truncate JSON or emit an
 * unrecoverable publication). No result row is written here. An insert
 * conflict (same publication id, or the same scope+SHA+kind under a second
 * id) returns the EXISTING immutable payload — a prepared/confirmed
 * publication is never overwritten with a second model result. Rows stage
 * as phase `prepared`, `recovery_state='pending'`, attempts 0.
 *
 * When the payload NAMES the attempt that produced it, the INSERT is fenced
 * against that attempt's recovery ownership: a handoff the recovery pass took
 * (`settle_attempt_ms`), settled, or dead-lettered refuses it, and the function
 * answers `null`. Whichever write wins first owns the row — a staged journal
 * blocks the unpublished lane's guarded promotion, and a recovery take blocks
 * this journal (F-015). The live consumer's own settlement start
 * (`settling_ms`) is not ownership: the same invocation may still stage.
 */
export async function stagePublication(
  db: D1Like,
  input: {
    id: string;
    payload: PublicationPayload;
    nowMs: number;
    /**
     * The exact adoption token this host holds. A PRESENT fence whose owner or
     * until differs belongs to a replacement host, so this INSERT is refused.
     * An absent fence is the legacy/no-route case and stages as before.
     */
    adoptionToken?: { owner: string; untilMs: number | null };
    /**
     * Manual reruns only: a prior `applied` row for the same scope/head/kind is
     * superseded (same guarded shape as the `failed` transition) so Round N+1
     * can stage. Absent/false keeps an applied row blocking every ordinary trigger.
     */
    allowSupersedeApplied?: boolean;
  },
): Promise<PublicationRow | null> {
  const payloadJson = JSON.stringify(input.payload);
  const bytes = new TextEncoder().encode(payloadJson).length;
  if (bytes > PUBLICATION_MAX_BYTES) {
    throw new Error(
      `finding-lifecycle: staged payload is ${bytes} bytes, over the ${PUBLICATION_MAX_BYTES}-byte journal cap — rejecting instead of truncating`,
    );
  }
  const scope = input.payload.scope;
  // A payload naming no attempt (a legacy/degraded caller) binds NULL: `attempt_id
  // = NULL` never matches, so only a named attempt is fenced.
  const attemptId = input.payload.admittedAttemptId ?? input.payload.attemptId ?? null;
  const insertStatement = () =>
    db
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'prepared', ?9, ?10, ?11
          WHERE NOT EXISTS (
            SELECT 1 FROM review_attempt_handoffs h
             WHERE h.attempt_id = ?12
               AND (
                 h.settle_attempt_ms IS NOT NULL
                 OR h.settled_ms IS NOT NULL
                 OR h.settlement_dead_letter IS NOT NULL
               )
          )
          -- One host stages: a PRESENT fence whose token is not the caller's
          -- refuses this INSERT, so a replaced host cannot stage after a
          -- takeover. An absent fence keeps the legacy behavior.
          AND NOT EXISTS (
            SELECT 1 FROM review_attempt_handoffs h2
             WHERE h2.attempt_id = ?12
               AND h2.adoption_fence IS NOT NULL
               AND (
                 json_extract(h2.adoption_fence, '$.owner') <> ?14
                 OR COALESCE(json_extract(h2.adoption_fence, '$.until'), 0) <> COALESCE(?15, 0)
               )
          )
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        input.id, scope.appId, scope.installationId, scope.owner, scope.repo,
        scope.prNumber, input.payload.headSha, input.payload.kind,
        payloadJson, input.nowMs, input.nowMs, attemptId, input.nowMs,
        // Omitted means "refuse any present fence": a scheduled host must never
        // be treated as the live attempt by default.
        input.adoptionToken?.owner ?? "",
        input.adoptionToken?.untilMs ?? null,
      );
  const insert = await insertStatement().run();

  if (insert.meta.changes === 0) {
    // Ownership refusal OUTRANKS any journal conflict: a recovery take or an
    // adoption ownership transfer means the row in front of us is not ours to
    // join. It is re-read after every journal read (and after a retry INSERT),
    // so a takeover that wins between the INSERT's fence and the read is
    // refused too and the caller never writes losing effects.
    const ownershipRefuses = async (): Promise<boolean> => {
      if (attemptId === null) return false;
      if (await attemptSettlementOwned(db, attemptId)) return true;
      const fence = await db
        .prepare(`SELECT adoption_fence FROM review_attempt_handoffs WHERE attempt_id = ?`)
        .bind(attemptId)
        .first<{ adoption_fence: string | null }>();
      if (fence?.adoption_fence == null) return false;
      // Omitted token refuses ANY present fence, matching the INSERT SQL.
      if (input.adoptionToken === undefined) return true;
      let owner = "";
      let untilMs: number | null = null;
      try {
        const parsed = JSON.parse(fence.adoption_fence) as { owner?: unknown; until?: unknown };
        owner = typeof parsed.owner === "string" ? parsed.owner : "";
        untilMs = typeof parsed.until === "number" ? parsed.until : null;
      } catch {
        owner = "";
        untilMs = null;
      }
      return owner !== input.adoptionToken.owner || untilMs !== input.adoptionToken.untilMs;
    };
    // The partial active-key index admits many `superseded` rows beside one
    // active row; the deterministic order keeps history from shadowing an
    // active or blocking `failed` row on conflict lookup.
    const readKeyed = () =>
      db
        .prepare(
          `SELECT * FROM review_publications
           WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
             AND head_sha = ? AND kind = ?
           ORDER BY CASE WHEN phase NOT IN ('failed','superseded') THEN 0
                         WHEN phase = 'failed' THEN 1 ELSE 2 END,
                    created_ms DESC, id DESC
           LIMIT 1`,
        )
        .bind(scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber, input.payload.headSha, input.payload.kind)
        .first<ReviewPublicationRow>();
    const existing =
      (await db.prepare(`SELECT * FROM review_publications WHERE id = ?`).bind(input.id).first<ReviewPublicationRow>()) ??
      (await readKeyed());
    // Ownership refusal is re-read AFTER the journal read: a recovery pass can
    // take the attempt between the INSERT's fence and this read, and a caller
    // that then treated the foreign row as a conflict would go on to write
    // losing Check/publication effects (F-015).
    if (await ownershipRefuses()) return null;
    if (existing === null) {
      // Nothing was written and nothing already exists: the settlement fence
      // refused. Anything else is the unreadable-conflict fault it always was.
      throw new Error("finding-lifecycle: staging conflict but the existing row is unreadable");
    }
    // Same-id replay returns the existing row as-is, whatever phase it reached.
    if (existing.id === input.id) return publicationRowOf(existing);
    const retryOrExisting = async (): Promise<PublicationRow | null> => {
      const retried = await insertStatement().run();
      if (retried.meta.changes === 1) {
        const row = await db.prepare(`SELECT * FROM review_publications WHERE id = ?`).bind(input.id).first<ReviewPublicationRow>();
        if (row === null) throw new Error("finding-lifecycle: staged publication row disappeared immediately after insert");
        return publicationRowOf(row);
      }
      // A zero-change retry is either a journal conflict or a refusal by the
      // retry INSERT's own settlement/adoption fences. Ownership refusal
      // outranks the conflict: re-check before falling back to the keyed read.
      if (await ownershipRefuses()) return null;
      return publicationRowOf((await readKeyed()) ?? existing);
    };
    // A historical terminal `failed` row blocks every later attempt for this
    // scope/head/kind until it is explicitly moved to the terminal non-blocking
    // `superseded` phase under a guard that it is still failed with a free
    // lease AND its owner attempt has no open settlement handoff (settled,
    // dead-lettered, or no owner attempt), preserving its payload/proof/error
    // audit. The partial active-key index keeps the failed row mutually
    // exclusive until that guarded transition lands; only after it commits may
    // the new row be staged.
    if (existing.phase === "failed") {
      if (existing.lease_until_ms === null || existing.lease_until_ms <= input.nowMs) {
        await db
          .prepare(
            `UPDATE review_publications
                SET phase = 'superseded', recovery_state = 'done',
                    holder = NULL, lease_until_ms = NULL, updated_ms = ?
              WHERE id = ? AND phase = 'failed'
                AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
                AND NOT EXISTS (
                  SELECT 1 FROM review_attempt_handoffs h
                   WHERE h.attempt_id = COALESCE(
                           json_extract(review_publications.payload_json, '$.admittedAttemptId'),
                           json_extract(review_publications.payload_json, '$.attemptId')
                         )
                     AND ${settlementOpenSql("h")}
                )`,
          )
          .bind(input.nowMs, existing.id, input.nowMs)
          .run();
        const current = await db
          .prepare(`SELECT * FROM review_publications WHERE id = ?`)
          .bind(existing.id)
          .first<ReviewPublicationRow>();
        if (current?.phase === "superseded") return await retryOrExisting();
        return publicationRowOf(current ?? existing);
      }
      return publicationRowOf(existing);
    }
    // A prior applied publication blocks every ordinary trigger; only a manual
    // rerun (allowSupersedeApplied) may retire it and stage Round N+1 beside it.
    // The guarded UPDATE and the replacement INSERT commit in ONE D1 batch
    // (transactional), and the UPDATE repeats the INSERT's settlement and
    // adoption-fence predicates, so a fault can never leave the prior journal
    // `superseded` without a replacement row.
    if (existing.phase === "applied" && input.allowSupersedeApplied === true) {
      if (existing.lease_until_ms === null || existing.lease_until_ms <= input.nowMs) {
        const supersede = db
          .prepare(
            `UPDATE review_publications
                SET phase = 'superseded', recovery_state = 'done',
                    holder = NULL, lease_until_ms = NULL, updated_ms = ?
              WHERE id = ? AND phase = 'applied'
                AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
                AND NOT EXISTS (
                  SELECT 1 FROM review_attempt_handoffs h
                   WHERE h.attempt_id = COALESCE(
                           json_extract(review_publications.payload_json, '$.admittedAttemptId'),
                           json_extract(review_publications.payload_json, '$.attemptId')
                         )
                     AND ${settlementOpenSql("h")}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM review_attempt_handoffs h3
                   WHERE h3.attempt_id = ?
                     AND (
                       h3.settle_attempt_ms IS NOT NULL
                       OR h3.settled_ms IS NOT NULL
                       OR h3.settlement_dead_letter IS NOT NULL
                     )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM review_attempt_handoffs h4
                   WHERE h4.attempt_id = ?
                     AND h4.adoption_fence IS NOT NULL
                     AND (
                       json_extract(h4.adoption_fence, '$.owner') <> ?
                       OR COALESCE(json_extract(h4.adoption_fence, '$.until'), 0) <> COALESCE(?, 0)
                     )
                )`,
          )
          .bind(
            input.nowMs,
            existing.id,
            input.nowMs,
            attemptId,
            attemptId,
            input.adoptionToken?.owner ?? "",
            input.adoptionToken?.untilMs ?? null,
          );
        const [updated, inserted] = await db.batch([supersede, insertStatement()]);
        if ((inserted?.meta.changes ?? 0) === 1) {
          const row = await db
            .prepare(`SELECT * FROM review_publications WHERE id = ?`)
            .bind(input.id)
            .first<ReviewPublicationRow>();
          if (row === null) throw new Error("finding-lifecycle: staged publication row disappeared immediately after insert");
          return publicationRowOf(row);
        }
        if (await ownershipRefuses()) return null;
        if ((updated?.meta.changes ?? 0) === 1) {
          const owner = await readKeyed();
          if (owner !== null) return publicationRowOf(owner);
        }
        const current = await db
          .prepare(`SELECT * FROM review_publications WHERE id = ?`)
          .bind(existing.id)
          .first<ReviewPublicationRow>();
        return publicationRowOf(current ?? existing);
      }
      return publicationRowOf(existing);
    }
    // Superseded history never owns the key: retry the insert once (defensive
    // fallback) and return the deterministic owner if another row won.
    if (existing.phase === "superseded") return await retryOrExisting();
    // Active phases (`prepared`/`sending`/`unknown`/`confirmed`/`applied`)
    // keep immutable payload fencing: the existing row is returned unchanged.
    return publicationRowOf(existing);
  }

  const row = await db.prepare(`SELECT * FROM review_publications WHERE id = ?`).bind(input.id).first<ReviewPublicationRow>();
  if (row === null) throw new Error("finding-lifecycle: staged publication row disappeared immediately after insert");
  return publicationRowOf(row);
}

/** Whether a recovery pass owns the attempt — the fence's refusal proof. */
async function attemptSettlementOwned(db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM review_attempt_handoffs h
        WHERE h.attempt_id = ?
          AND (h.settle_attempt_ms IS NOT NULL OR h.settled_ms IS NOT NULL OR h.settlement_dead_letter IS NOT NULL)`,
    )
    .bind(attemptId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * The STAGED journal row by id — the authority `publish` reads rather than any
 * in-memory copy of the payload: a restart after staging must publish exactly
 * what was staged, including the body, the target comment, the line intents and
 * the lifecycle it carries. `null` means the id has no row (nothing to send).
 */
export async function readPublication(db: D1Like, id: string): Promise<PublicationRow | null> {
  const row = await db.prepare(`SELECT * FROM review_publications WHERE id = ?`).bind(id).first<ReviewPublicationRow>();
  return row === null ? null : publicationRowOf(row);
}

/**
 * Conditional epoch-fenced claim (spec §7.0 claims / §7.7 step 8): only a
 * non-terminal publication (`prepared`/`sending`/`unknown`/`confirmed` —
 * `applied`/`failed`/`superseded` are terminal) with a free or expired
 * lease can be claimed; claiming increments the epoch, stamps holder and a
 * fresh 120s lease, counts one attempt, and moves `prepared` to `sending`.
 * A `prepared` row owned by a recovery action (`recovery_action <> 'idle'`)
 * is refused: the ordinary first-send path must never bypass discovery or a
 * republish authorization. Returns null when the row is gone, terminal, or
 * another holder owns a live lease.
 */
export async function claimPublication(
  db: D1Like,
  id: string,
  holder: string,
  nowMs: number,
  expectPhase: PublicationPhase,
): Promise<Lease | null> {
  const claim = await db
    .prepare(
      `UPDATE review_publications
       SET holder = ?, lease_epoch = lease_epoch + 1, lease_until_ms = ?, updated_ms = ?,
           attempts = attempts + 1,
           phase = CASE WHEN phase = 'prepared' THEN 'sending' ELSE phase END
       WHERE id = ? AND phase = ?
         AND phase IN ('prepared','sending','unknown','confirmed')
         AND (phase <> 'prepared' OR recovery_action = 'idle')
         -- An authorized republish is owned by its recovery sender: neither the
         -- first-send path nor any other lane may take it as a plain send. A
         -- confirmed row is the exception: its proof is durable, so the apply
         -- lane may always claim it.
         AND (phase = 'confirmed' OR recovery_action NOT IN ('sending','ready-to-send'))
         AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
       RETURNING holder, lease_epoch, lease_until_ms`,
    )
    .bind(holder, nowMs + PUBLICATION_LEASE_MS, nowMs, id, expectPhase, nowMs)
    .run<{ holder: string; lease_epoch: number; lease_until_ms: number | null }>();
  const written = claim.results[0];
  if (
    written === undefined ||
    written.holder !== holder ||
    written.lease_until_ms !== nowMs + PUBLICATION_LEASE_MS
  ) {
    return null;
  }
  return { holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms };
}

/**
 * The absolute absence certificate (recovery architecture §3.2). It is an
 * INPUT fact, not something the store infers: every field must come from a
 * complete authoritative observation whose quiescence and candidate counts
 * were classified. `appId` is the publication's exact App id as bound by the
 * caller's credential resolution; `provenance` names how that identity was
 * proven (a REST `performed_via_github_app` readback, for example).
 */
export type PublicationAbsenceEvidence = {
  publicationId: string;
  scope: Scope;
  headSha: string;
  kind: "review" | "degraded";
  round: number;
  targetCommentId: number | null;
  bodySha256: string;
  observationId: string;
  observedMs: number;
  /** The discovery claim this certificate was produced under. A certificate
   *  from another epoch/generation is stale and can never authorize a send. */
  claimEpoch: number;
  actionGeneration: number;
  appId: string;
  provenance: string;
  dispatch: { state: PublicationDispatchState; evidence: string };
  coverage: { pages: number; complete: boolean; finalCount: number; stable: boolean };
  /** `expected-previous-target`: the update's target still shows the VERIFIED
   *  previous round, i.e. this publication is absent and the target is the
   *  normal pre-update base. */
  targetObservation: "absent" | "expected-previous-target" | "present-other" | "inaccessible";
  /** SHA-256 of the target body as OBSERVED (null when the target is absent).
   *  The dispatch re-verifies it, so a same-round in-place rewrite after
   *  certification cannot be overwritten under this certificate. */
  targetBodySha256: string | null;
  candidates: {
    exact: number;
    samePublicationId: number;
    sameTarget: number;
    newerRound: number;
    foreignApp: number;
  };
  evidenceDigest: string;
};

/**
 * Whether an observation can authorize a stored-payload republish. This is
 * the §3.2 decision expressed once: complete stable coverage, validated App
 * identity, quiescent prior dispatch, an authoritative absent target, and
 * zero exact or conflicting candidates. An incomplete walk, an error, an
 * ambiguous match or a `local-error` history can never satisfy it.
 */
/** The prior-dispatch states that prove nothing was still in flight (§3.2):
 *  a proven zero dispatch, a COMPLETED exchange (a 502 included — quiescent,
 *  but still no statement about whether the comment exists), or a transport
 *  timeout/abort. Lease expiry is not one of them. */
/** The dispatch fact an authorization writes: send authority exists, no
 *  outcome has been recorded yet, so the row is explicitly NOT quiescent. */
export const AUTHORIZED_DISPATCH_EVIDENCE = "send authorized; no dispatch outcome recorded";

/** How long a stored absence certificate may still authorize a send. A
 *  certificate older than this is stale: the remote state was observed too
 *  long ago to dispatch on, so the action re-enters discovery instead. */
export const PUBLICATION_ABSENCE_MAX_AGE_MS = 60_000;

export const QUIESCENT_DISPATCH_STATES: readonly PublicationDispatchState[] = [
  "zero-dispatch", "completed", "timeout",
];

export function dispatchIsQuiescent(state: PublicationDispatchState): boolean {
  return QUIESCENT_DISPATCH_STATES.includes(state);
}

export function absenceEvidenceIsAuthoritative(evidence: PublicationAbsenceEvidence): boolean {
  const { candidates, dispatch, coverage } = evidence;
  return evidence.publicationId.length > 0
    && evidence.observationId.length > 0
    && evidence.appId.length > 0
    && evidence.provenance.length > 0
    && evidence.evidenceDigest.length > 0
    && evidence.claimEpoch > 0
    && evidence.actionGeneration > 0
    && evidence.observedMs > 0
    && evidence.headSha.length > 0
    && evidence.bodySha256.length > 0
    && coverage.complete && coverage.stable
    && (evidence.targetObservation === "absent"
        ? evidence.targetBodySha256 === null
        : evidence.targetObservation === "expected-previous-target"
          && evidence.targetCommentId !== null
          && typeof evidence.targetBodySha256 === "string"
          && /^[0-9a-f]{64}$/i.test(evidence.targetBodySha256))
    && dispatchIsQuiescent(dispatch.state)
    && dispatch.evidence.length > 0
    && candidates.exact === 0
    && candidates.samePublicationId === 0
    && candidates.sameTarget === 0
    && candidates.newerRound === 0
    && candidates.foreignApp === 0;
}

/** The row's DURABLE prior-dispatch fact (§3.2), or null when the row cannot
 *  prove quiescence. A `prepared` phase is itself proof that no dispatch was
 *  ever authorized for this row (only a claim may move it to `sending`), so it
 *  supplies zero-dispatch without a caller assertion. */
export function publicationDispatchFact(
  row: Pick<PublicationRow, "phase" | "dispatchState" | "dispatchEvidence">,
): { state: PublicationDispatchState; evidence: string } | null {
  const stored = row.dispatchState ?? "unknown";
  if (dispatchIsQuiescent(stored)) {
    return { state: stored, evidence: row.dispatchEvidence ?? "" };
  }
  if (row.phase === "prepared") {
    return { state: "zero-dispatch", evidence: PHASE_PREPARED_DISPATCH_EVIDENCE };
  }
  return null;
}

/** The durable evidence text of "this row never dispatched". */
export const PHASE_PREPARED_DISPATCH_EVIDENCE = "phase=prepared: no dispatch was ever authorized for this publication";

function absenceEvidenceMatchesRow(evidence: PublicationAbsenceEvidence, row: ReviewPublicationRow): boolean {
  const payload = JSON.parse(row.payload_json) as PublicationPayload;
  return row.app_id === evidence.appId
    && row.app_id === evidence.scope.appId
    && row.installation_id === evidence.scope.installationId
    && row.owner === evidence.scope.owner
    && row.repo === evidence.scope.repo
    && row.pr_number === evidence.scope.prNumber
    && row.head_sha === evidence.headSha
    && payload.headSha === evidence.headSha
    && row.kind === evidence.kind
    && payload.round === evidence.round
    && payload.targetCommentId === evidence.targetCommentId
    && payload.bodySha256 === evidence.bodySha256;
}

/**
 * Park an action whose persisted budget is spent (each claim of a lane consumes
 * one unit) under the automatic cap or the explicit-user cap. A crash after the
 * final claim leaves a due `pending`/`discovering` row that the selector can no
 * longer admit as work; this transition makes that state explicit and
 * inspectable instead of leaving a fake `pending`. The selector surfaces such a
 * row once, the claim parks it and yields null. Only a free/expired lease is
 * parked; live work is never yanked.
 */
function parkExhaustedActionStatement(
  db: D1Like,
  publicationId: string,
  maxAttempts: number | null,
  nowMs: number,
  triggerId?: string,
): D1StatementLike {
  // A trigger-scoped park must not change the row when this trigger already
  // has an audit: the decision is already recorded and must be replayed.
  const auditGuard =
    triggerId === undefined
      ? ""
      : ` AND NOT EXISTS (
            SELECT 1 FROM review_publication_trigger_actions AS existing
             WHERE existing.publication_id = ? AND existing.trigger_id = ?
          )`;
  const binds = triggerId === undefined
    ? [nowMs, nowMs, publicationId, maxAttempts, maxAttempts, nowMs]
    : [nowMs, nowMs, publicationId, maxAttempts, maxAttempts, nowMs, publicationId, triggerId];
  return db
    .prepare(
      `UPDATE review_publications
          SET recovery_state = 'local-error', recovery_action = 'blocked',
              trigger_action_armed = 0,
              action_reason = CASE WHEN trigger_action_armed = 1
                                   THEN 'trigger-budget' ELSE 'attempt-budget' END,
              action_ms = ?, updated_ms = ?, holder = NULL, lease_until_ms = NULL
        WHERE id = ? AND recovery_state = 'pending'
          AND recovery_action IN ('discovering','ready-to-send','sending')
          AND phase IN ('prepared','sending','unknown') AND proof_json IS NULL
          AND ((trigger_action_armed = 1 AND trigger_max_attempts IS NOT NULL
                AND trigger_attempts >= trigger_max_attempts)
               OR (trigger_action_armed = 0 AND ? IS NOT NULL AND attempts >= ?))
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)${auditGuard}`,
    )
    .bind(...binds);
}

async function parkExhaustedAction(db: D1Like, publicationId: string, maxAttempts: number | null, nowMs: number): Promise<boolean> {
  const result = await parkExhaustedActionStatement(db, publicationId, maxAttempts, nowMs).run();
  return result.meta.changes === 1;
}

/**
 * Settle a recovery action whose automatic attempt budget is spent, as the
 * selector surfaces it: the crashed final claim has no proof and no trigger
 * lane, so nothing would ever select it again. Parking it makes the exhaustion
 * explicit and inspectable instead of leaving a fake `pending` (§8.1).
 */
export async function parkExhaustedPublicationAction(
  db: D1Like,
  publicationId: string,
  maxAttempts: number,
  nowMs: number,
): Promise<boolean> {
  return await parkExhaustedAction(db, publicationId, maxAttempts, nowMs);
}

export type PublicationRecoveryClaim = {
  lease: Lease;
  action: { state: PublicationActionState; generation: number };
};

/**
 * Claim the row for one bounded recovery action (§4.2, §5 step 1). One
 * conditional write moves the action to `discovering`, increments the action
 * generation AND the row lease epoch, and grants a fresh 120s window — so a
 * stale selector that lost the row can neither record evidence nor authorize
 * a send. `expectedActionEpoch` (the action generation) additionally refuses
 * a caller whose snapshot predates the current action. A lapsed `sending`
 * action IS claimable (the free/expired-lease guard must pass) and always
 * becomes `discovering`: a possibly-sent republish is rediscovered, never
 * resent directly. A trigger-armed row also consumes one trigger-budget unit
 * per claim and is refused once `trigger_attempts` reaches the admitted bound,
 * so a crash loop cannot outlive its user-triggered cycle. Null means
 * contention or no eligible row; the caller must not branch from its stale
 * candidate.
 */
export async function claimPublicationRecovery(
  db: D1Like,
  input: { publicationId: string; holder: string; expectedActionEpoch?: number; nowMs: number },
): Promise<PublicationRecoveryClaim | null> {
  if (input.holder.length === 0) {
    throw new Error("finding-lifecycle: recovery claim requires a nonblank holder identity");
  }
  // A spent trigger cycle left by a crash is parked here rather than selected
  // forever: the selector surfaces it once, the claim settles it and yields
  // null (no work to do).
  // `null` leaves the automatic-cap branch off here: only the recovery selector
  // (M8) knows the operator cap, and it parks such a row through
  // `parkExhaustedPublicationAction` before dispatching it.
  if (await parkExhaustedAction(db, input.publicationId, null, input.nowMs)) return null;
  const epochGuard = input.expectedActionEpoch === undefined ? "" : " AND action_generation = ?";
  const binds: unknown[] = [
    input.holder,
    input.nowMs + PUBLICATION_LEASE_MS,
    input.nowMs,
    input.nowMs,
    input.publicationId,
    input.nowMs,
  ];
  if (input.expectedActionEpoch !== undefined) binds.push(input.expectedActionEpoch);

  const claim = await db
    .prepare(
      `UPDATE review_publications
          SET holder = ?, lease_epoch = lease_epoch + 1, lease_until_ms = ?, updated_ms = ?,
              attempts = attempts + 1, action_generation = action_generation + 1,
              recovery_action = 'discovering', action_ms = ?,
              trigger_attempts = CASE WHEN trigger_action_armed = 1
                                      THEN trigger_attempts + 1 ELSE trigger_attempts END
        WHERE id = ? AND phase IN ('prepared','sending','unknown','confirmed')
          AND recovery_state = 'pending'
          AND recovery_action IN ('idle','discovering','ready-to-send','sending')
          AND (trigger_action_armed = 0
               OR (trigger_max_attempts IS NOT NULL AND trigger_attempts < trigger_max_attempts)
               OR (phase = 'confirmed' AND proof_json IS NOT NULL))
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)${epochGuard}
        RETURNING holder, lease_epoch, lease_until_ms, recovery_action, action_generation`,
    )
    .bind(...binds)
    .run<{
      holder: string;
      lease_epoch: number;
      lease_until_ms: number | null;
      recovery_action: string;
      action_generation: number;
    }>();

  const written = claim.results[0];
  if (
    written === undefined ||
    written.holder !== input.holder ||
    written.lease_until_ms !== input.nowMs + PUBLICATION_LEASE_MS
  ) {
    return null;
  }
  return {
    lease: { holder: input.holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms },
    action: { state: written.recovery_action as PublicationActionState, generation: written.action_generation },
  };
}


/** What a publication acquisition is for. Not part of the key: a `recover`
 *  contends with a live `send` of the same action instead of bypassing it. */
export type PublicationLeaseMode = "send" | "recover";
/** The durable identity of one publishable action on one attempt. `actionKey`
 *  is the mutation (`check:complete`, `comment:<publicationId>`), never a
 *  caller or a delivery. */
export type PublicationAction = { attemptId: string; actionKey: string };

/**
 * Claim the publication lease of ONE action (spec §7.9): its own row, its own
 * epoch, a fresh `PUBLICATION_LEASE_MS` window — independent of the attempt's
 * execution lease, which may be live or expired throughout. One
 * conditional write takes a free or expired row and increments the epoch;
 * `null` means another holder owns a live one. Acquiring does not imply (and
 * does not touch) execution; it says only "this holder may perform THIS
 * mutation now".
 */
export async function claimPublicationLease(
  db: D1Like,
  input: PublicationAction & { holder: string; mode: PublicationLeaseMode; nowMs: number },
): Promise<Lease | null> {
  if (input.holder.length === 0) {
    throw new Error("finding-lifecycle: publication lease requires a nonblank holder identity");
  }
  const claim = await db
    .prepare(
      `INSERT INTO publication_leases
         (attempt_id, action_key, holder, lease_epoch, lease_until_ms, mode, updated_ms)
       VALUES (?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT (attempt_id, action_key) DO UPDATE
         SET holder = excluded.holder,
             lease_epoch = publication_leases.lease_epoch + 1,
             lease_until_ms = excluded.lease_until_ms,
             mode = excluded.mode,
             updated_ms = excluded.updated_ms
       WHERE publication_leases.lease_until_ms IS NULL OR publication_leases.lease_until_ms <= ?
       RETURNING holder, lease_epoch, lease_until_ms`,
    )
    .bind(
      input.attemptId, input.actionKey, input.holder,
      input.nowMs + PUBLICATION_LEASE_MS, input.mode, input.nowMs,
      input.nowMs,
    )
    .run<{ holder: string; lease_epoch: number; lease_until_ms: number | null }>();
  const written = claim.results[0];
  if (
    written === undefined ||
    written.holder !== input.holder ||
    written.lease_until_ms !== input.nowMs + PUBLICATION_LEASE_MS
  ) {
    return null;
  }
  return { holder: written.holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms };
}

/**
 * Release the publication lease of ONE action under the epoch it was granted
 * with: holder and expiry clear, the epoch stays (a late release of an older
 * acquisition can never clear a newer one). Deliberately not gated on
 * `lease_until_ms > now` — a holder whose window lapsed still owns its own row
 * by epoch, and a lapsed publication right is not evidence about the remote
 * effect. Releases nothing else: execution, the Check row and the journal are
 * untouched.
 */
export async function releasePublicationLease(
  db: D1Like,
  input: PublicationAction & { lease: Lease; nowMs: number },
): Promise<boolean> {
  const released = await db
    .prepare(
      `UPDATE publication_leases
          SET holder = NULL, lease_until_ms = NULL, updated_ms = ?
        WHERE attempt_id = ? AND action_key = ? AND holder = ? AND lease_epoch = ?`,
    )
    .bind(input.nowMs, input.attemptId, input.actionKey, input.lease.holder, input.lease.epoch)
    .run();
  return released.meta.changes === 1;
}

/**
 * Persist the confirmed publication proof under the live lease (spec §7.7
 * step 8: "Immediately persist proof before KV done"). Fails closed on any
 * lease/identity mismatch (wrong holder, wrong epoch, an EXPIRED lease, a
 * terminal or foreign scope/SHA, proof pointing at another publication).
 * Confirmation moves the row to `confirmed` with recovery `pending` — the
 * apply is now due.
 *
 * The liveness predicate is evaluated by SQL at execution time, never bound
 * from a pre-sampled `proof.confirmedMs`: a write that queues across the window
 * must land zero rows. The store's authority is the database clock; a caller
 * that runs on its own logical clock (replay, or a frozen-clock test) passes
 * `atMs` — a number, or a thunk read when the statement is about to run — and
 * that value becomes the predicate instead.
 *
 * SQLite's `strftime('%s')` TRUNCATES to whole seconds, so using it directly
 * would admit a lease that expires 900ms into the current second. The
 * database-clock branch therefore compares against the second's LAST
 * millisecond — the latest instant still inside the executing second. That is
 * conservative: a lease expiring anywhere in the current second is refused,
 * over-rejecting by at most 999ms, which is safe and simply retryable.
 */
export async function recordPublicationProof(
  db: D1Like,
  id: string,
  lease: Lease,
  proof: PublicationProof,
  options: { atMs?: number | (() => number) } = {},
): Promise<boolean> {
  if (proof.publicationId !== id) return false;
  // Read the caller's logical clock at write time, never at proof-construction
  // time: this is what makes a queued write fail after the window closed.
  const atMs = typeof options.atMs === "function" ? options.atMs() : options.atMs;
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET phase = 'confirmed', proof_json = ?, confirmed_ms = ?, updated_ms = ?,
           recovery_state = 'pending', next_attempt_ms = NULL
       WHERE id = ? AND holder = ? AND lease_epoch = ?
         AND phase IN ('prepared','sending','unknown','confirmed')
         AND app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND head_sha = ?
         AND lease_until_ms IS NOT NULL
         AND lease_until_ms > COALESCE(?, CAST(strftime('%s','now') AS INTEGER) * 1000 + 999)`,
    )
    .bind(
      JSON.stringify(proof), proof.confirmedMs, proof.confirmedMs,
      id, lease.holder, lease.epoch,
      proof.scope.appId, proof.scope.installationId, proof.scope.owner, proof.scope.repo, proof.scope.prNumber,
      proof.headSha,
      atMs ?? null,
    )
    .run();
  return result.meta.changes > 0;
}

/**
 * Record an authoritative absence certificate on the DISCOVERED generation
 * (§4.2, §5 step 4). This moves the action to `ready-to-send` and persists the
 * evidence digest/observation; it does NOT grant a send right.
 *
 * A `prepared` row moves to `unknown` in the same write, and the durable
 * dispatch fact that proved its quiescence is persisted alongside. That is the
 * rollback gate: a binary that predates the action columns sends every
 * `prepared` row as a first send and ignores `recovery_action`, while
 * `unknown` is discovery-only there — so a certificate written before a
 * restart, rollback or mixed deployment can never be first-sent by the old
 * writer. `unknown` is not a lie about this row: the certificate itself says
 * the prior dispatch was proven quiescent.
 *
 * Refused for an unquiescent/incomplete/ambiguous certificate, a row whose
 * payload identity differs, a stale holder/epoch, a non-`discovering` action,
 * or a row that already carries proof (proof is never undone by an
 * observation).
 */
export async function recordPublicationAbsence(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  evidence: PublicationAbsenceEvidence,
  nowMs: number,
): Promise<boolean> {
  if (evidence.publicationId !== publicationId) return false;
  if (!absenceEvidenceIsAuthoritative(evidence)) return false;

  const row = await db
    .prepare(`SELECT * FROM review_publications WHERE id = ?`)
    .bind(publicationId)
    .first<ReviewPublicationRow>();
  if (row === null) return false;
  if (row.holder !== lease.holder || row.lease_epoch !== lease.epoch) return false;
  if (evidence.claimEpoch !== lease.epoch) return false;
  if (evidence.actionGeneration !== row.action_generation) return false;
  if (evidence.observedMs < (row.action_ms ?? 0) || evidence.observedMs > nowMs) return false;
  if (!absenceEvidenceMatchesRow(evidence, row)) return false;
  // Quiescence is a durable fact recorded by the sender, never a caller's
  // assertion at certification time (§3.2/§5 step 4). A row whose prior
  // dispatch is unknown/possibly-sent can never be certified absent.
  const durable = publicationDispatchFact({
    phase: row.phase as PublicationRow["phase"],
    dispatchState: row.dispatch_state as PublicationDispatchState,
    dispatchEvidence: row.dispatch_evidence_json,
  });
  if (durable === null) return false;
  if (evidence.dispatch.state !== durable.state) return false;
  if (evidence.dispatch.evidence !== durable.evidence) return false;

  const result = await db
    .prepare(
      `UPDATE review_publications
          SET recovery_action = 'ready-to-send', publication_evidence = 'confirmed-absent',
              phase = CASE WHEN phase = 'prepared' THEN 'unknown' ELSE phase END,
              action_evidence_json = ?, action_evidence_digest = ?, action_evidence_ms = ?,
              action_success = NULL, send_authorized_ms = NULL, adoption_candidate_ms = NULL,
              dispatch_state = ?, dispatch_evidence_json = ?, action_reason = NULL, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND recovery_action = 'discovering' AND action_generation = ?
          AND action_ms <= ?
          AND recovery_state = 'pending'
          AND phase IN ('prepared','sending','unknown') AND proof_json IS NULL
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(
      JSON.stringify(evidence), evidence.evidenceDigest, evidence.observedMs,
      evidence.dispatch.state, evidence.dispatch.evidence, nowMs,
      publicationId, lease.holder, evidence.claimEpoch, evidence.actionGeneration,
      evidence.observedMs, nowMs,
    )
    .run();
  return result.meta.changes === 1;
}

/**
 * The row's stored absence certificate, or null when it carries none. The
 * certificate is the recovery send's authority: it binds the head, target and
 * the ONE remote operation (`authorizedDispatchOperation`) that may follow, and
 * its digest is what `authorizePublicationRepublish` grants the send from.
 */
export async function readPublicationAbsence(
  db: D1Like,
  publicationId: string,
): Promise<PublicationAbsenceEvidence | null> {
  const row = await db
    .prepare(`SELECT action_evidence_json FROM review_publications WHERE id = ?`)
    .bind(publicationId)
    .first<{ action_evidence_json: string | null }>();
  const raw = row?.action_evidence_json;
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as PublicationAbsenceEvidence;
    if (typeof parsed !== "object" || parsed === null) return null;
    if (parsed.publicationId !== publicationId) return null;
    if (typeof parsed.evidenceDigest !== "string" || parsed.evidenceDigest.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The ONE remote operation a certificate authorizes (§5 step 4). A create is
 * authorized only when the certificate proved the target absent; every other
 * authoritative target shape is the update's verified previous round. The
 * recovery sender may never change this operation — a dispatch that finds
 * different state belongs back in discovery.
 */
export function authorizedDispatchOperation(
  evidence: Pick<PublicationAbsenceEvidence, "targetObservation">,
): "create" | "update" {
  return evidence.targetObservation === "absent" ? "create" : "update";
}

/**
 * The ONLY transition that grants a second send right (§4.2, §5 step 4):
 * `ready-to-send` -> `sending`. `sending`/`unknown` phases are left as-is; a
 * `prepared` row moves to `sending` as its fenced recovery-send form. A reader
 * that predates the action column only runs discovery on those phases, never
 * the first-send path, and the explicit `recovery_action='sending'` is what
 * the recovery sender must honor. The
 * terminal candidate `action_success='republished'` is persisted BEFORE the
 * send so a crash after proof still lands the terminal action.
 *
 * Evidence returns to `unconfirmable` because a dispatch is now possible. The
 * transition requires the exact live lease, the absence digest it is
 * authorizing, no proof, and a possibly-dispatched phase. Zero rows means the
 * evidence/lease/action moved — return null and send nothing.
 */
export async function authorizePublicationRepublish(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  absenceEvidenceDigest: string,
  nowMs: number,
): Promise<Lease | null> {
  if (absenceEvidenceDigest.length === 0) return null;
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET phase = CASE WHEN phase = 'prepared' THEN 'sending' ELSE phase END,
              recovery_action = 'sending', action_success = 'republished',
              publication_evidence = 'unconfirmable',
              -- The moment send authority is granted, the PRIOR dispatch fact
              -- stops describing the row: a crash or an in-flight request must
              -- never let the old completed/zero-dispatch fact certify absence.
              -- Only a sender that records the real outcome may restore it.
              dispatch_state = 'possibly-sent', dispatch_evidence_json = ?,
              send_authorized_ms = ?,
              updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND recovery_action = 'ready-to-send'
          AND action_evidence_digest = ? AND proof_json IS NULL
          AND action_evidence_ms IS NOT NULL AND action_evidence_ms >= ?
          AND ((phase = 'prepared' AND dispatch_state IN ('unknown','zero-dispatch'))
               OR dispatch_state IN ('zero-dispatch','completed','timeout'))
          AND phase IN ('prepared','sending','unknown')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(
      `${AUTHORIZED_DISPATCH_EVIDENCE} at ${nowMs}`,
      nowMs, nowMs, publicationId, lease.holder, lease.epoch, absenceEvidenceDigest,
      nowMs - PUBLICATION_ABSENCE_MAX_AGE_MS, nowMs,
    )
    .run();
  return result.meta.changes === 1 ? lease : null;
}

/**
 * Record what the dispatch of ONE send durably proved (§3.2): a typed
 * zero-dispatch refusal, a completed HTTP exchange (a 502 is completed), a
 * transport timeout/abort, or a possibly-sent failure. This is the ONLY writer
 * of the quiescence fact — an absence certificate cannot assert it, it must
 * match this stored value. Fenced on the live claim and a proofless,
 * non-terminal phase; zero rows means another holder moved the row.
 */
export async function settlePublicationDispatch(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  outcome: { state: PublicationDispatchState; evidence: string },
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET dispatch_state = ?, dispatch_evidence_json = ?, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND phase IN ('prepared','sending','unknown') AND proof_json IS NULL
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(outcome.state, recoveryReason(outcome.evidence), nowMs, publicationId, lease.holder, lease.epoch, nowMs)
    .run();
  return result.meta.changes === 1;
}

/**
 * Claim a row that already holds a durable absence certificate and may be
 * authorized to send (§5 crash table: "after absence write, before send
 * authorization"). Unlike `claimPublicationRecovery` this KEEPS
 * `ready-to-send` and the action generation, because the certificate is pinned
 * to the generation that produced it; the fresh lease epoch is the fence under
 * which `authorizePublicationRepublish` may grant the single send. Nothing here
 * grants send authority, and a row without a stored certificate is refused.
 */
export async function claimPublicationRepublish(
  db: D1Like,
  input: { publicationId: string; holder: string; nowMs: number },
): Promise<Lease | null> {
  if (input.holder.length === 0) {
    throw new Error("finding-lifecycle: republish claim requires a nonblank holder identity");
  }
  const claim = await db
    .prepare(
      `UPDATE review_publications
          SET holder = ?, lease_epoch = lease_epoch + 1, lease_until_ms = ?, updated_ms = ?,
              attempts = attempts + 1,
              trigger_attempts = CASE WHEN trigger_action_armed = 1
                                      THEN trigger_attempts + 1 ELSE trigger_attempts END
        WHERE id = ? AND recovery_action = 'ready-to-send'
          AND action_evidence_digest IS NOT NULL
          AND action_evidence_ms IS NOT NULL AND action_evidence_ms >= ?
          AND ((phase = 'prepared' AND dispatch_state IN ('unknown','zero-dispatch'))
               OR dispatch_state IN ('zero-dispatch','completed','timeout'))
          AND recovery_state = 'pending'
          AND phase IN ('prepared','sending','unknown') AND proof_json IS NULL
          AND (trigger_action_armed = 0
               OR (trigger_max_attempts IS NOT NULL AND trigger_attempts < trigger_max_attempts))
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
        RETURNING holder, lease_epoch, lease_until_ms`,
    )
    .bind(
      input.holder, input.nowMs + PUBLICATION_LEASE_MS, input.nowMs,
      input.publicationId, input.nowMs - PUBLICATION_ABSENCE_MAX_AGE_MS, input.nowMs,
    )
    .run<{ holder: string; lease_epoch: number; lease_until_ms: number | null }>();
  const written = claim.results[0];
  if (written === undefined || written.holder !== input.holder || written.lease_until_ms !== input.nowMs + PUBLICATION_LEASE_MS) {
    return null;
  }
  return { holder: input.holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms };
}

/**
 * Refund an authorized-but-never-successful republish (§5 step 5). A typed
 * zero-dispatch refusal proves the send never left the Worker, so the attempt
 * is returned, the terminal candidate cleared, the row made due again, and the
 * action returns to `ready-to-send` — a FENCED recoverable state that neither
 * the first-send path (`claimPublication` refuses any non-idle action) nor a
 * blind sender can take. `dispatch_state='zero-dispatch'` is recorded here so
 * the certificate's quiescence requirement stays truthful; the phase is left
 * exactly as authorization left it (`sending`/`unknown`/`prepared`), which the
 * ordinary first-send reader never sends.
 *
 * `rediscover` refunds a send that found state the certificate no longer
 * describes (head moved, target appeared/vanished, 403/404 on the update).
 * The certificate is DROPPED and the action returns to `discovering`, because
 * re-using it would authorize the same operation against changed state: the
 * next send must be re-certified by a fresh observation.
 *
 * `refundAttempts: false` records that rediscovery WITHOUT returning the
 * attempt: a refused update (403/404) reached GitHub, so the retry budget must
 * accrue or it can never bound retrigger pressure.
 */
export async function refundRepublishAuthorization(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  reason: string,
  nowMs: number,
  options: {
    rediscover?: boolean;
    dispatch?: { state: PublicationDispatchState; evidence: string };
    refundAttempts?: boolean;
  } = {},
): Promise<boolean> {
  const rediscover = options.rediscover === true;
  const cleared = rediscover
    ? ", action_evidence_json = NULL, action_evidence_digest = NULL, action_evidence_ms = NULL"
    : "";
  const refunded = options.refundAttempts === false
    ? ""
    : `\n              attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
              trigger_attempts = CASE WHEN trigger_action_armed = 1 AND trigger_attempts > 0
                                      THEN trigger_attempts - 1 ELSE trigger_attempts END,`;
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET recovery_action = '${rediscover ? "discovering" : "ready-to-send"}', action_success = NULL${cleared},${refunded}
              dispatch_state = ?, dispatch_evidence_json = ?,
              send_authorized_ms = NULL,
              action_reason = ?, action_ms = ?, last_error = ?,
              next_attempt_ms = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND recovery_action = 'sending' AND proof_json IS NULL
          AND phase IN ('prepared','sending','unknown')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(
      options.dispatch?.state ?? "zero-dispatch",
      options.dispatch?.evidence ?? recoveryReason(reason),
      recoveryReason(reason), nowMs, recoveryReason(reason),
      nowMs, nowMs, publicationId, lease.holder, lease.epoch, nowMs,
    )
    .run();
  return result.meta.changes === 1;
}

/**
 * Persist the adoption candidate BEFORE `recordPublicationProof` (§6.2): an
 * exact remote publication was observed, but proof is not yet local. The
 * action stays `discovering` and the candidate live in its OWN column, so it
 * never overwrites the pre-send authorization (`send_authorized_ms`) or the
 * pending send outcome (`action_success`): a failed proof write or a crash
 * after this write still leaves a claimed create adoptable on the next
 * discovery. `markPublicationApplied` lands `adopted` from this column,
 * `republished` from the send outcome. Requires the live claim and no proof
 * yet; idempotent, and it survives a recovery re-claim. A fresh absence
 * certificate clears it.
 */
export async function markPublicationAdoptionCandidate(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET adoption_candidate_ms = ?, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND proof_json IS NULL
          AND recovery_action IN ('discovering','ready-to-send')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(nowMs, nowMs, publicationId, lease.holder, lease.epoch, nowMs)
    .run();
  return result.meta.changes === 1;
}

/**
 * Fenced removal of a terminal candidate whose send/proof definitively did
 * not happen (§7 item 7). Keeps the action and evidence untouched so the
 * normal discovery/absence path decides the next outcome. Zero rows means the
 * lease/action moved or no candidate existed.
 */
export async function clearPublicationActionSuccess(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET action_success = NULL, send_authorized_ms = NULL, adoption_candidate_ms = NULL,
              action_reason = ?, action_ms = ?, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND (action_success IS NOT NULL OR send_authorized_ms IS NOT NULL
               OR adoption_candidate_ms IS NOT NULL)
          AND recovery_action IN ('discovering','ready-to-send','sending','applying')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(recoveryReason(reason), nowMs, nowMs, publicationId, lease.holder, lease.epoch, nowMs)
    .run();
  return result.meta.changes === 1;
}

/** Terminal action outcomes (`adopted`/`republished`) are immutable; `blocked`
 *  parks the row until a bounded trigger/operator re-arm starts a new action. */
export type PublicationActionOutcome = "adopted" | "republished" | "blocked";

/**
 * Persist the action outcome (§4.2). A proven outcome does NOT release the
 * row lease the apply still needs: it moves the action to `applying`, records
 * which terminal success the apply will hand off (`action_success`), and
 * keeps holder/epoch for `applyPublishedLifecycle`. The applied marker lands
 * that success atomically (see `markPublicationApplied`).
 *
 * `blocked` parks recovery (`local-error`) while retaining phase, evidence,
 * payload and the automatic attempt count, and releases the lease. Both paths
 * require the live lease. A replayed or mismatched action writes zero rows.
 */
export async function recordPublicationActionOutcome(
  db: D1Like,
  publicationId: string,
  lease: Lease,
  outcome: PublicationActionOutcome,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  if (outcome === "blocked") {
    const result = await db
      .prepare(
        `UPDATE review_publications
            SET recovery_action = 'blocked', recovery_state = 'local-error',
                action_success = NULL, trigger_action_armed = 0,
                action_reason = ?, action_ms = ?, updated_ms = ?,
                holder = NULL, lease_until_ms = NULL
          WHERE id = ? AND holder = ? AND lease_epoch = ?
            AND recovery_action IN ('idle','discovering','ready-to-send','sending','applying')
            AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
      )
      .bind(recoveryReason(reason), nowMs, nowMs, publicationId, lease.holder, lease.epoch, nowMs)
      .run();
    return result.meta.changes === 1;
  }

  const result = await db
    .prepare(
      `UPDATE review_publications
          SET recovery_action = 'applying', action_success = ?, action_reason = ?, action_ms = ?,
              updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND proof_json IS NOT NULL
          AND recovery_action IN ('discovering','ready-to-send','sending')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(outcome, recoveryReason(reason), nowMs, nowMs, publicationId, lease.holder, lease.epoch, nowMs)
    .run();
  return result.meta.changes === 1;
}

/**
 * Read the persisted publication proof by EXACT App/scope/SHA (spec §7.9:
 * "Read proof by exact App/scope/SHA"). When `publicationId` is supplied
 * that row is preferred; a normal (`review`) proof takes precedence over a
 * `degraded` one within the same exact scope/SHA. Rows without persisted
 * proof prove nothing — null means unproven, never "not published".
 */
export async function readPublicationProof(
  db: D1Like,
  input: { scope: Scope; headSha: string; publicationId?: string },
): Promise<PublicationProof | null> {
  const row = await db
    .prepare(
      `SELECT proof_json FROM review_publications
       WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND head_sha = ? AND proof_json IS NOT NULL
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END,
                CASE WHEN phase NOT IN ('failed','superseded') THEN 0 ELSE 1 END,
                CASE WHEN kind = 'review' THEN 0 ELSE 1 END,
                created_ms, id
       LIMIT 1`,
    )
    .bind(
      input.scope.appId, input.scope.installationId, input.scope.owner,
      input.scope.repo, input.scope.prNumber, input.headSha,
      input.publicationId ?? "",
    )
    .first<{ proof_json: string }>();
  if (row === null) return null;
  return JSON.parse(row.proof_json) as PublicationProof;
}

/**
 * The journal phases a DELIVERY hands off (spec §7.7 step 2): everything that
 * is not terminal for this scope/head, `confirmed` included — its proof is
 * about to be applied and this delivery still must not re-review the head.
 */
export const PUBLICATION_HANDOFF_PHASES: readonly PublicationRow["phase"][] = [
  "prepared",
  "sending",
  "unknown",
  "confirmed",
];

/**
 * The phases the Check lane's proof wait may attribute to an attempt (§7.11.2):
 * the delivery hand-off set plus `applied`. A publication that already applied
 * its proof is exactly the abandoned-attempt case — the attempt was released
 * with no `publication_id` link while its own review published, so `applied`
 * is the state its proof is normally found in.
 */
export const PUBLICATION_PROOF_WAIT_PHASES: readonly PublicationRow["phase"][] = [
  ...PUBLICATION_HANDOFF_PHASES,
  "applied",
];

/**
 * The publication-journal row for this exact scope/head in any of `phases`,
 * with whether that row's OWN proof is readable. ONE predicate, shared by the
 * delivery hand-off (§7.7 step 2, `order: "oldest"`) and the Check recovery
 * lane's wait-for-proof probe (§7.11.2, `order: "newest"`) — two copies of the
 * same SQL would be free to drift apart.
 *
 * `hasProof` is deliberately the STRICT condition (`proof_json` present AND
 * valid JSON): a present-but-corrupt envelope must not end the wait, or the
 * conclusion path would freeze the unconfirmed failure on a publication whose
 * real proof is still arriving.
 */
export async function findPublicationJournal(
  db: D1Like,
  input: {
    scope: Scope;
    headSha: string;
    phases: readonly PublicationRow["phase"][];
    order?: "oldest" | "newest";
    writtenAtOrAfterMs?: number;
  },
): Promise<{ id: string; phase: PublicationRow["phase"]; hasProof: boolean } | null> {
  if (input.phases.length === 0) return null;
  const placeholders = input.phases.map(() => "?").join(", ");
  const order = input.order === "newest" ? "created_ms DESC, id DESC" : "created_ms, id";
  const writeFloor =
    input.writtenAtOrAfterMs === undefined ? "" : "AND updated_ms >= ?";
  const row = await db
    .prepare(
      `SELECT id, phase, (proof_json IS NOT NULL AND json_valid(proof_json)) AS has_proof FROM review_publications
       WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND head_sha = ? AND phase IN (${placeholders}) ${writeFloor}
       ORDER BY ${order} LIMIT 1`,
    )
    .bind(
      input.scope.appId,
      input.scope.installationId,
      input.scope.owner,
      input.scope.repo,
      input.scope.prNumber,
      input.headSha,
      ...input.phases,
      ...(input.writtenAtOrAfterMs === undefined ? [] : [input.writtenAtOrAfterMs]),
    )
    .first<{ id: string; phase: string; has_proof: number }>();
  return row === null
    ? null
    : { id: row.id, phase: row.phase as PublicationRow["phase"], hasProof: row.has_proof === 1 };
}

/**
 * Proof-gated idempotent apply — the frozen §7.7 step 9 local sequence, run
 * as two separately-chunked halves that NEVER share a chunk:
 *
 *   (1) the artifact half — the review INSERT and one INSERT per public
 *       finding, composed by `createArtifactStore().statementsFor()` on EVERY
 *       attempt. The review row's `id` IS the apply's idempotency key, so the
 *       first attempt and every retry compute the same id and `ON CONFLICT DO
 *       NOTHING` keeps the first-written row. A public finding's own id is
 *       `<key>#<envelope index>` and it attaches to the review that ACTUALLY
 *       exists for that head — the natural-key lookup first (a historically
 *       written review carries a UUID id; the UNIQUE admits at most one
 *       candidate), else this attempt's derived id — with `ON CONFLICT DO
 *       NOTHING`. A retry therefore writes the missing findings and re-runs a
 *       complete artifact as a no-op. Its statements carry the same inline
 *       lease fence as the lifecycle's, and they are emitted as their own
 *       leading chunk(s), so a failed LIFECYCLE chunk never leaves a
 *       partially written artifact.
 *   (2) the lifecycle half — batches of at most 25 row transitions (§7.11.1),
 *       each preceded by a lease-fence probe, whose FINAL statement marks the
 *       publication applied under the lease.
 *
 * A retry therefore CONVERGES: the artifact half no-ops or completes, the
 * lifecycle half resumes, and the applied marker is only ever written last.
 * Within one attempt the review row and the new findings rows resolve the
 * live binding with the same expression, so they agree. Degraded proof creates no
 * normal review/lifecycle rows — it only marks applied. Rows absent from
 * `seen` are never deleted and never rewritten: `review_findings.target_id`
 * and `reviews.target_id` are set when the row is FIRST recorded and are not
 * migrated afterwards. Within one apply the two agree by construction — the
 * new review row (step 1) and the new findings rows (step 2) both take the
 * live installation binding, falling back to the artifact's target only when
 * nothing is bound. A rebind therefore affects future publications only —
 * each target keeps the history it actually reviewed — which is also why the
 * ledger's `(target_id, owner, repo, pr_number)` key stays correct. The
 * binding is resolved in-batch (a scalar subquery in the inserting statement)
 * so a concurrent unbind/claim cannot be frozen; the frozen
 * `payload.artifact.targetId` is only the hint a NEW row takes when nothing is
 * bound, never a migration instruction. Returns false (and writes nothing)
 * when the row is unknown, the lease is not live, proof is missing, or the
 * payload is not a complete review publication; the previously-applied row
 * short-circuits to true (idempotent replay).
 *
 * The lease fence is ATOMIC, not a read-then-write window: every lifecycle
 * statement (and the applied marker, degraded path included) carries the
 * live-lease predicate `(id, holder, lease_epoch, lease_until_ms > now)` in
 * its own SQL, and a fresh-clock chunk-boundary probe additionally stops a
 * long apply early. A replacement or expiry landing after any probe can
 * therefore never mutate a finding/round/association row, and can never mark
 * the publication applied.
 */
export async function applyPublishedLifecycle(
  db: D1Like,
  id: string,
  lease: Lease,
  nowMs: number,
  clock?: () => number,
  tail?: (payload: PublicationPayload) => D1StatementLike[],
): Promise<boolean> {
  const nowAt = clock ?? (() => nowMs);
  const row = await db.prepare(`SELECT * FROM review_publications WHERE id = ?`).bind(id).first<ReviewPublicationRow>();
  if (row === null) return false;
  if (row.phase === "applied") {
    const tailStatements = tail?.(JSON.parse(row.payload_json) as PublicationPayload) ?? [];
    if (tailStatements.length > 0) await db.batch(tailStatements);
    return true;
  }
  if (row.holder !== lease.holder || row.lease_epoch !== lease.epoch) return false;
  if (row.lease_until_ms === null || row.lease_until_ms <= nowAt()) return false;
  if (row.phase !== "confirmed" || row.proof_json === null) return false;

  const payload = JSON.parse(row.payload_json) as PublicationPayload;
  const tailStatements = tail?.(payload) ?? [];

  if (payload.kind === "degraded") {
    if (tailStatements.length === 0) {
      const applied = await markPublicationApplied(db, row.id, lease, nowMs).run();
      return applied.meta.changes > 0;
    }
    const [applied] = await db.batch([markPublicationApplied(db, row.id, lease, nowMs), ...tailStatements]);
    return (applied?.meta.changes ?? 0) > 0;
  }
  if (payload.kind !== "review" || payload.artifact === null || payload.lifecycle === null) {
    return false;
  }

  const leaseGuard = [row.id, lease.holder, lease.epoch, nowMs] as const;
  const artifactStatements = createArtifactStore(db)
    .statementsFor(
      { ...payload.artifact, round: payload.round },
      {
        targetIdExpression: {
          sql: `COALESCE(${LIVE_BINDING_TARGET_SQL}, ?)`,
          binds: [payload.scope.appId, payload.scope.owner, payload.scope.repo, payload.artifact.targetId],
        },
        guard: { sql: APPLY_LEASE_GUARD_SQL, binds: [...leaseGuard] },
      },
    )
    .map((statement) => db.prepare(statement.sql).bind(...statement.binds));

  const chunks = [
    ...chunkStatements(artifactStatements, LIFECYCLE_APPLY_BATCH_STATEMENTS),
    ...chunkStatements(
      lifecycleApplyBatch(db, row, payload, payload.lifecycle, payload.artifact.targetId, nowMs, lease),
      LIFECYCLE_APPLY_BATCH_STATEMENTS,
    ),
  ];
  if (tailStatements.length > 0) chunks[chunks.length - 1]!.push(...tailStatements);
  const results: D1BatchResult[] = [];
  for (const chunk of chunks) {
    if (!(await publicationLeaseIsLive(db, id, lease, nowAt()))) return false;
    results.push(...(await db.batch(chunk)));
  }
  const applied = results[results.length - 1 - tailStatements.length]!;
  return applied.meta.changes > 0;
}

const APPLY_LEASE_GUARD_SQL = `EXISTS (SELECT 1 FROM review_publications AS apply_lease
       WHERE apply_lease.id = ? AND apply_lease.holder = ? AND apply_lease.lease_epoch = ?
         AND apply_lease.lease_until_ms IS NOT NULL AND apply_lease.lease_until_ms > ?)`;

const LIVE_BINDING_TARGET_SQL = `(SELECT id FROM review_targets
       WHERE app_id = ? AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
         AND deleted_at IS NULL
       ORDER BY created_at, id LIMIT 1)`;

async function publicationLeaseIsLive(db: D1Like, id: string, lease: Lease, nowMs: number): Promise<boolean> {
  const row = await db
    .prepare(`SELECT holder, lease_epoch, lease_until_ms FROM review_publications WHERE id = ?`)
    .bind(id)
    .first<{ holder: string | null; lease_epoch: number; lease_until_ms: number | null }>();
  if (row === null) return false;
  return (
    row.holder === lease.holder &&
    row.lease_epoch === lease.epoch &&
    row.lease_until_ms !== null &&
    row.lease_until_ms > nowMs
  );
}

function markPublicationApplied(db: D1Like, id: string, lease: Lease, nowMs: number): D1StatementLike {
  return db
    .prepare(
      `UPDATE review_publications
       SET phase = 'applied', applied_ms = ?, updated_ms = ?, recovery_state = 'done',
           trigger_action_armed = 0,
           recovery_action = CASE
             WHEN adoption_candidate_ms IS NOT NULL THEN 'adopted'
             WHEN action_success IS NOT NULL THEN action_success
             WHEN recovery_action = 'applying' THEN 'idle'
             ELSE recovery_action END,
           holder = NULL, lease_until_ms = NULL
       WHERE id = ? AND holder = ? AND lease_epoch = ? AND phase = 'confirmed' AND proof_json IS NOT NULL
         AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(nowMs, nowMs, id, lease.holder, lease.epoch, nowMs);
}

function chunkStatements<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

function lifecycleApplyBatch(
  db: D1Like,
  row: ReviewPublicationRow,
  payload: PublicationPayload,
  lifecycle: LifecycleRound,
  hintTargetId: string,
  nowMs: number,
  lease: Lease,
): D1StatementLike[] {
  const pubId = row.id;
  const headSha = payload.headSha;
  const round = payload.round;
  const scope = payload.scope;
  const guard = [pubId, lease.holder, lease.epoch, nowMs] as const;
  const statements: D1StatementLike[] = [];

  for (const seen of lifecycle.seen) {
    statements.push(
      db
        .prepare(
          `INSERT INTO review_findings
             (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
              first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
              first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?,
                  COALESCE(${LIVE_BINDING_TARGET_SQL}, ?)
           WHERE ${APPLY_LEASE_GUARD_SQL}
           ON CONFLICT(app_id, installation_id, owner, repo, pr_number, finding_id) DO UPDATE SET
             last_publication_id = excluded.last_publication_id,
             last_seen_sha = excluded.last_seen_sha,
             last_seen_round = excluded.last_seen_round,
             updated_ms = excluded.updated_ms,
             state = CASE WHEN review_findings.state <> 'open' THEN 'open' ELSE review_findings.state END,
             reopen_count = CASE WHEN review_findings.state <> 'open'
                                 THEN review_findings.reopen_count + 1
                                 ELSE review_findings.reopen_count END,
             last_scheduled_ms = CASE WHEN review_findings.state <> 'open'
                                      THEN excluded.updated_ms
                                      ELSE review_findings.last_scheduled_ms END
           WHERE review_findings.last_publication_id <> excluded.last_publication_id`,
        )
        .bind(
          seen.rowId, scope.appId, scope.installationId, scope.owner, scope.repo,
          scope.prNumber, seen.findingId, JSON.stringify(seen.original),
          pubId, pubId, headSha, headSha, round, round, nowMs, nowMs,
          scope.appId, scope.owner, scope.repo, hintTargetId,
          ...guard,
        ),
    );
  }

  for (const assessment of lifecycle.assessments) {
    const assessmentJson = JSON.stringify(assessment);
    statements.push(
      db
        .prepare(
          `UPDATE review_findings
           SET state = CASE WHEN ? = 'addressed' THEN 'addressed'
                            WHEN ? = 'dismissed' THEN 'dismissed'
                            ELSE state END,
               last_assessment_json = ?, last_assessed_ms = ?
           WHERE id = ?
             AND NOT EXISTS (SELECT 1 FROM review_finding_rounds
                             WHERE finding_row_id = ? AND publication_id = ?)
             AND ${APPLY_LEASE_GUARD_SQL}`,
        )
        .bind(
          assessment.disposition, assessment.disposition,
          assessmentJson, nowMs, assessment.rowId, assessment.rowId, pubId,
          ...guard,
        ),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO review_finding_rounds
             (id, finding_row_id, publication_id, head_sha, round, assessment_json, created_ms)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE ${APPLY_LEASE_GUARD_SQL}
           ON CONFLICT(finding_row_id, publication_id) DO NOTHING`,
        )
        .bind(crypto.randomUUID(), assessment.rowId, pubId, headSha, round, assessmentJson, nowMs, ...guard),
    );
  }

  const supersededFindings = new Set<string>();
  for (const intent of payload.lineIntents) {
    if (supersededFindings.has(intent.findingRowId)) continue;
    supersededFindings.add(intent.findingRowId);
    statements.push(
      db
        .prepare(
          `UPDATE review_threads
           SET superseded_by_publication_id = ?, updated_ms = ?
           WHERE finding_row_id = ? AND publication_id <> ? AND superseded_by_publication_id IS NULL
             AND ${APPLY_LEASE_GUARD_SQL}`,
        )
        .bind(pubId, nowMs, intent.findingRowId, pubId, ...guard),
    );
  }
  for (const intent of payload.lineIntents) {
    statements.push(
      db
        .prepare(
          `INSERT INTO review_threads
             (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
              original_sha, round, intent_json, resolution_state, created_ms, updated_ms)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
           WHERE ${APPLY_LEASE_GUARD_SQL}
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          intent.associationId, intent.findingRowId, pubId,
          scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber,
          intent.originalSha, intent.round, JSON.stringify(intent), nowMs, nowMs,
          ...guard,
        ),
    );
  }

  for (const rowId of lifecycle.selectedRowIds) {
    statements.push(
      db
        .prepare(
          `UPDATE review_findings SET last_scheduled_ms = ?
           WHERE id = ? AND (last_scheduled_ms IS NULL OR last_scheduled_ms < ?)
             AND ${APPLY_LEASE_GUARD_SQL}`,
        )
        .bind(nowMs, rowId, nowMs, ...guard),
    );
  }

  statements.push(markPublicationApplied(db, row.id, lease, nowMs));
  return statements;
}


/**
 * Publication recovery selection (M8 only): recovery pending, due, lease
 * free/expired; ordered by due/created/id. Phase is deliberately NOT filtered
 * — the reconciler decides per phase (prepared → send, sending/unknown →
 * read-only discovery, confirmed → apply).
 *
 * Past the automatic attempt cap three independent conditions remain: a
 * trigger-armed action (its own persisted lane, each claim consumes a unit;
 * re-arm never resets the automatic history, and an exhausted one is surfaced
 * once so the claim can park it), a confirmed publication with proof, whose
 * apply must not be starved by the recovery cap, and an expired-lease action
 * whose automatic budget a crash just spent (surfaced once so M8 parks it
 * instead of leaving a fake `pending`).
 *
 * A proof-carrying CONFIRMED row is also selected from `local-error`: a legacy
 * recovery exhausted the local apply after the remote publication was proven,
 * and a local apply needs no GitHub or model access, so it must keep running.
 */
export async function listPublicationRecovery(db: D1Like, nowMs: number, limit: number, maxAttempts: number): Promise<PublicationRow[]> {
  const statement = (freshOnly: boolean) =>
    db
      .prepare(
        `SELECT * FROM review_publications
         WHERE (recovery_state = 'pending'
                OR (phase = 'confirmed' AND proof_json IS NOT NULL AND recovery_state = 'local-error'))
           -- Terminal outcomes are never recovered by the primary batch: a
           -- reset recovery_state must not resurrect them (§8.4).
           AND phase NOT IN ('failed','superseded','applied')
           AND line_unresolvable_ms IS NULL
           AND (attempts < ?
                OR (trigger_action_armed = 1 AND trigger_max_attempts IS NOT NULL)
                OR (phase = 'confirmed' AND proof_json IS NOT NULL)
                OR (trigger_action_armed = 0 AND attempts >= ?
                    AND recovery_action IN ('discovering','ready-to-send','sending')
                    AND phase IN ('prepared','sending','unknown') AND proof_json IS NULL))
           AND (next_attempt_ms IS NULL OR next_attempt_ms <= ?)
           AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
           ${freshOnly ? "AND attempts = 0" : ""}
         ORDER BY CASE WHEN phase = 'confirmed' AND proof_json IS NOT NULL THEN 0
                       WHEN recovery_action IN ('discovering','ready-to-send','sending','applying') THEN 1
                       ELSE 2 END,
                  COALESCE(next_attempt_ms, created_ms), id
         LIMIT ?`,
      )
      .bind(maxAttempts, maxAttempts, nowMs, nowMs, freshOnly ? 1 : limit)
      .all<ReviewPublicationRow>();
  const selected = (await statement(false)).results.map(publicationRowOf);
  if (limit < 2) return selected;
  // Reserve one slot for never-attempted due work when the batch is larger
  // than one, so a set of old deferred rows cannot refill every pass.
  const fresh = (await statement(true)).results[0];
  if (fresh === undefined || selected.some((row) => row.id === fresh.id)) return selected;
  return [...selected.slice(0, limit - 1), publicationRowOf(fresh)];
}

/**
 * Resolution-queue selection (M8 only): associations with a stored verified
 * snapshot, not superseded, due, lease free, attempts under the cap —
 * oldest due/id first. Rows with no attempt yet (attempts = 0,
 * next_attempt_ms NULL) are due immediately: a crash before the first
 * resolve stays discoverable (spec §7.11.1).
 */
export async function listResolutionRecovery(
  db: D1Like,
  nowMs: number,
  limit: number,
  maxAttempts: number,
): Promise<{ associationId: string; scope: Scope }[]> {
  const rows = await db
    .prepare(
      `SELECT id, app_id, installation_id, owner, repo, pr_number FROM review_threads
       WHERE resolution_state IN ('pending','retry') AND verified_json IS NOT NULL
         AND superseded_by_publication_id IS NULL AND attempts < ?
         AND (next_attempt_ms IS NULL OR next_attempt_ms <= ?)
         AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
       ORDER BY COALESCE(next_attempt_ms, created_ms), id
       LIMIT ?`,
    )
    .bind(maxAttempts, nowMs, nowMs, limit)
    .all<{ id: string; app_id: string; installation_id: number; owner: string; repo: string; pr_number: number }>();
  return rows.results.map(threadScope);
}

/**
 * Operator-only, row-scoped retry (spec §7.11.1): exactly ONE work ID with
 * the matching complete scope and no live lease; resets attempts/due/error
 * state while retaining payload, proof, remote IDs, the verified snapshot
 * and the lease epochs. A definitively failed send is not re-sent by
 * recovery; a needs-recheck / abandoned / resolved association is NOT
 * resurrectable — that would waive the ownership/HEAD/conversation gates.
 *
 * A publication retry is an AUDITED reactivation: it is refused without an
 * operator actor and reason. (The association branch below carries no operator
 * audit yet, so the operator console refuses it with `retry_audit_unavailable`
 * instead of performing an unaudited reset.) Only a parked (`blocked`) or
 * never-started
 * (`idle`) action moves — back to `discovering`, under a new action
 * generation, with the trigger budget released so the restored row is
 * selectable and claimable again. Terminal phases, a suspended pair and a
 * live lease are refused. Phase is retained: a prepared row is a legitimate
 * first send, a possibly-sent row is rediscovered, never resent.
 */
export async function retryLifecycleWork(
  db: D1Like,
  input: {
    scope: Scope;
    publicationId?: string;
    associationId?: string;
    nowMs: number;
    /** Required for a publication retry: the operator and the written reason. */
    operator?: { actor: string; reason: string };
  },
): Promise<boolean> {
  const hasPublication = input.publicationId !== undefined;
  const hasAssociation = input.associationId !== undefined;
  if (hasPublication === hasAssociation) return false;

  const scopeGuard = "app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?";
  const scopeBinds = [input.scope.appId, input.scope.installationId, input.scope.owner, input.scope.repo, input.scope.prNumber];
  const freeLease = "(lease_until_ms IS NULL OR lease_until_ms <= ?)";

  if (hasPublication) {
    const actor = input.operator?.actor.trim() ?? "";
    const reason = input.operator?.reason.trim() ?? "";
    // No actor/reason, no reactivation: an unaudited operator reset would be
    // indistinguishable from an automatic recovery claim.
    if (actor.length === 0 || reason.length === 0) return false;
    const publicationId = input.publicationId!;
    const current = await db
      .prepare(
        `SELECT recovery_state, recovery_action, action_reason, action_generation,
                publication_evidence, proof_json
           FROM review_publications
          WHERE id = ? AND ${scopeGuard} AND ${freeLease}
            AND phase IN ('prepared','sending','unknown','confirmed')`,
      )
      .bind(publicationId, ...scopeBinds, input.nowMs)
      .first<{
        recovery_state: string;
        recovery_action: string;
        action_reason: string | null;
        action_generation: number;
        publication_evidence: string | null;
        proof_json: string | null;
      }>();
    // A missing, terminal, suspended or live-leased row has nothing to resume.
    if (current === null || current.recovery_state === "suspended") return false;
    if (current.recovery_action !== "blocked" && current.recovery_action !== "idle") return false;
    const expectedGeneration = current.action_generation + 1;
    const auditId = crypto.randomUUID();
    const update = db
      .prepare(
        `UPDATE review_publications
            SET attempts = 0, next_attempt_ms = NULL, last_error = NULL,
                recovery_state = 'pending',
                recovery_action = CASE WHEN recovery_action = 'blocked' THEN 'discovering' ELSE recovery_action END,
                action_success = CASE WHEN recovery_action = 'blocked' THEN NULL ELSE action_success END,
                action_generation = action_generation + 1,
                action_reason = ?, action_ms = ?,
                trigger_action_armed = 0,
                updated_ms = ?
          WHERE id = ? AND ${scopeGuard} AND ${freeLease}
            AND phase IN ('prepared','sending','unknown','confirmed')
            AND recovery_state IN ('pending','local-error')
            AND recovery_action IN ('blocked','idle')
            AND action_generation = ?
          RETURNING action_generation`,
      )
      .bind(reason, input.nowMs, input.nowMs, publicationId, ...scopeBinds, input.nowMs, current.action_generation);
    // The audit is append-only and conditioned on THIS transition's stamp, so
    // a concurrent claim writes neither the state nor a false audit row.
    const audit = db
      .prepare(
        `INSERT INTO review_publication_trigger_actions
           (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
            prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, action_generation, 'armed', ?, NULL, ?
           FROM review_publications
          WHERE id = ? AND recovery_state = 'pending' AND action_generation = ?
            AND action_reason = ? AND updated_ms = ?
         ON CONFLICT(publication_id, trigger_id) DO NOTHING`,
      )
      .bind(
        auditId, publicationId, `operator-retry:${actor}:${input.nowMs}`, actor,
        publicationEvidenceOf(current), current.recovery_state, current.recovery_action,
        current.action_reason, reason, input.nowMs,
        publicationId, expectedGeneration, reason, input.nowMs,
      );
    const [updated] = await db.batch([update, audit]);
    const written = updated?.results[0] as { action_generation?: number } | undefined;
    return written?.action_generation === expectedGeneration;
  }

  const result = await db
    .prepare(
      `UPDATE review_threads
       SET attempts = 0, next_attempt_ms = NULL, last_error = NULL, resolution_state = 'retry', updated_ms = ?
       WHERE id = ? AND ${scopeGuard} AND ${freeLease}
         AND resolution_state IN ('pending','retry','local-error','suspended')`,
    )
    .bind(input.nowMs, input.associationId!, ...scopeBinds, input.nowMs)
    .run();
  return result.meta.changes > 0;
}

/** Why an accepted user trigger did not start a new action. */
export type PublicationTriggerRefusalReason =
  | "unknown-publication" | "scope-mismatch" | "terminal-phase" | "suspended" | "trigger-budget";

/**
 * The explicit-user recovery outcome (§8.3). Only `armed` starts one new
 * bounded action; `coalesced` joins work that already owns the row, and
 * `deferred` reports the persisted cooldown without spending anything.
 */
export type PublicationTriggerRearmResult =
  | { kind: "armed"; generation: number }
  | { kind: "coalesced"; action: PublicationActionState; generation: number }
  | { kind: "deferred"; nextMs: number; reason: "cooldown" }
  | { kind: "refused"; reason: PublicationTriggerRefusalReason };

/** Action states that already own the row: a trigger joins them. */
const TRIGGER_ACTIVE_ACTIONS: readonly PublicationActionState[] = [
  "discovering", "ready-to-send", "sending", "applying", "adopted", "republished",
];

type TriggerAuditRow = {
  outcome: "armed" | "coalesced" | "deferred" | "refused";
  reason: string | null;
  prior_action: string | null;
  action_generation: number;
  next_ms: number | null;
};

function replayTriggerOutcome(stored: TriggerAuditRow): PublicationTriggerRearmResult {
  switch (stored.outcome) {
    case "armed":
      return { kind: "armed", generation: stored.action_generation };
    case "coalesced":
      return {
        kind: "coalesced",
        action: (stored.prior_action ?? "idle") as PublicationActionState,
        generation: stored.action_generation,
      };
    case "deferred":
      return { kind: "deferred", nextMs: stored.next_ms ?? 0, reason: "cooldown" };
    case "refused":
      return { kind: "refused", reason: (stored.reason ?? "unknown-publication") as PublicationTriggerRefusalReason };
  }
}

/**
 * Admit an explicit user retrigger as ONE bounded recovery action on the SAME
 * publication (§7.1, §8.3). It only moves a blocked/`local-error` row back to
 * `pending`/`discovering` under the exact scope and a free lease; it never
 * grants send authority, clears evidence, rewrites the payload or resets the
 * automatic `attempts`/`last_error` history. The separate trigger budget and
 * cooldown come from operator runtime settings, never source constants.
 *
 * Every attempt appends one trigger-audit row (armed/coalesced/deferred/
 * refused) with the prior evidence/state/reason. The armed state change and
 * its audit row are one batch (all-or-nothing). The update stamps
 * `trigger_current_id`; the audit insert only fires for that exact owner, so a
 * losing competitor can never forge an armed record. Every path then re-reads
 * the stored audit row and replays it, so a concurrent same-trigger delivery
 * never reports `coalesced` now and `armed` on a retry. A redelivered trigger
 * never repeats work. The prior `action_reason` is retained and audited.
 */
export async function rearmPublicationFromTrigger(
  db: D1Like,
  input: {
    publicationId: string;
    scope: Scope;
    triggerId: string;
    actor: string | null;
    nowMs: number;
    maxAttempts: number;
    cooldownMs: number;
  },
): Promise<PublicationTriggerRearmResult> {
  if (input.triggerId.length === 0) {
    throw new Error("finding-lifecycle: trigger re-arm requires a nonblank trigger identity");
  }
  const auditId = `${input.publicationId}:${input.triggerId}`;
  const audited = await db
    .prepare(
      `SELECT outcome, reason, prior_action, action_generation, next_ms
         FROM review_publication_trigger_actions
        WHERE publication_id = ? AND trigger_id = ?`,
    )
    .bind(input.publicationId, input.triggerId)
    .first<TriggerAuditRow>();
  if (audited !== null) return replayTriggerOutcome(audited);

  const row = await db
    .prepare(`SELECT * FROM review_publications WHERE id = ?`)
    .bind(input.publicationId)
    .first<ReviewPublicationRow>();
  if (row === null) return { kind: "refused", reason: "unknown-publication" };

  const scope = input.scope;
  if (
    row.app_id !== scope.appId ||
    row.installation_id !== scope.installationId ||
    row.owner !== scope.owner ||
    row.repo !== scope.repo ||
    row.pr_number !== scope.prNumber
  ) {
    return { kind: "refused", reason: "scope-mismatch" };
  }

  const action = row.recovery_action as PublicationActionState;
  const readAudit = async (): Promise<TriggerAuditRow | null> =>
    db
      .prepare(
        `SELECT outcome, reason, prior_action, action_generation, next_ms
           FROM review_publication_trigger_actions
          WHERE publication_id = ? AND trigger_id = ?`,
      )
      .bind(input.publicationId, input.triggerId)
      .first<TriggerAuditRow>();
  // Every non-armed outcome appends one row and then REPLAYS the stored row.
  // If a concurrent delivery of the same trigger won, its row is what we
  // replay — the caller never sees `coalesced` here and `armed` on a retry.
  const auditStatement = (
    outcome: "coalesced" | "deferred" | "refused",
    reason: string,
    generation: number,
    nextMs: number | null = null,
  ): D1StatementLike =>
    db
      .prepare(
        `INSERT INTO review_publication_trigger_actions
           (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
            prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(publication_id, trigger_id) DO NOTHING`,
      )
      .bind(
        auditId, input.publicationId, input.triggerId, input.actor,
        publicationEvidenceOf(row), row.recovery_state, row.recovery_action, row.action_reason,
        generation, outcome, reason, nextMs, input.nowMs,
      );
  const replayAudit = async (): Promise<PublicationTriggerRearmResult> => {
    const stored = await readAudit();
    if (stored === null) {
      throw new Error("finding-lifecycle: trigger audit row vanished after insert");
    }
    return replayTriggerOutcome(stored);
  };
  const audit = async (
    outcome: "coalesced" | "deferred" | "refused",
    reason: string,
    generation: number,
    nextMs: number | null = null,
  ): Promise<PublicationTriggerRearmResult> => {
    await auditStatement(outcome, reason, generation, nextMs).run();
    return await replayAudit();
  };

  if (row.phase === "failed" || row.phase === "superseded" || row.phase === "applied") {
    return await audit("refused", "terminal-phase", row.action_generation);
  }
  if (row.recovery_state === "suspended") {
    return await audit("refused", "suspended", row.action_generation);
  }
  const liveLease = row.holder !== null && row.lease_until_ms !== null && row.lease_until_ms > input.nowMs;
  const triggerBudgetSpent =
    row.trigger_action_armed === 1 &&
    row.trigger_max_attempts !== null &&
    row.trigger_attempts >= row.trigger_max_attempts;
  if (triggerBudgetSpent && !liveLease && row.recovery_state === "pending") {
    if (row.proof_json !== null) {
      // Proof exists: apply is owed and must never be parked as a failed
      // recovery. Clear the spent trigger ownership and join the apply lane.
      const clearArmed = db
        .prepare(
          `UPDATE review_publications
              SET trigger_action_armed = 0, updated_ms = ?
            WHERE id = ? AND trigger_action_armed = 1 AND recovery_state = 'pending'
              AND NOT EXISTS (
                SELECT 1 FROM review_publication_trigger_actions AS existing
                 WHERE existing.publication_id = ? AND existing.trigger_id = ?
              )`,
        )
        .bind(input.nowMs, input.publicationId, input.publicationId, input.triggerId);
      await db.batch([clearArmed, auditStatement("coalesced", "apply-owned", row.action_generation)]);
      return await replayAudit();
    }
    // The last armed claim crashed before proof: park the cycle and record the
    // refusal in ONE transaction. The audit SELECT is conditioned on the park's
    // committed result, so a proof landing concurrently cannot produce a false
    // refusal; a zero-row park re-decides below.
    const parkAudit = db
      .prepare(
        `INSERT INTO review_publication_trigger_actions
           (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
            prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, action_generation, 'refused', 'trigger-budget', NULL, ?
           FROM review_publications
          WHERE id = ? AND recovery_state = 'local-error' AND recovery_action = 'blocked'
            AND action_reason = 'trigger-budget' AND trigger_action_armed = 0
            AND proof_json IS NULL AND updated_ms = ?
         ON CONFLICT(publication_id, trigger_id) DO NOTHING`,
      )
      .bind(
        auditId, input.publicationId, input.triggerId, input.actor,
        publicationEvidenceOf(row), row.recovery_state, row.recovery_action, row.action_reason,
        input.nowMs, input.publicationId, input.nowMs,
      );
    await db.batch([
      parkExhaustedActionStatement(db, input.publicationId, input.maxAttempts, input.nowMs, input.triggerId),
      parkAudit,
    ]);
    const stored = await readAudit();
    if (stored !== null) return replayTriggerOutcome(stored);

    // The park wrote nothing: proof or another writer intervened. Record the
    // result actually observed now, never an unconditional refusal.
    const current = await db
      .prepare(`SELECT recovery_state, recovery_action, action_reason, action_generation, proof_json FROM review_publications WHERE id = ?`)
      .bind(input.publicationId)
      .first<{
        recovery_state: string;
        recovery_action: string;
        action_reason: string | null;
        action_generation: number;
        proof_json: string | null;
      }>();
    if (current === null) return { kind: "refused", reason: "unknown-publication" };
    if (current.proof_json !== null) {
      const clearArmed = db
        .prepare(
          `UPDATE review_publications
              SET trigger_action_armed = 0, updated_ms = ?
            WHERE id = ? AND trigger_action_armed = 1 AND recovery_state = 'pending'
              AND NOT EXISTS (
                SELECT 1 FROM review_publication_trigger_actions AS existing
                 WHERE existing.publication_id = ? AND existing.trigger_id = ?
              )`,
        )
        .bind(input.nowMs, input.publicationId, input.publicationId, input.triggerId);
      await db.batch([clearArmed, auditStatement("coalesced", "apply-owned", current.action_generation)]);
      return await replayAudit();
    }
    if (
      current.recovery_state === "local-error" &&
      current.recovery_action === "blocked" &&
      current.action_reason === "trigger-budget"
    ) {
      return await audit("refused", "trigger-budget", current.action_generation);
    }
    return await audit("coalesced", "contended", current.action_generation);
  }
  // Active ownership outranks the trigger cooldown: a second mention inside a
  // live cycle must join that cycle (coalesced), not be told to wait, or a
  // parked row would look retryable while the first action is still running.
  if (TRIGGER_ACTIVE_ACTIONS.includes(action) || liveLease) {
    return await audit("coalesced", action, row.action_generation);
  }
  if (row.trigger_next_ms !== null && row.trigger_next_ms > input.nowMs) {
    return await audit("deferred", "cooldown", row.action_generation, row.trigger_next_ms);
  }
  if (row.recovery_state !== "local-error" && action !== "blocked") {
    // The automatic lane already owns this due/pending row; do not spend a
    // user-retry unit to duplicate queued work.
    return await audit("coalesced", action, row.action_generation);
  }
  if (input.maxAttempts <= 0 || row.trigger_attempts >= input.maxAttempts) {
    return await audit("refused", "trigger-budget", row.action_generation);
  }

  const cooldownMs = Math.max(0, input.cooldownMs);
  const expectedGeneration = row.action_generation + 1;
  const expectedTriggerAttempts = row.trigger_attempts;
  // The state change and its audit row are one transaction. The audit insert
  // only fires when THIS update produced its exact generation/attempt stamp,
  // so a concurrent trigger or claim writes zero rows and no false audit.
  const update = db
    .prepare(
      `UPDATE review_publications
          SET recovery_state = 'pending', recovery_action = 'discovering',
              action_generation = action_generation + 1, action_ms = ?,
              next_attempt_ms = NULL,
              trigger_max_attempts = ?, trigger_action_armed = 1, trigger_current_id = ?,
              trigger_last_started_ms = ?, trigger_next_ms = ?,
              updated_ms = ?
        WHERE id = ? AND app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
          AND phase IN ('prepared','sending','unknown','confirmed')
          AND recovery_state IN ('local-error','pending')
          AND recovery_action IN ('blocked','idle')
          AND action_generation = ? AND trigger_attempts < ?
          AND NOT EXISTS (
            SELECT 1 FROM review_publication_trigger_actions AS existing
             WHERE existing.publication_id = ? AND existing.trigger_id = ?
          )
        RETURNING action_generation`,
    )
    .bind(
      input.nowMs, input.maxAttempts, input.triggerId,
      input.nowMs, input.nowMs + cooldownMs, input.nowMs,
      input.publicationId, scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber,
      input.nowMs, row.action_generation, input.maxAttempts,
      input.publicationId, input.triggerId,
    );
  const insertAudit = db
    .prepare(
      `INSERT INTO review_publication_trigger_actions
         (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
          prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, action_generation, 'armed', 'admitted', NULL, ?
         FROM review_publications
        WHERE id = ? AND recovery_action = 'discovering'
          AND trigger_current_id = ?
          AND action_generation = ? AND trigger_attempts = ? AND trigger_last_started_ms = ?
          AND NOT EXISTS (
            SELECT 1 FROM review_publication_trigger_actions
             WHERE publication_id = ? AND trigger_id = ?
          )
       ON CONFLICT(publication_id, trigger_id) DO NOTHING`,
    )
    .bind(
      auditId, input.publicationId, input.triggerId, input.actor,
      publicationEvidenceOf(row), row.recovery_state, row.recovery_action, row.action_reason,
      input.nowMs, input.publicationId, input.triggerId,
      expectedGeneration, expectedTriggerAttempts, input.nowMs,
      input.publicationId, input.triggerId,
    );

  const [updated] = await db.batch([update, insertAudit]);
  // A same-trigger concurrent winner may have committed its armed row while
  // this update wrote zero rows. Replay that saved outcome — never report
  // `coalesced` now and `armed` on a redelivery.
  const stored = await readAudit();
  if (stored !== null) return replayTriggerOutcome(stored);
  const written = (updated?.results[0] ?? undefined) as { action_generation?: number } | undefined;
  if (written?.action_generation !== undefined) {
    // The update committed. The batched guarded insert must have written the
    // armed audit; make that invariant explicit rather than ever reporting
    // `coalesced` for an action that actually started.
    await db
      .prepare(
        `INSERT INTO review_publication_trigger_actions
           (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
            prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'armed', 'admitted', NULL, ?)
         ON CONFLICT(publication_id, trigger_id) DO NOTHING`,
      )
      .bind(
        auditId, input.publicationId, input.triggerId, input.actor,
        publicationEvidenceOf(row), row.recovery_state, row.recovery_action, row.action_reason,
        written.action_generation, input.nowMs,
      )
      .run();
    return await replayAudit();
  }
  // The update lost to a concurrent trigger/claim. Record this trigger's
  // failed decision under its OWN unique key (no owner dependency), so a
  // redelivery replays `coalesced` instead of trying — and later arming.
  return await audit("coalesced", "contended", row.action_generation);
}


function recoveryReason(reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim();
  return clean.length <= 300 ? clean : `${clean.slice(0, 299)}…`;
}

/**
 * Why a pair's recovery rows are suspended (spec §7.6 / P67-QC-007). The
 * distinction is load-bearing: a `disabled` App resumes automatically once
 * its row is active again (status-driven), while an `identity-mismatch`
 * pair must NOT return to `pending` until a successful exact-App identity
 * proof follows the credential correction — otherwise every cron pass
 * re-enables it, re-discovers the same mismatch and re-suspends it.
 */
export type SuspensionKind = "disabled" | "identity-mismatch" | "missing" | "deleted" | "decrypt-failed" | "unknown";

const SUSPENSION_PREFIX = "suspend:";
const CREDENTIAL_TOKEN = "cred=";

/**
 * Encode the suspension kind in the durable `last_error` text. The column is
 * the only per-row reason carrier (§7.1 DDL), so the kind rides a stable,
 * machine-checkable prefix; the human-readable detail stays after it.
 * `credentialFingerprint` is a SHA-256 of the ENCRYPTED credential envelope
 * (never of the plaintext key) and carries no secret — it exists purely so a
 * later pass can tell "same credentials, same mismatch" from "the operator
 * corrected the credentials", which is what keeps identity-mismatch
 * suspension durable without re-proving it on every cron pass.
 */
export function suspensionReasonOf(kind: SuspensionKind, text: string, credentialFingerprint?: string): string {
  const suffix = credentialFingerprint === undefined ? "" : ` ${CREDENTIAL_TOKEN}${credentialFingerprint}`;
  return `${SUSPENSION_PREFIX}${kind}: ${text}${suffix}`;
}

/**
 * Read back the credential fingerprint recorded at suspension time, or null
 * when none was recorded (missing mapping, a legacy row, or a suspension
 * written before this encoding).
 */
export function suspensionCredentialOf(lastError: string | null): string | null {
  if (lastError === null) return null;
  const match = /(?:^|\s)cred=([0-9a-f]{64})(?:\s|$)/.exec(lastError);
  return match?.[1] ?? null;
}

/**
 * Read back the suspension kind from a durable reason. Anything unrecognized
 * (legacy rows written before this encoding, or free-text operator notes) is
 * `unknown` — treated exactly like a non-status-driven suspension, so an
 * unclassifiable pair never auto-re-enables without an identity proof.
 */
export function suspensionKindOf(lastError: string | null): SuspensionKind {
  if (lastError === null || !lastError.startsWith(SUSPENSION_PREFIX)) return "unknown";
  const rest = lastError.slice(SUSPENSION_PREFIX.length);
  const colon = rest.indexOf(":");
  const kind = colon === -1 ? rest : rest.slice(0, colon);
  switch (kind) {
    case "disabled":
    case "identity-mismatch":
    case "missing":
    case "deleted":
    case "decrypt-failed":
      return kind;
    default:
      return "unknown";
  }
}

const FREE_LEASE_SQL = "(lease_until_ms IS NULL OR lease_until_ms <= ?)";

/**
 * Degraded-cleanup gate (spec §7.7 step 11: "Cleanup must not delete the
 * only unconfirmed degraded-publication evidence"). The remote body match is
 * the ONLY recovery channel for a degraded send whose proof was lost
 * (`discoverUncertainPublication`), so deleting that comment while its
 * journal row is still non-terminal would make the publication permanently
 * unprovable. Returns true when ANY degraded row for this exact scope still
 * sits in `prepared`/`sending`/`unknown` without persisted proof — the
 * caller then SKIPS the delete and leaves the evidence in place.
 *
 * `phase='failed'` is excluded on purpose: a definitively rejected degraded
 * notice was never published, so it has no remote evidence to preserve.
 */
export async function hasUnprovenDegradedPublication(db: D1Like, scope: Scope): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM review_publications
       WHERE app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ?
         AND kind = 'degraded' AND proof_json IS NULL
         AND phase IN ('prepared','sending','unknown')
       LIMIT 1`,
    )
    .bind(scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber)
    .first<{ id: string }>();
  return row !== null;
}

/**
 * The `created_ms` of a publication row — the §7.11.1 prepared-send age gate.
 */
export async function getPublicationCreatedMs(db: D1Like, id: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT created_ms FROM review_publications WHERE id = ?`)
    .bind(id)
    .first<{ created_ms: number }>();
  return row?.created_ms ?? null;
}

/**
 * Release the live lease and schedule the next recovery attempt (backoff)
 * after a failed attempt on a CONFIRMED row (local-apply failure — the
 * phase is retained). Phase-preserving by design: a confirmed publication
 * that failed its local apply stays confirmed.
 */
export async function deferPublicationRecovery(
  db: D1Like,
  id: string,
  lease: Lease,
  nextAttemptMs: number,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET next_attempt_ms = ?, last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND holder = ? AND lease_epoch = ?`,
    )
    .bind(nextAttemptMs, recoveryReason(reason), nowMs, id, lease.holder, lease.epoch)
    .run();
  return result.meta.changes > 0;
}

/**
 * Return an attempt the recovery claim consumed when the run budget refused the
 * work BEFORE any request left the Worker (§8.1: exhaustion is an admission
 * outcome, not a failed attempt). Both lane counters are returned because the
 * claim charged both; the row goes back to `idle` (a fenced, recoverable state
 * for every phase) and stays due, so the next pass retries with a fresh
 * allowance. `action_reason` retains why it was returned.
 */
export async function refundPublicationRecoveryClaim(
  db: D1Like,
  input: { publicationId: string; lease: Lease; reason: string; nowMs: number },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
              trigger_attempts = CASE WHEN trigger_action_armed = 1 AND trigger_attempts > 0
                                      THEN trigger_attempts - 1 ELSE trigger_attempts END,
              -- A refunded scan is still recovery-owned: never hand a
              -- prepared row back to the ordinary first-send path as
              -- idle/prepared. unknown is discovery-only, so the next pass
              -- re-observes and re-certifies before any send.
              phase = CASE WHEN phase = 'prepared' THEN 'unknown' ELSE phase END,
              recovery_action = 'idle', action_reason = ?, last_error = ?,
              next_attempt_ms = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ?
          AND recovery_state = 'pending' AND proof_json IS NULL
          AND recovery_action = 'discovering'
          AND phase IN ('prepared','sending','unknown')
          AND lease_until_ms IS NOT NULL AND lease_until_ms > ?`,
    )
    .bind(
      recoveryReason(input.reason), recoveryReason(input.reason), input.nowMs, input.nowMs,
      input.publicationId, input.lease.holder, input.lease.epoch, input.nowMs,
    )
    .run();
  return result.meta.changes === 1;
}

/**
 * Take a due row out of this pass when its App is paused (the kill switch) or
 * its credentials cannot be used: the pause is not a failed attempt, and the
 * same row must not keep taking this pass's only slot from healthy Apps. The
 * action loses its priority tier (the certificate, if any, is kept but is only
 * usable after rediscovery) so an older paused row sorts behind healthy work.
 */
export async function deferPausedPublication(
  db: D1Like,
  input: { publicationId: string; nextAttemptMs: number; reason: string; nowMs: number },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET next_attempt_ms = ?, last_error = ?, updated_ms = ?,
              -- Recovery-owned authority is never handed to the ordinary send
              -- path by a defer: a claimed/discovered/prepared row becomes
              -- discovery-only, and its certificate must be re-earned.
              phase = CASE WHEN recovery_action <> 'idle' AND phase = 'prepared'
                           THEN 'unknown' ELSE phase END,
              recovery_action = 'idle'
        WHERE id = ? AND recovery_state = 'pending' AND proof_json IS NULL
          AND recovery_action IN ('idle','discovering','ready-to-send','sending')
          AND phase IN ('prepared','sending','unknown')
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)`,
    )
    .bind(input.nextAttemptMs, recoveryReason(input.reason), input.nowMs, input.publicationId, input.nowMs)
    .run();
  return result.meta.changes === 1;
}

/**
 * Undo a claim whose send never reached GitHub (spec §7.11.1). The run
 * transport refuses a request BEFORE dispatch once the request allowance is
 * spent; when that refusal lands inside an already-claimed publication send,
 * the claim is pure bookkeeping (one attempt counted, phase moved
 * `prepared`→`sending`) wrapped around work that never happened. This
 * restores the exact pre-claim send state — `prepared` again, due (no
 * `next_attempt_ms`), lease released, the attempt returned — so the
 * publication stays retryable by the next run.
 *
 * The phase this row must NOT take is `unknown`: that means a send MAY have
 * landed and is reserved for post-attempt uncertainty (§7.7), so recording a
 * never-dispatched send there would strand a retryable publication behind
 * read-only discovery permanently. A budget refusal is likewise not one of
 * the 5 attempts: exhaustion is an admission outcome, not a failed send.
 *
 * Fenced on the live claim (`holder` + `lease_epoch`) and `phase='sending'`,
 * so a row another invocation already moved (confirmed/failed/unknown) is
 * left untouched — `false` tells the caller to report the unexpected state
 * instead of assuming the restore applied. `lease_epoch` is deliberately not
 * rewound: epochs are monotonic fencing tokens, and reusing one would let a
 * stale holder win a later claim.
 */
export async function releaseUnspentPublicationClaim(
  db: D1Like,
  id: string,
  lease: Lease,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET phase = 'prepared', attempts = attempts - 1,
           holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND holder = ? AND lease_epoch = ?
         AND phase = 'sending' AND attempts > 0`,
    )
    .bind(nowMs, id, lease.holder, lease.epoch)
    .run();
  return result.meta.changes > 0;
}

/** One applied publication's post-apply line batch: is work still pending, has
 *  a dispatch intent already been recorded (the batch may have been sent), and
 *  how many of its associations carry a captured comment id. */
export type LineBatchState = { pending: boolean; dispatched: boolean; captures: number };

/**
 * Read the batch's durable state. `dispatched` is the §7.9a evidence question:
 * an intent means some lane took the send right for this exact batch, so the
 * only remaining work is read-only discovery — never a second send. A row that
 * predates the column carries `LINE_DISPATCH_UNKNOWN` and is treated the same
 * way: its intent is unknown, not absent. `captures` is the optimistic token a
 * failure observation carries: it must still match when the failure is
 * recorded, or a concurrent capture (full or partial) invalidates it. It is
 * DERIVED from the thread rows, so re-writing an already-captured id moves it
 * not at all — only a NEW id does.
 */
export async function readLineBatchState(db: D1Like, id: string): Promise<LineBatchState> {
  const row = await db
    .prepare(`SELECT line_dispatch_ms FROM review_publications WHERE id = ?`)
    .bind(id)
    .first<{ line_dispatch_ms: number | null }>();
  if (row === null) return { pending: false, dispatched: false, captures: 0 };
  const counts = await db
    .prepare(
      `SELECT SUM(CASE WHEN review_id IS NULL THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN review_id IS NOT NULL THEN 1 ELSE 0 END) AS captures
         FROM review_threads WHERE publication_id = ?`,
    )
    .bind(id)
    .first<{ pending: number | null; captures: number | null }>();
  return {
    pending: (counts?.pending ?? 0) > 0,
    dispatched: row.line_dispatch_ms !== null,
    captures: counts?.captures ?? 0,
  };
}

/**
 * §7.9a condition 2: the applied mark cleared the journal claim, so the no-Check
 * lane's line batch takes a FRESH claim of its own — and records the DISPATCH
 * INTENT in that same conditional transition. One statement decides who may
 * send this exact batch: the row must be `applied`, carry no prior intent, hold
 * a free/expired lease, and still have an uncaptured line intent. `null` means
 * the batch was already dispatched (discovery only), another lane owns it, or
 * nothing is pending.
 */
export async function recordLineDispatchIntent(
  db: D1Like,
  id: string,
  holder: string,
  nowMs: number,
): Promise<Lease | null> {
  if (holder.length === 0) throw new Error("finding-lifecycle: line-batch claim requires a nonblank holder identity");
  const claim = await db
    .prepare(
      `UPDATE review_publications
          SET holder = ?, lease_epoch = lease_epoch + 1, lease_until_ms = ?,
              line_dispatch_ms = ?, updated_ms = ?
        WHERE id = ? AND phase = 'applied' AND line_dispatch_ms IS NULL
          AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
          AND EXISTS (SELECT 1 FROM review_threads t WHERE t.publication_id = ? AND t.review_id IS NULL)
        RETURNING holder, lease_epoch, lease_until_ms`,
    )
    .bind(holder, nowMs + PUBLICATION_LEASE_MS, nowMs, nowMs, id, nowMs, id)
    .run<{ holder: string; lease_epoch: number; lease_until_ms: number | null }>();
  const written = claim.results[0];
  if (
    written === undefined ||
    written.holder !== holder ||
    written.lease_until_ms !== nowMs + PUBLICATION_LEASE_MS
  ) {
    return null;
  }
  return { holder: written.holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms };
}

/**
 * Hand the line-batch send right back under the exact epoch it was granted with.
 * `sent: true` (the batch landed, or may have) KEEPS the durable intent — from
 * then on the work is discovery. `sent: false` is a definitive pre-send refusal:
 * nothing left the Worker, so the intent is cleared and a later lane may record
 * a new one. `phase` stays `applied` in both cases.
 */
export async function releaseLineDispatch(
  db: D1Like,
  id: string,
  lease: Lease,
  nowMs: number,
  sent: boolean,
): Promise<boolean> {
  const released = await db
    .prepare(
      `UPDATE review_publications
          SET holder = NULL, lease_until_ms = NULL,
              line_dispatch_ms = CASE WHEN ? THEN line_dispatch_ms ELSE NULL END,
              updated_ms = ?
        WHERE id = ? AND holder = ? AND lease_epoch = ? AND phase = 'applied'`,
    )
    .bind(sent ? 1 : 0, nowMs, id, lease.holder, lease.epoch)
    .run();
  return released.meta.changes > 0;
}

/** One discovery pass's durable outcome: the failed-readback count after it,
 *  and whether that pass left the batch unresolvable. */
export type LineDiscoveryOutcome = { attempts: number; unresolvable: boolean };

/**
 * ONE discovery pass that persisted no progress, recorded durably on the batch.
 * The count therefore means CONSECUTIVE discovery attempts that saved nothing
 * (not lifetime attempts, and not attempts that merely left comments missing);
 * a write that threw saved nothing and counts. The count is monotone because a
 * clock-based bound would re-admit the row on every slow pass; at `bound`
 * failures the batch leaves the eligible set with the reason the LAST pass
 * observed, so an operator can see why recovery stopped. The row, its count
 * and its reason stay (leaving the set is not deletion), and a row already
 * unresolvable returns `null` — the caller has nothing new to report.
 *
 * The write is OPTIMISTIC on the capture state this attempt observed
 * (`readLineBatchState().captures`, derived from the thread rows): a concurrent
 * pass that saved a NEW comment id moves it, so this stale observation changes
 * nothing — not the count, not the marker — instead of retiring a batch that is
 * still making progress. The same predicate keeps a completed batch unmarkable.
 *
 * It deliberately does NOT stamp `updated_ms`. Attribution of a reused
 * same-head journal row is that column's LAST WRITE (the Check wait's probe),
 * and a bookkeeping count is not a write by any attempt: stamping it would let
 * a recovery pass hand an old publication's proof to a newer generation.
 */
export async function recordLineDiscoveryFailure(
  db: D1Like,
  id: string,
  reason: string,
  observedCaptures: number,
  nowMs: number,
  bound: number,
): Promise<LineDiscoveryOutcome | null> {
  const result = await db
    .prepare(
      `UPDATE review_publications
          SET line_discovery_attempts = line_discovery_attempts + 1,
              line_unresolvable_ms =
                CASE WHEN line_discovery_attempts + 1 >= ? THEN ? ELSE line_unresolvable_ms END,
              line_unresolvable_reason =
                CASE WHEN line_discovery_attempts + 1 >= ? THEN ? ELSE line_unresolvable_reason END
        WHERE id = ? AND phase = 'applied' AND line_unresolvable_ms IS NULL
          AND (SELECT COUNT(*) FROM review_threads t WHERE t.publication_id = ? AND t.review_id IS NOT NULL) = ?
          AND EXISTS (SELECT 1 FROM review_threads t WHERE t.publication_id = ? AND t.review_id IS NULL)
        RETURNING line_discovery_attempts, line_unresolvable_ms`,
    )
    .bind(bound, nowMs, bound, reason, id, id, observedCaptures, id)
    .run<{ line_discovery_attempts: number; line_unresolvable_ms: number | null }>();
  const written = result.results[0];
  if (written === undefined) return null;
  return {
    attempts: written.line_discovery_attempts,
    unresolvable: written.line_unresolvable_ms !== null,
  };
}

/**
 * A discovery pass that PERSISTED at least one NEW comment id clears the count —
 * a partial capture is progress, even while other comments stay missing, so the
 * batch must not carry earlier misses toward a cap it no longer deserves. Only
 * the counter moves (no `updated_ms` stamp — see `recordLineDiscoveryFailure`);
 * an unresolvable batch is never selected, so its marker columns cannot be
 * cleared from here.
 */
export async function resetLineDiscoveryFailures(db: D1Like, id: string): Promise<void> {
  await db
    .prepare(
      `UPDATE review_publications
          SET line_discovery_attempts = 0
        WHERE id = ? AND line_discovery_attempts > 0 AND line_unresolvable_ms IS NULL`,
    )
    .bind(id)
    .run();
}

/**
 * Persist the captured line-comment ids against their associations (the §7.7
 * step 10 capture). Replay-safe and scoped to the publication, so a discovery
 * pass in another lane can complete what a send could not read back.
 *
 * Only an UNC captured association is written: a re-listed id is not progress,
 * and rewriting it must not look like any. Returns how many associations this
 * call NEWLY captured — the caller's only "progress" signal, and the value the
 * derived capture count (the optimistic token) moves by. The publication row is
 * deliberately not touched: this is not a write any attempt should be
 * attributed by (see `recordLineDiscoveryFailure`).
 */
export async function captureLineComments(
  db: D1Like,
  publicationId: string,
  reviewId: number | null,
  posted: readonly { associationId: string; commentId: number }[],
  nowMs: number,
): Promise<number> {
  if (posted.length === 0) return 0;
  const results = await db.batch(
    posted.map((p) =>
      db
        .prepare(
          `UPDATE review_threads
              SET review_id = ?, comment_id = ?, updated_ms = ?
            WHERE id = ? AND publication_id = ? AND review_id IS NULL`,
        )
        .bind(reviewId, p.commentId, nowMs, p.associationId, publicationId),
    ),
  );
  return results.reduce((captured, result) => captured + result.meta.changes, 0);
}

/**
 * The post-apply line lane's selection: applied rows that still carry an
 * uncaptured line intent and no live holder. `line_dispatch_ms` is deliberately
 * not filtered — a dispatched row is returned so the recovery lane can run the
 * read-only discovery the intent allows. A batch marked UNRESOLVABLE by the
 * discovery bound is not returned at all: it can never resolve, so leaving it
 * in the bounded selection would only starve newer batches. Within the
 * resolvable set the order stays oldest-first. The selection is driven from
 * the few uncaptured threads (idx_thread_uncaptured), not from the whole
 * applied-publication history.
 */
export async function listLineBatchRecovery(db: D1Like, nowMs: number, limit: number): Promise<PublicationRow[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM review_publications p
        WHERE p.phase = 'applied'
          AND p.line_unresolvable_ms IS NULL
          AND (p.lease_until_ms IS NULL OR p.lease_until_ms <= ?)
          AND p.id IN (SELECT t.publication_id FROM review_threads t WHERE t.review_id IS NULL)
        ORDER BY COALESCE(p.applied_ms, p.updated_ms), p.id
        LIMIT ?`,
    )
    .bind(nowMs, limit)
    .all<ReviewPublicationRow>();
  return rows.results.map(publicationRowOf);
}


/** The exact degraded comment a cleanup and its publishers contend on. */
export type DegradedTargetRef = { scope: Scope; commentId: number };

const DEGRADED_TARGET_COLUMNS = "app_id = ? AND installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND comment_id = ?";

function degradedTargetBinds({ scope, commentId }: DegradedTargetRef): [string, number, string, string, number, number] {
  return [scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber, commentId];
}

/**
 * Claim writer exclusion for ONE degraded target comment (spec §7.9a condition
 * 3). The cleanup takes it before DELETE; a degraded publisher (its staging AND
 * its recovery send) takes it before an UPDATE of that comment. One conditional
 * row, one epoch: a live holder refuses the other side, and a target whose last
 * DELETE is UNRESOLVED (`unresolved_ms` set) refuses every writer until a fresh
 * complete observation proves the outcome — there is no time bound that quietly
 * re-opens it.
 */
export async function claimDegradedTarget(
  db: D1Like,
  input: DegradedTargetRef & { holder: string; nowMs: number; deleting?: boolean },
): Promise<Lease | null> {
  if (input.holder.length === 0) throw new Error("finding-lifecycle: degraded target claim requires a nonblank holder identity");
  const unresolvedMs = input.deleting === true ? input.nowMs : null;
  const claim = await db
    .prepare(
      `INSERT INTO degraded_target_leases
         (app_id, installation_id, owner, repo, pr_number, comment_id,
          holder, lease_epoch, lease_until_ms, unresolved_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT (app_id, installation_id, owner, repo, pr_number, comment_id) DO UPDATE
         SET holder = excluded.holder,
             lease_epoch = degraded_target_leases.lease_epoch + 1,
             lease_until_ms = excluded.lease_until_ms,
             unresolved_ms = excluded.unresolved_ms,
             updated_ms = excluded.updated_ms
         WHERE (degraded_target_leases.lease_until_ms IS NULL
                OR degraded_target_leases.lease_until_ms <= ?)
           AND degraded_target_leases.unresolved_ms IS NULL
       RETURNING holder, lease_epoch, lease_until_ms`,
    )
    .bind(
      ...degradedTargetBinds(input),
      input.holder,
      input.nowMs + PUBLICATION_LEASE_MS,
      unresolvedMs,
      input.nowMs,
      input.nowMs,
    )
    .run<{ holder: string; lease_epoch: number; lease_until_ms: number | null }>();
  const written = claim.results[0];
  if (
    written === undefined ||
    written.holder !== input.holder ||
    written.lease_until_ms !== input.nowMs + PUBLICATION_LEASE_MS
  ) {
    return null;
  }
  return { holder: written.holder, epoch: written.lease_epoch, untilMs: written.lease_until_ms };
}

/**
 * Hand the target exclusion back under the exact epoch it was granted with.
 * `keep: true` leaves the UNRESOLVED marker set (a DELETE that may have landed):
 * no writer and no new delete may use the target again — there is no observation
 * that can prove a late DELETE will not land, so this is a permanent exclusion
 * (the plan's boundary note). `keep: false` is a known response, which is proof,
 * and frees the target.
 */
export async function releaseDegradedTarget(
  db: D1Like,
  input: DegradedTargetRef & { lease: Lease; nowMs: number; keep: boolean },
): Promise<boolean> {
  const released = await db
    .prepare(
      `UPDATE degraded_target_leases
          SET holder = NULL, lease_until_ms = NULL,
              unresolved_ms = CASE WHEN ? THEN ? ELSE NULL END,
              updated_ms = ?
        WHERE ${DEGRADED_TARGET_COLUMNS} AND holder = ? AND lease_epoch = ?`,
    )
    .bind(
      input.keep ? 1 : 0,
      input.nowMs,
      input.nowMs,
      ...degradedTargetBinds(input),
      input.lease.holder,
      input.lease.epoch,
    )
    .run();
  return released.meta.changes === 1;
}

/**
 * After an UNCERTAIN send/discovery attempt (spec §7.7 "Remote unknowns"):
 * the row becomes phase `unknown` (from `sending`) — the payload is retained
 * and ONLY read-only discovery may touch it — plus backoff and the released
 * lease. An already-`unknown` row stays unknown.
 */
export async function markPublicationUnknown(
  db: D1Like,
  id: string,
  lease: Lease,
  nextAttemptMs: number,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET phase = CASE WHEN phase = 'sending' THEN 'unknown' ELSE phase END,
           next_attempt_ms = ?, last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND holder = ? AND lease_epoch = ?`,
    )
    .bind(nextAttemptMs, recoveryReason(reason), nowMs, id, lease.holder, lease.epoch)
    .run();
  return result.meta.changes > 0;
}

/**
 * The definitive pre-send rejection (spec §7.7 "A known definitive rejection
 * before any successful/unknown send is failed, not published"): the staged
 * row is marked `phase='failed'` under the live lease, which is exactly what
 * separates it from the post-attempt `unknown`. The complete payload, its
 * digest, the attempt count and the epoch history are RETAINED so operator
 * inspection still works; only the lease is released. Recovery never re-sends
 * a failed row (`reconcilePublications` skips the phase) — a re-send would be
 * the blind second create §7.7 forbids. Returns whether the transition
 * applied.
 */
export async function markPublicationFailed(
  db: D1Like,
  id: string,
  lease: Lease,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET phase = 'failed', last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND holder = ? AND lease_epoch = ?
         AND phase IN ('prepared','sending','unknown')`,
    )
    .bind(recoveryReason(reason), nowMs, id, lease.holder, lease.epoch)
    .run();
  return result.meta.changes > 0;
}

/**
 * The attempt cap (spec §7.11.1: "at 5 failures → local-error/unknown
 * retained with structured warning containing App/scope/work ID and reason,
 * no payload/secret"): the row is retained for operator inspection with a
 * durable local-error, lease released, phase unchanged (unknown stays
 * unknown; prepared/confirmed stay theirs — the operator sees the real
 * phase).
 */
export async function markPublicationLocalError(
  db: D1Like,
  id: string,
  lease: Lease,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET recovery_state = 'local-error', last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND holder = ? AND lease_epoch = ?`,
    )
    .bind(recoveryReason(reason), nowMs, id, lease.holder, lease.epoch)
    .run();
  return result.meta.changes > 0;
}

/**
 * A newer publication round already owns the PR surface (read-only
 * pre-send evidence): "Never send a stale initial publication over a newer
 * round" (§7.11.1). The row becomes phase `superseded` — terminal, no
 * publication, no closure — with recovery `done` (nothing left to recover)
 * and its lease released. Guarded to non-terminal phases and a FREE lease:
 * a row another invocation holds is never yanked mid-send.
 */
export async function supersedePublication(db: D1Like, id: string, reason: string, nowMs: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET phase = 'superseded', recovery_state = 'done', last_error = ?,
           holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND phase IN ('prepared','sending','unknown','confirmed') AND ${FREE_LEASE_SQL}`,
    )
    .bind(recoveryReason(reason), nowMs, id, nowMs)
    .run();
  return result.meta.changes > 0;
}

/**
 * Durable App-lifecycle suspension (spec §7.6/§7.11.1): missing mapping,
 * disabled or deleted App — every pending recovery row of the EXACT
 * `(app_id, installation_id)` pair stops (no cross-bot substitution), lease
 * released, attempts untouched. Returns the number of suspended rows.
 */
export async function suspendPublicationRecovery(
  db: D1Like,
  pair: { appId: string; installationId: number },
  input: { kind: SuspensionKind; reason: string; credentialFingerprint?: string },
  nowMs: number,
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE review_publications
       SET recovery_state = 'suspended', last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE app_id = ? AND installation_id = ? AND recovery_state IN ('pending','suspended') AND ${FREE_LEASE_SQL}`,
    )
    .bind(
      suspensionReasonOf(input.kind, recoveryReason(input.reason), input.credentialFingerprint),
      nowMs,
      pair.appId,
      pair.installationId,
      nowMs,
    )
    .run();
  return result.meta.changes;
}

/** The thread-lane twin of `suspendPublicationRecovery`. */
export async function suspendResolutionRecovery(
  db: D1Like,
  pair: { appId: string; installationId: number },
  input: { kind: SuspensionKind; reason: string; credentialFingerprint?: string },
  nowMs: number,
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE review_threads
       SET resolution_state = 'suspended', last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE app_id = ? AND installation_id = ? AND resolution_state IN ('pending','retry','suspended') AND ${FREE_LEASE_SQL}`,
    )
    .bind(
      suspensionReasonOf(input.kind, recoveryReason(input.reason), input.credentialFingerprint),
      nowMs,
      pair.appId,
      pair.installationId,
      nowMs,
    )
    .run();
  return result.meta.changes;
}

/**
 * Distinct suspended `(app_id, installation_id)` pairs across both lanes,
 * bounded and durably rotated by exact pair, including unavailable pairs.
 * All reasons for each selected pair are read before deciding proof policy.
 * This advances the scan cursor before returning the re-enable probe input
 * (§7.11.1: "Suspended rows are checked
 * for exact-App re-enable before returning to pending"). `requiresIdentityProof`
 * is true when ANY of the pair's suspended rows was suspended for a reason
 * other than a disabled App (identity mismatch, missing mapping, deleted App,
 * decrypt failure, or a legacy/unclassifiable reason): the §7.6 policy allows
 * the status-driven resume for a genuinely re-enabled App, but every other
 * kind must stay suspended until a successful exact-App identity proof
 * (P67-QC-007) — otherwise each pass re-enables the pair, rediscovers the same
 * mismatch and re-suspends it.
 *
 * `credentialFingerprint` is the encrypted-envelope digest recorded when the
 * pair was suspended, or null when none was recorded / the rows disagree. It
 * lets the caller skip the identity probe entirely while the credentials are
 * demonstrably unchanged (no remote work, no churn) and prove identity only
 * after an operator credential correction.
 */
export async function listSuspendedLifecycleApps(
  db: D1Like,
  limit: number,
): Promise<
  { appId: string; installationId: number; requiresIdentityProof: boolean; credentialFingerprint: string | null }[]
> {
  if (limit <= 0) return [];
  const cursor = await db
    .prepare(
      `SELECT app_id, installation_id FROM lifecycle_recovery_cursor WHERE id = 1`,
    )
    .first<{ app_id: string; installation_id: number }>();
  const rows = await db
    .prepare(
      `WITH reasons AS (
         SELECT app_id, installation_id, last_error FROM review_publications
         WHERE recovery_state = 'suspended'
         UNION
         SELECT app_id, installation_id, last_error FROM review_threads
         WHERE resolution_state = 'suspended'
       ), pairs AS (
         SELECT DISTINCT app_id, installation_id FROM reasons
       ), page AS (
         SELECT app_id, installation_id,
                CASE WHEN (app_id, installation_id) > (?, ?) THEN 0 ELSE 1 END AS wrapped
         FROM pairs
         ORDER BY wrapped, app_id, installation_id LIMIT ?
       )
       SELECT r.app_id, r.installation_id, r.last_error
       FROM page p JOIN reasons r
         ON r.app_id = p.app_id AND r.installation_id = p.installation_id
       ORDER BY p.wrapped, p.app_id, p.installation_id`,
    )
    .bind(cursor?.app_id ?? "", cursor?.installation_id ?? -1, limit)
    .all<{ app_id: string; installation_id: number; last_error: string | null }>();
  type Merged = {
    appId: string;
    installationId: number;
    requiresIdentityProof: boolean;
    credentialFingerprint: string | null;
    conflicting: boolean;
  };
  const merged = new Map<string, Merged>();
  for (const row of rows.results) {
    const key = `${row.app_id}:${row.installation_id}`;
    const existing = merged.get(key);
    const recorded = suspensionCredentialOf(row.last_error);
    let credentialFingerprint = existing?.credentialFingerprint ?? null;
    let conflicting = existing?.conflicting ?? false;
    if (recorded !== null) {
      if (credentialFingerprint === null) credentialFingerprint = recorded;
      else if (credentialFingerprint !== recorded) conflicting = true;
    }
    merged.set(key, {
      appId: row.app_id,
      installationId: row.installation_id,
      requiresIdentityProof: (existing?.requiresIdentityProof ?? false) || suspensionKindOf(row.last_error) !== "disabled",
      credentialFingerprint,
      conflicting,
    });
  }
  const selected = [...merged.values()];
  const last = selected.at(-1);
  if (last) {
    await db.prepare(
      `INSERT INTO lifecycle_recovery_cursor (id, app_id, installation_id) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET app_id = excluded.app_id, installation_id = excluded.installation_id`,
    ).bind(last.appId, last.installationId).run();
  }
  return selected.map((entry) => ({
    appId: entry.appId,
    installationId: entry.installationId,
    requiresIdentityProof: entry.requiresIdentityProof,
    credentialFingerprint: entry.conflicting ? null : entry.credentialFingerprint,
  }));
}

/**
 * Exact-App re-enable (spec §7.6: "Re-enable allows due suspended rows to
 * resume with the same IDs and fresh fencing"): the caller has re-verified
 * the pair's App is active and not deleted. Rows resume with cleared leases
 * and due immediately; payloads/proofs/remote ids/verified snapshots are
 * retained. Threads resume as `retry`, publications as `pending`.
 */
export async function reenableLifecycleForApps(
  db: D1Like,
  pairs: { appId: string; installationId: number }[],
  nowMs: number,
): Promise<void> {
  for (const pair of pairs) {
    await db
      .prepare(
        `UPDATE review_publications
         SET recovery_state = 'pending', next_attempt_ms = NULL, last_error = NULL,
             holder = NULL, lease_until_ms = NULL, updated_ms = ?
         WHERE app_id = ? AND installation_id = ? AND recovery_state = 'suspended'`,
      )
      .bind(nowMs, pair.appId, pair.installationId)
      .run();
    await db
      .prepare(
        `UPDATE review_threads
         SET resolution_state = 'retry', next_attempt_ms = NULL, last_error = NULL,
             holder = NULL, lease_until_ms = NULL, updated_ms = ?
         WHERE app_id = ? AND installation_id = ? AND resolution_state = 'suspended'`,
      )
      .bind(nowMs, pair.appId, pair.installationId)
      .run();
  }
}

/**
 * The full recovery-relevant view of one resolution-queue row (M8): the
 * stored verified snapshot to re-drive §7.5 with, the attempts counter for
 * backoff/give-up decisions, and the authenticated scope. Null when the row
 * is gone.
 */
export async function getResolutionRecoveryRow(
  db: D1Like,
  id: string,
): Promise<{ scope: Scope; verifiedJson: string; attempts: number } | null> {
  const row = await db
    .prepare(
      `SELECT app_id, installation_id, owner, repo, pr_number, verified_json, attempts
       FROM review_threads WHERE id = ?`,
    )
    .bind(id)
    .first<{
      app_id: string; installation_id: number; owner: string; repo: string;
      pr_number: number; verified_json: string | null; attempts: number;
    }>();
  if (row === null || row.verified_json === null) return null;
  return {
    scope: {
      appId: row.app_id, installationId: row.installation_id,
      owner: row.owner, repo: row.repo, prNumber: row.pr_number,
    },
    verifiedJson: row.verified_json,
    attempts: row.attempts,
  };
}

/**
 * A needs-recheck resolve outcome (HEAD/conversation/context mismatch —
 * spec §7.11.1: "no blind retry at a new snapshot"): the association stops
 * cycling through the recovery selectors while the old concern stays
 * untouched for the next real review. The next real review's fresh
 * assessment re-enqueues it with a new publication id.
 */
export async function recordNeedsRecheck(db: D1Like, id: string, reason: string, nowMs: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_threads
       SET resolution_state = 'needs-recheck', last_error = ?, next_attempt_ms = NULL,
           holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND resolution_state IN ('pending','retry') AND ${FREE_LEASE_SQL}`,
    )
    .bind(recoveryReason(reason), nowMs, id, nowMs)
    .run();
  return result.meta.changes > 0;
}

/**
 * Backoff after a failed resolve attempt (the §7.5 surface already released
 * the lease and retained `retry`): schedule the next attempt, keep the
 * durable reason. Bookkeeping only — attempts are never reset here.
 */
export async function deferResolutionRecovery(
  db: D1Like,
  id: string,
  nextAttemptMs: number,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_threads
       SET next_attempt_ms = ?, last_error = ?, holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND resolution_state IN ('pending','retry') AND ${FREE_LEASE_SQL}`,
    )
    .bind(nextAttemptMs, recoveryReason(reason), nowMs, id, nowMs)
    .run();
  return result.meta.changes > 0;
}

/**
 * The resolution-lane attempt cap (spec §7.11.1): a terminal, VISIBLE
 * local-error with the structured App/scope/work-ID + reason line — the row
 * is retained (never deleted); only the operator retry reopens it.
 */
export async function markResolutionLocalError(db: D1Like, id: string, reason: string, nowMs: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE review_threads
       SET resolution_state = 'local-error', last_error = ?, next_attempt_ms = NULL,
           holder = NULL, lease_until_ms = NULL, updated_ms = ?
       WHERE id = ? AND resolution_state IN ('pending','retry') AND ${FREE_LEASE_SQL}`,
    )
    .bind(recoveryReason(reason), nowMs, id, nowMs)
    .run();
  return result.meta.changes > 0;
}
