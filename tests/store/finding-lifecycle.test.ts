import { RECONCILE_DEFAULTS } from "../../src/contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import type { MstarReviewFinding, MstarReviewV1 } from "@mstar-harness/engine/review-qc";
import {
  absenceEvidenceIsAuthoritative,
  applyPublishedLifecycle,
  authorizePublicationRepublish,
  claimPublication,
  claimPublicationRecovery,
  clearPublicationActionSuccess,
  countRecheckableFindings,
  hasUnprovenDegradedPublication,
  listPublicationRecovery,
  listResolutionRecovery,
  listSuspendedLifecycleApps,
  markPublicationAdoptionCandidate,
  markPublicationFailed,
  markPublicationUnknown,
  PHASE_PREPARED_DISPATCH_EVIDENCE,
  PUBLICATION_ABSENCE_MAX_AGE_MS,
  claimPublicationRepublish,
  publicationDispatchFact,
  parkExhaustedPublicationAction,
  publicationEvidenceOf,
  PUBLICATION_LEASE_MS,
  PUBLICATION_MAX_BYTES,
  readPublication,
  readPublicationProof,
  rearmPublicationFromTrigger,
  refundRepublishAuthorization,
  settlePublicationDispatch,
  recordPublicationAbsence,
  recordPublicationActionOutcome,
  recordPublicationProof,
  releaseUnspentPublicationClaim,
  retryLifecycleWork,
  selectAssessmentTargets,
  readLineBatchState,
  stagePublication,
  suspendPublicationRecovery,
  suspendResolutionRecovery,
  suspensionCredentialOf,
  suspensionKindOf,
  suspensionReasonOf,
  type LifecycleRound,
  type LineIntent,
  type Lease,
  type PublicationAbsenceEvidence,
  type PublicationPayload,
  type PublicationRecoveryClaim,
  type PublicationProof,
} from "../../src/store/finding-lifecycle";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import type { D1BatchResult, D1Like, D1StatementLike } from "../../src/store/types";
import { createArtifactStore, type ReviewArtifactDoc } from "../../src/store/artifact-store";
import { idemKey } from "../../src/contracts/idem";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { syncSplitPair, syncReviewBotColumn, createMigratedTestD1, seedTarget, type TestD1 } from "./helpers";
import { deliveryKeyOf, reserveAttemptHandoff } from "../../src/store/review-route-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const OTHER_APP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TARGET_ID = "11111111-2222-3333-4444-777777777777";
const OTHER_TARGET_ID = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff";
const SCOPE: Scope = { appId: APP_ID, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA2 = "ffffffffffffffffffffffffffffffffffffffff";

function seedAppRow(db: TestD1, id: string, githubAppId = 1001): void {
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(id, githubAppId, `lifecycle-test-${id}`);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
}

function createSeededTestD1(): TestD1 {
  const db = createMigratedTestD1();
  seedAppRow(db, APP_ID);
  seedAppRow(db, OTHER_APP_ID, 1002);
  seedTarget(db, APP_ID, { id: TARGET_ID });
  seedTarget(db, OTHER_APP_ID, { id: OTHER_TARGET_ID });
  return db;
}

function enginePayload(overrides: Partial<MstarReviewV1> = {}): MstarReviewV1 {
  return {
    schema: "mstar.review/v1",
    verdict: "needs fixes",
    summary_md: "One finding.",
    findings: [
      {
      mergeClass: "should-fix",
      category: "bug",
        file_path: "src/a.ts",
        line_start: 10,
        line_end: 12,
        title: "Null deref risk",
        body: "body",
        fingerprint_hint: "fp-1",
      } satisfies MstarReviewFinding,
    ],
    ...overrides,
  };
}

function artifactDoc(overrides: Partial<ReviewArtifactDoc> = {}): ReviewArtifactDoc {
  return {
    kind: "review",
    key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA }),
    schema: "mstar.review/v1",
    payload: enginePayload(),
    appId: APP_ID,
    targetId: TARGET_ID,
    ...overrides,
  };
}

function originalFinding() {
  return {
    title: "Null deref risk",
    body: "Dereferencing possibly-null value.",
    filePath: "src/a.ts",
    lineStart: 10,
    lineEnd: 12,
    mergeClass: "should-fix" as const,
    category: "bug",
    fingerprintHint: "fp-1",
  };
}

function seenEntry(rowId: string, findingId: string) {
  return { rowId, findingId, original: originalFinding() };
}

function intent(associationId: string, findingRowId: string, publicationId: string, round: number): LineIntent {
  return {
    associationId,
    findingRowId,
    publicationId,
    scope: SCOPE,
    originalSha: SHA,
    round,
    path: "src/a.ts",
    line: 10,
    body: "Please fix this.",
    bodySha256: "a".repeat(64),
  };
}

function lifecycleRound(overrides: Partial<LifecycleRound> = {}): LifecycleRound {
  return {
    selectedRowIds: [],
    assessments: [],
    seen: [],
    resolutions: [],
    coverage: { totalOpen: 0, selected: 0, assessed: 0, omitted: 0, capped: 0, contextCoverage: "complete" },
    ...overrides,
  };
}

function payload(overrides: Partial<PublicationPayload> = {}): PublicationPayload {
  return {
    version: 1,
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    targetCommentId: null,
    body: "review body",
    bodySha256: "b".repeat(64),
    artifact: artifactDoc(),
    lifecycle: lifecycleRound(),
    lineIntents: [],
    ...overrides,
  };
}

function proof(id: string, pay: PublicationPayload, confirmedMs: number): PublicationProof {
  return {
    publicationId: id,
    scope: pay.scope,
    headSha: pay.headSha,
    kind: pay.kind,
    round: pay.round,
    commentId: 777,
    bodySha256: pay.bodySha256,
    confirmedMs,
  };
}

async function stageClaimProve(db: TestD1, id: string, pay: PublicationPayload, nowMs: number): Promise<Lease> {
  await stagePublication(db, { id, payload: pay, nowMs });
  const lease = await claimPublication(db, id, "consumer", nowMs + 1, "prepared");
  if (lease === null) throw new Error("test setup: claim failed");
  const recorded = await recordPublicationProof(db, id, lease, proof(id, pay, nowMs + 2), { atMs: nowMs + 2 });
  if (!recorded) throw new Error("test setup: proof recording failed");
  return lease;
}

function publicationRow(db: TestD1, id: string): {
  phase: string; recovery_state: string; attempts: number; holder: string | null;
  lease_epoch: number; proof_json: string | null; applied_ms: number | null; confirmed_ms: number | null;
  lease_until_ms: number | null; next_attempt_ms: number | null; last_error: string | null;
  publication_evidence: string | null; recovery_action: string; action_generation: number;
  action_reason: string | null; action_success: string | null; dispatch_state: string; trigger_attempts: number;
  trigger_max_attempts: number | null; trigger_action_armed: number; trigger_current_id: string | null;
  trigger_last_started_ms: number | null; trigger_next_ms: number | null;
  action_evidence_digest: string | null; action_evidence_ms: number | null;
  dispatch_evidence_json: string | null;
  send_authorized_ms: number | null; adoption_candidate_ms: number | null;
} {
  return db.raw.prepare("SELECT phase, recovery_state, attempts, holder, lease_epoch, proof_json, applied_ms, confirmed_ms, lease_until_ms, next_attempt_ms, last_error, publication_evidence, recovery_action, action_generation, action_reason, action_success, send_authorized_ms, adoption_candidate_ms, dispatch_state, dispatch_evidence_json, action_evidence_digest, action_evidence_ms, trigger_attempts, trigger_max_attempts, trigger_action_armed, trigger_current_id, trigger_last_started_ms, trigger_next_ms FROM review_publications WHERE id = ?").get(id) as never;
}

describe("stagePublication (spec §7.7 staging)", () => {
  test("round-trips the complete payload as a prepared, pending, unleased row", async () => {
    const db = createSeededTestD1();
    const pay = payload();
    const row = (await stagePublication(db, { id: "pub-1", payload: pay, nowMs: 1000 }))!;

    expect(row.id).toBe("pub-1");
    expect(row.phase).toBe("prepared");
    expect(row.recoveryState).toBe("pending");
    expect(row.lease).toBeNull();
    expect(row.proof).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.nextAttemptMs).toBeNull();
    expect(row.payload).toEqual(pay);

    const recovery = await listPublicationRecovery(db, 2000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(recovery.map((r) => r.id)).toEqual(["pub-1"]);
  });

  test("an insert conflict returns the existing IMMUTABLE payload (same id)", async () => {
    const db = createSeededTestD1();
    const first = (await stagePublication(db, { id: "pub-1", payload: payload({ body: "first body" }), nowMs: 1000 }))!;
    const second = (await stagePublication(db, { id: "pub-1", payload: payload({ body: "second body" }), nowMs: 2000 }))!;

    expect(second.id).toBe("pub-1");
    expect(second.payload.body).toBe("first body");
    expect(second).toEqual(first);
  });

  test("a second model result for the same scope+SHA+kind under a new id never overwrites", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload({ body: "first body" }), nowMs: 1000 });
    const second = (await stagePublication(db, { id: "pub-2", payload: payload({ body: "second body" }), nowMs: 2000 }))!;

    expect(second.id).toBe("pub-1");
    expect(second.payload.body).toBe("first body");
  });

  test("an oversize payload is rejected, never truncated", async () => {
    const db = createSeededTestD1();
    const oversized = payload({ body: "x".repeat(PUBLICATION_MAX_BYTES + 16) });
    await expect(stagePublication(db, { id: "pub-big", payload: oversized, nowMs: 1000 })).rejects.toThrow(/journal cap/);
    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_publications").get() as { n: number };
    expect(count.n).toBe(0);
  });

  test("a settlement that owns the attempt first refuses the journal", async () => {
    const db = createSeededTestD1();
    // The three shapes the fence must honor: a recovery take, settled, or
    // dead-lettered. Whichever write wins first owns the attempt. A live
    // settlement start (`settling_ms` alone) is NOT ownership.
    const owned = [
      "settle_attempt_ms = 5",
      "settled_ms = 6, settling_ms = NULL",
      "settlement_dead_letter = 'claim-stamp-unowned', settling_ms = NULL",
    ];
    for (const [index, state] of owned.entries()) {
      const attemptId = `attempt-fence-${index}`;
      const headSha = String(index).padStart(40, "0");
      const queued: ReviewJobPayload = {
        installation_id: SCOPE.installationId,
        owner: SCOPE.owner,
        repo: SCOPE.repo,
        pr_number: SCOPE.prNumber,
        head_sha: headSha,
        action: "opened",
        triggered_by: "pull_request",
        botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
        targetId: "target-fence",
        attachDeliveryId: `delivery-fence-${index}`,
      };
      // One scope/head/kind per case: the immutable journal is unique on that
      // triple, so the refusal must not be read as a conflict.
      await reserveAttemptHandoff(db, {
        deliveryKey: deliveryKeyOf(queued),
        attemptId,
        payload: queued,
        nowMs: 1_000,
        createdMs: 1_000,
        enqueuedMs: 0,
        deadlineMs: 900_000,
      });
      db.raw.prepare(`UPDATE review_attempt_handoffs SET ${state} WHERE attempt_id = ?`).run(attemptId);

      const refused = await stagePublication(db, {
        id: `pub-fence-${index}`,
        payload: payload({ admittedAttemptId: attemptId, headSha }),
        nowMs: 1_000,
      });
      expect(refused).toBeNull();
    }
    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_publications").get() as { n: number };
    expect(count.n).toBe(0);

    // The reverse order: a LIVE settlement start (settling_ms alone) is not
    // ownership, and nothing else took the last attempt, so its journal stages.
    db.raw
      .prepare(
        "UPDATE review_attempt_handoffs SET settlement_dead_letter = NULL, settle_attempt_ms = NULL, settling_ms = 5 WHERE attempt_id = ?",
      )
      .run("attempt-fence-2");
    const staged = await stagePublication(db, {
      id: "pub-fence-open",
      payload: payload({ admittedAttemptId: "attempt-fence-2", headSha: "0".repeat(39) + "2" }),
      nowMs: 2_000,
    });
    expect(staged?.id).toBe("pub-fence-open");
  });

  test("a recovery-owned attempt never reads another attempt's journal as its own", async () => {
    const db = createSeededTestD1();
    // Another attempt's IMMUTABLE journal already exists for this scope+SHA+kind,
    // so the second INSERT conflicts — but the conflict is not this attempt's.
    const other = await stagePublication(db, {
      id: "pub-other-attempt",
      payload: payload({ attemptId: "attempt-other" }),
      nowMs: 1_000,
    });
    expect(other?.id).toBe("pub-other-attempt");

    const attemptId = "attempt-current";
    const queued: ReviewJobPayload = {
      installation_id: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      pr_number: SCOPE.prNumber,
      head_sha: SHA,
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
      targetId: "target-current",
      attachDeliveryId: "delivery-current",
    };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(queued),
      attemptId,
      payload: queued,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = 5 WHERE attempt_id = ?").run(attemptId);

    // Refused by OWNERSHIP, not answered with the other attempt's journal: the
    // caller must take the ownership path (no publication effect).
    const refused = await stagePublication(db, {
      id: "pub-current",
      payload: payload({ admittedAttemptId: attemptId }),
      nowMs: 2_000,
    });
    expect(refused).toBeNull();

    // The other attempt's journal is preserved exactly; nothing new was staged.
    const rows = db.raw.query("SELECT id, payload_json, phase FROM review_publications").all() as Array<{
      id: string;
      payload_json: string;
      phase: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("pub-other-attempt");
    expect(rows[0]!.phase).toBe("prepared");
    expect(rows[0]!.payload_json).toBe(JSON.stringify(payload({ attemptId: "attempt-other" })));
  });

  /**
   * F-019: promotion can win between the INSERT's fence and the foreign-journal
   * read. The ownership recheck AFTER the read is what refuses the conflict.
   */
  function promoteDuringJournalRead(db: TestD1, attemptId: string): D1Like {
    let promoted = false;
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => {
        const row = await statement.first<T>();
        if (!promoted && sql.includes("FROM review_publications WHERE id = ?")) {
          promoted = true;
          db.raw
            .prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = 9 WHERE attempt_id = ?")
            .run(attemptId);
        }
        return row;
      },
      all: async <T = Record<string, unknown>>() => statement.all<T>(),
      run: () => statement.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a promotion that wins during the journal read refuses the conflict", async () => {
    const db = createSeededTestD1();
    const attemptId = "attempt-race";
    const other = await stagePublication(db, {
      id: "pub-race-other",
      payload: payload({ attemptId: "attempt-other" }),
      nowMs: 1_000,
    });
    expect(other?.id).toBe("pub-race-other");
    const queued: ReviewJobPayload = {
      installation_id: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      pr_number: SCOPE.prNumber,
      head_sha: SHA,
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
      targetId: "target-race",
      attachDeliveryId: "delivery-race",
    };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(queued),
      attemptId,
      payload: queued,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });

    const refused = await stagePublication(promoteDuringJournalRead(db, attemptId), {
      id: "pub-race-current",
      payload: payload({ admittedAttemptId: attemptId }),
      nowMs: 2_000,
    });
    expect(refused).toBeNull();

    const marker = db.raw
      .prepare("SELECT settle_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(attemptId) as { settle_attempt_ms: number | null };
    expect(marker.settle_attempt_ms).toBe(9);
    const ids = (db.raw.query("SELECT id FROM review_publications").all() as Array<{ id: string }>).map(
      (row) => row.id,
    );
    expect(ids).toEqual(["pub-race-other"]);
  });
});

describe("claimPublication / recordPublicationProof (spec §7.7 step 8)", () => {
  test("claim is epoch-fenced: live lease blocks, expiry re-claims with a new epoch", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });

    const lease1 = await claimPublication(db, "pub-1", "consumer", 2000, "prepared");
    expect(lease1).toEqual({ holder: "consumer", epoch: 1, untilMs: 2000 + PUBLICATION_LEASE_MS });
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
    expect(publicationRow(db, "pub-1").attempts).toBe(1);

    expect(await claimPublication(db, "pub-1", "recovery", 3000, "sending")).toBeNull();

    const lease2 = await claimPublication(db, "pub-1", "recovery", 2000 + PUBLICATION_LEASE_MS + 1, "sending");
    expect(lease2).toEqual({ holder: "recovery", epoch: 2, untilMs: 2000 + PUBLICATION_LEASE_MS + 1 + PUBLICATION_LEASE_MS });
    expect(publicationRow(db, "pub-1").attempts).toBe(2);
  });

  test("claim refuses terminal phases (applied)", async () => {
    const db = createSeededTestD1();
    const lease = await stageClaimProve(db, "pub-1", payload(), 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);
    expect(await claimPublication(db, "pub-1", "recovery", 3000, "confirmed")).toBeNull();
  });

  test("releaseUnspentPublicationClaim returns a never-dispatched claim to due prepared (P67-QC-018)", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });

    const lease = (await claimPublication(db, "pub-1", "lifecycle-reconcile", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
    expect(publicationRow(db, "pub-1").attempts).toBe(1);

    expect(await releaseUnspentPublicationClaim(db, "pub-1", lease, 3000)).toBe(true);
    const released = publicationRow(db, "pub-1");
    expect(released.phase).toBe("prepared");
    expect(released.attempts).toBe(0);
    expect(released.holder).toBeNull();
    expect(released.lease_until_ms).toBeNull();
    expect(released.next_attempt_ms).toBeNull();
    expect(await listPublicationRecovery(db, 3000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts)).toHaveLength(1);

    const reClaim = await claimPublication(db, "pub-1", "lifecycle-reconcile", 4000, "prepared");
    expect(reClaim).not.toBeNull();
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
    expect(publicationRow(db, "pub-1").attempts).toBe(1);
  });

  test("releaseUnspentPublicationClaim is fenced: a stale or already-terminal claim is refused", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease = (await claimPublication(db, "pub-1", "lifecycle-reconcile", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();

    expect(await releaseUnspentPublicationClaim(db, "pub-1", { ...lease, holder: "other" }, 3000)).toBe(false);
    expect(await releaseUnspentPublicationClaim(db, "pub-1", { ...lease, epoch: lease.epoch + 5 }, 3000)).toBe(false);
    expect(publicationRow(db, "pub-1").phase).toBe("sending");

    expect(await recordPublicationProof(db, "pub-1", lease, proof("pub-1", payload(), 3000), { atMs: 3000 })).toBe(true);
    expect(await releaseUnspentPublicationClaim(db, "pub-1", lease, 4000)).toBe(false);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
  });

  test("proof recording fails closed on holder/epoch/publication mismatch", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease = (await claimPublication(db, "pub-1", "consumer", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();
    const p = proof("pub-1", payload(), 3000);

    expect(await recordPublicationProof(db, "pub-1", { holder: "someone-else", epoch: lease.epoch, untilMs: lease.untilMs }, p)).toBe(false);
    expect(await recordPublicationProof(db, "pub-1", { holder: "consumer", epoch: lease.epoch + 7, untilMs: lease.untilMs }, p)).toBe(false);
    expect(
      await recordPublicationProof(db, "pub-1", lease, { ...p, publicationId: "pub-other" }),
    ).toBe(false);
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
    expect(publicationRow(db, "pub-1").proof_json).toBeNull();

    expect(await recordPublicationProof(db, "pub-1", lease, p, { atMs: 3000 })).toBe(true);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
    expect(publicationRow(db, "pub-1").confirmed_ms).toBe(3000);
  });

  test("proof recording refuses once the lease window has closed, writing zero rows", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease =
      (await claimPublication(db, "pub-1", "consumer", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();
    // The confirmation clock is past the 120s window: no new claimant took the
    // row, but this holder's right is gone. A candidate recorded before the
    // window closed must not persist proof after it.
    const late = lease.untilMs + 1;
    expect(await recordPublicationProof(db, "pub-1", lease, proof("pub-1", payload(), late), { atMs: late })).toBe(false);
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
    expect(publicationRow(db, "pub-1").proof_json).toBeNull();
  });

  test("a lease expiring inside the current second is refused (SUB-SECOND boundary)", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease =
      (await claimPublication(db, "pub-1", "consumer", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();

    // Pin the lease to a moment inside the CURRENT second. strftime('%s')
    // truncates to that second's start, so a naive comparison would treat this
    // as still-live; the conservative predicate must refuse it.
    const secondStartMs = Math.floor(Date.now() / 1000) * 1000;
    const expiresInSecondMs = secondStartMs + 900;
    db.raw
      .prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = 'pub-1'`)
      .run(expiresInSecondMs);

    // No `atMs`: the database clock branch decides, exactly as production does.
    expect(
      await recordPublicationProof(db, "pub-1", { ...lease, untilMs: expiresInSecondMs }, proof("pub-1", payload(), Date.now())),
    ).toBe(false);
    expect(publicationRow(db, "pub-1").proof_json).toBeNull();
    expect(publicationRow(db, "pub-1").phase).toBe("sending");
  });

  test("the liveness clock is read when the write runs, not when the proof was built", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease =
      (await claimPublication(db, "pub-1", "consumer", 2000, "prepared")) ?? (() => { throw new Error("setup"); })();

    // `confirmedMs` says the proof is old and would have been inside the
    // window; that value is EVIDENCE, never the liveness authority.
    const insideWindow = proof("pub-1", payload(), lease.untilMs - 1);
    let clock = lease.untilMs + 1; // the write queues across the expiry
    expect(await recordPublicationProof(db, "pub-1", lease, insideWindow, { atMs: () => clock })).toBe(false);
    expect(publicationRow(db, "pub-1").proof_json).toBeNull();

    clock = lease.untilMs - 1;
    expect(await recordPublicationProof(db, "pub-1", lease, insideWindow, { atMs: () => clock })).toBe(true);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
  });

  test("readPublicationProof reads by exact scope/SHA, preferring review and the requested id", async () => {
    const db = createSeededTestD1();
    await stageClaimProve(db, "pub-rev", payload({ kind: "review" }), 1000);
    await stageClaimProve(db, "pub-deg", payload({ kind: "degraded", artifact: null, lifecycle: null, lineIntents: [] }), 1000);

    const byScope = await readPublicationProof(db, { scope: SCOPE, headSha: SHA });
    expect(byScope?.publicationId).toBe("pub-rev");
    expect(byScope?.kind).toBe("review");

    const byId = await readPublicationProof(db, { scope: SCOPE, headSha: SHA, publicationId: "pub-deg" });
    expect(byId?.publicationId).toBe("pub-deg");
    expect(byId?.kind).toBe("degraded");

    expect(await readPublicationProof(db, { scope: SCOPE, headSha: SHA2 })).toBeNull();
    expect(await readPublicationProof(db, { scope: { ...SCOPE, repo: "other" }, headSha: SHA })).toBeNull();
  });
});

describe("applyPublishedLifecycle (spec §7.2 state machine + §7.7 step 9)", () => {
  test("stamps the publication round onto the stored reviews row", async () => {
    const db = createSeededTestD1();
    const pay = payload({ round: 4, lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);

    expect(db.raw.query("SELECT round FROM reviews").get()).toEqual({ round: 4 });
    const finding = db.raw.prepare("SELECT first_seen_round FROM review_findings WHERE id = 'row-1'").get() as {
      first_seen_round: number;
    };
    expect(finding.first_seen_round).toBe(4);
  });

  test("happy path: store.put rows + lifecycle rows + applied mark in order", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
        coverage: { totalOpen: 1, selected: 1, assessed: 1, omitted: 0, capped: 0, contextCoverage: "complete" },
      }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);

    const pub = publicationRow(db, "pub-1");
    expect(pub.phase).toBe("applied");
    expect(pub.recovery_state).toBe("done");
    expect(pub.holder).toBeNull();
    expect(pub.applied_ms).toBe(2000);

    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    expect(reviews.n).toBe(1);
    const publicFindings = db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number };
    expect(publicFindings.n).toBe(1);

    const finding = db.raw.prepare("SELECT * FROM review_findings WHERE id = 'row-1'").get() as {
      state: string; reopen_count: number; first_publication_id: string; last_publication_id: string;
      first_seen_round: number; last_seen_round: number; last_assessed_ms: number | null; last_scheduled_ms: number | null;
      target_id: string | null;
    };
    expect(finding.state).toBe("open");
    expect(finding.target_id).toBe(TARGET_ID);
    expect(finding.reopen_count).toBe(0);
    expect(finding.first_publication_id).toBe("pub-1");
    expect(finding.last_publication_id).toBe("pub-1");
    expect(finding.first_seen_round).toBe(1);
    expect(finding.last_seen_round).toBe(1);
    expect(finding.last_assessed_ms).toBe(2000);
    expect(finding.last_scheduled_ms).toBe(2000);

    const rounds = db.raw.query("SELECT publication_id, round FROM review_finding_rounds").all() as Array<{ publication_id: string; round: number }>;
    expect(rounds).toEqual([{ publication_id: "pub-1", round: 1 }]);

    const thread = db.raw.prepare("SELECT resolution_state, superseded_by_publication_id, intent_json FROM review_threads WHERE id = 'assoc-1'").get() as {
      resolution_state: string; superseded_by_publication_id: string | null; intent_json: string;
    };
    expect(thread.resolution_state).toBe("pending");
    expect(thread.superseded_by_publication_id).toBeNull();
    expect(JSON.parse(thread.intent_json).associationId).toBe("assoc-1");

    expect(await listPublicationRecovery(db, 3000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts)).toEqual([]);
  });

  test("apply is proof-gated and lease-gated", async () => {
    const db = createSeededTestD1();
    const pay = payload({ lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }) });
    await stagePublication(db, { id: "pub-1", payload: pay, nowMs: 1000 });
    const lease = await claimPublication(db, "pub-1", "consumer", 2000, "prepared");
    if (lease === null) throw new Error("setup");

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 3000)).toBe(false);
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    expect(reviews.n).toBe(0);

    await recordPublicationProof(db, "pub-1", lease, proof("pub-1", pay, 2500), { atMs: 2500 });

    expect(await applyPublishedLifecycle(db, "pub-1", { holder: "other", epoch: lease.epoch, untilMs: lease.untilMs }, 3000)).toBe(false);
    expect(await applyPublishedLifecycle(db, "pub-1", { holder: "consumer", epoch: lease.epoch + 1, untilMs: lease.untilMs }, 3000)).toBe(false);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, lease.untilMs + 1)).toBe(false);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(0);

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 3000)).toBe(true);
  });

  test("idempotent replay: a second apply changes nothing", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 5000)).toBe(true);

    const counts = (table: string) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(counts("reviews")).toBe(1);
    expect(counts("findings")).toBe(1);
    expect(counts("review_findings")).toBe(1);
    expect(counts("review_finding_rounds")).toBe(1);
    expect(counts("review_threads")).toBe(1);
    expect((db.raw.prepare("SELECT reopen_count FROM review_findings WHERE id = 'row-1'").get() as { reopen_count: number }).reopen_count).toBe(0);
  });

  test("replay after store.put but before the lifecycle apply does not duplicate findings", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    const store = createArtifactStore(db);
    await store.put(pay.artifact!);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(0);

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 3000)).toBe(true);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_finding_rounds").get() as { n: number }).n).toBe(1);
  });

  test("degraded proof creates no normal review or lifecycle rows", async () => {
    const db = createSeededTestD1();
    const pay = payload({ kind: "degraded", artifact: null, lifecycle: null, lineIntents: [] });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(0);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number }).n).toBe(0);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(0);
    const pub = publicationRow(db, "pub-1");
    expect(pub.phase).toBe("applied");
    expect(pub.recovery_state).toBe("done");
  });

  test("a review-kind payload missing its artifact/lifecycle fails closed", async () => {
    const db = createSeededTestD1();
    const lease = await stageClaimProve(db, "pub-1", payload({ artifact: null, lifecycle: null }), 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(false);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(0);
  });

  test("a chunked apply stops writing once the lease is replaced (§7.11.1 chunk fence)", async () => {
    const db = createSeededTestD1();
    const seen = Array.from({ length: 30 }, (_, i) => seenEntry(`row-${i}`, `f-${i}`));
    const pay = payload({
      lifecycle: lifecycleRound({ seen }),
      lineIntents: seen.map((entry, i) => intent(`assoc-${i}`, entry.rowId, "pub-1", 1)),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    let reads = 0;
    const applied = await applyPublishedLifecycle(db, "pub-1", lease, 2000, () => {
      reads += 1;
      if (reads === 4) {
        db.raw
          .prepare(`UPDATE review_publications SET holder = 'other', lease_epoch = lease_epoch + 1 WHERE id = 'pub-1'`)
          .run();
      }
      return 2000;
    });

    expect(reads).toBe(4);
    expect(applied).toBe(false);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(25);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number }).n).toBe(1);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_threads").get() as { n: number }).n).toBe(0);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
  });

  test("a chunked apply stops when its own lease expires between chunks", async () => {
    const db = createSeededTestD1();
    const seen = Array.from({ length: 30 }, (_, i) => seenEntry(`row-${i}`, `f-${i}`));
    const pay = payload({ lifecycle: lifecycleRound({ seen }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    let reads = 0;
    const applied = await applyPublishedLifecycle(db, "pub-1", lease, 2000, () => {
      reads += 1;
      return reads < 4 ? 2000 : lease.untilMs + 1;
    });

    expect(applied).toBe(false);
    expect(reads).toBe(4);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number }).n).toBe(25);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(1);
    expect(publicationRow(db, "pub-1").phase).toBe("confirmed");
  });
});

function leaseMutationAtWriteBoundary(db: TestD1, mutate: () => void): D1Like {
  let inBatch = false;
  let directRun = false;
  return {
    prepare(query: string): D1StatementLike {
      const inner = db.prepare(query);
      const statement: D1StatementLike = {
        bind(...values: unknown[]): D1StatementLike {
          inner.bind(...values);
          return statement;
        },
        first<T = Record<string, unknown>>(): Promise<T | null> {
          return inner.first<T>();
        },
        all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
          return inner.all<T>();
        },
        run<T = Record<string, unknown>>() {
          if (!inBatch && !directRun) {
            directRun = true;
            mutate();
          }
          return inner.run<T>();
        },
      };
      return statement;
    },
    async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
      mutate();
      inBatch = true;
      try {
        return await db.batch(statements);
      } finally {
        inBatch = false;
      }
    },
  };
}

describe("atomic live-lease fence at the mutation boundary (spec §7.11.1)", () => {
  const count = (db: TestD1, table: string): number => {
    const row = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  };

  test("a lease replaced at the mutation boundary writes no lifecycle row and never marks applied", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({ selectedRowIds: ["row-1"], seen: [seenEntry("row-1", "f-1")] }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    await createArtifactStore(db).put(pay.artifact!);

    const raced = leaseMutationAtWriteBoundary(db, () => {
      db.raw
        .prepare(`UPDATE review_publications SET holder = 'rival', lease_epoch = lease_epoch + 1 WHERE id = 'pub-1'`)
        .run();
    });

    expect(await applyPublishedLifecycle(raced, "pub-1", lease, 2000)).toBe(false);
    expect(count(db, "review_findings")).toBe(0);
    expect(count(db, "review_finding_rounds")).toBe(0);
    expect(count(db, "review_threads")).toBe(0);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", applied_ms: null });
  });

  test("an expired same-holder lease writes nothing and refuses the applied marker", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({ selectedRowIds: ["row-1"], seen: [seenEntry("row-1", "f-1")] }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    await createArtifactStore(db).put(pay.artifact!);

    const raced = leaseMutationAtWriteBoundary(db, () => {
      db.raw.prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = 'pub-1'`).run(1999);
    });

    expect(await applyPublishedLifecycle(raced, "pub-1", lease, 2000)).toBe(false);
    expect(count(db, "review_findings")).toBe(0);
    expect(count(db, "review_threads")).toBe(0);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", applied_ms: null });
  });

  test("a replacement between chunks cannot write the remaining chunks", async () => {
    const db = createSeededTestD1();
    const seen = Array.from({ length: 30 }, (_, i) => seenEntry(`row-${i}`, `f-${i}`));
    const pay = payload({
      lifecycle: lifecycleRound({ seen }),
      lineIntents: seen.map((entry, i) => intent(`assoc-${i}`, entry.rowId, "pub-1", 1)),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    await createArtifactStore(db).put(pay.artifact!);

    let writes = 0;
    const raced = leaseMutationAtWriteBoundary(db, () => {
      writes += 1;
      if (writes === 3) {
        db.raw
          .prepare(`UPDATE review_publications SET holder = 'rival', lease_epoch = lease_epoch + 1 WHERE id = 'pub-1'`)
          .run();
      }
    });

    expect(await applyPublishedLifecycle(raced, "pub-1", lease, 2000)).toBe(false);
    expect(count(db, "review_findings")).toBe(25);
    expect(count(db, "review_threads")).toBe(0);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", applied_ms: null });
  });

  test("the degraded applied marker is atomically expiry-fenced", async () => {
    const db = createSeededTestD1();
    const pay = payload({ kind: "degraded", artifact: null, lifecycle: null });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    const raced = leaseMutationAtWriteBoundary(db, () => {
      db.raw.prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = 'pub-1'`).run(1999);
    });

    expect(await applyPublishedLifecycle(raced, "pub-1", lease, 2000)).toBe(false);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", applied_ms: null });

    db.raw.prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = 'pub-1'`).run(lease.untilMs);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);
    expect(publicationRow(db, "pub-1").phase).toBe("applied");
  });
});

describe("recurrence reopen and identity drift (spec §7.2)", () => {
  test("recurrence reopens a closed concern, retains history, and never touches the old thread", async () => {
    const db = createSeededTestD1();
    const pay1 = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "addressed", reason: "verified-fix", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });
    const lease1 = await stageClaimProve(db, "pub-1", pay1, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease1, 2000)).toBe(true);
    expect((db.raw.prepare("SELECT state FROM review_findings WHERE id = 'row-1'").get() as { state: string }).state).toBe("addressed");

    db.raw.prepare("UPDATE review_threads SET verified_json = '{\"snapshot\":1}' WHERE id = 'assoc-1'").run();

    const pay2 = payload({
      headSha: SHA2,
      round: 2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
        payload: enginePayload({ summary_md: "Recurring." }),
      }),
      lifecycle: lifecycleRound({
        seen: [seenEntry("row-1", "f-1")],
        coverage: { totalOpen: 1, selected: 0, assessed: 0, omitted: 0, capped: 1, contextCoverage: "complete" },
      }),
      lineIntents: [intent("assoc-2", "row-1", "pub-2", 2)],
    });
    const lease2 = await stageClaimProve(db, "pub-2", pay2, 10_000);
    expect(await applyPublishedLifecycle(db, "pub-2", lease2, 11_000)).toBe(true);

    const row = db.raw.prepare("SELECT * FROM review_findings WHERE id = 'row-1'").get() as {
      state: string; reopen_count: number; original_json: string; first_publication_id: string;
      first_seen_round: number; last_seen_round: number; last_publication_id: string; last_assessment_json: string | null;
    };
    expect(row.state).toBe("open");
    expect(row.reopen_count).toBe(1);
    expect(JSON.parse(row.original_json).title).toBe("Null deref risk");
    expect(row.first_publication_id).toBe("pub-1");
    expect(row.first_seen_round).toBe(1);
    expect(row.last_seen_round).toBe(2);
    expect(row.last_publication_id).toBe("pub-2");
    expect(row.last_assessment_json !== null && JSON.parse(row.last_assessment_json).reason === "verified-fix").toBe(true);

    const oldThread = db.raw.prepare("SELECT * FROM review_threads WHERE id = 'assoc-1'").get() as {
      superseded_by_publication_id: string | null; resolution_state: string; verified_json: string | null;
      comment_id: number | null; thread_id: string | null; attempts: number;
    };
    expect(oldThread.superseded_by_publication_id).toBe("pub-2");
    expect(oldThread.resolution_state).toBe("pending");
    expect(oldThread.verified_json).toBe("{\"snapshot\":1}");
    expect(oldThread.comment_id).toBeNull();
    expect(oldThread.thread_id).toBeNull();
    expect(oldThread.attempts).toBe(0);

    const newThread = db.raw.prepare("SELECT superseded_by_publication_id, round FROM review_threads WHERE id = 'assoc-2'").get() as {
      superseded_by_publication_id: string | null; round: number;
    };
    expect(newThread.superseded_by_publication_id).toBeNull();
    expect(newThread.round).toBe(2);

    expect(await listResolutionRecovery(db, 12_000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts)).toEqual([]);
  });

  test("identity drift is a row-keyed unverifiable annotation — the row stays open", async () => {
    const db = createSeededTestD1();
    const pay1 = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "no-evidence", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
    });
    const lease1 = await stageClaimProve(db, "pub-1", pay1, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease1, 2000)).toBe(true);

    const pay2 = payload({
      headSha: SHA2,
      round: 2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
      }),
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "identity-drift", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
    });
    const lease2 = await stageClaimProve(db, "pub-2", pay2, 10_000);
    expect(await applyPublishedLifecycle(db, "pub-2", lease2, 11_000)).toBe(true);

    const row = db.raw.prepare("SELECT * FROM review_findings WHERE id = 'row-1'").get() as {
      state: string; reopen_count: number; last_assessment_json: string | null; last_assessed_ms: number | null;
    };
    expect(row.state).toBe("open");
    expect(row.reopen_count).toBe(0);
    expect(row.last_assessment_json !== null && JSON.parse(row.last_assessment_json).reason).toBe("identity-drift");
    expect(row.last_assessed_ms).toBe(11_000);

    const rounds = db.raw.query("SELECT round FROM review_finding_rounds WHERE finding_row_id = 'row-1' ORDER BY round").all() as Array<{ round: number }>;
    expect(rounds.map((r) => r.round)).toEqual([1, 2]);
  });

  test("an addressed assessment in the same round re-closes a reopened row", async () => {
    const db = createSeededTestD1();
    const pay1 = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "addressed", reason: "verified-fix", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
    });
    const lease1 = await stageClaimProve(db, "pub-1", pay1, 1000);
    await applyPublishedLifecycle(db, "pub-1", lease1, 2000);

    const pay2 = payload({
      headSha: SHA2,
      round: 2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
      }),
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "addressed", reason: "verified-fix", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
      }),
    });
    const lease2 = await stageClaimProve(db, "pub-2", pay2, 10_000);
    await applyPublishedLifecycle(db, "pub-2", lease2, 11_000);

    const row = db.raw.prepare("SELECT state, reopen_count FROM review_findings WHERE id = 'row-1'").get() as {
      state: string; reopen_count: number;
    };
    expect(row.reopen_count).toBe(1);
    expect(row.state).toBe("addressed");
  });
});

describe("optional finding fix persisted in original_json", () => {
  test("applyRound persists a non-blank original fix into review_findings.original_json", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({
        seen: [{ rowId: "row-1", findingId: "f-1", original: { ...originalFinding(), fix: "Use optional chaining." } }],
      }),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);

    const row = db.raw.prepare("SELECT original_json FROM review_findings WHERE id = 'row-1'").get() as {
      original_json: string;
    };
    expect(JSON.parse(row.original_json)).toEqual({ ...originalFinding(), fix: "Use optional chaining." });
  });

  test("selectAssessmentTargets strips fix from RecheckTarget.original", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', ?, ?)`,
      )
      .run("row-1", APP_ID, 123, "acme", "widgets", 42, "f-1", JSON.stringify({ ...originalFinding(), fix: "Use optional chaining." }), SHA, SHA, 1000, 1000);

    const [target] = await selectAssessmentTargets(db, SCOPE, 25);
    expect(target).toBeDefined();
    expect("fix" in target!.original).toBe(false);
    expect(target!.original).toEqual(originalFinding());
    expect(Object.keys(target!.original).sort()).toEqual(Object.keys(originalFinding()).sort());
  });
});

describe("fair rotation (spec §7.2)", () => {
  test("open rows select oldest-waiting first, capped at 25; applying a confirmed publication advances past the cap", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    for (let i = 1; i <= 26; i++) {
      db.raw
        .prepare(
          `INSERT INTO review_findings
             (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
              first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
              first_seen_round, last_seen_round, state, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', ?, ?)`,
        )
        .run(`row-${i}`, APP_ID, 123, "acme", "widgets", 42, `f-${i}`, JSON.stringify(originalFinding()), SHA, SHA, i * 10, i * 10);
    }

    expect(await countRecheckableFindings(db, SCOPE)).toBe(26);

    const selected = await selectAssessmentTargets(db, SCOPE, 500);
    expect(selected).toHaveLength(25);
    expect(selected.map((t) => t.rowId)).toEqual(Array.from({ length: 25 }, (_, i) => `row-${i + 1}`));
    expect(selected[0]!.original.body).toBe("Dereferencing possibly-null value.");

    const pay = payload({
      headSha: SHA2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
      }),
      lifecycle: lifecycleRound({
        selectedRowIds: selected.map((t) => t.rowId),
        seen: selected.map((t) => seenEntry(t.rowId, t.findingId)),
        coverage: { totalOpen: 26, selected: 25, assessed: 0, omitted: 25, capped: 0, contextCoverage: "complete" },
      }),
    });
    const lease = await stageClaimProve(db, "pub-2", pay, 100_000);
    expect(await applyPublishedLifecycle(db, "pub-2", lease, 100_000)).toBe(true);

    expect(await countRecheckableFindings(db, SCOPE)).toBe(26);
    const next = await selectAssessmentTargets(db, SCOPE, 25);
    expect(next).toHaveLength(25);
    expect(next[0]!.rowId).toBe("row-26");
    const previouslySelected = new Set(selected.map((t) => t.rowId));
    for (const target of next.slice(1)) {
      expect(previouslySelected.has(target.rowId)).toBe(true);
    }
  });

  test("a reopened row enters at the current time behind already-waiting rows", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const insertFinding = (id: string, findingId: string, createdMs: number, state: string) =>
      db.raw
        .prepare(
          `INSERT INTO review_findings
             (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
              first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
              first_seen_round, last_seen_round, state, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pub-1', 'pub-1', ?, ?, 1, 1, ?, ?, ?)`,
        )
        .run(id, APP_ID, 123, "acme", "widgets", 42, findingId, JSON.stringify(originalFinding()), SHA, SHA, state, createdMs, createdMs);
    insertFinding("row-old", "f-old", 1000, "open");
    insertFinding("row-closed", "f-closed", 2000, "addressed");
    insertFinding("row-newer", "f-newer", 5000, "open");

    const pay = payload({
      headSha: SHA2,
      round: 2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
      }),
      lifecycle: lifecycleRound({
        seen: [seenEntry("row-closed", "f-closed")],
      }),
    });
    const lease = await stageClaimProve(db, "pub-2", pay, 10_000);
    await applyPublishedLifecycle(db, "pub-2", lease, 10_000);

    const order = await selectAssessmentTargets(db, SCOPE, 25);
    expect(order.map((t) => t.rowId)).toEqual(["row-old", "row-newer", "row-closed"]);
  });

  const insertFinding = (db: TestD1, id: string, state: string, createdMs: number): void => {
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pub-1', 'pub-1', ?, ?, 1, 1, ?, ?, ?)`,
      )
      .run(id, APP_ID, 123, "acme", "widgets", 42, `f-${id}`, JSON.stringify(originalFinding()), SHA, SHA, state, createdMs, createdMs);
  };

  const insertThread = (
    db: TestD1,
    id: string,
    findingRowId: string,
    resolutionState: string,
    superseded: string | null = null,
  ): void => {
    db.raw
      .prepare(
        `INSERT INTO review_threads
           (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
            original_sha, round, intent_json, resolution_state, verified_json,
            superseded_by_publication_id, created_ms, updated_ms)
         VALUES (?, ?, 'pub-1', ?, 123, 'acme', 'widgets', 42, ?, 1, '{}', ?, '{"snapshot":1}', ?, ?, ?)`,
      )
      .run(id, findingRowId, APP_ID, SHA, resolutionState, superseded, 1000, 1000);
  };

  test("addressed rows re-enter the rotation only while an association is still non-terminal", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    insertFinding(db, "row-open", "open", 1000);
    insertFinding(db, "row-pending", "addressed", 2000);
    insertFinding(db, "row-retry", "addressed", 3000);
    insertFinding(db, "row-needs-recheck", "addressed", 4000);
    insertFinding(db, "row-local-error", "addressed", 5000);
    insertFinding(db, "row-resolved", "addressed", 6000);
    insertFinding(db, "row-abandoned", "addressed", 7000);
    insertFinding(db, "row-superseded", "addressed", 8000);
    insertFinding(db, "row-untracked", "addressed", 9000);
    insertThread(db, "t-pending", "row-pending", "pending");
    insertThread(db, "t-retry", "row-retry", "retry");
    insertThread(db, "t-needs-recheck", "row-needs-recheck", "needs-recheck");
    insertThread(db, "t-local-error", "row-local-error", "local-error");
    insertThread(db, "t-resolved", "row-resolved", "resolved");
    insertThread(db, "t-abandoned", "row-abandoned", "abandoned");
    insertThread(db, "t-superseded", "row-superseded", "pending", "pub-x");

    const selected = await selectAssessmentTargets(db, SCOPE, 25);
    expect(selected.map((t) => t.rowId)).toEqual([
      "row-open", "row-pending", "row-retry", "row-needs-recheck", "row-local-error",
    ]);
    const totalOpen = await countRecheckableFindings(db, SCOPE);
    expect(totalOpen).toBe(5);
    expect(selected.length).toBeLessThanOrEqual(totalOpen);
  });

  test("a re-selected addressed row advances last_scheduled_ms, so it cannot starve the rows behind it", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    insertFinding(db, "row-a", "addressed", 1000);
    insertFinding(db, "row-b", "addressed", 2000);
    insertThread(db, "t-a", "row-a", "pending");
    insertThread(db, "t-b", "row-b", "pending");

    expect((await selectAssessmentTargets(db, SCOPE, 1)).map((t) => t.rowId)).toEqual(["row-a"]);
    const pay = payload({
      headSha: SHA2,
      round: 2,
      artifact: artifactDoc({
        key: idemKey({ installation_id: SCOPE.installationId, owner: SCOPE.owner, repo: SCOPE.repo, pr_number: SCOPE.prNumber, head_sha: SHA2 }),
      }),
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-a"],
        coverage: { totalOpen: 2, selected: 1, assessed: 0, omitted: 1, capped: 1, contextCoverage: "complete" },
      }),
    });
    const lease = await stageClaimProve(db, "pub-2", pay, 10_000);
    expect(await applyPublishedLifecycle(db, "pub-2", lease, 10_000)).toBe(true);

    const clock = db.raw.query("SELECT last_scheduled_ms FROM review_findings WHERE id = 'row-a'").get() as {
      last_scheduled_ms: number | null;
    };
    expect(clock.last_scheduled_ms).toBe(10_000);
    expect((await selectAssessmentTargets(db, SCOPE, 1)).map((t) => t.rowId)).toEqual(["row-b"]);
  });
});

describe("resolution queue selection (spec §7.11.1)", () => {
  async function seedThread(
    db: TestD1,
    id: string,
    overrides: Partial<Record<string, unknown>> = {},
  ): Promise<void> {
    await stagePublication(db, { id: "pub-seed", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pub-seed', 'pub-seed', ?, ?, 1, 1, 'open', 1000, 1000)`,
      )
      .run(`finding-for-${id}`, APP_ID, 123, "acme", "widgets", 42, `f-${id}`, JSON.stringify(originalFinding()), SHA, SHA);
    const row = {
      id,
      finding_row_id: `finding-for-${id}`,
      publication_id: "pub-seed",
      app_id: APP_ID,
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 42,
      original_sha: SHA,
      round: 1,
      intent_json: "{}",
      resolution_state: "pending",
      verified_json: "{\"snapshot\":1}",
      attempts: 0,
      next_attempt_ms: null as number | null,
      holder: null as string | null,
      lease_until_ms: null as number | null,
      superseded_by_publication_id: null as string | null,
      created_ms: 1000,
      ...overrides,
    };
    db.raw
      .prepare(
        `INSERT INTO review_threads
           (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
            original_sha, round, intent_json, resolution_state, verified_json, attempts,
            next_attempt_ms, holder, lease_until_ms, superseded_by_publication_id, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id, row.finding_row_id, row.publication_id, row.app_id, row.installation_id,
        row.owner, row.repo, row.pr_number, row.original_sha, row.round, row.intent_json,
        row.resolution_state, row.verified_json, row.attempts, row.next_attempt_ms,
        row.holder, row.lease_until_ms, row.superseded_by_publication_id, row.created_ms, row.created_ms,
      );
  }

  test("selects rows with no attempt yet; excludes superseded/unverified/leased/capped/non-queue rows", async () => {
    const db = createSeededTestD1();
    await seedThread(db, "t-due", { created_ms: 1000 });
    await seedThread(db, "t-superseded", { created_ms: 2000, superseded_by_publication_id: "pub-x" });
    await seedThread(db, "t-unverified", { created_ms: 3000, verified_json: null });
    await seedThread(db, "t-needs-recheck", { created_ms: 4000, resolution_state: "needs-recheck" });
    await seedThread(db, "t-leased", { created_ms: 5000, holder: "m8", lease_until_ms: 99_000 });
    await seedThread(db, "t-capped", { created_ms: 6000, attempts: 5 });
    await seedThread(db, "t-future", { created_ms: 7000, next_attempt_ms: 200_000 });
    await seedThread(db, "t-retry", { created_ms: 8000, resolution_state: "retry" });

    const queue = await listResolutionRecovery(db, 10_000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(queue).toEqual([
      { associationId: "t-due", scope: SCOPE },
      { associationId: "t-retry", scope: SCOPE },
    ]);
  });

  test("expired leases re-enter the queue; scopes are bound per row", async () => {
    const db = createSeededTestD1();
    await seedThread(db, "t-expired", { holder: "m8", lease_until_ms: 5000 });
    const queue = await listResolutionRecovery(db, 6000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(queue.map((q) => q.associationId)).toEqual(["t-expired"]);
    expect(queue[0]!.scope).toEqual(SCOPE);
  });
});

describe("tenant/App isolation", () => {
  test("scope-bound faces never return another App's or repo's rows", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES ('row-other-app', ?, ?, ?, ?, ?, 'f-1', ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', 1000, 1000)`,
      )
      .run(OTHER_APP_ID, 123, "acme", "widgets", 42, JSON.stringify(originalFinding()), SHA, SHA);

    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES ('row-other-repo', ?, ?, ?, ?, ?, 'f-1', ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', 1000, 1000)`,
      )
      .run(APP_ID, 123, "acme", "other-repo", 42, JSON.stringify(originalFinding()), SHA, SHA);

    expect(await countRecheckableFindings(db, SCOPE)).toBe(0);
    expect(await selectAssessmentTargets(db, SCOPE, 25)).toEqual([]);
    expect(await readPublicationProof(db, { scope: { ...SCOPE, appId: OTHER_APP_ID }, headSha: SHA })).toBeNull();
    expect(await readPublicationProof(db, { scope: SCOPE, headSha: SHA })).toBeNull();
  });

  test("operator retry with a mismatched scope is refused", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    expect(
      await retryLifecycleWork(db, { scope: { ...SCOPE, repo: "other" }, publicationId: "pub-1", nowMs: 2000 }),
    ).toBe(false);
  });
});

describe("retryLifecycleWork (spec §7.11.1 operator retry)", () => {
  test("exactly one work ID is required", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    expect(await retryLifecycleWork(db, { scope: SCOPE, nowMs: 2000 })).toBe(false);
    expect(await retryLifecycleWork(db, { scope: SCOPE, publicationId: "pub-1", associationId: "a-1", nowMs: 2000 })).toBe(false);
  });

  test("publication retry reactivates a parked action and retains payload/proof/phase", async () => {
    const db = createSeededTestD1();
    const pay = payload({ lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);

    // A live lease is never reset by an operator retry.
    expect(
      await retryLifecycleWork(db, {
        scope: SCOPE,
        publicationId: "pub-1",
        nowMs: 2000,
        operator: { actor: "ops@acme", reason: "manual retry" },
      }),
    ).toBe(false);

    const before = publicationRow(db, "pub-1");
    expect(
      await retryLifecycleWork(db, {
        scope: SCOPE,
        publicationId: "pub-1",
        nowMs: lease.untilMs + 1,
        operator: { actor: "ops@acme", reason: "manual retry" },
      }),
    ).toBe(true);
    const after = publicationRow(db, "pub-1");
    expect(after.attempts).toBe(0);
    expect(after.recovery_state).toBe("pending");
    expect(after.phase).toBe("confirmed");
    expect(after.proof_json).not.toBeNull();
    expect(after.lease_epoch).toBe(before.lease_epoch);
    expect(after.applied_ms).toBeNull();
    // The retry is fenced by a new action generation and carries its reason.
    expect(after.action_generation).toBe(before.action_generation + 1);
    expect(after.action_reason).toBe("manual retry");
    expect(triggerAudit(db, "pub-1")).toMatchObject([
      { actor: "ops@acme", prior_action: "idle", outcome: "armed", reason: "manual retry" },
    ]);
  });

  test("operator retry without an actor and reason is refused", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                action_reason = 'legacy-exhausted', attempts = 5
          WHERE id = 'pub-1'`,
      )
      .run();

    expect(await retryLifecycleWork(db, { scope: SCOPE, publicationId: "pub-1", nowMs: 2000 })).toBe(false);
    expect(
      await retryLifecycleWork(db, {
        scope: SCOPE,
        publicationId: "pub-1",
        nowMs: 2000,
        operator: { actor: "  ", reason: "manual retry" },
      }),
    ).toBe(false);
    expect(publicationRow(db, "pub-1").recovery_action).toBe("blocked");
    expect(triggerAudit(db, "pub-1")).toEqual([]);
  });

  test("operator retry reactivates a blocked row into discovery and the recovery claim takes it", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    // The migrated legacy row: exhausted, parked, with a spent trigger cycle.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                action_reason = 'legacy-exhausted', attempts = 5,
                trigger_action_armed = 1, trigger_max_attempts = 2, trigger_attempts = 2
          WHERE id = 'pub-1'`,
      )
      .run();

    expect(
      await retryLifecycleWork(db, {
        scope: SCOPE,
        publicationId: "pub-1",
        nowMs: 2000,
        operator: { actor: "ops@acme", reason: "replay the parked publication" },
      }),
    ).toBe(true);

    const row = publicationRow(db, "pub-1");
    expect(row).toMatchObject({
      recovery_state: "pending",
      recovery_action: "discovering",
      attempts: 0,
      trigger_action_armed: 0,
    });
    expect(triggerAudit(db, "pub-1")).toMatchObject([
      {
        actor: "ops@acme",
        prior_recovery_state: "local-error",
        prior_action: "blocked",
        prior_reason: "legacy-exhausted",
        outcome: "armed",
        reason: "replay the parked publication",
      },
    ]);

    // The restored row is what the M8 selector and claim actually resume.
    expect((await listPublicationRecovery(db, 3000, 10, 5)).map((candidate) => candidate.id)).toEqual(["pub-1"]);
    const claim = await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 3000 });
    expect(claim).toMatchObject({ action: { state: "discovering" } });
  });

  test("operator retry refuses terminal phases", async () => {
    for (const phase of ["failed", "applied", "superseded"] as const) {
      const db = createSeededTestD1();
      await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
      db.raw.prepare(`UPDATE review_publications SET phase = ?, recovery_state = 'pending' WHERE id = 'pub-1'`).run(phase);
      expect(
        await retryLifecycleWork(db, {
          scope: SCOPE,
          publicationId: "pub-1",
          nowMs: 2000,
          operator: { actor: "ops@acme", reason: "manual retry" },
        }),
      ).toBe(false);
      expect(triggerAudit(db, "pub-1")).toEqual([]);
    }
  });

  test("association retry resets queue state but never resurrects needs-recheck/abandoned rows", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES ('row-1', ?, ?, ?, ?, ?, 'f-1', ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', 1000, 1000)`,
      )
      .run(APP_ID, 123, "acme", "widgets", 42, JSON.stringify(originalFinding()), SHA, SHA);
    const insertThread = (id: string, resolutionState: string) =>
      db.raw
        .prepare(
          `INSERT INTO review_threads
             (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
              original_sha, round, intent_json, resolution_state, verified_json, attempts, last_error, created_ms, updated_ms)
           VALUES (?, 'row-1', 'pub-1', ?, ?, ?, ?, ?, ?, 1, '{}', ?, '{\"snapshot\":1}', 3, 'boom', 1000, 1000)`,
        )
        .run(id, APP_ID, 123, "acme", "widgets", 42, SHA, resolutionState);
    insertThread("a-local-error", "local-error");
    insertThread("a-needs-recheck", "needs-recheck");

    expect(await retryLifecycleWork(db, { scope: SCOPE, associationId: "a-local-error", nowMs: 2000 })).toBe(true);
    const retried = db.raw.prepare("SELECT resolution_state, attempts, last_error, verified_json FROM review_threads WHERE id = 'a-local-error'").get() as {
      resolution_state: string; attempts: number; last_error: string | null; verified_json: string | null;
    };
    expect(retried.resolution_state).toBe("retry");
    expect(retried.attempts).toBe(0);
    expect(retried.last_error).toBeNull();
    expect(retried.verified_json).not.toBeNull();

    expect(await retryLifecycleWork(db, { scope: SCOPE, associationId: "a-needs-recheck", nowMs: 2000 })).toBe(false);
    expect(
      (db.raw.prepare("SELECT resolution_state FROM review_threads WHERE id = 'a-needs-recheck'").get() as { resolution_state: string }).resolution_state,
    ).toBe("needs-recheck");
  });
});

describe("private journal visibility (spec §7.1, consumer-visible behavior)", () => {
  test("staged rows are unreachable through the reviewer-visible result read — before confirmation and after apply", async () => {
    const db = createSeededTestD1();
    const pay = payload({
      lifecycle: lifecycleRound({
        selectedRowIds: ["row-1"],
        seen: [seenEntry("row-1", "f-1")],
        assessments: [
          { rowId: "row-1", disposition: "unverifiable", reason: "budget", evidence: null, relatedCurrentFindingIndexes: [] },
        ],
        coverage: { totalOpen: 1, selected: 1, assessed: 1, omitted: 0, capped: 0, contextCoverage: "truncated" },
      }),
      lineIntents: [intent("assoc-1", "row-1", "pub-1", 1)],
    });

    await stagePublication(db, { id: "pub-1", payload: pay, nowMs: 1000 });
    const resultReadBefore = db.raw
      .prepare("SELECT id FROM reviews WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND head_sha = ?")
      .get(SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA);
    expect(resultReadBefore).toBeNull();
    expect((db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number }).n).toBe(0);

    const fuzzy = db.raw
      .prepare("SELECT COUNT(*) AS n FROM reviews WHERE envelope LIKE '%' || ? || '%' OR summary_md LIKE '%' || ? || '%'")
      .get("pub-1", "pub-1") as { n: number };
    expect(fuzzy.n).toBe(0);

    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    await applyPublishedLifecycle(db, "pub-1", lease, 2000);

    const resultReadAfter = db.raw
      .prepare("SELECT id, envelope, summary_md FROM reviews WHERE installation_id = ? AND owner = ? AND repo = ? AND pr_number = ? AND head_sha = ?")
      .get(SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA) as { id: string; envelope: string; summary_md: string | null };
    expect(resultReadAfter).toBeDefined();

    const envelope = JSON.parse(resultReadAfter.envelope) as Record<string, unknown>;
    expect(Object.keys(envelope)).not.toContain("lifecycle");
    expect(Object.keys(envelope)).not.toContain("lineIntents");
    expect(Object.keys(envelope)).not.toContain("coverage");

    const leakProbe = db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM reviews
         WHERE envelope LIKE '%' || ? || '%' OR summary_md LIKE '%' || ? || '%'`,
      )
      .get("pub-1", "pub-1") as { n: number };
    expect(leakProbe.n).toBe(0);

    const bodyLeak = db.raw
      .prepare("SELECT COUNT(*) AS n FROM findings WHERE title LIKE '%' || ? || '%' OR body LIKE '%' || ? || '%'")
      .get("assoc-1", "pub-1") as { n: number };
    expect(bodyLeak.n).toBe(0);
  });
});

describe("definitive pre-send failure is a durable phase (spec §7.7, P67-QC-010)", () => {
  test("markPublicationFailed sets phase='failed' and retains payload/attempts; recovery stops selecting it", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    const lease = await claimPublication(db, "pub-1", "holder", 2_000, "prepared");
    if (lease === null) throw new Error("setup: claim failed");

    const ok = await markPublicationFailed(db, "pub-1", lease, "definitive rejection before send", 3_000);
    expect(ok).toBe(true);

    const row = db.raw
      .prepare(`SELECT phase, payload_json, proof_json, attempts, holder, lease_until_ms, recovery_state, last_error
                FROM review_publications WHERE id = 'pub-1'`)
      .get() as {
        phase: string; payload_json: string; proof_json: string | null; attempts: number;
        holder: string | null; lease_until_ms: number | null; recovery_state: string; last_error: string | null;
      };
    expect(row.phase).toBe("failed");
    expect(row.last_error).toContain("definitive rejection before send");
    expect(JSON.parse(row.payload_json).body).toBe("review body");
    expect(row.proof_json).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");

    const selected = await listPublicationRecovery(db, 10_000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    // A terminal phase is never primary-batch work, even with recovery_state reset.
    expect(selected).toEqual([]);
  });

  test("a post-attempt unknown is NOT marked failed — the two states stay distinct", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    const lease = await claimPublication(db, "pub-1", "holder", 2_000, "prepared");
    if (lease === null) throw new Error("setup: claim failed");
    const confirmed = await recordPublicationProof(
      db,
      "pub-1",
      lease,
      {
        publicationId: "pub-1",
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 1,
        commentId: 5,
        bodySha256: payload().bodySha256,
        confirmedMs: 3_000,
      },
      { atMs: 3_000 },
    );
    expect(confirmed).toBe(true);
    const stale = { holder: "holder", epoch: lease.epoch, untilMs: 0 };
    expect(await markPublicationFailed(db, "pub-1", stale, "late", 4_000)).toBe(false);
    const row = db.raw.prepare(`SELECT phase FROM review_publications WHERE id = 'pub-1'`).get() as { phase: string };
    expect(row.phase).toBe("confirmed");
  });
});

describe("terminal failed journal supersede (spec §7.7)", () => {
  test("a staging collision with a stale terminal failed row supersedes it and stages a fresh prepared row", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-old", payload: payload({ body: "historical failed body" }), nowMs: 1_000 });
    const lease = await claimPublication(db, "pub-old", "holder", 2_000, "prepared");
    if (lease === null) throw new Error("setup: claim failed");
    expect(await markPublicationFailed(db, "pub-old", lease, "definitive rejection before send", 3_000)).toBe(true);

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({
      id: "pub-new",
      phase: "prepared",
      recoveryState: "pending",
      lease: null,
      attempts: 0,
    });
    expect(staged?.payload.body).toBe("new body");

    const rows = db.raw
      .prepare(
        `SELECT id, phase, payload_json, proof_json, attempts, recovery_state, holder, lease_until_ms, last_error
           FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id`,
      )
      .all(SHA) as Array<{
      id: string;
      phase: string;
      payload_json: string;
      proof_json: string | null;
      attempts: number;
      recovery_state: string;
      holder: string | null;
      lease_until_ms: number | null;
      last_error: string | null;
    }>;
    expect(rows).toHaveLength(2);
    const historical = rows.find((row) => row.id === "pub-old")!;
    expect(historical).toMatchObject({
      id: "pub-old",
      phase: "superseded",
      proof_json: null,
      attempts: 1,
      recovery_state: "done",
      holder: null,
      lease_until_ms: null,
    });
    expect(JSON.parse(historical.payload_json).body).toBe("historical failed body");
    expect(historical.last_error).toContain("definitive rejection before send");
    const fresh = rows.find((row) => row.id === "pub-new")!;
    expect(fresh).toMatchObject({
      id: "pub-new",
      phase: "prepared",
      proof_json: null,
      attempts: 0,
      recovery_state: "pending",
      holder: null,
      lease_until_ms: null,
    });
    expect(JSON.parse(fresh.payload_json).body).toBe("new body");
    // Only the fresh active row is recovery work; superseded history is never selected.
    const recovery = await listPublicationRecovery(db, 10_000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(recovery.map((row) => row.id)).toEqual(["pub-new"]);
  });

  test("a failed row with a live lease is not superseded by a collision", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-old", payload: payload({ body: "historical failed body" }), nowMs: 1_000 });
    db.raw
      .prepare("UPDATE review_publications SET phase = 'failed', holder = 'holder', lease_until_ms = 20_000 WHERE id = 'pub-old'")
      .run();

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-old", phase: "failed" });
    expect(staged?.payload.body).toBe("historical failed body");
    const row = db.raw
      .prepare("SELECT phase, holder, lease_until_ms FROM review_publications WHERE id = 'pub-old'")
      .get() as { phase: string; holder: string | null; lease_until_ms: number | null };
    expect(row).toEqual({ phase: "failed", holder: "holder", lease_until_ms: 20_000 });
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "failed" }]);
  });

  test("non-terminal journal phases keep immutable payload fencing on a collision", async () => {
    for (const phase of ["prepared", "sending", "unknown", "confirmed", "applied"] as const) {
      const db = createSeededTestD1();
      await stagePublication(db, { id: "pub-old", payload: payload({ body: "existing body" }), nowMs: 1_000 });
      db.raw.prepare("UPDATE review_publications SET phase = ? WHERE id = 'pub-old'").run(phase);

      const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
      expect(staged, phase).toMatchObject({ id: "pub-old", phase });
      expect(staged?.payload.body, phase).toBe("existing body");
      const count = db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_publications WHERE head_sha = ? AND kind = 'review'")
        .get(SHA) as { n: number };
      expect(count.n, phase).toBe(1);
    }
  });

  async function seedOpenHandoff(db: TestD1, attemptId: string): Promise<void> {
    const queued: ReviewJobPayload = {
      installation_id: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      pr_number: SCOPE.prNumber,
      head_sha: SHA,
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
      targetId: "target-supersede",
      attachDeliveryId: `delivery-${attemptId}`,
    };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(queued),
      attemptId,
      payload: queued,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
  }

  async function stageFailedOldRow(
    db: TestD1,
    owner: { admittedAttemptId?: string; attemptId?: string },
  ): Promise<void> {
    await stagePublication(db, {
      id: "pub-old",
      payload: payload({ body: "historical failed body", ...owner }),
      nowMs: 1_000,
    });
    const lease = await claimPublication(db, "pub-old", "holder", 2_000, "prepared");
    if (lease === null) throw new Error("setup: claim failed");
    expect(await markPublicationFailed(db, "pub-old", lease, "definitive rejection before send", 3_000)).toBe(true);
  }

  /**
   * A takeover that wins after the guarded failed->superseded UPDATE but before
   * the retry INSERT: the retry's own fence refuses the INSERT, so the caller
   * must see `null`, never the historical superseded row.
   */
  function takeoverAfterSupersede(db: TestD1, takeover: () => void): D1Like {
    let taken = false;
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => statement.first<T>(),
      all: async <T = Record<string, unknown>>() => statement.all<T>(),
      run: async <T = Record<string, unknown>>() => {
        const result = await statement.run<T>();
        if (!taken && sql.includes("UPDATE review_publications") && sql.includes("SET phase = 'superseded'")) {
          taken = true;
          takeover();
        }
        return result;
      },
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a settlement takeover after the guarded supersede refuses the retry and returns null", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    const attemptId = "attempt-new";
    await seedOpenHandoff(db, attemptId);

    const staged = await stagePublication(
      takeoverAfterSupersede(db, () => {
        db.raw.prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = 9 WHERE attempt_id = ?").run(attemptId);
      }),
      { id: "pub-new", payload: payload({ body: "new body", admittedAttemptId: attemptId }), nowMs: 10_000 },
    );
    expect(staged).toBeNull();
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "superseded" }]);
  });

  test("an adoption-fence transfer after the guarded supersede refuses the retry and returns null", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    const attemptId = "attempt-new";
    await seedOpenHandoff(db, attemptId);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
      .run(JSON.stringify({ owner: "host-a", until: 5_000 }), attemptId);

    const staged = await stagePublication(
      takeoverAfterSupersede(db, () => {
        db.raw
          .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
          .run(JSON.stringify({ owner: "host-b", until: 5_000 }), attemptId);
      }),
      {
        id: "pub-new",
        payload: payload({ body: "new body", admittedAttemptId: attemptId }),
        nowMs: 10_000,
        adoptionToken: { owner: "host-a", untilMs: 5_000 },
      },
    );
    expect(staged).toBeNull();
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "superseded" }]);
  });

  test("an omitted adoptionToken refuses a pre-existing adoption fence before superseding a failed row", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    const attemptId = "attempt-new";
    await seedOpenHandoff(db, attemptId);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
      .run(JSON.stringify({ owner: "host-b", until: 5_000 }), attemptId);

    const staged = await stagePublication(db, {
      id: "pub-new",
      payload: payload({ body: "new body", admittedAttemptId: attemptId }),
      nowMs: 10_000,
    });
    expect(staged).toBeNull();
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "failed" }]);
  });

  test("an omitted adoptionToken refuses a fence that appears after the guarded supersede", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    const attemptId = "attempt-new";
    await seedOpenHandoff(db, attemptId);

    const staged = await stagePublication(
      takeoverAfterSupersede(db, () => {
        db.raw
          .prepare("UPDATE review_attempt_handoffs SET adoption_fence = ? WHERE attempt_id = ?")
          .run(JSON.stringify({ owner: "host-b", until: 5_000 }), attemptId);
      }),
      { id: "pub-new", payload: payload({ body: "new body", admittedAttemptId: attemptId }), nowMs: 10_000 },
    );
    expect(staged).toBeNull();
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "superseded" }]);
  });

  test("a stale failed row whose owner handoff is still open is not superseded", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    await seedOpenHandoff(db, "attempt-old");

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-old", phase: "failed" });
    expect(staged?.payload.body).toBe("historical failed body");
    const rows = db.raw
      .prepare("SELECT id, phase, holder, lease_until_ms FROM review_publications WHERE head_sha = ? AND kind = 'review'")
      .all(SHA) as Array<{ id: string; phase: string; holder: string | null; lease_until_ms: number | null }>;
    expect(rows).toEqual([{ id: "pub-old", phase: "failed", holder: null, lease_until_ms: null }]);
    const handoff = db.raw
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get("attempt-old") as { settled_ms: number | null };
    expect(handoff.settled_ms).toBeNull();
  });

  test("a stale failed row is superseded once its owner handoff is settled or dead-lettered", async () => {
    for (const resolution of ["settled_ms = 5_000", "settlement_dead_letter = 'claim-stamp-unowned'"]) {
      const db = createSeededTestD1();
      await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
      await seedOpenHandoff(db, "attempt-old");
      db.raw.prepare(`UPDATE review_attempt_handoffs SET ${resolution} WHERE attempt_id = ?`).run("attempt-old");

      const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
      expect(staged, resolution).toMatchObject({ id: "pub-new", phase: "prepared" });
      expect(staged?.payload.body, resolution).toBe("new body");
      const rows = db.raw
        .prepare("SELECT id, phase, payload_json FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
        .all(SHA) as Array<{ id: string; phase: string; payload_json: string }>;
      expect(rows.map((row) => row.id), resolution).toEqual(["pub-new", "pub-old"]);
      const historical = rows.find((row) => row.id === "pub-old")!;
      expect(historical.phase, resolution).toBe("superseded");
      expect(JSON.parse(historical.payload_json).body, resolution).toBe("historical failed body");
    }
  });

  test("a legacy payload naming its owner as attemptId is guarded the same way", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { attemptId: "attempt-legacy" });
    await seedOpenHandoff(db, "attempt-legacy");

    const blocked = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(blocked).toMatchObject({ id: "pub-old", phase: "failed" });

    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 5_000 WHERE attempt_id = ?").run("attempt-legacy");
    const superseded = await stagePublication(db, { id: "pub-new-2", payload: payload({ body: "new body" }), nowMs: 11_000 });
    expect(superseded).toMatchObject({ id: "pub-new-2", phase: "prepared" });
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-new-2", phase: "prepared" },
      { id: "pub-old", phase: "superseded" },
    ]);
  });

  test("a second collision after supersede fences the newly staged active row", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    const first = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(first).toMatchObject({ id: "pub-new", phase: "prepared" });
    expect(first?.payload.body).toBe("new body");

    const second = await stagePublication(db, { id: "pub-third", payload: payload({ body: "third body" }), nowMs: 11_000 });
    expect(second).toMatchObject({ id: "pub-new", phase: "prepared" });
    expect(second?.payload.body).toBe("new body");
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-new", phase: "prepared" },
      { id: "pub-old", phase: "superseded" },
    ]);
  });

  test("staging succeeds directly when only superseded history exists for the key", async () => {
    const db = createSeededTestD1();
    for (const id of ["pub-hist-1", "pub-hist-2"]) {
      await stagePublication(db, { id, payload: payload({ body: `${id} body` }), nowMs: 1_000 });
      db.raw
        .prepare("UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = ?")
        .run(id);
    }

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-new", phase: "prepared" });
    expect(staged?.payload.body).toBe("new body");
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-hist-1", phase: "superseded" },
      { id: "pub-hist-2", phase: "superseded" },
      { id: "pub-new", phase: "prepared" },
    ]);
  });

  test("same-id replay returns the existing row regardless of phase", async () => {
    for (const phase of ["prepared", "sending", "unknown", "confirmed", "applied", "failed", "superseded"] as const) {
      const db = createSeededTestD1();
      await stagePublication(db, { id: "pub-1", payload: payload({ body: "existing body" }), nowMs: 1_000 });
      db.raw.prepare("UPDATE review_publications SET phase = ? WHERE id = 'pub-1'").run(phase);

      const replay = await stagePublication(db, { id: "pub-1", payload: payload({ body: "replayed body" }), nowMs: 10_000 });
      expect(replay, phase).toMatchObject({ id: "pub-1", phase });
      expect(replay?.payload.body, phase).toBe("existing body");
      const rows = db.raw.prepare("SELECT id, phase FROM review_publications").all() as Array<{ id: string; phase: string }>;
      expect(rows, phase).toEqual([{ id: "pub-1", phase }]);
    }
  });

  test("conflict lookup prefers an active row over newer superseded history", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-active", payload: payload({ body: "active body" }), nowMs: 1_000 });
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
         SELECT 'pub-history', app_id, installation_id, owner, repo, pr_number, head_sha, kind, 'superseded', payload_json, 9_000, 9_000
           FROM review_publications WHERE id = 'pub-active'`,
      )
      .run();

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-active", phase: "prepared" });
    expect(staged?.payload.body).toBe("active body");
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-active", phase: "prepared" },
      { id: "pub-history", phase: "superseded" },
    ]);
  });

  test("conflict lookup prefers a stale failed row over newer superseded history", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
         SELECT 'pub-history', app_id, installation_id, owner, repo, pr_number, head_sha, kind, 'superseded', payload_json, 9_000, 9_000
           FROM review_publications WHERE id = 'pub-old'`,
      )
      .run();

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-new", phase: "prepared" });
    expect(staged?.payload.body).toBe("new body");
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-history", phase: "superseded" },
      { id: "pub-new", phase: "prepared" },
      { id: "pub-old", phase: "superseded" },
    ]);
  });

  test("conflict lookup keeps a blocking failed row ahead of superseded history", async () => {
    const db = createSeededTestD1();
    await stageFailedOldRow(db, { admittedAttemptId: "attempt-old" });
    db.raw
      .prepare("UPDATE review_publications SET holder = 'holder', lease_until_ms = 20_000 WHERE id = 'pub-old'")
      .run();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
         SELECT 'pub-history', app_id, installation_id, owner, repo, pr_number, head_sha, kind, 'superseded', payload_json, 9_000, 9_000
           FROM review_publications WHERE id = 'pub-old'`,
      )
      .run();

    const staged = await stagePublication(db, { id: "pub-new", payload: payload({ body: "new body" }), nowMs: 10_000 });
    expect(staged).toMatchObject({ id: "pub-old", phase: "failed" });
    expect(staged?.payload.body).toBe("historical failed body");
    const rows = db.raw
      .prepare("SELECT id, phase FROM review_publications WHERE head_sha = ? AND kind = 'review' ORDER BY id")
      .all(SHA) as Array<{ id: string; phase: string }>;
    expect(rows).toEqual([
      { id: "pub-history", phase: "superseded" },
      { id: "pub-old", phase: "failed" },
    ]);
  });

  test("readPublicationProof prefers an active row's proof over older terminal history", async () => {
    const db = createSeededTestD1();
    await stageClaimProve(db, "pub-active", payload(), 9_000);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, proof_json, created_ms, updated_ms)
         SELECT ?, app_id, installation_id, owner, repo, pr_number, head_sha, kind, 'superseded', payload_json, ?, 1_000, 1_000
           FROM review_publications WHERE id = 'pub-active'`,
      )
      .run("pub-history", JSON.stringify(proof("pub-history", payload(), 1_000)));

    const byScope = await readPublicationProof(db, { scope: SCOPE, headSha: SHA });
    expect(byScope?.publicationId).toBe("pub-active");
    const byId = await readPublicationProof(db, { scope: SCOPE, headSha: SHA, publicationId: "pub-history" });
    expect(byId?.publicationId).toBe("pub-history");
  });

  test("readPublicationProof selects terminal history deterministically when no active row exists", async () => {
    const db = createSeededTestD1();
    await stageClaimProve(db, "pub-a", payload(), 1_000);
    db.raw.prepare("UPDATE review_publications SET phase = 'superseded' WHERE id = 'pub-a'").run();
    await stageClaimProve(db, "pub-b", payload(), 2_000);
    db.raw.prepare("UPDATE review_publications SET phase = 'superseded' WHERE id = 'pub-b'").run();

    const read = await readPublicationProof(db, { scope: SCOPE, headSha: SHA });
    expect(read?.publicationId).toBe("pub-a");
  });
});

describe("degraded-cleanup journal gate (spec §7.7 step 11, P67-QC-008)", () => {
  test("an unproven degraded publication blocks cleanup; proof or a terminal failure unblocks it", async () => {
    const db = createSeededTestD1();
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(false);

    await stagePublication(db, { id: "deg-1", payload: payload({ kind: "degraded", artifact: null, lifecycle: null, body: "degraded body", bodySha256: "c".repeat(64) }), nowMs: 1_000 });
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(true);

    db.raw.prepare(`UPDATE review_publications SET phase = 'sending' WHERE id = 'deg-1'`).run();
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET phase = 'unknown' WHERE id = 'deg-1'`).run();
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(true);

    db.raw.prepare(`UPDATE review_publications SET phase = 'failed' WHERE id = 'deg-1'`).run();
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(false);

    db.raw
      .prepare(`UPDATE review_publications SET phase = 'confirmed', proof_json = '{}' WHERE id = 'deg-1'`)
      .run();
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(false);
  });

  test("a REVIEW publication never blocks the degraded cleanup (kind-scoped)", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    expect(await hasUnprovenDegradedPublication(db, SCOPE)).toBe(false);
  });
});

describe("durable suspension kinds (spec §7.6, P67-QC-007)", () => {
  test("empty and zero-sized scans do not advance the cursor", async () => {
    const db = createSeededTestD1();
    expect(await listSuspendedLifecycleApps(db, 2)).toEqual([]);
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    await suspendPublicationRecovery(db, SCOPE, { kind: "disabled", reason: "disabled" }, 2_000);
    expect(await listSuspendedLifecycleApps(db, 0)).toEqual([]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM lifecycle_recovery_cursor").get()).toMatchObject({ n: 0 });
    expect(await listSuspendedLifecycleApps(db, 1)).toHaveLength(1);
    db.raw.close();
  });

  test("pair pages rotate durably, wrap, and survive removal of the cursor pair", async () => {
    const db = createSeededTestD1();
    const pairs = [SCOPE, { ...SCOPE, installationId: 124 }, { ...SCOPE, appId: OTHER_APP_ID }];
    for (const [i, scope] of pairs.entries()) {
      await stagePublication(db, { id: `pub-${i}`, payload: payload({ scope }), nowMs: 1_000 });
      await suspendPublicationRecovery(db, scope, { kind: "disabled", reason: "disabled" }, 2_000);
    }
    const selected = (rows: Awaited<ReturnType<typeof listSuspendedLifecycleApps>>) =>
      rows.map(({ appId, installationId }) => ({ appId, installationId }));
    const expected = pairs.map(({ appId, installationId }) => ({ appId, installationId }));
    expect(selected(await listSuspendedLifecycleApps(db, 2))).toEqual(expected.slice(0, 2));
    expect(selected(await listSuspendedLifecycleApps(db, 2))).toEqual([expected[2]!, expected[0]!]);
    db.raw.prepare("DELETE FROM review_publications WHERE id = 'pub-0'").run();
    expect(selected(await listSuspendedLifecycleApps(db, 2))).toEqual(expected.slice(1));
    expect(selected(await listSuspendedLifecycleApps(db, 2))).toEqual(expected.slice(1));
    db.raw.close();
  });

  test("suspension kinds round-trip through the durable reason, with the credential fingerprint", () => {
    const fingerprint = "a".repeat(64);
    const reason = suspensionReasonOf("identity-mismatch", "live App identity does not match", fingerprint);
    expect(suspensionKindOf(reason)).toBe("identity-mismatch");
    expect(suspensionCredentialOf(reason)).toBe(fingerprint);
    const plain = suspensionReasonOf("missing", "mapping missing");
    expect(suspensionKindOf(plain)).toBe("missing");
    expect(suspensionCredentialOf(plain)).toBeNull();
    expect(suspensionKindOf("a legacy operator note")).toBe("unknown");
    expect(suspensionKindOf(null)).toBe("unknown");
  });

  test("listSuspendedLifecycleApps marks identity-mismatch pairs as requiring an identity proof, disabled ones not", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    const fingerprint = "b".repeat(64);
    await suspendPublicationRecovery(
      db,
      { appId: APP_ID, installationId: 123 },
      { kind: "identity-mismatch", reason: "identity mismatch", credentialFingerprint: fingerprint },
      2_000,
    );
    let pairs = await listSuspendedLifecycleApps(db, 10);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      appId: APP_ID,
      installationId: 123,
      requiresIdentityProof: true,
      credentialFingerprint: fingerprint,
    });

    const db2 = createSeededTestD1();
    await stagePublication(db2, { id: "pub-2", payload: payload(), nowMs: 1_000 });
    await suspendPublicationRecovery(
      db2,
      { appId: APP_ID, installationId: 123 },
      { kind: "disabled", reason: "disabled" },
      2_000,
    );
    pairs = await listSuspendedLifecycleApps(db2, 10);
    expect(pairs[0]).toMatchObject({ requiresIdentityProof: false, credentialFingerprint: null });
  });

  test("the thread lane's suspension carries the kind too, and both lanes agree on the pair", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    await stagePublication(db, { id: "pub-2", payload: payload({ kind: "degraded", artifact: null, lifecycle: null, body: "degraded body", bodySha256: "c".repeat(64) }), nowMs: 1_000 });
    const fingerprint = "c".repeat(64);
    await suspendPublicationRecovery(
      db,
      { appId: APP_ID, installationId: 123 },
      { kind: "identity-mismatch", reason: "identity mismatch", credentialFingerprint: fingerprint },
      2_000,
    );
    await suspendResolutionRecovery(
      db,
      { appId: APP_ID, installationId: 123 },
      { kind: "identity-mismatch", reason: "identity mismatch", credentialFingerprint: fingerprint },
      2_000,
    );
    const pairs = await listSuspendedLifecycleApps(db, 10);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.requiresIdentityProof).toBe(true);
    expect(pairs[0]!.credentialFingerprint).toBe(fingerprint);
  });

  test("disagreeing credential fingerprints on one pair withhold the fingerprint (forcing a fresh proof)", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1_000 });
    await stagePublication(
      db,
      { id: "pub-2", payload: payload({ kind: "degraded", artifact: null, lifecycle: null, body: "degraded body" }), nowMs: 1_000 },
    );
    await suspendPublicationRecovery(
      db,
      { appId: APP_ID, installationId: 123 },
      { kind: "identity-mismatch", reason: "identity mismatch", credentialFingerprint: "d".repeat(64) },
      2_000,
    );
    db.raw
      .prepare(
        `UPDATE review_publications SET recovery_state = 'suspended', last_error = ?
         WHERE id = 'pub-2'`,
      )
      .run(suspensionReasonOf("identity-mismatch", "identity mismatch", "e".repeat(64)));
    const pairs = await listSuspendedLifecycleApps(db, 1);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.requiresIdentityProof).toBe(true);
    expect(pairs[0]!.credentialFingerprint).toBeNull();
  });
});

describe("target attribution follows the repository", () => {
  const TARGET_B_ID = "11111111-2222-3333-4444-aaaaaaaaaaaa";
  const WORKSPACE_B = "ws-b-fixed";
  const PAGE = { offset: 0, limit: 10 };
  const scopeA = { kind: "target", targetId: TARGET_ID, workspaceId: "default" } as const;
  const scopeB = { kind: "target", targetId: TARGET_B_ID, workspaceId: WORKSPACE_B } as const;

  function attributionFixture(): TestD1 {
    const db = createMigratedTestD1();
    seedAppRow(db, APP_ID);
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at)
         VALUES (?, ?, ?, NULL, datetime('now'))`,
      )
      .run(WORKSPACE_B, WORKSPACE_B, WORKSPACE_B);
    seedTarget(db, APP_ID, { id: TARGET_ID, repoId: 101, repoOwner: "acme", repoName: "widgets" });
    seedTarget(db, APP_ID, {
      id: TARGET_B_ID,
      workspaceId: WORKSPACE_B,
      repoId: 202,
      repoOwner: "acme",
      repoName: "gadgets",
    });
    for (const [targetId, repo] of [
      [TARGET_ID, "widgets"],
      [TARGET_B_ID, "gadgets"],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO pull_requests
             (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, 'acme', ?, 42, 'PR', 'open', 'sha', datetime('now'), datetime('now'))`,
        )
        .run(`pr-${targetId}`, APP_ID, targetId, repo);
    }
    return db;
  }

  function repoScope(repo: string): Scope {
    return { ...SCOPE, repo };
  }

  function delivery(
    repo: string,
    opts: {
      headSha?: string;
      round?: number;
      hintTargetId?: string;
      seen?: Array<{ rowId: string; findingId: string }>;
      selectedRowIds?: string[];
      assessments?: LifecycleRound["assessments"];
      artifactPayload?: MstarReviewV1;
    } = {},
  ): PublicationPayload {
    const scope = repoScope(repo);
    const headSha = opts.headSha ?? SHA;
    return payload({
      scope,
      headSha,
      round: opts.round ?? 1,
      artifact: artifactDoc({
        key: idemKey({
          installation_id: scope.installationId,
          owner: scope.owner,
          repo: scope.repo,
          pr_number: scope.prNumber,
          head_sha: headSha,
        }),
        targetId: opts.hintTargetId ?? TARGET_ID,
        ...(opts.artifactPayload === undefined ? {} : { payload: opts.artifactPayload }),
      }),
      lifecycle: lifecycleRound({
        selectedRowIds: opts.selectedRowIds ?? [],
        assessments: opts.assessments ?? [],
        seen: (opts.seen ?? []).map((entry) => seenEntry(entry.rowId, entry.findingId)),
      }),
    });
  }

  test("a repository keeps the target that first recorded it", async () => {
    const db = attributionFixture();
    const first = await stageClaimProve(
      db,
      "pub-1",
      delivery("widgets", { seen: [{ rowId: "row-1", findingId: "f-1" }] }),
      1000,
    );
    expect(await applyPublishedLifecycle(db, "pub-1", first, 2000)).toBe(true);

    const second = await stageClaimProve(
      db,
      "pub-2",
      delivery("widgets", { headSha: SHA2, round: 2, seen: [{ rowId: "row-1", findingId: "f-1" }] }),
      10_000,
    );
    expect(await applyPublishedLifecycle(db, "pub-2", second, 11_000)).toBe(true);

    expect(
      db.raw.query("SELECT finding_id, target_id FROM review_findings").all(),
    ).toEqual([{ finding_id: "f-1", target_id: TARGET_ID }]);
    expect(
      db.raw.query("SELECT head_sha, target_id FROM reviews ORDER BY head_sha").all(),
    ).toEqual([
      { head_sha: SHA, target_id: TARGET_ID },
      { head_sha: SHA2, target_id: TARGET_ID },
    ]);

    const store = createReviewBotsStore(db);
    expect(await store.countPullRequestRecords(scopeA, "acme", "widgets", 42)).toEqual({
      findings: 1,
      reviews: 2,
      failures: 0,
      must_fix: 0,
    });
    expect(
      (await store.listPullRequestFindings(scopeA, "acme", "widgets", 42, PAGE))!.items.map((row) => row.finding_id),
    ).toEqual(["f-1"]);

    const fromB = await store.countPullRequestRecords(scopeB, "acme", "gadgets", 42);
    expect(fromB.findings).toBe(0);
    expect(fromB.reviews).toBe(0);
    const fromBFindings = (await store.listPullRequestFindings(scopeB, "acme", "gadgets", 42, PAGE))!;
    expect(fromBFindings.items).toEqual([]);
    expect(fromBFindings.total).toBe(0);
    expect(await store.listPullRequestFindings(scopeA, "acme", "widgets", 43, PAGE)).toBeNull();
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get()).toEqual({ n: 1 });
  });

  test("another repository's delivery lands on its own target", async () => {
    const db = attributionFixture();
    const fromA = await stageClaimProve(
      db,
      "pub-a",
      delivery("widgets", { seen: [{ rowId: "row-1", findingId: "f-1" }] }),
      1000,
    );
    expect(await applyPublishedLifecycle(db, "pub-a", fromA, 2000)).toBe(true);

    const fromB = await stageClaimProve(
      db,
      "pub-b",
      delivery("gadgets", { headSha: SHA2, seen: [{ rowId: "row-2", findingId: "f-2" }] }),
      10_000,
    );
    expect(await applyPublishedLifecycle(db, "pub-b", fromB, 11_000)).toBe(true);

    expect(
      db.raw.query("SELECT finding_id, target_id FROM review_findings ORDER BY finding_id").all(),
    ).toEqual([
      { finding_id: "f-1", target_id: TARGET_ID },
      { finding_id: "f-2", target_id: TARGET_B_ID },
    ]);
    expect(db.raw.query("SELECT repo, target_id FROM reviews ORDER BY repo").all()).toEqual([
      { repo: "gadgets", target_id: TARGET_B_ID },
      { repo: "widgets", target_id: TARGET_ID },
    ]);

    const store = createReviewBotsStore(db);
    expect(await store.countPullRequestRecords(scopeA, "acme", "widgets", 42)).toEqual({
      findings: 1,
      reviews: 1,
      failures: 0,
      must_fix: 0,
    });
    expect(await store.countPullRequestRecords(scopeB, "acme", "gadgets", 42)).toEqual({
      findings: 1,
      reviews: 1,
      failures: 0,
      must_fix: 0,
    });
    expect(
      (await store.listPullRequestFindings(scopeA, "acme", "widgets", 42, PAGE))!.items.map((row) => row.finding_id),
    ).toEqual(["f-1"]);
    expect(
      (await store.listPullRequestFindings(scopeB, "acme", "gadgets", 42, PAGE))!.items.map((row) => row.finding_id),
    ).toEqual(["f-2"]);
  });

  test("a failed chunk for a repository is repaired on retry", async () => {
    const db = attributionFixture();
    const manyFindings = Array.from({ length: 30 }, (_, i) => ({
      mergeClass: "should-fix" as const,
      category: "bug" as const,
      file_path: `src/f${i}.ts`,
      line_start: i + 1,
      line_end: i + 2,
      title: `Finding ${i}`,
      body: "body",
      fingerprint_hint: `fp-${i}`,
    }));
    const pay = delivery("widgets", {
      hintTargetId: TARGET_B_ID,
      selectedRowIds: ["row-1"],
      seen: [{ rowId: "row-1", findingId: "f-1" }],
      assessments: [
        {
          rowId: "row-1",
          disposition: "unverifiable",
          reason: "no-evidence",
          evidence: null,
          relatedCurrentFindingIndexes: [],
        },
      ],
      artifactPayload: enginePayload({ findings: manyFindings }),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    db.raw.run(
      "CREATE TRIGGER boom BEFORE INSERT ON review_finding_rounds BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(applyPublishedLifecycle(db, "pub-1", lease, 2000)).rejects.toThrow(/boom/);

    expect(db.raw.query("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 30 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT DISTINCT target_id FROM reviews").all()).toEqual([{ target_id: TARGET_ID }]);

    db.raw.run("DROP TRIGGER boom");
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 3000)).toBe(true);

    expect(db.raw.query("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 30 });
    expect(db.raw.query("SELECT COUNT(DISTINCT review_id) AS n FROM findings").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT finding_id, target_id FROM review_findings").all()).toEqual([
      { finding_id: "f-1", target_id: TARGET_ID },
    ]);
  });

  test("a partially committed artifact is repaired by the next attempt", async () => {
    const db = attributionFixture();
    const manyFindings = Array.from({ length: 30 }, (_, i) => ({
      mergeClass: "should-fix" as const,
      category: "bug" as const,
      file_path: `src/h${i}.ts`,
      line_start: i + 1,
      line_end: i + 2,
      title: `Finding ${i}`,
      body: "body",
      fingerprint_hint: `fp-${i}`,
    }));
    const pay = payload({
      artifact: artifactDoc({ payload: enginePayload({ findings: manyFindings }) }),
      lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }),
    });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    db.raw.run(
      "CREATE TRIGGER boom BEFORE INSERT ON findings WHEN (SELECT COUNT(*) FROM findings) >= 24 BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(applyPublishedLifecycle(db, "pub-1", lease, 2000)).rejects.toThrow(/boom/);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 24 });

    db.raw.run("DROP TRIGGER boom");
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 3000)).toBe(true);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 30 });
    expect(db.raw.query("SELECT COUNT(DISTINCT review_id) AS n FROM findings").get()).toEqual({ n: 1 });
  });

  test("one repository's apply cannot attach findings to another repository's review", async () => {
    const db = attributionFixture();
    const twoFindings = [0, 1].map((i) => ({
      mergeClass: "should-fix" as const,
      category: "bug" as const,
      file_path: `src/k${i}.ts`,
      line_start: i + 1,
      line_end: i + 2,
      title: `Finding ${i}`,
      body: "body",
      fingerprint_hint: `fp-${i}`,
    }));
    const aArtifact = artifactDoc({ payload: enginePayload({ findings: twoFindings }) });
    await createArtifactStore(db).put(aArtifact);
    expect(db.raw.query("SELECT id, repo, target_id FROM reviews").all()).toEqual([
      { id: aArtifact.key, repo: "widgets", target_id: TARGET_ID },
    ]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings WHERE review_id = ?").get(aArtifact.key)).toEqual({
      n: 2,
    });

    const pay = delivery("gadgets", {
      hintTargetId: TARGET_ID,
      seen: [{ rowId: "row-2", findingId: "f-2" }],
      artifactPayload: enginePayload({ findings: twoFindings }),
    });
    const lease = await stageClaimProve(db, "pub-2", pay, 1000);
    expect(await applyPublishedLifecycle(db, "pub-2", lease, 2000)).toBe(true);

    const bKey = pay.artifact!.key;
    expect(db.raw.query("SELECT id, repo, target_id FROM reviews ORDER BY repo").all()).toEqual([
      { id: bKey, repo: "gadgets", target_id: TARGET_B_ID },
      { id: aArtifact.key, repo: "widgets", target_id: TARGET_ID },
    ]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings WHERE review_id = ?").get(aArtifact.key)).toEqual({
      n: 2,
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings WHERE review_id = ?").get(bKey)).toEqual({ n: 2 });
    expect(db.raw.query("SELECT finding_id, target_id FROM review_findings").all()).toEqual([
      { finding_id: "f-2", target_id: TARGET_B_ID },
    ]);
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, target_id)
           VALUES ('review-dup', ?, 'acme', 'widgets', 42, ?, 'needs fixes', ?, ?)`,
        )
        .run(SCOPE.installationId, SHA, APP_ID, TARGET_ID)
  
    ).toThrow(/UNIQUE/);
  });

  test("a superseded lease aborts the artifact chunk too", async () => {
    const db = attributionFixture();
    const twoFindings = [0, 1].map((i) => ({
      mergeClass: "should-fix" as const,
      category: "bug" as const,
      file_path: `src/g${i}.ts`,
      line_start: i + 1,
      line_end: i + 2,
      title: `Finding ${i}`,
      body: "body",
      fingerprint_hint: `fp-${i}`,
    }));
    const pay = payload({ artifact: artifactDoc({ payload: enginePayload({ findings: twoFindings }) }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    db.raw.run(
      `CREATE TRIGGER rival_after_review AFTER INSERT ON reviews BEGIN
         UPDATE review_publications SET holder = 'rival', lease_epoch = lease_epoch + 1 WHERE id = 'pub-1';
       END`,
    );

    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(false);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 0 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get()).toEqual({ n: 0 });
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", applied_ms: null });
  });

  test("a new fingerprint under a repository lands on that repository's target", async () => {
    const db = attributionFixture();
    const first = await stageClaimProve(
      db,
      "pub-1",
      delivery("widgets", { seen: [{ rowId: "row-1", findingId: "f-1" }] }),
      1000,
    );
    expect(await applyPublishedLifecycle(db, "pub-1", first, 2000)).toBe(true);

    const second = await stageClaimProve(
      db,
      "pub-2",
      delivery("gadgets", {
        headSha: SHA2,
        hintTargetId: TARGET_ID,
        seen: [{ rowId: "row-2", findingId: "f-2" }],
      }),
      10_000,
    );
    expect(await applyPublishedLifecycle(db, "pub-2", second, 11_000)).toBe(true);

    expect(
      db.raw.query("SELECT finding_id, target_id FROM review_findings ORDER BY finding_id").all(),
    ).toEqual([
      { finding_id: "f-1", target_id: TARGET_ID },
      { finding_id: "f-2", target_id: TARGET_B_ID },
    ]);

    const store = createReviewBotsStore(db);
    expect(
      (await store.listPullRequestFindings(scopeB, "acme", "gadgets", 42, PAGE))!.items.map((row) => row.finding_id),
    ).toEqual(["f-2"]);
    expect(
      (await store.listPullRequestFindings(scopeA, "acme", "widgets", 42, PAGE))!.items.map((row) => row.finding_id),
    ).toEqual(["f-1"]);
  });
});

describe("public findings attach to the review that exists", () => {
  function seedHistoricalReview(db: TestD1, id: string): void {
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, target_id)
         VALUES (?, 123, 'acme', 'widgets', 42, ?, 'needs fixes', ?, ?)`,
      )
      .run(id, SHA, APP_ID, TARGET_ID);
  syncReviewBotColumn(db);
  }

  test("a review written under a UUID id adopts this attempt's findings", async () => {
    const db = createSeededTestD1();
    const historicalId = crypto.randomUUID();
    seedHistoricalReview(db, historicalId);
    const pay = payload({ lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);

    expect(db.raw.query("SELECT id FROM reviews").all()).toEqual([{ id: historicalId }]);
    expect(
      db.raw.query("SELECT COUNT(*) AS n, COUNT(DISTINCT review_id) AS reviews FROM findings").get(),
    ).toEqual({ n: 1, reviews: 1 });
    expect(db.raw.query("SELECT DISTINCT review_id FROM findings").all()).toEqual([
      { review_id: historicalId },
    ]);
    expect(db.raw.query("SELECT finding_id, target_id FROM review_findings").all()).toEqual([
      { finding_id: "f-1", target_id: TARGET_ID },
    ]);
  });

  test("a head with no review yet gets this attempt's derived id", async () => {
    const db = createSeededTestD1();
    const pay = payload({ lifecycle: lifecycleRound({ seen: [seenEntry("row-1", "f-1")] }) });
    const lease = await stageClaimProve(db, "pub-1", pay, 1000);
    expect(await applyPublishedLifecycle(db, "pub-1", lease, 2000)).toBe(true);

    const derived = pay.artifact!.key;
    expect(db.raw.query("SELECT id FROM reviews").all()).toEqual([{ id: derived }]);
    expect(db.raw.query("SELECT DISTINCT review_id FROM findings").all()).toEqual([
      { review_id: derived },
    ]);
  });
});

describe("review_threads lookups (EXPLAIN QUERY PLAN)", () => {
  function capturing(db: TestD1, captured: string[]): TestD1 {
    return { ...db, prepare: (sql) => (captured.push(sql), db.prepare(sql)) };
  }
  function plan(db: TestD1, sql: string): string {
    const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "x");
    return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map(({ detail }) => detail)
      .join("\n");
  }

  test("finding and publication reads seek their indexes instead of scanning", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, created_ms, updated_ms)
         VALUES ('row-1', ?, 123, 'acme', 'widgets', 42, 'f-1', ?, 'pub-1', 'pub-1', ?, ?, 1, 1, 'open', 10, 10)`,
      )
      .run(APP_ID, JSON.stringify(originalFinding()), SHA, SHA);
    const captured: string[] = [];
    const traced = capturing(db, captured);
    expect(await selectAssessmentTargets(traced, SCOPE, 25)).toHaveLength(1);
    await readLineBatchState(traced, "pub-1");

    const byFinding = captured.find((sql) => sql.includes("FROM review_threads") && sql.includes("finding_row_id IN"));
    const byPublication = captured.find((sql) => sql.includes("FROM review_threads WHERE publication_id"));
    expect(byFinding).toBeDefined();
    expect(byPublication).toBeDefined();
    expect(plan(db, byFinding!)).toMatch(/SEARCH review_threads USING INDEX idx_thread_live_finding/);
    expect(plan(db, byPublication!)).toMatch(/SEARCH review_threads USING (COVERING )?INDEX idx_thread_publication/);
  });
});

function absenceEvidence(overrides: Partial<PublicationAbsenceEvidence> = {}): PublicationAbsenceEvidence {
  return {
    publicationId: "pub-1",
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    targetCommentId: null,
    bodySha256: "b".repeat(64),
    observationId: "obs-1",
    observedMs: 2500,
    claimEpoch: 1,
    actionGeneration: 1,
    appId: APP_ID,
    provenance: "rest:performed_via_github_app",
    dispatch: { state: "completed", evidence: "502 completed exchange" },
    coverage: { pages: 2, complete: true, finalCount: 12, stable: true },
    targetObservation: "absent",
    targetBodySha256: null,
    candidates: { exact: 0, samePublicationId: 0, sameTarget: 0, newerRound: 0, foreignApp: 0 },
    evidenceDigest: "d".repeat(64),
    ...overrides,
  };
}

function boundEvidence(
  claim: PublicationRecoveryClaim,
  overrides: Partial<PublicationAbsenceEvidence> = {},
): PublicationAbsenceEvidence {
  return absenceEvidence({
    claimEpoch: claim.lease.epoch,
    actionGeneration: claim.action.generation,
    observedMs: 4500,
    ...overrides,
  });
}

function triggerAudit(db: TestD1, publicationId: string): Array<Record<string, unknown>> {
  return db.raw
    .prepare("SELECT * FROM review_publication_trigger_actions WHERE publication_id = ? ORDER BY created_ms, id")
    .all(publicationId) as Array<Record<string, unknown>>;
}

/** A publication whose first send may have landed: `phase='unknown'`. */
async function uncertainPublication(db: TestD1): Promise<void> {
  await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
  const send = (await claimPublication(db, "pub-1", "consumer", 2000, "prepared"))!;
  if (!(await markPublicationUnknown(db, "pub-1", send, 60_000, "timeout", 3000))) {
    throw new Error("test setup: uncertain transition failed");
  }
  // The sender recorded a COMPLETED exchange (a 502, say): quiescent, which is
  // the durable precondition an absence certificate must match (§3.2).
  db.raw
    .prepare(`UPDATE review_publications SET dispatch_state = 'completed', dispatch_evidence_json = ? WHERE id = 'pub-1'`)
    .run("502 completed exchange");
}

function armCompetitorBeforeBatch(db: TestD1, competitor: () => Promise<void>): D1Like {
  return {
    prepare: (query: string) => db.prepare(query),
    async batch(statements) {
      await competitor();
      return db.batch(statements);
    },
  };
}

describe("publication evidence and recovery action fences (recovery architecture §4, §9)", () => {
  test("evidence is never inferred from phase, local-error or an empty read", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const row = (await readPublication(db, "pub-1"))!;
    expect(row.phase).toBe("unknown");
    expect(row.evidence).toBe("unconfirmable");
    expect(row.action).toBe("idle");

    // A prepared row PROVES zero dispatch (only a claim moves it to sending);
    // any other phase without a recorded fact proves nothing.
    expect(publicationDispatchFact({ phase: "prepared", dispatchState: "unknown", dispatchEvidence: null })).toEqual({
      state: "zero-dispatch",
      evidence: PHASE_PREPARED_DISPATCH_EVIDENCE,
    });
    expect(publicationDispatchFact({ phase: "sending", dispatchState: "unknown", dispatchEvidence: null })).toBeNull();
    expect(publicationDispatchFact({ phase: "unknown", dispatchState: "possibly-sent", dispatchEvidence: "lost" })).toBeNull();

    expect(publicationEvidenceOf({ proof_json: null, publication_evidence: null })).toBe("unconfirmable");
    expect(publicationEvidenceOf({ proof_json: '{"commentId":1}', publication_evidence: "confirmed-absent" })).toBe("published");
    expect(publicationEvidenceOf({ proof_json: null, publication_evidence: "confirmed-absent" })).toBe("confirmed-absent");
  });

  test("only a complete, quiescent, zero-candidate observation is authoritative absence", () => {
    expect(absenceEvidenceIsAuthoritative(absenceEvidence())).toBe(true);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ coverage: { pages: 1, complete: false, finalCount: 12, stable: true } }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ coverage: { pages: 2, complete: true, finalCount: 12, stable: false } }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ dispatch: { state: "possibly-sent", evidence: "lease expired" } }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ dispatch: { state: "unknown", evidence: "" } }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ appId: "" }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ claimEpoch: 0 }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ actionGeneration: 0 }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ observedMs: 0 }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ targetObservation: "inaccessible" }))).toBe(false);
    expect(
      absenceEvidenceIsAuthoritative(
        absenceEvidence({ candidates: { exact: 1, samePublicationId: 0, sameTarget: 0, newerRound: 0, foreignApp: 0 } }),
      ),
    ).toBe(false);
    expect(
      absenceEvidenceIsAuthoritative(
        absenceEvidence({ candidates: { exact: 0, samePublicationId: 0, sameTarget: 0, newerRound: 1, foreignApp: 0 } }),
      ),
    ).toBe(false);
  });

  test("a recovery claim fenced on a stale action generation resumes nothing", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const first = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-a", nowMs: 2000 }))!;
    const freeAt = first.lease.untilMs + 1;

    // The selector's generation is the fence: a stale selector never resumes.
    expect(
      await claimPublicationRecovery(db, {
        publicationId: "pub-1",
        holder: "recovery-stale",
        nowMs: freeAt,
        expectedActionEpoch: first.action.generation - 1,
      }),
    ).toBeNull();
    expect(
      await claimPublicationRecovery(db, {
        publicationId: "pub-1",
        holder: "recovery-current",
        nowMs: freeAt,
        expectedActionEpoch: first.action.generation,
      }),
    ).not.toBeNull();
  });

  test("recovery claim is one fenced row write: contention blocks, expiry re-claims a new generation", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });

    const first = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-a", nowMs: 2000 }))!;
    expect(first).toEqual({
      lease: { holder: "recovery-a", epoch: 1, untilMs: 2000 + PUBLICATION_LEASE_MS },
      action: { state: "discovering", generation: 1 },
    });
    expect(await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-b", nowMs: 3000 })).toBeNull();

    // The ordinary first-send path refuses a recovery-owned prepared row.
    expect(await claimPublication(db, "pub-1", "consumer", 3000, "prepared")).toBeNull();
    expect(publicationRow(db, "pub-1").phase).toBe("prepared");

    const second = (await claimPublicationRecovery(db, {
      publicationId: "pub-1",
      holder: "recovery-b",
      nowMs: 2000 + PUBLICATION_LEASE_MS + 1,
    }))!;
    expect(second.lease).toEqual({ holder: "recovery-b", epoch: 2, untilMs: 2000 + 2 * PUBLICATION_LEASE_MS + 1 });
    expect(second.action).toEqual({ state: "discovering", generation: 2 });
    expect(publicationRow(db, "pub-1").attempts).toBe(2);

    expect(
      await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-c", expectedActionEpoch: 1, nowMs: 300_000 }),
    ).toBeNull();
  });

  test("absence certification requires the claim fences and the exact row identity", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { publicationId: "pub-other" }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { scope: { ...SCOPE, owner: "other" } }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { bodySha256: "c".repeat(64) }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { round: 2 }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { claimEpoch: 1 }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { actionGeneration: 7 }), 4500)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { observedMs: 5000 }), 4500)).toBe(false);
    expect(
      await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { dispatch: { state: "possibly-sent", evidence: "lost" } }), 4500),
    ).toBe(false);
    expect(publicationRow(db, "pub-1").recovery_action).toBe("discovering");

    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "unknown",
      recovery_action: "ready-to-send",
      publication_evidence: "confirmed-absent",
      dispatch_state: "completed",
    });
  });

  test("republish authority keeps the possibly-sent phase and is the only send grant", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 4500)).toBeNull();
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "e".repeat(64), 5000)).toBeNull();
    expect(await authorizePublicationRepublish(db, "pub-1", { ...claim.lease, epoch: claim.lease.epoch + 1 }, "d".repeat(64), 5000)).toBeNull();
    expect(publicationRow(db, "pub-1").recovery_action).toBe("ready-to-send");

    const authorized = await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 5000);
    expect(authorized).toEqual(claim.lease);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "unknown",
      recovery_action: "sending",
      action_success: "republished",
      publication_evidence: "unconfirmable",
    });
    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 6000)).toBeNull();
    expect(await claimPublication(db, "pub-1", "consumer", 6000, "prepared")).toBeNull();
  });

  test("a replaced epoch cannot record or authorize from its stale certificate", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const stale = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-a", nowMs: 4000 }))!;
    const current = (await claimPublicationRecovery(db, {
      publicationId: "pub-1",
      holder: "recovery-b",
      nowMs: 4000 + PUBLICATION_LEASE_MS + 1,
    }))!;

    expect(await recordPublicationAbsence(db, "pub-1", stale.lease, boundEvidence(stale, { observedMs: 130_000 }), 130_000)).toBe(false);
    expect(await recordPublicationAbsence(db, "pub-1", current.lease, boundEvidence(stale, { observedMs: 130_000 }), 130_000)).toBe(false);
    expect(
      await recordPublicationAbsence(db, "pub-1", current.lease, boundEvidence(current, { observedMs: 130_000 }), 130_000),
    ).toBe(true);
    expect(await authorizePublicationRepublish(db, "pub-1", stale.lease, "d".repeat(64), 131_000)).toBeNull();
    expect(await authorizePublicationRepublish(db, "pub-1", current.lease, "d".repeat(64), 131_000)).toEqual(current.lease);
  });

  test("a prepared recovery row leaves the first-send phase before any authorization", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 2000 }))!;
    expect(
      await recordPublicationAbsence(
        db, "pub-1", claim.lease,
        boundEvidence(claim, {
          observedMs: 2200,
          dispatch: { state: "zero-dispatch", evidence: PHASE_PREPARED_DISPATCH_EVIDENCE },
        }),
        2500,
      ),
    ).toBe(true);
    // QC1-04/QC3-06: the certificate itself leaves `prepared`, so a writer that
    // predates the action column cannot first-send this row after a rollback.
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "unknown", recovery_action: "ready-to-send", dispatch_state: "zero-dispatch",
    });

    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 3000)).toEqual(claim.lease);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_action: "sending", action_success: "republished",
    });
    expect(await claimPublication(db, "pub-1", "consumer", 4000, "prepared")).toBeNull();
    // A lapsed authorization is never a plain send either: only the recovery
    // lane may take it, and it always becomes a fresh discovery (§4.2/§5).
    expect(await claimPublication(db, "pub-1", "consumer", claim.lease.untilMs + 1, "sending")).toBeNull();
    expect(
      await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-2", nowMs: claim.lease.untilMs + 1 }),
    ).toMatchObject({ action: { state: "discovering" } });
  });

  test("a republish authorization is not resumable by the first-send path and lapses into discovery", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 5000)).toEqual(claim.lease);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "unknown", recovery_action: "sending" });

    expect(await claimPublication(db, "pub-1", "consumer", 6000, "prepared")).toBeNull();
    expect(await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery-2", nowMs: 6000 })).toBeNull();

    const reclaimed = await claimPublicationRecovery(db, {
      publicationId: "pub-1", holder: "recovery-2", nowMs: claim.lease.untilMs + 1,
    });
    expect(reclaimed?.action).toEqual({ state: "discovering", generation: claim.action.generation + 1 });
    expect(await claimPublication(db, "pub-1", "consumer", claim.lease.untilMs + 2, "prepared")).toBeNull();
  });

  test("absence and outcome transitions refuse an expired lease", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(
      await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim, { observedMs: 4500 }), claim.lease.untilMs + 1),
    ).toBe(false);
    expect(await recordPublicationActionOutcome(db, "pub-1", claim.lease, "blocked", "expired", claim.lease.untilMs + 1)).toBe(false);
    expect(publicationRow(db, "pub-1")).toMatchObject({ recovery_action: "discovering", recovery_state: "pending" });
  });

  test("a blocked outcome parks and releases; a proven outcome hands apply the lease", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const lease = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 2000 }))!.lease;

    expect(await recordPublicationActionOutcome(db, "pub-1", lease, "adopted", "no proof yet", 3000)).toBe(false);
    expect(await recordPublicationActionOutcome(db, "pub-1", { ...lease, holder: "other" }, "blocked", "stale", 3000)).toBe(false);
    expect(await recordPublicationActionOutcome(db, "pub-1", lease, "blocked", "ambiguous evidence", 3000)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "prepared", recovery_state: "local-error", recovery_action: "blocked",
      action_reason: "ambiguous evidence", action_success: null, trigger_action_armed: 0,
      holder: null, lease_until_ms: null,
    });
    expect(await recordPublicationActionOutcome(db, "pub-1", lease, "blocked", "replayed", 4000)).toBe(false);

    await stagePublication(db, { id: "pub-2", payload: payload({ headSha: SHA2 }), nowMs: 1000 });
    const adoptedLease = (await claimPublicationRecovery(db, { publicationId: "pub-2", holder: "recovery", nowMs: 2000 }))!.lease;
    expect(await recordPublicationProof(db, "pub-2", adoptedLease, proof("pub-2", payload({ headSha: SHA2 }), 3000), { atMs: 3000 })).toBe(true);
    expect(await recordPublicationActionOutcome(db, "pub-2", adoptedLease, "adopted", "exact remote publication", 3500)).toBe(true);
    expect(publicationRow(db, "pub-2")).toMatchObject({
      phase: "confirmed", recovery_action: "applying", action_success: "adopted",
      action_reason: "exact remote publication", holder: "recovery",
    });
    expect(publicationRow(db, "pub-2").lease_until_ms).not.toBeNull();

    expect(await applyPublishedLifecycle(db, "pub-2", adoptedLease, 4000)).toBe(true);
    expect(publicationRow(db, "pub-2")).toMatchObject({
      phase: "applied", recovery_action: "adopted", recovery_state: "done", holder: null,
    });
    expect(await recordPublicationActionOutcome(db, "pub-2", adoptedLease, "republished", "terminal replay", 5000)).toBe(false);
  });

  test("a pre-proof adoption candidate survives a crash and lands at apply", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(await markPublicationAdoptionCandidate(db, "pub-1", claim.lease, 4500)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "unknown", recovery_action: "discovering", action_success: null, proof_json: null,
      adoption_candidate_ms: 4500,
    });

    // Crash right after proof: no action-outcome call happens.
    expect(await recordPublicationProof(db, "pub-1", claim.lease, proof("pub-1", payload(), 4600), { atMs: 4600 })).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({ phase: "confirmed", recovery_action: "discovering" });

    // The apply lane claims the confirmed row after the recovery lease lapses.
    const applyLease = (await claimPublication(db, "pub-1", "apply", claim.lease.untilMs + 1, "confirmed"))!;
    expect(await applyPublishedLifecycle(db, "pub-1", applyLease, claim.lease.untilMs + 2)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "applied", recovery_action: "adopted", recovery_state: "done", trigger_action_armed: 0,
    });
  });

  test("an adoption candidate survives a crash re-claim beside the send outcome", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const first = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await markPublicationAdoptionCandidate(db, "pub-1", first.lease, 4500)).toBe(true);

    // Crash before proof: the claim lapses, and a new claim must keep the candidate.
    const second = (await claimPublicationRecovery(db, {
      publicationId: "pub-1", holder: "recovery-2", nowMs: first.lease.untilMs + 1,
    }))!;
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_action: "discovering", action_success: null, adoption_candidate_ms: 4500,
    });

    // The pre-send authorization and its pending outcome are NOT overwritten:
    // the candidate is a second, independent fact (the apply lane prefers it).
    db.raw
      .prepare("UPDATE review_publications SET action_success = 'republished', send_authorized_ms = 4000 WHERE id = 'pub-1'")
      .run();
    expect(await markPublicationAdoptionCandidate(db, "pub-1", second.lease, second.lease.untilMs - 1)).toBe(true);
    const after = publicationRow(db, "pub-1");
    expect(after).toMatchObject({
      action_success: "republished",
      send_authorized_ms: 4000,
      adoption_candidate_ms: second.lease.untilMs - 1,
    });

    // Idempotent re-validation under the same claim.
    expect(await markPublicationAdoptionCandidate(db, "pub-1", second.lease, second.lease.untilMs - 1)).toBe(true);
    expect(publicationRow(db, "pub-1").adoption_candidate_ms).toBe(second.lease.untilMs - 1);
  });

  test("an authorized create keeps its claim after a candidate write and a failed proof (A3)", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const discovery = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", discovery.lease, boundEvidence(discovery), 4500)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const sender = (await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: 5000 }))!;
    expect(await authorizePublicationRepublish(db, "pub-1", sender, "d".repeat(64), 5500)).toEqual(sender);

    // After the send, discovery claims the row again (action -> discovering)
    // and finds the comment the create left behind; the proof write then fails
    // (its own lease window closed).
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const rediscovery = (await claimPublicationRecovery(db, {
      publicationId: "pub-1", holder: "recovery-next", nowMs: sender.untilMs + 1,
    }))!;
    expect(await markPublicationAdoptionCandidate(db, "pub-1", rediscovery.lease, 5600)).toBe(true);
    expect(
      await recordPublicationProof(db, "pub-1", rediscovery.lease, proof("pub-1", payload(), 5700), {
        atMs: rediscovery.lease.untilMs + 1,
      }),
    ).toBe(false);

    const row = publicationRow(db, "pub-1");
    expect(row).toMatchObject({
      action_success: "republished",
      send_authorized_ms: 5500,
      adoption_candidate_ms: 5600,
      proof_json: null,
    });
    // The next discovery claim still sees the authorized create.
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const next = await claimPublicationRecovery(db, {
      publicationId: "pub-1", holder: "recovery-later", nowMs: rediscovery.lease.untilMs + 1,
    });
    expect(next).not.toBeNull();
    expect(await readPublication(db, "pub-1")).toMatchObject({ sendAuthorizedMs: 5500, adoptionCandidateMs: 5600 });
  });

  test("an exhausted trigger cycle left by a crash is parked by a trigger and refuses", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'pending', recovery_action = 'discovering',
                trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2,
                trigger_current_id = 'old', attempts = 5
          WHERE id = 'pub-1'`,
      )
      .run();

    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-crash", actor: "user",
        nowMs: 3000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "trigger-budget" });
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "local-error", recovery_action: "blocked", action_reason: "trigger-budget",
      trigger_action_armed: 0,
    });
    const audit = triggerAudit(db, "pub-1");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ outcome: "refused", reason: "trigger-budget" });
  });

  test("a republish candidate can be fenced clear on a definite non-send", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    expect(await authorizePublicationRepublish(db, "pub-1", claim.lease, "d".repeat(64), 5000)).toEqual(claim.lease);
    expect(publicationRow(db, "pub-1").action_success).toBe("republished");

    expect(await clearPublicationActionSuccess(db, "pub-1", claim.lease, "zero-dispatch refusal", 5500)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({ recovery_action: "sending", action_success: null });
    expect(await clearPublicationActionSuccess(db, "pub-1", claim.lease, "replayed", 6000)).toBe(false);
  });

  test("a parked row inside its trigger cooldown defers visibly", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked', trigger_next_ms = 65000
          WHERE id = 'pub-1'`,
      )
      .run();
    const deferred = await rearmPublicationFromTrigger(db, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-1", actor: "user-1",
      nowMs: 5000, maxAttempts: 2, cooldownMs: 60_000,
    });
    expect(deferred).toEqual({ kind: "deferred", nextMs: 65_000, reason: "cooldown" });
    expect(triggerAudit(db, "pub-1")[0]).toMatchObject({ outcome: "deferred", reason: "cooldown", next_ms: 65_000 });
  });

  test("user trigger re-arms a blocked row without erasing automatic history", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked', publication_evidence = 'unconfirmable',
                attempts = 4, last_error = 'auto cap', action_reason = 'ambiguous evidence'
          WHERE id = 'pub-1'`,
      )
      .run();

    const armed = await rearmPublicationFromTrigger(db, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-1", actor: "user-1",
      nowMs: 5000, maxAttempts: 2, cooldownMs: 60_000,
    });
    expect(armed).toEqual({ kind: "armed", generation: 1 });
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "pending", recovery_action: "discovering", attempts: 4, last_error: "auto cap",
      publication_evidence: "unconfirmable", action_generation: 1, action_reason: "ambiguous evidence",
      trigger_attempts: 0, trigger_max_attempts: 2, trigger_action_armed: 1, trigger_current_id: "trigger-1",
      trigger_last_started_ms: 5000, trigger_next_ms: 65_000,
    });
    expect(triggerAudit(db, "pub-1")).toHaveLength(1);
    expect(triggerAudit(db, "pub-1")[0]).toMatchObject({
      trigger_id: "trigger-1", actor: "user-1", prior_evidence: "unconfirmable",
      prior_recovery_state: "local-error", prior_action: "blocked",
      prior_reason: "ambiguous evidence", action_generation: 1, outcome: "armed", created_ms: 5000,
    });

    // Active ownership outranks the cooldown: the second mention joins the
    // admitted cycle instead of being told to wait (§8.3).
    const second = await rearmPublicationFromTrigger(db, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-2", actor: "user-2",
      nowMs: 6000, maxAttempts: 2, cooldownMs: 60_000,
    });
    expect(second).toEqual({ kind: "coalesced", action: "discovering", generation: 1 });
    expect(publicationRow(db, "pub-1").trigger_attempts).toBe(0);


    const coalesced = await rearmPublicationFromTrigger(db, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-3", actor: "user-3",
      nowMs: 70_000, maxAttempts: 2, cooldownMs: 60_000,
    });
    expect(coalesced.kind).toBe("coalesced");
    expect(publicationRow(db, "pub-1").trigger_attempts).toBe(0);

    // A redelivered trigger replays its original outcome, not a new decision.
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-1", actor: "user-1",
        nowMs: 80_000, maxAttempts: 2, cooldownMs: 60_000,
      }),
    ).toEqual({ kind: "armed", generation: 1 });
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-2", actor: "user-2",
        nowMs: 80_000, maxAttempts: 2, cooldownMs: 60_000,
      }),
    ).toEqual({ kind: "coalesced", action: "discovering", generation: 1 });
    expect(publicationRow(db, "pub-1").trigger_attempts).toBe(0);
    expect(triggerAudit(db, "pub-1")).toHaveLength(3);
  });

  test("a losing trigger competitor cannot forge an armed audit", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked', attempts = 2
          WHERE id = 'pub-1'`,
      )
      .run();

    const racing = armCompetitorBeforeBatch(db, async () => {
      const winner = await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-a", actor: "winner",
        nowMs: 5000, maxAttempts: 3, cooldownMs: 0,
      });
      expect(winner).toEqual({ kind: "armed", generation: 1 });
    });
    const loser = await rearmPublicationFromTrigger(racing, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-b", actor: "loser",
      nowMs: 5000, maxAttempts: 3, cooldownMs: 0,
    });

    expect(loser.kind).toBe("coalesced");
    const audit = triggerAudit(db, "pub-1");
    expect(audit).toHaveLength(2);
    expect(audit.find((row) => row.trigger_id === "trigger-a")).toMatchObject({ outcome: "armed" });
    expect(audit.find((row) => row.trigger_id === "trigger-b")).toMatchObject({ outcome: "coalesced", reason: "contended" });
    expect(publicationRow(db, "pub-1").trigger_current_id).toBe("trigger-a");

    // A later redelivery of the losing trigger replays its recorded outcome
    // even when the row is armable again; it can never turn into `armed`.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                trigger_action_armed = 0, trigger_next_ms = NULL
          WHERE id = 'pub-1'`,
      )
      .run();
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-b", actor: "loser",
        nowMs: 90_000, maxAttempts: 3, cooldownMs: 0,
      }),
    ).toEqual({ kind: "coalesced", action: "blocked", generation: 0 });

    // The SAME trigger delivered twice concurrently: the loser must replay the
    // winner's saved `armed`, not report `coalesced` and later become armed.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                trigger_action_armed = 0, trigger_next_ms = NULL, trigger_attempts = 0
          WHERE id = 'pub-1'`,
      )
      .run();
    const sameId = armCompetitorBeforeBatch(db, async () => {
      const winner = await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-same", actor: "winner",
        nowMs: 70_000, maxAttempts: 3, cooldownMs: 0,
      });
      expect(winner).toEqual({ kind: "armed", generation: 2 });
    });
    const duplicate = await rearmPublicationFromTrigger(sameId, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-same", actor: "loser",
      nowMs: 70_000, maxAttempts: 3, cooldownMs: 0,
    });
    expect(duplicate).toEqual({ kind: "armed", generation: 2 });
    expect(triggerAudit(db, "pub-1").filter((row) => row.trigger_id === "trigger-same")).toHaveLength(1);
  });

  test("a re-armed action past the automatic cap stays selectable only within its trigger budget", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked',
                publication_evidence = 'unconfirmable', attempts = 5
          WHERE id = 'pub-1'`,
      )
      .run();
    expect(await listPublicationRecovery(db, 2000, 10, 5)).toHaveLength(0);

    // An automatic action at the cap whose final claim crashed is surfaced ONCE
    // so M8 can park it explicitly; it never becomes ordinary work again.
    db.raw.prepare("UPDATE review_publications SET recovery_state = 'pending', recovery_action = 'discovering' WHERE id = 'pub-1'").run();
    expect(await listPublicationRecovery(db, 2500, 10, 5)).toHaveLength(1);
    expect(await parkExhaustedPublicationAction(db, "pub-1", 5, 2500)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "local-error", recovery_action: "blocked", action_reason: "attempt-budget",
    });
    expect(await listPublicationRecovery(db, 2600, 10, 5)).toHaveLength(0);

    db.raw.prepare("UPDATE review_publications SET recovery_state = 'local-error', recovery_action = 'blocked' WHERE id = 'pub-1'").run();
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-cap", actor: "user",
        nowMs: 3000, maxAttempts: 2, cooldownMs: 60_000,
      }),
    ).toEqual({ kind: "armed", generation: 1 });
    expect(publicationRow(db, "pub-1").attempts).toBe(5);
    expect(await listPublicationRecovery(db, 3000, 10, 5)).toHaveLength(1);

    const firstClaim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(publicationRow(db, "pub-1").trigger_attempts).toBe(1);
    expect(await listPublicationRecovery(db, firstClaim.lease.untilMs + 1, 10, 5)).toHaveLength(1);

    const secondClaim = (await claimPublicationRecovery(db, {
      publicationId: "pub-1", holder: "recovery", nowMs: firstClaim.lease.untilMs + 2,
    }))!;
    expect(publicationRow(db, "pub-1").trigger_attempts).toBe(2);
    // The trigger budget is spent. The selector surfaces the crashed row once
    // so the claim can park it; it never becomes ordinary work again.
    expect(await listPublicationRecovery(db, secondClaim.lease.untilMs + 1, 10, 5)).toHaveLength(1);
    expect(
      await claimPublicationRecovery(db, {
        publicationId: "pub-1", holder: "recovery", nowMs: secondClaim.lease.untilMs + 2,
      }),
    ).toBeNull();
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "local-error", recovery_action: "blocked",
      action_reason: "trigger-budget", trigger_action_armed: 0, holder: null,
    });
    expect(await listPublicationRecovery(db, secondClaim.lease.untilMs + 3, 10, 5)).toHaveLength(0);
  });

  test("a proven exhausted cycle is never parked; trigger and recovery claim still apply", async () => {
    const db = createSeededTestD1();
    await stageClaimProve(db, "pub-1", payload(), 1000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET attempts = 5, trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2,
                recovery_action = 'sending', action_success = 'republished', holder = NULL, lease_until_ms = NULL
          WHERE id = 'pub-1'`,
      )
      .run();

    // Trigger path: apply is owed, so this coalesces instead of parking.
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-proof", actor: "user",
        nowMs: 200_000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "coalesced", action: "sending", generation: 0 });
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "confirmed", recovery_state: "pending", recovery_action: "sending",
      action_success: "republished", trigger_action_armed: 0,
    });
    expect(publicationRow(db, "pub-1").proof_json).not.toBeNull();
    const triggerApply = (await claimPublication(db, "pub-1", "apply", 200_001, "confirmed"))!;
    expect(await applyPublishedLifecycle(db, "pub-1", triggerApply, 200_002)).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "applied", recovery_action: "republished", recovery_state: "done",
    });

    // Recovery-claim path: the trigger budget guard does not block a confirmed
    // publication with proof, so the recovery lane can still apply it.
    await stageClaimProve(db, "pub-2", payload({ headSha: SHA2 }), 1000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET attempts = 5, trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2,
                recovery_action = 'sending', action_success = 'republished', holder = NULL, lease_until_ms = NULL
          WHERE id = 'pub-2'`,
      )
      .run();
    const recovery = await claimPublicationRecovery(db, { publicationId: "pub-2", holder: "recovery", nowMs: 200_000 });
    expect(recovery).not.toBeNull();
    expect(publicationRow(db, "pub-2")).toMatchObject({
      phase: "confirmed", recovery_action: "discovering", recovery_state: "pending",
    });
    expect(await applyPublishedLifecycle(db, "pub-2", recovery!.lease, 200_001)).toBe(true);
    expect(publicationRow(db, "pub-2")).toMatchObject({
      phase: "applied", recovery_action: "republished", recovery_state: "done",
    });
  });

  test("a same-trigger audit interleaved across lease expiry blocks the park", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'pending', recovery_action = 'discovering',
                trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2,
                attempts = 5, holder = 'old', lease_until_ms = 2000
          WHERE id = 'pub-1'`,
      )
      .run();

    // The lease has already expired at the pre-read; before the park batch a
    // concurrent delivery records `coalesced` under the same trigger key.
    const interleaved = armCompetitorBeforeBatch(db, async () => {
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
              prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
           VALUES (?, 'pub-1', 'trigger-park', 'loser', 'unconfirmable', 'pending', 'discovering',
                   NULL, 0, 'coalesced', 'contended', NULL, 4000)`,
        )
        .run("pub-1:trigger-park");
    });
    const result = await rearmPublicationFromTrigger(interleaved, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-park", actor: "retry",
      nowMs: 5000, maxAttempts: 2, cooldownMs: 0,
    });

    expect(result).toEqual({ kind: "coalesced", action: "discovering", generation: 0 });
    // The park wrote zero rows: the row keeps its armed/pending state.
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "pending", recovery_action: "discovering",
      trigger_action_armed: 1, holder: "old", action_reason: null,
    });
    expect(triggerAudit(db, "pub-1")).toHaveLength(1);
  });

  test("a same-trigger audit blocks the proven-cycle clearArmed change", async () => {
    const db = createSeededTestD1();
    await stageClaimProve(db, "pub-1", payload(), 1000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET attempts = 5, trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2,
                recovery_action = 'sending', action_success = 'republished', holder = NULL, lease_until_ms = NULL
          WHERE id = 'pub-1'`,
      )
      .run();

    const interleaved = armCompetitorBeforeBatch(db, async () => {
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
              prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
           VALUES (?, 'pub-1', 'trigger-clear', 'loser', 'published', 'pending', 'sending',
                   NULL, 0, 'coalesced', 'apply-owned', NULL, 4000)`,
        )
        .run("pub-1:trigger-clear");
    });
    const result = await rearmPublicationFromTrigger(interleaved, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-clear", actor: "retry",
      nowMs: 5000, maxAttempts: 2, cooldownMs: 0,
    });

    expect(result).toEqual({ kind: "coalesced", action: "sending", generation: 0 });
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "confirmed", recovery_state: "pending", trigger_action_armed: 1,
    });
    expect(triggerAudit(db, "pub-1")).toHaveLength(1);
  });

  test("an interleaved coalesced audit for the same trigger blocks arming", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'local-error', recovery_action = 'blocked', attempts = 2
          WHERE id = 'pub-1'`,
      )
      .run();

    // The interleaving happens after this trigger's audit pre-read and before
    // its armed update: a concurrent loser saves `coalesced` under the same key.
    const interleaved = armCompetitorBeforeBatch(db, async () => {
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
              prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
           VALUES (?, 'pub-1', 'trigger-x', 'loser', 'unconfirmable', 'local-error', 'blocked',
                   'ambiguous evidence', 0, 'coalesced', 'contended', NULL, 4000)`,
        )
        .run("pub-1:trigger-x");
    });
    const result = await rearmPublicationFromTrigger(interleaved, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "trigger-x", actor: "retry",
      nowMs: 5000, maxAttempts: 3, cooldownMs: 0,
    });

    // The update refuses on the existing audit; the trigger replays coalesced
    // and the row never arms.
    expect(result).toEqual({ kind: "coalesced", action: "blocked", generation: 0 });
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "local-error", recovery_action: "blocked",
      action_generation: 0, trigger_action_armed: 0,
    });
    expect(triggerAudit(db, "pub-1")).toHaveLength(1);
  });

  test("a proof landing during the park batch re-decides to apply-owned, not refused", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'pending', recovery_action = 'discovering',
                trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2, attempts = 5
          WHERE id = 'pub-1'`,
      )
      .run();

    const proofRace = {
      prepare: (query: string) => db.prepare(query),
      async batch(statements: D1StatementLike[]) {
        db.raw
          .prepare(
            `UPDATE review_publications
                SET phase = 'confirmed', proof_json = '{"publicationId":"pub-1"}',
                    recovery_state = 'pending', updated_ms = 2500
              WHERE id = 'pub-1'`,
          )
          .run();
        return db.batch(statements);
      },
    };
    const result = await rearmPublicationFromTrigger(proofRace, {
      publicationId: "pub-1", scope: SCOPE, triggerId: "t-proof-race", actor: "user",
      nowMs: 3000, maxAttempts: 2, cooldownMs: 0,
    });

    expect(result.kind).toBe("coalesced");
    expect(publicationRow(db, "pub-1")).toMatchObject({
      phase: "confirmed", recovery_state: "pending", trigger_action_armed: 0,
    });
    const audit = triggerAudit(db, "pub-1").find((row) => row.trigger_id === "t-proof-race");
    expect(audit).toMatchObject({ outcome: "coalesced", reason: "apply-owned" });

    const applyLease = (await claimPublication(db, "pub-1", "apply", 4000, "confirmed"))!;
    expect(await applyPublishedLifecycle(db, "pub-1", applyLease, 4001)).toBe(true);
    expect(publicationRow(db, "pub-1").phase).toBe("applied");
  });

  test("an interrupted park+audit transaction leaves the row un-parked and unaudited", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_state = 'pending', recovery_action = 'discovering',
                trigger_action_armed = 1, trigger_attempts = 2, trigger_max_attempts = 2, attempts = 5
          WHERE id = 'pub-1'`,
      )
      .run();

    const failing = {
      prepare: (query: string) => db.prepare(query),
      async batch(statements: D1StatementLike[]) {
        return db.batch([...statements, db.prepare("INSERT INTO missing_table (x) VALUES (1)")]);
      },
    };
    await expect(
      rearmPublicationFromTrigger(failing, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-fail", actor: "user",
        nowMs: 3000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).rejects.toThrow();
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_state: "pending", recovery_action: "discovering", trigger_action_armed: 1,
    });
    expect(triggerAudit(db, "pub-1")).toHaveLength(0);
  });

  test("a confirmed publication with proof is selectable for apply at the automatic cap", async () => {
    const db = createSeededTestD1();
    const lease = await stageClaimProve(db, "pub-1", payload(), 1000);
    db.raw.prepare("UPDATE review_publications SET attempts = 5 WHERE id = 'pub-1'").run();
    const selected = await listPublicationRecovery(db, lease.untilMs + 1, 10, 5);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ phase: "confirmed", evidence: "published" });
  });

  test("user trigger refuses terminal, suspended, foreign-scope and exhausted rows", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });

    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: { ...SCOPE, owner: "other" }, triggerId: "t-1", actor: "user",
        nowMs: 5000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "scope-mismatch" });
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "missing", scope: SCOPE, triggerId: "t-2", actor: "user",
        nowMs: 5000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "unknown-publication" });
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-3", actor: "user",
        nowMs: 5000, maxAttempts: 2, cooldownMs: 0,
      }).then((result) => result.kind),
    ).toBe("coalesced");

    db.raw.prepare("UPDATE review_publications SET phase = 'failed', recovery_state = 'local-error', recovery_action = 'blocked' WHERE id = 'pub-1'").run();
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-4", actor: "user",
        nowMs: 6000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "terminal-phase" });

    db.raw.prepare("UPDATE review_publications SET phase = 'unknown', recovery_state = 'suspended' WHERE id = 'pub-1'").run();
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-5", actor: "user",
        nowMs: 7000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "suspended" });

    db.raw
      .prepare("UPDATE review_publications SET recovery_state = 'local-error', trigger_attempts = 2, trigger_next_ms = NULL WHERE id = 'pub-1'")
      .run();
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-6", actor: "user",
        nowMs: 8000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "trigger-budget" });
    expect(
      await rearmPublicationFromTrigger(db, {
        publicationId: "pub-1", scope: SCOPE, triggerId: "t-6", actor: "user",
        nowMs: 9000, maxAttempts: 2, cooldownMs: 0,
      }),
    ).toEqual({ kind: "refused", reason: "trigger-budget" });
  });
});

describe("conditional republish fences (recovery §5 steps 4–5)", () => {
  test("absence needs the DURABLE dispatch fact, not a caller's claim", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    // Wipe the sender's record: the observation alone proves nothing.
    db.raw.prepare(`UPDATE review_publications SET dispatch_state = 'unknown', dispatch_evidence_json = NULL WHERE id = 'pub-1'`).run();
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(false);
    expect(publicationRow(db, "pub-1").recovery_action).toBe("discovering");

    db.raw.prepare(`UPDATE review_publications SET dispatch_state = 'completed', dispatch_evidence_json = ? WHERE id = 'pub-1'`).run("502 completed exchange");
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
  });

  test("expected-previous-target is authoritative only for an update's verified target", () => {
    const update = absenceEvidence({
      targetObservation: "expected-previous-target",
      targetCommentId: 7,
      targetBodySha256: "e".repeat(64),
    });
    expect(absenceEvidenceIsAuthoritative(update)).toBe(true);
    // The certified target CONTENT is part of the authority: an update
    // certificate without the observed target body proves nothing.
    expect(absenceEvidenceIsAuthoritative({ ...update, targetBodySha256: null })).toBe(false);
    // A create publication has no target version to verify.
    expect(absenceEvidenceIsAuthoritative({ ...update, targetCommentId: null })).toBe(false);
    // Anything else at the target still refuses.
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ targetObservation: "present-other", targetCommentId: 7 }))).toBe(false);
    expect(absenceEvidenceIsAuthoritative(absenceEvidence({ targetObservation: "inaccessible" }))).toBe(false);
  });

  test("a possibly-sent dispatch can never be certified absent", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    db.raw
      .prepare(`UPDATE review_publications SET dispatch_state = 'possibly-sent', dispatch_evidence_json = 'no response' WHERE id = 'pub-1'`)
      .run();
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(
      await recordPublicationAbsence(
        db, "pub-1", claim.lease,
        boundEvidence(claim, { dispatch: { state: "possibly-sent", evidence: "no response" } }),
        4500,
      ),
    ).toBe(false);
    expect(publicationRow(db, "pub-1").action_evidence_digest).toBeNull();
  });

  test("a certificate moves a prepared row out of the first-send phase (QC1-04/QC3-06 rollback gate)", async () => {
    const db = createSeededTestD1();
    await stagePublication(db, { id: "pub-1", payload: payload(), nowMs: 1000 });
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(publicationRow(db, "pub-1").phase).toBe("prepared");

    expect(
      await recordPublicationAbsence(
        db, "pub-1", claim.lease,
        boundEvidence(claim, {
          observedMs: 4500,
          dispatch: { state: "zero-dispatch", evidence: PHASE_PREPARED_DISPATCH_EVIDENCE },
        }),
        4500,
      ),
    ).toBe(true);

    // The old writer's first-send lane: every `prepared` pending row with a
    // free lease. A certified row must be invisible to it...
    const certified = publicationRow(db, "pub-1");
    expect(certified).toMatchObject({
      phase: "unknown",
      recovery_action: "ready-to-send",
      dispatch_state: "zero-dispatch",
    });
    expect(
      db.raw
        .prepare(
          `SELECT id FROM review_publications
            WHERE phase = 'prepared' AND recovery_state = 'pending'
              AND (lease_until_ms IS NULL OR lease_until_ms <= ?)`,
        )
        .all(5000),
    ).toEqual([]);
    // ...and the old claim (which predates the action column) takes nothing.
    expect(await claimPublication(db, "pub-1", "consumer", 5000, "prepared")).toBeNull();
    // The certified quiescence is durable, so discovery can still re-certify.
    expect(publicationDispatchFact((await readPublication(db, "pub-1"))!)).toMatchObject({ state: "zero-dispatch" });
  });

  test("the republish claim refuses a stale certificate and a moved generation", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();

    // Fresh: one claim takes the row under a new epoch.
    const fresh = await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: 4600 });
    expect(fresh).toMatchObject({ holder: "sender", epoch: claim.lease.epoch + 1 });
    expect(publicationRow(db, "pub-1").recovery_action).toBe("ready-to-send");

    // Stale: past the freshness window nothing is claimed.
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    expect(
      await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender-2", nowMs: 4500 + PUBLICATION_ABSENCE_MAX_AGE_MS + 1 }),
    ).toBeNull();
  });

  test("the send authority is granted only against its own certificate digest", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const digest = publicationRow(db, "pub-1").action_evidence_digest!;
    const lease = (await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: 4600 }))!;

    expect(await authorizePublicationRepublish(db, "pub-1", lease, "e".repeat(64), 4700)).toBeNull();
    expect(await authorizePublicationRepublish(db, "pub-1", { ...lease, epoch: lease.epoch + 1 }, digest, 4700)).toBeNull();
    expect(await authorizePublicationRepublish(db, "pub-1", lease, digest, 4700)).toEqual(lease);
    expect(publicationRow(db, "pub-1")).toMatchObject({
      recovery_action: "sending", action_success: "republished", publication_evidence: "unconfirmable",
    });
  });

  test("a typed zero-dispatch refund refunds the attempt and keeps the row un-sendable as a first send", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const digest = publicationRow(db, "pub-1").action_evidence_digest!;
    const lease = (await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: 4600 }))!;
    expect(await authorizePublicationRepublish(db, "pub-1", lease, digest, 4700)).toEqual(lease);
    const before = publicationRow(db, "pub-1");

    expect(await refundRepublishAuthorization(db, "pub-1", lease, "claim lost before dispatch", 4800)).toBe(true);
    const after = publicationRow(db, "pub-1");
    expect(after).toMatchObject({
      recovery_action: "ready-to-send", action_success: null,
      dispatch_state: "zero-dispatch", holder: null, lease_until_ms: null,
    });
    expect(after.attempts).toBe(before.attempts - 1);
    expect(after.phase).toBe(before.phase);
    expect(after.proof_json).toBeNull();
    expect(after.last_error).toContain("claim lost before dispatch");

    // The first-send path cannot take it, and the refund is not repeatable.
    expect(await claimPublication(db, "pub-1", "consumer", 4900, "prepared")).toBeNull();
    expect(await claimPublication(db, "pub-1", "consumer", 4900, "unknown")).toBeNull();
    expect(await refundRepublishAuthorization(db, "pub-1", lease, "again", 4900)).toBe(false);
  });

  test("a DISPATCHED drift never refunds the attempt: only a zero-dispatch refusal does", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;
    expect(await recordPublicationAbsence(db, "pub-1", claim.lease, boundEvidence(claim), 4500)).toBe(true);
    // The operator's explicit retry armed its own budget before the sender claimed.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET holder = NULL, lease_until_ms = NULL,
                trigger_action_armed = 1, trigger_attempts = 0, trigger_max_attempts = 2
          WHERE id = 'pub-1'`,
      )
      .run();
    const digest = publicationRow(db, "pub-1").action_evidence_digest!;
    const lease = (await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: 4600 }))!;
    expect(await authorizePublicationRepublish(db, "pub-1", lease, digest, 4700)).toEqual(lease);
    const before = publicationRow(db, "pub-1");
    expect(before.trigger_attempts).toBe(1);

    expect(await refundRepublishAuthorization(db, "pub-1", lease, "HTTP 404: the target is gone", 4800, {
      rediscover: true,
      dispatch: { state: "completed", evidence: "HTTP 404: the target is gone" },
      refundAttempts: false,
    })).toBe(true);
    const after = publicationRow(db, "pub-1");
    // The certificate is still dropped — the send reached GitHub and changed state.
    expect(after).toMatchObject({
      recovery_action: "discovering", action_success: null,
      dispatch_state: "completed", holder: null, lease_until_ms: null,
    });
    expect(after.action_evidence_digest).toBeNull();
    // But the dispatched work is charged: the retry budget must accrue.
    expect(after.attempts).toBe(before.attempts);
    expect(after.trigger_attempts).toBe(before.trigger_attempts);
  });

  test("a confirmable dispatch fact is recorded only under the live claim", async () => {
    const db = createSeededTestD1();
    await uncertainPublication(db);
    const claim = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: 4000 }))!;

    expect(
      await settlePublicationDispatch(db, "pub-1", { ...claim.lease, epoch: claim.lease.epoch + 1 }, { state: "completed", evidence: "lost" }, 4500),
    ).toBe(false);
    expect(
      await settlePublicationDispatch(db, "pub-1", claim.lease, { state: "completed", evidence: "HTTP 502" }, 4500),
    ).toBe(true);
    expect(publicationRow(db, "pub-1")).toMatchObject({ dispatch_state: "completed", dispatch_evidence_json: "HTTP 502" });
  });
});
