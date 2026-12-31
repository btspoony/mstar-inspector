import {
  RECONCILE_DEFAULTS,
  RECONCILE_LIMITS,
  checkLanesMustRotate,
  checkOwedLaneReserve,
} from "../../src/contracts/reconcile-settings";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import { bumpCheckOwed, clearConcludedCheckOwed, noteCheckOwed } from "../../src/pipeline/review-attempt";
import {
  attachCheckRunId,
  CHECK_ATTACH_GRACE_MS,
  CHECK_ATTACH_WINDOW_MS,
  CHECK_BACKOFF_MS,
  CHECK_LEASE_MS,
  CHECK_NAME,
  CHECK_RECOVERY_LEASE_MS,
  CHECK_STALE_HOLDER_MS,
  claimCheckRecovery,
  rollbackCheckCreateDispatch,
  deferCheckRecovery,
  getCheckAttempt,
  listCheckReconcileBatch,
  releaseAttachedCheck,
  releaseCheckClaim,
  recordCheckObservation,
  recordTerminalDispatch,
  reopenTerminalCorrection,
  retryCheckRecovery,
  setCheckCreateState,
  setCheckDesired,
  checkSuspensionKindOf,
  checkSuspensionReason,
  listReenableableCheckPairs,
  suspendCheckRecovery,
  type CheckAttempt,
  type CheckConclusion,
  type Lease,
} from "../../src/store/review-checks";
import { claimPublication, recordPublicationProof } from "../../src/store/finding-lifecycle";
import { claimManualRerun, findReviewRerunClaim } from "../../src/store/review-rerun-claims";
import {
  defaultCheckReconcileLog,
  productionCheckCredentials,
  reconcileReviewChecks,
  type CheckCredentialFactory,
  type CheckReconcileDeps,
  type CheckReconcileSummary,
  type CheckTransport,
} from "../../src/worker/check-reconcile";
import { CHECK_SUMMARIES, TERMINAL_FAILURE_TEXT, CheckRequestNotDispatched, isRequestNotDispatched, createCheckBeginLatch, createCheckLifecycle, createChecksAdapter, type ChecksOctokit } from "../../src/pipeline/checks";
import type { ScheduledEnv } from "../../src/worker/env";
import { defaultReconcileLog } from "../../src/worker/lifecycle-reconcile";
import { defaultSweepLog } from "../../src/worker/sweep";
import { QUEUE_MAX_ATTEMPTS } from "../../src/store/failure-store";
import worker from "../../src/worker/index";
import { sha256Hex } from "../../src/pipeline/review-threads";
import { CHECK_UPDATE_DEFAULT, PUBLIC_ORIGIN_KEY } from "../../src/dashboard/runtime-config-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import type { CommenterFetch } from "../../src/pipeline/comment";
import { testAppPem } from "../helpers/rsa-key";
import { inputRefusalStatement, recordKnownStop, type KnownStop } from "../../src/store/review-route-store";
import { requiredClassifiedEventStatement } from "../../src/store/attempt-log-store";
import { appendAttemptEvents } from "../../src/store/attempt-log-store";
import type { TestD1 } from "../store/helpers";

import {
  APP,
  APP_B,
  NUMERIC_APP,
  NUMERIC_APP_B,
  SCOPE,
  SCOPE_B,
  SHA,
  T0,
  CLAIM_AT,
  EXPIRED_DEADLINE,
  SILENT_LOG,
  NOOP_QUEUE,
  UNCONFIRMED,
  agreeingScript,
  frozenSummaryOf,
  frozenIntentOf,
  asEnv,
  claim,
  linkPublication,
  proofFor,
  rawRow,
  remoteFor,
  reviewPayload,
  run,
  scriptedAdapter,
  scriptedCredentials,
  seedApp,
  seedJournal,
  seedPublication,
  seedReview,
  seededDb,
  OFFLINE_FETCH,
  stubFetch,
  withFailingReads,
  withRivalCommittedOnEvidenceRead,
  withStopCommittedOnRead,
} from "./helpers/check-reconcile";
import type { AdapterScript } from "./helpers/check-reconcile";

const SWEEP_FAILURE_THRESHOLD = QUEUE_MAX_ATTEMPTS + 1;

const REAL_FETCH = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = OFFLINE_FETCH;
});
afterAll(() => {
  globalThis.fetch = REAL_FETCH;
});


describe("budget and selector constants (spec §7.11.2)", () => {
  test("pins the §7.11.2 verbatim bounds", () => {
    expect(CHECK_RECOVERY_LEASE_MS).toBe(120_000);
    expect(CHECK_BACKOFF_MS).toEqual([60_000, 120_000, 240_000, 480_000, 960_000]);
  });
});


function terminalizeHarness(
  db: TestD1,
  clock: () => number,
  sent: CheckConclusion[],
  send: "completed" | "unavailable" = "completed",
) {
  return createCheckLifecycle({
    db,
    nowMs: clock,
    getAdapter: () => ({
      adoptCheckRun: async () => ({ kind: "absent" }),
      beginCheck: async () => ({ kind: "unavailable", reason: "no create in this fixture", requests: 0 }),
      fetchCheckRun: async () => ({ kind: "absent" }),
      completeCheck: async ({ identity, desired }) => {
        const conclusion = frozenIntentOf(db, identity.attemptId, desired);
        sent.push(conclusion);
        return send === "completed"
          ? { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) }
          : { kind: "unavailable", reason: "checks update unavailable", requests: 1 };
      },
    }),
    getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
  });
}

async function attachProvenRun(db: TestD1, attemptId: string, lease: Lease, atMs: number): Promise<void> {
  await setCheckCreateState(db, attemptId, lease, "sending", undefined, atMs);
  if (!(await attachCheckRunId(db, attemptId, lease, 4242, atMs))) {
    throw new Error("fixture: the run id was not attached");
  }
}

/** The settlement replayer's take on this Check's review attempt. */
function seedRecoveryTake(db: TestD1, checkId: string, reviewAttemptId: string): void {
  const own = db.raw
    .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
    .get(checkId) as { attempt_key: string; generation: number };
  db.raw
    .prepare(
      `INSERT INTO review_launches (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms)
       VALUES (?, ?, ?, 'launched', ?, ?)`,
    )
    .run(reviewAttemptId, own.attempt_key, own.generation, T0, T0);
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, '{}', 'created', ?, ?)`,
    )
    .run(`delivery-${reviewAttemptId}`, reviewAttemptId, T0, T0);
  db.raw
    .prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = ? WHERE attempt_id = ?")
    .run(T0, reviewAttemptId);
}

async function markedUnconfirmed(db: TestD1, headSha: string, publicationId: string): Promise<string> {
  const { attempt, lease } = await claim(db, { headSha, executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
  const attemptId = attempt.identity.attemptId;
  await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'sending', '{}', NULL, 0, 'pending', ?, ?)`,
    )
    .run(
      publicationId, SCOPE.appId, SCOPE.installationId, SCOPE.owner, SCOPE.repo,
      SCOPE.prNumber, headSha, CLAIM_AT + 500, CLAIM_AT + 500,
    );
  await terminalizeHarness(db, () => CLAIM_AT + 1_000, []).terminalize({
    handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha, lease },
    publicationId,
    outcome: "publication-unknown",
  });
  return attemptId;
}

async function owedCorrectionFixture(
  db: TestD1,
  scorePct = 96,
): Promise<{ attemptId: string; journalId: string; confirmedAt: number }> {
  const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
  const attemptId = attempt.identity.attemptId;
  await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
  const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
  await terminalizeHarness(db, () => CLAIM_AT + 1_000, []).terminalize({
    handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
    publicationId: journalId,
    outcome: "publication-unknown",
  });
  db.raw
    .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
    .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", scorePct)), journalId);
  const confirmedAt = CLAIM_AT + 61_000;
  const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
  if (proofLease === null) throw new Error("fixture: the proof claim was refused");
  expect(
    await recordPublicationProof(
      db as never,
      journalId,
      proofLease,
      {
        publicationId: journalId,
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 3,
        commentId: 9001,
        bodySha256: "a".repeat(64),
        confirmedMs: confirmedAt,
      },
      { atMs: confirmedAt },
    ),
  ).toBe(true);
  return { attemptId, journalId, confirmedAt };
}

function deferredCorrectionCredentials(db: TestD1): CheckCredentialFactory {
  const resolution = scriptedCredentials(db, {
    fetch: async (identity) => ({
      kind: "found",
      remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
    }),
  });
  return async (input) => {
    for (let i = 0; i < RECONCILE_DEFAULTS.checkRowMaxRequests; i += 1) {
      await input.transport.fetchImpl("https://api.github.com/checks");
    }
    return resolution(input);
  };
}

describe("an attach row nobody adopted (spec §7.9 / §7.11.2)", () => {
  test("the reconciler takes it at the attach grace and never creates a second run", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      nowMs: T0,
      holder: "delivery:attach",
      executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
    });
    const id = attempt.identity.attemptId;
    await setCheckCreateState(db, id, lease, "sending", undefined, T0);
    expect(await attachCheckRunId(db, id, lease, 4242, T0)).toBe(true);
    const grace = T0 + CHECK_ATTACH_GRACE_MS;
    expect(await releaseAttachedCheck(db, id, lease, grace, T0)).toBe(true);

    const fetchStub = stubFetch();
    try {
      const early = await run(db, { now: () => grace - 1, credentials: scriptedCredentials(db, agreeingScript(db)) });
      expect(early.examined).toBe(0);

      const summary = await run(db, { now: () => grace, credentials: scriptedCredentials(db, agreeingScript(db)) });
      expect(summary.examined).toBe(1);
      expect(summary.deferred).toBe(1);
      expect(summary.errors).toBe(0);
      expect(fetchStub.urls).toHaveLength(0);
    } finally {
      fetchStub.restore();
    }

    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get() as { n: number };
    expect(count.n).toBe(1);
    const row = await rawRow(db, id);
    expect(row.check_run_id).toBe(4242);
    expect(row.terminal_ms).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.next_attempt_ms).toBe(grace + CHECK_BACKOFF_MS[0]!);
  });
});

describe("a store-only skip settlement (spec §7.9 / RL-10)", () => {
  test("the reconciler sends the frozen neutral intent on the next tick", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { nowMs: T0, holder: "skip:settler", executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS });
    const id = attempt.identity.attemptId;
    await setCheckCreateState(db, id, lease, "sending", undefined, T0);
    expect(await attachCheckRunId(db, id, lease, 4242, T0)).toBe(true);
    expect(
      await setCheckDesired(
        db,
        id,
        lease,
        { desired: "neutral", title: CHECK_NAME, summary: CHECK_SUMMARIES.skippedByDelivery("review paused") },
        null,
        T0,
      ),
    ).toBe(true);
    expect(await releaseCheckClaim(db, id, lease, T0)).toBe(true);

    const script: AdapterScript = {
      ...agreeingScript(db, "neutral", 4242),
      complete: async (identity, checkRunId, conclusion) => ({
        kind: "completed",
        remote: remoteFor(identity, { id: checkRunId, status: "completed", conclusion: conclusion.desired }),
      }),
    };
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0 + 1, credentials: scriptedCredentials(db, script) });
      expect(summary.completed).toBe(1);
      expect(summary.deferred).toBe(0);
      expect(fetchStub.urls.length).toBeGreaterThanOrEqual(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.desired).toBe("neutral");
    expect(row.observed).toBe("neutral");
    expect(row.terminal_ms).not.toBeNull();
    expect(row.check_run_id).toBe(4242);
  });
});
describe("due selection (spec §7.11.2 predicate)", () => {
  test("a LIVE lease is never examined, claimed or mutated by a stale reconciler", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: T0 + 900_000 });
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db) });
      expect(summary.examined).toBe(0);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBe(lease.holder);
    expect(row.lease_epoch).toBe(lease.epoch);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.terminal_ms).toBeNull();
    expect(fetchStub.urls).toHaveLength(0);
  });

  test("an expired ATTEMPT under a live LEASE stays protected (expiry is not a takeover)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, executionDeadlineMs: T0 + 900_000 });
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0 + 1_000, credentials: scriptedCredentials(db) });
      expect(summary.examined).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, attempt.identity.attemptId)).terminal_ms).toBeNull();
  });

  test("an unreleased in_progress attempt is not due before its EXECUTION deadline", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, executionDeadlineMs: T0 + 900_000 });
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = 1 WHERE id = ?`)
      .run(attempt.identity.attemptId);
    expect(await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
    expect(await listCheckReconcileBatch(db, T0 + 900_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("a frozen intent stops waiting on a dead holder after CHECK_STALE_HOLDER_MS", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      nowMs: T0,
      holder: "consumer:x",
      executionDeadlineMs: T0 + 900_000,
    });
    const id = attempt.identity.attemptId;
    await setCheckDesired(db, id, lease, { desired: "success", title: CHECK_NAME, summary: "done" }, null, T0);
    expect((await rawRow(db, id)).lease_until_ms).toBe(T0 + 900_000);

    expect(await listCheckReconcileBatch(db, T0 + CHECK_STALE_HOLDER_MS - 1, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
    expect(await listCheckReconcileBatch(db, T0 + CHECK_STALE_HOLDER_MS, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
    const taken = await claimCheckRecovery(db, id, "reconciler", T0 + CHECK_STALE_HOLDER_MS, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(taken).not.toBeNull();
    expect(taken!.epoch).toBe(lease.epoch + 1);
    expect((await rawRow(db, id)).holder).toBe("reconciler");
  });

  test("an in_progress row with the same silent holder keeps its lease authority", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, {
      nowMs: T0,
      holder: "consumer:x",
      executionDeadlineMs: T0 + 900_000,
    });
    const id = attempt.identity.attemptId;
    expect(await listCheckReconcileBatch(db, T0 + CHECK_STALE_HOLDER_MS + 1, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
    expect(await claimCheckRecovery(db, id, "reconciler", T0 + CHECK_STALE_HOLDER_MS + 1, RECONCILE_DEFAULTS.checkMaxAttempts)).toBeNull();
    expect((await rawRow(db, id)).holder).toBe("consumer:x");
  });

  test("a frozen intent written inside the stale window is not raced", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      nowMs: T0,
      holder: "consumer:x",
      executionDeadlineMs: T0 + 900_000,
    });
    const id = attempt.identity.attemptId;
    await setCheckDesired(db, id, lease, { desired: "failure", title: CHECK_NAME, summary: "gate" }, null, T0);
    expect(await listCheckReconcileBatch(db, T0 + 30_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
  });

  test("a not-yet-due row and a row at the attempt cap are both left alone", async () => {
    const db = seededDb();
    await claim(db, { action: "due" });
    const early = await claim(db, { action: "early", triggeredBy: "other" });
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, next_attempt_ms = ?, attempts = 1 WHERE id = ?`)
      .run(T0 + 60_000, early.attempt.identity.attemptId);
    const capped = await claim(db, { action: "capped", triggeredBy: "third" });
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = ? WHERE id = ?`)
      .run(RECONCILE_DEFAULTS.checkMaxAttempts, capped.attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)) });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, early.attempt.identity.attemptId)).terminal_ms).toBeNull();
    expect((await rawRow(db, capped.attempt.identity.attemptId)).attempts).toBe(RECONCILE_DEFAULTS.checkMaxAttempts);
    expect((await rawRow(db, capped.attempt.identity.attemptId)).terminal_ms).toBeNull();
  });

  test("a lease that goes LIVE between selection and claim stops the row (selection grants no ownership)", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async () => {
          db.raw
            .prepare(`UPDATE review_checks SET holder = 'other-run', lease_epoch = 9, lease_until_ms = ? WHERE id = ?`)
            .run(T0 + CHECK_RECOVERY_LEASE_MS, attempt.identity.attemptId);
          return {
            kind: "ok",
            paused: false,
            adapter: {
              adoptCheckRun: async () => {
                throw new Error("adoption must not run: the claim fence refused first");
              },
              beginCheck: async () => {
                throw new Error("create must not run: the claim fence refused first");
              },
              fetchCheckRun: async () => {
                throw new Error("fetch must not run: the claim fence refused first");
              },
              completeCheck: async () => {
                throw new Error("complete must not run: the claim fence refused first");
              },
            },
          };
        },
      });
      expect(summary.completed).toBe(0);
      expect(summary.gaveUp).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBe("other-run");
    expect(row.lease_epoch).toBe(9);
    expect(row.lease_until_ms).toBe(T0 + CHECK_RECOVERY_LEASE_MS);
    expect(row.attempts).toBe(0);
    expect(row.terminal_ms).toBeNull();
    expect(row.desired).toBe("in_progress");
    expect(lease.holder).toBe("consumer-run");
  });

  test("a suspended row of a DISABLED App is not examined and stays suspended", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, recovery_state = 'suspended' WHERE id = ?`)
      .run(attempt.identity.attemptId);
    db.raw.prepare(`UPDATE github_apps SET status = 'disabled' WHERE id = ?`).run(APP);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db) });
      expect(summary.examined).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, attempt.identity.attemptId)).recovery_state).toBe("suspended");
  });
});

// note: ---------------------------------------------------------------------------
// A persisted-but-unpublished launch (I-000684)
// ---------------------------------------------------------------------------

describe("a launch whose paid result is durable but whose Check is still open (I-000684)", () => {
  /** The paid step's own durable outcome on the attempt's launch row. */
  function seedPersistedLaunch(db: TestD1, attempt: CheckAttempt): void {
    const check = db.raw
      .prepare(`SELECT attempt_key, generation FROM review_checks WHERE id = ?`)
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome,
            attempt_key, attempt_generation)
         VALUES (?, 'persisted', ?, ?, ?, '{}', 'persisted', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT, T0 - 60_000, check.attempt_key, check.generation);
  }

  test("the reconciler selects it inside the execution window and concludes from the publication proof", async () => {
    const db = seededDb();
    // note: The delivery attached the run and the paid step then persisted its result;
    // the host died after giving the row back (a release, a failed send, a
    // settlement give-back) while the execution window still had time left. Nobody
    // holds the lease, so only the launch's own durable state can make it due.
    const { attempt } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?`)
      .run(attempt.identity.attemptId);
    // note: The publish step's proof landed after admission — the review IS
    // published, only the Check never received its conclusion.
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85), T0 - 100_000);
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async () => ({ kind: "found", remote: remoteFor(attempt.identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("success");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).toBe(T0);
  });

  test("F-D: an already-concluded remote run is never rewritten", async () => {
    const db = seededDb();
    // note: The reported shape: a released Check row, a persisted launch and a landed
    // publication proof — while the remote run was concluded by another actor with its
    // own text. An already-concluded run is never rewritten.
    const { attempt } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85), T0 - 100_000);
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    let rewrites = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "completed", conclusion: "success", summary: "the run's own earlier text" }),
          }),
          complete: async () => {
            rewrites += 1;
            throw new Error("an already-concluded run must never be rewritten");
          },
        }),
      });
      expect(rewrites).toBe(0);
      expect(summary.completed).toBe(0);
      // note: The row takes the attempt ladder's deferral instead of a remote write.
      expect(summary.unconfirmed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.terminal_ms).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toEqual(expect.any(Number));
  });

  test("F-N1: a dispatched update is read back without spending an attempt", async () => {
    const db = seededDb();
    // note: Pass 1 dispatches the terminal update and its reply carries no readable
    // text, so the row stays owed with a durable dispatch marker. Pass 2 then reads a
    // CONCLUDED run at the intended conclusion with stale text: it must wait for the
    // dispatched reply without rewriting the run and without spending an attempt.
    const { attempt } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85), T0 - 100_000);
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    let rewrites = 0;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id) => ({
            kind: "completed",
            remote: remoteFor(identity, {
              id: 4242,
              status: "completed",
              conclusion: "success",
              summary: null,
            }),
          }),
        }),
      });
      const afterFirst = await rawRow(db, attempt.identity.attemptId);
      expect(afterFirst.attempts).toBe(1);
      expect(afterFirst.terminal_ms).toBeNull();
      // note: What the real Checks adapter leaves behind a dispatched update: the durable
      // marker (the scripted double does not write it), under the row's own lease.
      // A live Check lease at the dispatch instant: the claim now re-proves
      // liveness inside its own UPDATE.
      const fixtureLease = { holder: "fixture-dispatch", epoch: Number(afterFirst.lease_epoch), untilMs: T0 + 2_000 };
      db.raw
        .prepare(`UPDATE review_checks SET holder = ?, lease_until_ms = ? WHERE id = ?`)
        .run(fixtureLease.holder, fixtureLease.untilMs, attempt.identity.attemptId);
      expect(
        await recordTerminalDispatch(db, attempt.identity.attemptId, fixtureLease, T0 + 1_000),
      ).toBe(true);
      db.raw
        .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?`)
        .run(attempt.identity.attemptId);
      expect((await rawRow(db, attempt.identity.attemptId)).terminal_dispatch_ms).not.toBeNull();

      const second = await run(db, {
        now: () => T0 + 61_000,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 4242, status: "completed", conclusion: "success", summary: "the run's own earlier text" }),
          }),
          complete: async () => {
            rewrites += 1;
            throw new Error("readback only — never rewritten");
          },
        }),
      });
      expect(rewrites).toBe(0);
      expect(second.gaveUp).toBe(0);
      expect(second.unconfirmed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    // note: No attempt spent by the readback pass, nothing terminal, still owed.
    expect(row.attempts).toBe(1);
    expect(row.terminal_ms).toBeNull();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(checkFactsOf(db).filter((fact) => fact.outcome === "deferred_dispatch_pending")).toHaveLength(1);
  });

  test("F-D: an in-progress remote run still concludes as before", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85), T0 - 100_000);
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => ({
            kind: "completed",
            remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }),
          }),
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).toBe(T0);
  });

  test("a live execution holder keeps its lease and its own conclusion still lands", async () => {
    const db = seededDb();
    // note: The paid step just persisted its result and the consumer is still
    // collecting: its lease is live and its last write can predate the paid step's
    // completion. Recovery must not take the row — taking it bumps the epoch and the
    // consumer's own terminalize (a staging conflict's `pre-publication-failure`,
    // say) would then be fenced out, losing a conclusion it actually knows.
    const { attempt, lease } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)) });
      expect(summary.examined).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBe(lease.holder);
    expect(row.lease_epoch).toBe(lease.epoch);
    // note: The holder's conclusion is still saved under its own lease.
    expect(
      await setCheckDesired(
        db,
        attempt.identity.attemptId,
        lease,
        { desired: "failure", title: CHECK_NAME, summary: "pre-publication-failure" },
        null,
        T0 + 1_000,
      ),
    ).toBe(true);
    expect((await rawRow(db, attempt.identity.attemptId)).desired).toBe("failure");
  });

  test("a Check that already concluded is never touched", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0 - 240_000, executionDeadlineMs: T0 + 900_000 });
    seedPersistedLaunch(db, attempt);
    db.raw
      .prepare(
        `UPDATE review_checks SET terminal_ms = ?, desired = 'success', observed = 'success', recovery_state = 'done' WHERE id = ?`,
      )
      .run(T0 - 120_000, attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db, "success")) });
      expect(summary.examined).toBe(0);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.terminal_ms).toBe(T0 - 120_000);
    expect(row.desired).toBe("success");
    expect(fetchStub.urls).toHaveLength(0);
  });
});

// note: ---------------------------------------------------------------------------
// Proof-based terminal conclusions for an expired attempt
// ---------------------------------------------------------------------------

describe("expired attempt → terminal conclusion from persisted proof (spec §7.9)", () => {
  test("a normal publication whose applied review meets the gate concludes success and marks observed", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("success");
            expect(conclusion.title).toBe(CHECK_NAME);
            expect(conclusion.summary).toContain("Review gate met for 0123456 (round 3)");
            expect(conclusion.summary).toContain('verdict "ship it"');
            expect(conclusion.summary).toContain("score 85");
            expect(conclusion.summary).toContain("floor 80");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
      expect(summary.gaveUp).toBe(0);
      expect(summary.unconfirmed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.recovery_state).toBe("done");
    expect(row.terminal_ms).toBe(T0);
    expect(row.publication_id).toBe(proof.publicationId);
  });

  test("a confirmed degraded publication concludes failure, not neutral", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const degraded = proofFor(attempt.identity, "degraded");
    seedPublication(db, SCOPE, SHA, degraded, "applied");
    linkPublication(db, attempt.identity.attemptId, degraded.publicationId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("failure");
            expect(conclusion.failureStatus).toBe("unknown-failure");
            expect(conclusion.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.observed).toBe("failure");
  });

  test("an expired in_progress row whose attempt recorded a stop fact concludes that stop's category, never unknown", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-cap-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    const stop: KnownStop = {
      code: "review.budget.runner_spent",
      limitedBy: "derived-cap",
      budgetOutcome: {
        kind: "budget-exhausted",
        cause: "runner-deadline",
        budgetWindow: "runner",
        limitedBy: "derived-cap",
        tier: "default",
        budgetMs: 600_000,
        seatsDispatched: 3,
        seatsStopped: 2,
        changedLines: 420,
      },
    };
    expect(await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop, nowMs: CLAIM_AT })).toBe(true);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("failure");
            expect(conclusion.failureStatus).toBe("cap-stop");
            expect(conclusion.summary).toBe(TERMINAL_FAILURE_TEXT["cap-stop"]);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("cap-stop");
    expect(row.observed).toBe("failure");
  });

  const CAP_STOP: KnownStop = {
    code: "review.budget.preparation_spent",
    limitedBy: "derived-cap",
    budgetOutcome: {
      kind: "budget-exhausted",
      cause: "consumer-deadline",
      budgetWindow: "preparation",
      limitedBy: "derived-cap",
      tier: "default",
      budgetMs: 233_000,
      seatsDispatched: 0,
      seatsStopped: 0,
      changedLines: null,
    },
  };

  test("an early attached-Check stop is recovered as cap-stop when the live send is unavailable", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    // The exact post-settlement state: the pair frozen from the OWNED Check row
    // and the typed stop on the attempt's handoff (the fixed settlement writes both).
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-early-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    expect(
      await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop: CAP_STOP, nowMs: CLAIM_AT }),
    ).toBe(true);

    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          // The live create is unavailable, so nothing can be sent this pass.
          begin: async () => ({ kind: "unavailable", reason: "network" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("cap-stop");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["cap-stop"]);
  });

  test("deterministic interleaving: a stop committed between the absence read and the fallback freeze wins", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-cas-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);

    const interleaved = withStopCommittedOnRead(db, attempt.identity.attemptId, CAP_STOP, T0);
    const fetchStub = stubFetch();
    try {
      const summary = await run(interleaved, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("cap-stop");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["cap-stop"]);
  });

  test("an ambiguous pair with one valid stop concludes unknown-failure at the boundary", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    // A rival attempt froze the same pair: the evidence is ambiguous, even
    // though exactly one launch carries a valid typed stop.
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(`${attempt.identity.attemptId}-rival`, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-ambiguous-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    expect(
      await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop: CAP_STOP, nowMs: CLAIM_AT }),
    ).toBe(true);

    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("unknown-failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a unique launch with an invalid stop concludes unknown-failure", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-invalid-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    // A stable, fully keyed but INVALID stop: the reader refuses it, and the
    // fallback must still be able to freeze (it may not block forever).
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET payload_json = json_set(payload_json, '$.knownStop', json('{"code":"review.budget.runner_spent","limitedBy":"derived-cap","budgetOutcome":{}}'))
          WHERE attempt_id = ?`,
      )
      .run(attempt.identity.attemptId);

    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("unknown-failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a late-claimed Check's preparation stop recovers as cap-stop on an unavailable send", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    // The state the late-claim settlement leaves: the pair frozen from the
    // Check it claimed and the typed fact on the attempt's handoff.
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-late-claim-stop', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    expect(
      await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop: CAP_STOP, nowMs: CLAIM_AT }),
    ).toBe(true);

    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "network" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("cap-stop");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["cap-stop"]);
  });

  /** Freeze the Check's own pair on one launch row and give it a handoff row. */
  function seedFrozenPair(db: TestD1, attemptId: string, deliveryKey: string): void {
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES (?, ?, '{}', 'created', ?, ?)`,
      )
      .run(deliveryKey, attemptId, CLAIM_AT, CLAIM_AT);
  }

  test("stable scalar invalid leaves, including a wide integer, reach unknown-failure", async () => {
    for (const literal of ["42", "true", "9007199254740993"] as const) {
      const db = seededDb();
      const { attempt } = await claim(db);
      seedFrozenPair(db, attempt.identity.attemptId, `delivery-invalid-${literal}`);
      // A scalar leaf (number, boolean, or a wide integer past the safe range)
      // is invalid evidence, but it is STABLE: the snapshot carries the JSON
      // text and type losslessly, so the fallback must still freeze.
      db.raw
        .prepare(
          `UPDATE review_attempt_handoffs
              SET payload_json = json_set(payload_json, '$.knownStop', json(?))
            WHERE attempt_id = ?`,
        )
        .run(literal, attempt.identity.attemptId);

      const fetchStub = stubFetch();
      try {
        const summary = await run(db, {
          now: () => T0,
          credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
        });
        expect({ literal, completed: summary.completed }).toEqual({ literal, completed: 1 });
      } finally {
        fetchStub.restore();
      }
      const row = await rawRow(db, attempt.identity.attemptId);
      expect({ literal, status: row.terminal_failure_status }).toEqual({ literal, status: "unknown-failure" });
      expect({ literal, summary: row.desired_summary }).toEqual({
        literal,
        summary: TERMINAL_FAILURE_TEXT["unknown-failure"],
      });
    }
  });

  test("a quoted-object string leaf permits unknown-failure", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    seedFrozenPair(db, attempt.identity.attemptId, "delivery-quoted-object");
    // The leaf is a JSON STRING whose content is the object's text. Its
    // json_extract form parses into a valid stop, but json_type says `text`,
    // so it is not typed evidence and the fallback must freeze.
    const quoted = JSON.stringify(JSON.stringify(CAP_STOP));
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET payload_json = json_set(payload_json, '$.knownStop', json(?))
          WHERE attempt_id = ?`,
      )
      .run(quoted, attempt.identity.attemptId);

    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("unknown-failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a rival launch freezing the pair mid-read cannot attribute the stop", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    seedFrozenPair(db, attempt.identity.attemptId, "delivery-rival-race");
    expect(
      await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop: CAP_STOP, nowMs: CLAIM_AT }),
    ).toBe(true);

    // The evidence statement observed ONE launch and a valid stop; the rival
    // freezes the pair before the answer is handed back. The guard sees the
    // changed cardinality, so the stop is never attributed.
    const interleaved = withRivalCommittedOnEvidenceRead(db, `${attempt.identity.attemptId}-rival`);
    const fetchStub = stubFetch();
    try {
      const summary = await run(interleaved, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("unknown-failure");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a failed evidence read with a valid stop leaves the intent unfrozen", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    seedFrozenPair(db, attempt.identity.attemptId, "delivery-unreadable-stop");
    expect(
      await recordKnownStop(db, { attemptId: attempt.identity.attemptId, stop: CAP_STOP, nowMs: CLAIM_AT }),
    ).toBe(true);

    const failing = withFailingReads(db, /AS launches/);
    const fetchStub = stubFetch();
    try {
      await run(failing, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("in_progress");
    expect(row.terminal_failure_status).toBeNull();
    expect(row.desired_summary).toBeNull();
  });

  test("a failed reread after the guard refuses leaves the intent unfrozen", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    seedFrozenPair(db, attempt.identity.attemptId, "delivery-reread-failure");

    // The first evidence read answers absence, then commits the stop; the guard
    // refuses, and the re-read that would resolve it throws.
    const interleaved = withStopCommittedOnRead(db, attempt.identity.attemptId, CAP_STOP, T0, {
      failReread: true,
    });
    const fetchStub = stubFetch();
    try {
      await run(interleaved, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("in_progress");
    expect(row.terminal_failure_status).toBeNull();
    expect(row.desired_summary).toBeNull();
  });

  test("an expired attempt with NO journal row concludes the approved failure wording", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("failure");
            expect(conclusion.failureStatus).toBe("unknown-failure");
            expect(conclusion.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, attempt.identity.attemptId)).observed).toBe("failure");
  });

  test("a persistent gate/review read failure still terminalizes the attempt (QC3-F-001)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 96));
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    const degraded = withFailingReads(db, /FROM review_targets|SELECT payload_json FROM review_publications/);
    const fetchStub = stubFetch();
    const pushed: CheckConclusion[] = [];
    try {
      const summary = await run(degraded, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.errors).toBe(0);
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.desired).toBe("failure");
    expect(pushed[0]?.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.observed).toBe("failure");
    expect(row.recovery_state).toBe("done");
  });

  test("a newly discovered proof CORRECTS a persisted unknown failure to success on the same run", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 92));
    expect(
      await setCheckDesired(
        db,
        attempt.identity.attemptId,
        lease,
        { desired: "failure", title: CHECK_NAME, summary: "unconfirmed" },
        proof.publicationId,
        CLAIM_AT,
      ),
    ).toBe(true);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("success");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("success");
    expect(row.publication_id).toBe(proof.publicationId);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM review_checks`).first<{ n: number }>()).toEqual({ n: 1 });
  });

  test("§7.9a: a TERMINAL unconfirmed failure is revised once from its own publication's confirmation", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    let clock = CLAIM_AT + 1_000;
    const sent: CheckConclusion[] = [];
    const lifecycle = terminalizeHarness(db, () => clock, sent);

    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    let row = await rawRow(db, attemptId);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.desired).toBe("failure");
    expect(row.desired).toBe("failure");
    expect(row.desired_summary).toBe(UNCONFIRMED);
    expect(row.observed).toBe("failure");
    expect(row.publication_id).toBe(journalId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");

    db.raw
      .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", 96)), journalId);
    const confirmedAt = clock + 60_000;
    const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(db as never, journalId, proofLease, {
        publicationId: journalId,
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 3,
        commentId: 9001,
        bodySha256: "a".repeat(64),
        confirmedMs: confirmedAt,
      }, { atMs: confirmedAt }),
    ).toBe(true);

    clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }

    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    expect(pushed[0]!.summary).toContain('verdict "ship it"');
    expect(pushed[0]!.summary).toContain("score 96");
    row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.desired_summary).not.toBe(UNCONFIRMED);
    expect(row.publication_id).toBe(journalId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.recovery_state).toBe("done");

    const second = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        complete: async () => {
          throw new Error("a second correction must not be sent");
        },
      }),
    });
    expect(second.examined).toBe(0);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 60_000)).toBe(false);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM review_checks`).first<{ n: number }>()).toEqual({ n: 1 });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const reopenedFacts = checkFactsOf(db);
    expect(reopenedFacts.filter((fact) => fact.outcome === "correction_reopened")).toHaveLength(1);
    expect(reopenedFacts[reopenedFacts.length - 1]!.outcome).toBe("concluded");
  });

  test("§7.9a: the correction replaces the failure GitHub already carries, on that same run", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    let clock = CLAIM_AT + 1_000;
    const sent: CheckConclusion[] = [];
    const lifecycle = terminalizeHarness(db, () => clock, sent);

    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    let row = await rawRow(db, attemptId);
    expect(sent).toHaveLength(1);
    expect(row.desired).toBe("failure");
    expect(row.desired_summary).toBe(UNCONFIRMED);
    expect(row.observed).toBe("failure");
    expect(row.recovery_state).toBe("remote-unconfirmed");

    db.raw
      .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", 96)), journalId);
    const confirmedAt = clock + 60_000;
    const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(db as never, journalId, proofLease, {
        publicationId: journalId,
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 3,
        commentId: 9001,
        bodySha256: "a".repeat(64),
        confirmedMs: confirmedAt,
      }, { atMs: confirmedAt }),
    ).toBe(true);

    clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
          }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }

    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    expect(pushed[0]!.summary).toContain('verdict "ship it"');
    row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.recovery_state).toBe("done");

    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 60_000)).toBe(false);
    const second = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        complete: async () => {
          throw new Error("a second correction must not be sent");
        },
      }),
    });
    expect(second.examined).toBe(0);
    expect(pushed).toHaveLength(1);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const plannedFacts = checkFactsOf(db);
    expect(plannedFacts.filter((fact) => fact.outcome === "correction_remote_replacement_planned")).toHaveLength(1);
    expect(plannedFacts.filter((fact) => fact.outcome === "correction_reopened")).toHaveLength(1);
  });

  test("§7.9a: a correction the request budget defers is delivered on the NEXT pass", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const first = await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
          }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(first.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(0);
    let row = await rawRow(db, attemptId);
    expect(row.terminal_ms).toBeNull();
    expect(row.correction_desired).toBe("success");
    expect(row.correction_generation).toBe(1);

    const second = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(second.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    expect(pushed[0]!.summary).toContain('verdict "ship it"');
    row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.recovery_state).toBe("done");
    expect(row.correction_desired).toBeNull();
    expect(row.correction_generation).toBeNull();
  });

  test("§7.9a: two deferrals in a row still deliver the correction once", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const deferring = () =>
      scriptedCredentials(db, {
        requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      });
    const fetchStub = stubFetch();
    try {
      for (const at of [clock, clock + 60_000]) {
        const deferred = await run(db, { now: () => at, credentials: deferring() });
        expect(deferred.completed).toBe(0);
      }
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(0);
    expect((await rawRow(db, attemptId)).correction_generation).toBe(1);

    const delivered = await run(db, {
      now: () => clock + 120_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(delivered.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    expect((await rawRow(db, attemptId)).observed).toBe("success");
  });

  test("§7.9a: an owed correction whose target generation moved sends nothing", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const owed = await rawRow(db, attemptId);
    expect(owed.correction_generation).toBe(1);
    expect(owed.desired).toBe("success");

    db.raw.prepare(`UPDATE review_checks SET generation = generation + 1 WHERE id = ?`).run(attemptId);

    const summary = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
        }),
        complete: async () => {
          throw new Error("a stale correction must not be sent");
        },
      }),
    });
    expect(summary.completed).toBe(0);
    expect(summary.errors).toBe(0);
    const row = await rawRow(db, attemptId);
    expect(row.correction_desired).toBeNull();
    expect(row.correction_generation).toBeNull();
    expect(row.desired).toBe("in_progress");
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
    expect(row.recovery_state).toBe("local-error");
    expect(row.next_attempt_ms).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("no longer targets this row");
    const selected = await listCheckReconcileBatch(db, clock + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit);
    expect(selected.map((candidate) => candidate.identity.attemptId)).not.toContain(attemptId);

    const after = await run(db, {
      now: () => clock + 120_000,
      credentials: scriptedCredentials(db, {
        complete: async () => {
          throw new Error("a parked correction must not be sent");
        },
      }),
    });
    expect(after.examined).toBe(0);
    expect(after.completed).toBe(0);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const droppedFacts = checkFactsOf(db).filter((fact) => fact.outcome === "correction_dropped");
    expect(droppedFacts).toHaveLength(1);
    expect(droppedFacts[0]!.observed).toBeNull();
  });

  test("§7.9a: an unreadable gate on a deferred pass keeps the owed correction", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, attemptId)).correction_generation).toBe(1);

    const degraded = withFailingReads(db, /FROM review_targets/);
    const held = await run(degraded, {
      now: () => clock + 30_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
        }),
        complete: async () => {
          throw new Error("a held correction must not be sent");
        },
      }),
    });
    expect(held.completed).toBe(0);
    expect(held.errors).toBe(0);
    let row = await rawRow(db, attemptId);
    expect(row.correction_desired).toBe("success");
    expect(row.correction_generation).toBe(1);
    expect(row.attempts).toBe(0);
    expect(row.holder).toBeNull();

    const delivered = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(delivered.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    row = await rawRow(db, attemptId);
    expect(row.correction_generation).toBeNull();
    expect(row.observed).toBe("success");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(checkFactsOf(db).filter((fact) => fact.outcome === "correction_held")).toHaveLength(1);
  });

  test("§7.9a: an unreadable gate never records a correction the row did not earn", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const pushed: CheckConclusion[] = [];
    const degraded = withFailingReads(db, /FROM review_targets/);
    const fetchStub = stubFetch();
    try {
      const first = await run(degraded, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(first.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(0);
    let row = await rawRow(db, attemptId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.correction_desired).toBeNull();
    expect(row.correction_generation).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");

    const second = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(second.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    row = await rawRow(db, attemptId);
    expect(row.observed).toBe("success");
    expect(row.correction_generation).toBeNull();
  });

  test("§7.9a: a lowered score floor re-decides the owed correction instead of dropping it", async () => {
    const db = seededDb();
    db.raw.prepare(`UPDATE review_targets SET check_min_score = 90 WHERE app_id = ?`).run(APP);
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db, 80);
    const clock = confirmedAt + 1_000;
    const fetchStub = stubFetch();
    try {
      const deferred = await run(db, { now: () => clock, credentials: deferredCorrectionCredentials(db) });
      expect(deferred.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    let row = await rawRow(db, attemptId);
    expect(row.correction_desired).toBe("failure");
    expect(row.correction_dispatched_ms).toBeNull();

    db.raw.prepare(`UPDATE review_targets SET check_min_score = 70 WHERE app_id = ?`).run(APP);

    const pushed: CheckConclusion[] = [];
    const delivered = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(delivered.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.recovery_state).toBe("done");
    expect(row.correction_desired).toBeNull();
    expect(row.correction_dispatched_ms).toBeNull();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const replacedFacts = checkFactsOf(db).filter((fact) => fact.outcome === "correction_replaced");
    expect(replacedFacts).toHaveLength(1);
    expect(replacedFacts[0]!.owed_desired).toBe("failure");
    expect(replacedFacts[0]!.desired).toBe("success");
    // The re-decision is local: no remote conclusion was observed.
    expect(replacedFacts[0]!.observed).toBeNull();
  });

  test("§7.9a: a possibly-dispatched revision is read back, never rewritten", async () => {
    const db = seededDb();
    db.raw.prepare(`UPDATE review_targets SET check_min_score = 90 WHERE app_id = ?`).run(APP);
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db, 80);
    const clock = confirmedAt + 1_000;
    const fetchStub = stubFetch();
    try {
      await run(db, { now: () => clock, credentials: deferredCorrectionCredentials(db) });
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, attemptId)).correction_desired).toBe("failure");

    const lease = await claimCheckRecovery(db, attemptId, "correction-guard", clock + 30_000, RECONCILE_DEFAULTS.checkMaxAttempts);
    if (lease === null) throw new Error("fixture: the row was not claimable");
    expect(await recordTerminalDispatch(db, attemptId, lease, clock + 30_000)).toBe(true);
    expect(await releaseCheckClaim(db, attemptId, lease, clock + 31_000)).toBe(true);
    let row = await rawRow(db, attemptId);
    expect(row.correction_dispatched_ms).not.toBeNull();

    db.raw.prepare(`UPDATE review_targets SET check_min_score = 70 WHERE app_id = ?`).run(APP);
    const pushed: CheckConclusion[] = [];
    const dropping = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(dropping.completed).toBe(0);
    expect(pushed).toHaveLength(0);
    row = await rawRow(db, attemptId);
    expect(row.correction_desired).toBeNull();
    expect(row.correction_generation).toBeNull();
    expect(row.terminal_dispatch_ms).not.toBeNull();

    let readbackUpdates = 0;
    const readback = await run(db, {
      now: () => clock + 120_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        }),
        complete: async () => {
          readbackUpdates += 1;
          throw new Error("a possibly-sent correction must never be re-sent");
        },
      }),
    });
    expect(readbackUpdates).toBe(0);
    expect(readback.completed).toBe(0);
  });

  test("§7.9a: agreeing with an older failure never settles an owed success", async () => {
    const db = seededDb();
    const { attemptId, confirmedAt } = await owedCorrectionFixture(db);
    const clock = confirmedAt + 1_000;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    db.raw
      .prepare(`UPDATE review_checks SET desired = 'failure', desired_title = ?, desired_summary = ? WHERE id = ?`)
      .run(CHECK_NAME, UNCONFIRMED, attemptId);
    const lease = await claimCheckRecovery(db, attemptId, "correction-guard", clock + 30_000, RECONCILE_DEFAULTS.checkMaxAttempts);
    if (lease === null) throw new Error("fixture: the row was not claimable");
    const attempt = await getCheckAttempt(db, attemptId);
    if (attempt === null) throw new Error("fixture: the row vanished");
    expect(
      await recordCheckObservation(
        db,
        attemptId,
        lease,
        remoteFor(attempt.identity, { status: "completed", conclusion: "failure", summary: UNCONFIRMED }),
        clock + 30_000,
      ),
    ).toBe(true);
    let row = await rawRow(db, attemptId);
    expect(row.observed).toBe("failure");
    expect(row.correction_desired).toBe("success");
    expect(row.correction_generation).toBe(1);
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");

    expect(await releaseCheckClaim(db, attemptId, lease, clock + 31_000)).toBe(true);
    const pushed: CheckConclusion[] = [];
    const delivered = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, {
        fetch: async (identity) => ({
          kind: "found",
          remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
        }),
        complete: async (identity, _id, conclusion) => {
          pushed.push(conclusion);
          return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
        },
      }),
    });
    expect(delivered.completed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    row = await rawRow(db, attemptId);
    expect(row.observed).toBe("success");
    expect(row.correction_generation).toBeNull();
  });

  test("§7.9a: a positive intent the evidence denies is never sent", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "needs work", 10));
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "success", title: CHECK_NAME, summary: "all good" },
        proof.publicationId,
        CLAIM_AT,
      ),
    ).toBe(true);

    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(0);
    const row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.last_error).toContain("could not be replaced by failure");
  });

  test("§7.9a: a DIFFERENT publication's confirmation never revises a linked terminal record", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    const clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });

    seedPublication(
      db,
      SCOPE,
      SHA,
      {
        publicationId: "publication-other",
        scope: SCOPE,
        headSha: SHA,
        kind: "degraded",
        round: 2,
        commentId: 88,
        bodySha256: "b".repeat(64),
        confirmedMs: clock + 30_000,
      },
      "confirmed",
      reviewPayload(SCOPE, SHA, "ship it", 96),
    );

    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => clock + 60_000,
        credentials: scriptedCredentials(db, {
          complete: async () => {
            throw new Error("a foreign confirmation must not send");
          },
        }),
      });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(await reopenTerminalCorrection(db, attemptId, "publication-other", "success", clock + 60_000)).toBe(false);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 60_000)).toBe(false);

    let row = await rawRow(db, attemptId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.desired_summary).toBe(UNCONFIRMED);
    expect(row.recovery_state).toBe("remote-unconfirmed");

    const ownProofLease = await claimPublication(db as never, journalId, "proof-lane", clock + 90_000, "sending");
    if (ownProofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(db as never, journalId, ownProofLease, {
        publicationId: journalId,
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 3,
        commentId: 9001,
        bodySha256: "a".repeat(64),
        confirmedMs: clock + 90_000,
      }, { atMs: clock + 90_000 }),
    ).toBe(true);
    expect(await reopenTerminalCorrection(db, attemptId, "publication-other", "success", clock + 120_000)).toBe(false);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 120_000)).toBe(true);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 120_000)).toBe(false);
    row = await rawRow(db, attemptId);
    expect(row.terminal_ms).toBeNull();
    expect(row.desired_summary).toBe(UNCONFIRMED);
  });

  test("§7.9a: an unconfirmed terminal record with NO publication link is never revised", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: null,
      outcome: "publication-unknown",
    });

    const row = await rawRow(db, attemptId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.publication_id).toBeNull();
    expect(row.desired_summary).toBe(UNCONFIRMED);
    expect(row.recovery_state).toBe("done");
    const summary = await run(db, {
      now: () => clock + 60_000,
      credentials: scriptedCredentials(db, { complete: async () => { throw new Error("no send expected"); } }),
    });
    expect(summary.examined).toBe(0);
    expect(await reopenTerminalCorrection(db, attemptId, "publication-other", "success", clock + 60_000)).toBe(false);
  });

  test("§7.9a: the revision is fenced on the TERMINAL record itself", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    const clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...proofFor(attempt.identity), publicationId: journalId }), journalId);
    db.raw.prepare(`UPDATE review_checks SET terminal_ms = NULL WHERE id = ?`).run(attemptId);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 60_000)).toBe(false);
  });

  test("§7.9a: a record SUPERSEDED by a newer open generation is never reopened", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    const clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    const next = await claim(db, { nowMs: CLAIM_AT + 2_000, executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS + 2_000 });
    expect(next.attempt.identity.generation).toBe(2);
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...proofFor(attempt.identity), publicationId: journalId }), journalId);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 60_000)).toBe(false);
    const row = await rawRow(db, attemptId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
  });

  test("§7.9a: an unconfirmed failure whose OWN update never landed stays with the ordinary lane", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    const clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, [], "unavailable");
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });

    const row = await rawRow(db, attemptId);
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.desired_summary).toBe(UNCONFIRMED);
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...proofFor(attempt.identity), publicationId: journalId }), journalId);
    expect(await reopenTerminalCorrection(db, attemptId, journalId, "success", clock + 1)).toBe(false);
  });

  test("§7.9a: a mark that never confirms cannot displace one that is ready", async () => {
    const db = seededDb();
    const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
    const DUE_SHA = "0123456789abcdef0123456789abcdef0123456f";
    const staleId = await markedUnconfirmed(db, SHA, "publication-stale");
    const readyId = await markedUnconfirmed(db, OTHER_SHA, "publication-ready");
    await claim(db, { headSha: DUE_SHA, executionDeadlineMs: CLAIM_AT + 1_000 });
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(
        JSON.stringify({
          publicationId: "publication-ready",
          scope: SCOPE,
          headSha: OTHER_SHA,
          kind: "review",
          round: 3,
          commentId: 77,
          bodySha256: "a".repeat(64),
          confirmedMs: CLAIM_AT + 2_000,
        }),
        "publication-ready",
      );

    const two = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 2);
    expect(two.map((row) => row.identity.attemptId)).toEqual([readyId, expect.any(String)]);
    expect(two.map((row) => row.identity.attemptId)).not.toContain(staleId);
    const three = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 3);
    expect(three).toHaveLength(3);
    expect(three[0]!.identity.attemptId).toBe(readyId);
    expect(three[2]!.identity.attemptId).toBe(staleId);
  });

  test("§7.9a: a valid but foreign-scoped link is never correctable (I-000673)", async () => {
    const db = seededDb();
    const DUE_SHA = "0123456789abcdef0123456789abcdef0123456f";
    const READY_SHA = "fedcba9876543210fedcba9876543210fedcba98";
    const foreignId = await markedUnconfirmed(db, SHA, "publication-foreign");
    const readyId = await markedUnconfirmed(db, READY_SHA, "publication-ready");
    // Both links carry valid, self-referential JSON naming their own row; the
    // foreign one's embedded scope names another installation than the journal
    // row — and the Check — it is stored on.
    const scopedProof = (publicationId: string, headSha: string, installationId: number) =>
      JSON.stringify({
        publicationId,
        scope: { ...SCOPE, installationId },
        headSha,
        kind: "review",
        round: 3,
        commentId: 77,
        bodySha256: "a".repeat(64),
        confirmedMs: CLAIM_AT + 2_000,
      });
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(scopedProof("publication-foreign", SHA, SCOPE.installationId + 1), "publication-foreign");
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(scopedProof("publication-ready", READY_SHA, SCOPE.installationId), "publication-ready");
    const due = await claim(db, { headSha: DUE_SHA, executionDeadlineMs: CLAIM_AT + 1_000 });
    const dueId = due.attempt.identity.attemptId;

    // The foreign link is not a proof the reader would accept: the store guard
    // refuses the reopen, and the batch orders the mark behind ready work.
    expect(await reopenTerminalCorrection(db, foreignId, "publication-foreign", "success", CLAIM_AT + 5_000)).toBe(false);
    const one = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 1);
    expect(one.map((row) => row.identity.attemptId)).toEqual([readyId]);
    const all = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 3);
    expect(all.map((row) => row.identity.attemptId)).toEqual([readyId, dueId, foreignId]);
    // The genuine mark still reopens exactly once for its own proof.
    expect(await reopenTerminalCorrection(db, readyId, "publication-ready", "success", CLAIM_AT + 5_000)).toBe(true);
    expect(await reopenTerminalCorrection(db, readyId, "publication-ready", "success", CLAIM_AT + 5_000)).toBe(false);
  });

  test("§7.9a: the ordering class is exactly the transition's precondition", async () => {
    const db = seededDb();
    const CORRUPT_SHA = "fedcba9876543210fedcba9876543210fedcba99";
    const blockedId = await markedUnconfirmed(db, SHA, "publication-blocked");
    const next = await claim(db, { nowMs: CLAIM_AT + 2_000, executionDeadlineMs: CLAIM_AT + 3_000 });
    expect(next.attempt.identity.generation).toBe(2);
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(
        JSON.stringify({
          publicationId: "publication-blocked",
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 3,
          commentId: 77,
          bodySha256: "a".repeat(64),
          confirmedMs: CLAIM_AT + 2_500,
        }),
        "publication-blocked",
      );
    const corruptId = await markedUnconfirmed(db, CORRUPT_SHA, "publication-corrupt");
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run("{not json", "publication-corrupt");

    const one = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 1);
    expect(one.map((row) => row.identity.attemptId)).toEqual([next.attempt.identity.attemptId]);
    const all = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 5);
    expect(all[0]!.identity.attemptId).toBe(next.attempt.identity.attemptId);
    expect(all.slice(1).map((row) => row.identity.attemptId).sort()).toEqual([blockedId, corruptId].sort());
  });

  test("§7.9a: a mark whose App pair is unusable is ordered behind due work", async () => {
    const db = seededDb();
    const blockedId = await markedUnconfirmed(db, SHA, "publication-disabled");
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run(
        JSON.stringify({
          publicationId: "publication-disabled",
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 3,
          commentId: 77,
          bodySha256: "a".repeat(64),
          confirmedMs: CLAIM_AT + 2_500,
        }),
        "publication-disabled",
      );
    db.raw.prepare(`UPDATE github_apps SET status = 'disabled' WHERE id = ?`).run(APP);
    const other = await claim(db, {
      scope: SCOPE_B,
      githubAppId: NUMERIC_APP_B,
      headSha: SHA,
      executionDeadlineMs: CLAIM_AT + 1_000,
    });
    const one = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 1);
    expect(one.map((row) => row.identity.attemptId)).toEqual([other.attempt.identity.attemptId]);
    const both = await listCheckReconcileBatch(db, CLAIM_AT + 5_000, RECONCILE_DEFAULTS.checkMaxAttempts, 2);
    expect(both.map((row) => row.identity.attemptId)).toEqual([other.attempt.identity.attemptId, blockedId]);
  });

  test("§7.9a: the recovery lane's own proof-free `expired` carries the same mark", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    const clock = CLAIM_AT + 1_000;
    await terminalizeHarness(db, () => clock, [], "unavailable").terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });

    const atDeadline = CLAIM_AT + CHECK_LEASE_MS + 1_000;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => atDeadline,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("failure");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    let row = await rawRow(db, attemptId);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.publication_id).toBe(journalId);
    // No publication proof exists yet, so the ROW stays recoverable for one;
    // the recorded fact still states the matched remote as confirmed.
    expect(row.recovery_state).toBe("remote-unconfirmed");

    db.raw
      .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", 96)), journalId);
    const confirmedAt = atDeadline + 60_000;
    const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(db as never, journalId, proofLease, {
        publicationId: journalId,
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 3,
        commentId: 9001,
        bodySha256: "a".repeat(64),
        confirmedMs: confirmedAt,
      }, { atMs: confirmedAt }),
    ).toBe(true);
    const pushed: CheckConclusion[] = [];
    const fetchStub2 = stubFetch();
    try {
      const summary = await run(db, {
        now: () => confirmedAt + 1_000,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub2.restore();
    }
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    row = await rawRow(db, attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.recovery_state).toBe("done");
  });

  test("the gate reads the attempt's OWN publication, not the scope/SHA reviews row", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 95));
    linkPublication(db, attempt.identity.attemptId, proof.publicationId);
    seedReview(db, SCOPE, SHA, "blocked", 40);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("success");
            expect(conclusion.summary).toContain('verdict "ship it"');
            expect(conclusion.summary).toContain("score 95");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
    expect(row.publication_id).toBe(proof.publicationId);
  });

  test("proof from ANOTHER SHA never decides this attempt's conclusion", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    seedPublication(db, SCOPE, `f${SHA.slice(1)}`, proofFor(attempt.identity, "review"));
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            expect(conclusion.desired).toBe("failure");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.desired).toBe("failure");
    expect(row.publication_id).toBeNull();
  });
});


describe("adoption before creation (spec §7.9 / RL-12)", () => {
  test("a possibly-sent create is resolved by read-only adoption, never a second create", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET create_state = 'sending' WHERE id = ?`).run(attempt.identity.attemptId);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }),
          }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }) }),
          complete: async (identity, runId, conclusion) => {
            expect(runId).toBe(909);
            return { kind: "completed", remote: remoteFor(identity, { id: 909, conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.check_run_id).toBe(909);
    expect(row.create_state).toBe("known");
  });

  test("a definitively unsent attempt creates exactly once when adoption proves absence", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { id: 555, status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { id: 555, status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => ({ kind: "completed", remote: remoteFor(identity, { id: 555, conclusion: "failure", summary: conclusion.summary }) }),
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(1);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.check_run_id).toBe(555);
    expect(row.create_state).toBe("known");
  });

  test("an UNPROVEN absence (incomplete walk) never creates and stays recoverable", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "incomplete" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
        }),
      });
      expect(summary.unconfirmed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.check_run_id).toBeNull();
    expect(row.create_state).toBe("not-sent");
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[0]!);
    expect(row.attempts).toBe(1);
  });

  test("a possibly-sent create with an OBSERVED absence is still never re-created (uncertain stays remote-unconfirmed)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET create_state = 'sending' WHERE id = ?`).run(attempt.identity.attemptId);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
        }),
      });
      expect(summary.unconfirmed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.create_state).toBe("sending");
    expect(row.check_run_id).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[0]!);
  });

  test("an ambiguous walk (two matching candidates) never creates", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "ambiguous" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    expect((await rawRow(db, attempt.identity.attemptId)).recovery_state).toBe("remote-unconfirmed");
  });
});


describe("response validation and stale-epoch writes (spec §7.11.2 step 4)", () => {
  test("a terminal response that does not match the persisted intent is NOT recorded", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity) => ({ kind: "completed", remote: remoteFor(identity, { conclusion: "cancelled" }) }),
        }),
      });
      expect(summary.completed).toBe(0);
      expect(summary.unconfirmed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.observed).toBe("unknown");
    expect(row.desired).toBe("failure");
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
  });

  test("an old-epoch response cannot persist an observation once the lease moved", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => {
            db.raw
              .prepare(`UPDATE review_checks SET lease_epoch = lease_epoch + 1 WHERE id = ?`)
              .run(identity.attemptId);
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }) };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.observed).toBe("unknown");
    expect(row.terminal_ms).toBeNull();
  });

  test("a known remote id is RETAINED when its run is absent remotely (never cleared to create a lookalike)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(attempt.identity.attemptId);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async () => ({ kind: "absent" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.check_run_id).toBe(321);
    expect(row.create_state).toBe("known");
    expect(row.recovery_state).toBe("remote-unconfirmed");
  });
});


describe("backoff and honest give-up (spec §7.11.2 steps 4–5)", () => {
  test("a first failure defers with the 1-minute backoff, releases the lease and spends one attempt", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "check create failed: socket hang up" }),
        }),
      });
      expect(summary.unconfirmed).toBe(1);
      expect(summary.gaveUp).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[0]!);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.terminal_ms).toBeNull();
  });

  test("the fifth failure gives up to local-error with terminal_ms and every remote identity RETAINED", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(
        `UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = ?, create_state = 'known', check_run_id = 777 WHERE id = ?`,
      )
      .run(RECONCILE_DEFAULTS.checkMaxAttempts - 1, attempt.identity.attemptId);
    const warned: { event: string; detail: string }[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        log: { warn: (fields) => void warned.push(fields), info: () => {} },
        credentials: scriptedCredentials(db, {
          fetch: async () => ({ kind: "unavailable", reason: "check get failed: 502" }),
        }),
      });
      expect(summary.gaveUp).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.recovery_state).toBe("local-error");
    expect(row.terminal_ms).toBe(T0);
    expect(row.check_run_id).toBe(777);
    expect(row.external_id).toBe(attempt.identity.externalId);
    expect(row.generation).toBe(attempt.identity.generation);
    const giveUp = warned.find((entry) => entry.event === "ops_check_reconcile_gave_up");
    expect(giveUp).toBeDefined();
    expect(giveUp!.detail).toContain(`app=${APP}`);
    expect(giveUp!.detail).toContain(`work=${attempt.identity.attemptId}`);
    expect(giveUp!.detail).not.toContain(SHA);
  });

  test("give-up never fires below the cap, and the deferral follows the 1/2/4/8 ladder", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET attempts = 3 WHERE id = ?`).run(attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "check create failed: 500" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[3]!);
    expect(row.terminal_ms).toBeNull();
  });
});


describe("request budgets (spec §7.11.2 step 5)", () => {
  test("admission stops a row at ≤6 dispatched requests, mutating nothing and spending no attempt", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          requestsPerCall: 4,
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
        }),
      });
      expect(summary.gaveUp).toBe(0);
      expect(summary.errors).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(fetchStub.urls).toHaveLength(RECONCILE_DEFAULTS.checkRowMaxRequests);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
    expect(row.terminal_ms).toBeNull();
  });

  test("the run refuses at ≤100 requests and never dispatches the 101st", async () => {
    const db = seededDb();
    await claim(db);
    const capture: { transport?: CheckTransport } = {};
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: async ({ transport }) => {
          capture.transport = transport;
          return { kind: "unavailable", reason: "missing" };
        },
      });
      const transport = capture.transport;
      if (transport === undefined) throw new Error("the run never built a transport");
      const before = fetchStub.urls.length;
      for (let i = 0; i < RECONCILE_DEFAULTS.checkMaxRequests; i += 1) {
        await transport.fetchImpl(`https://api.github.com/x?n=${i}`);
      }
      expect(fetchStub.urls.length - before).toBe(RECONCILE_DEFAULTS.checkMaxRequests);
      await expect(transport.fetchImpl("https://api.github.com/x?over=1")).rejects.toThrow(/budget exhausted/);
      expect(fetchStub.urls.length - before).toBe(RECONCILE_DEFAULTS.checkMaxRequests);
    } finally {
      fetchStub.restore();
    }
  });

  test("each request is bounded at ≤5s and clamped by the remaining run deadline", async () => {
    const db = seededDb();
    await claim(db);
    const capture: { transport?: CheckTransport } = {};
    let clock = T0;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => clock,
        credentials: async ({ transport }) => {
          capture.transport = transport;
          return { kind: "unavailable", reason: "missing" };
        },
      });
      const transport = capture.transport!;
      expect(transport.boundMs()).toBe(RECONCILE_DEFAULTS.checkPerRequestMs);
      clock = T0 + RECONCILE_DEFAULTS.checkRunBudgetMs - 10;
      expect(transport.boundMs()).toBe(10);
      clock = T0 + RECONCILE_DEFAULTS.checkRunBudgetMs;
      expect(transport.boundMs()).toBe(1);
    } finally {
      fetchStub.restore();
    }
  });

  test("an exhausted run stops before claiming, leaving the row due with no attempt spent", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let clock = T0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => {
          const value = clock;
          clock = T0 + RECONCILE_DEFAULTS.checkRunBudgetMs;
          return value;
        },
        credentials: scriptedCredentials(db, agreeingScript(db)),
      });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(fetchStub.urls).toHaveLength(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.terminal_ms).toBeNull();
  });
});


describe("tenant/App isolation and status-driven re-enable (spec §7.6)", () => {
  test("only the unusable pair is suspended; the healthy pair still completes", async () => {
    const db = seededDb();
    const good = await claim(db, { action: "good" });
    const bad = await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B, action: "bad" });
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 42 WHERE id = ?`)
      .run(bad.attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)) });
      expect(summary.completed).toBe(1);
      expect(summary.suspended).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, good.attempt.identity.attemptId)).recovery_state).toBe("done");
    const badRow = await rawRow(db, bad.attempt.identity.attemptId);
    expect(badRow.recovery_state).toBe("suspended");
    expect(badRow.terminal_ms).toBeNull();
    expect(badRow.external_id).toBe(bad.attempt.identity.externalId);
    // 0115 renamed review_checks.bot_id back to app_id.
    expect(badRow.app_id).toBe(APP_B);
    expect(badRow.attempts).toBe(0);
  });

  test("re-enable never touches a suspended row of a NOT-active App", async () => {
    const db = seededDb();
    const healthy = await claim(db, { action: "healthy" });
    const disabled = await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B, action: "disabled" });
    for (const id of [healthy.attempt.identity.attemptId, disabled.attempt.identity.attemptId]) {
      db.raw
        .prepare(
          `UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, recovery_state = 'suspended', last_error = ? WHERE id = ?`,
        )
        .run(checkSuspensionReason("disabled", "app disabled"), id);
    }
    db.raw.prepare(`UPDATE github_apps SET status = 'disabled' WHERE id = ?`).run(APP_B);
    const asked: string[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async ({ scope }) => {
          asked.push(scope.appId);
          return { kind: "unavailable", reason: "missing" };
        },
      });
      expect(summary.examined).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(asked).toEqual([APP]);
    const disabledRow = await rawRow(db, disabled.attempt.identity.attemptId);
    expect(disabledRow.recovery_state).toBe("suspended");
    expect(disabledRow.terminal_ms).toBeNull();
    expect(disabledRow.holder).toBeNull();
  });
});


describe("throw-proofing (spec §7.11 composition)", () => {
  test("a throwing credential factory is contained: the pair is suspended, never a throw", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const warned: { event: string }[] = [];
    const summary = await run(db, {
      now: () => T0,
      log: { warn: (fields) => void warned.push(fields), info: () => {} },
      credentials: async () => {
        throw new Error("token mint exploded");
      },
    });
    expect(summary.suspended).toBe(1);
    expect(summary.errors).toBe(0);
    expect(warned.some((entry) => entry.event === "ops_check_reconcile_credential_failed")).toBe(true);
    expect((await rawRow(db, attempt.identity.attemptId)).recovery_state).toBe("suspended");
  });

  test("an unbound DB binding and a broken D1 both resolve without throwing", async () => {
    const unbound = await reconcileReviewChecks({} as ScheduledEnv, { log: SILENT_LOG });
    expect(unbound).toEqual({ examined: 0, completed: 0, unconfirmed: 0, suspended: 0, gaveUp: 0, errors: 0, deferred: 0 });

    const broken = {
      prepare(): never {
        throw new Error("d1 down");
      },
      batch: async () => [],
    } as unknown as TestD1;
    const summary = await run(broken);
    expect(summary.errors).toBe(1);
  });

  test("a throwing adapter on one row never stops the other due row", async () => {
    const db = seededDb();
    const first = await claim(db, { action: "first" });
    const second = await claim(db, { action: "second", triggeredBy: "other", headSha: `f${SHA.slice(1)}` });
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'sending' WHERE id = ?`)
      .run(second.attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async (identity) => {
            if (identity.attemptId === first.attempt.identity.attemptId) throw new Error("adapter exploded");
            return { kind: "found", remote: remoteFor(identity, { id: 61, status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity, checkRunId) => ({
            kind: "found",
            remote: remoteFor(identity, {
              id: checkRunId,
              status: "completed",
              conclusion: "failure",
              summary: frozenSummaryOf(db, identity.attemptId),
            }),
          }),
        }),
      });
      expect(summary.examined).toBe(2);
      expect(summary.completed).toBe(1);
      expect(summary.errors).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect((await rawRow(db, second.attempt.identity.attemptId)).observed).toBe("failure");
  });
});


async function captureComposition(env: ScheduledEnv, cron = ""): Promise<string[]> {
  const events: string[] = [];
  const sweepWarn = defaultSweepLog.warn;
  const lifecycleWarn = defaultReconcileLog.warn;
  const lifecycleInfo = defaultReconcileLog.info;
  const checkWarn = defaultCheckReconcileLog.warn;
  const checkInfo = defaultCheckReconcileLog.info;
  defaultSweepLog.warn = (fields) => void events.push(String((fields as { event?: unknown }).event));
  defaultReconcileLog.warn = (fields) => void events.push(fields.event);
  defaultReconcileLog.info = (fields) => void events.push(String(fields.event));
  defaultCheckReconcileLog.warn = (fields) => void events.push(fields.event);
  defaultCheckReconcileLog.info = (fields) => void events.push(String(fields.event));
  try {
    await worker.scheduled({ cron } as never, env, {} as never);
  } finally {
    defaultSweepLog.warn = sweepWarn;
    defaultReconcileLog.warn = lifecycleWarn;
    defaultReconcileLog.info = lifecycleInfo;
    defaultCheckReconcileLog.warn = checkWarn;
    defaultCheckReconcileLog.info = checkInfo;
  }
  return events;
}

describe("scheduled composition (spec §7.11)", () => {
  test("the quarter-hour expression composes runSweep → reconcileReviewLifecycle, WITHOUT the Check lane", async () => {
    const db = seededDb();
    const store = db.raw;
    for (let i = 0; i < SWEEP_FAILURE_THRESHOLD + 1; i += 1) {
      store
        .prepare(
          `INSERT INTO review_failures (installation_id, owner, repo, pr_number, head_sha, stage, error, created_at)
           VALUES (1, 'acme', 'widgets', 1, '', 'runner', ?, datetime('now'))`,
        )
        .run(`boom-${i}`);
    }
    const { attempt } = await claim(db);

    const events = await captureComposition({ DB: db as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE });

    const sweepAt = events.indexOf("ops_sweep_alert");
    const lifecycleAt = events.indexOf("ops_lifecycle_reconcile");
    expect(sweepAt).toBeGreaterThanOrEqual(0);
    expect(lifecycleAt).toBeGreaterThan(sweepAt);
    expect(events).not.toContain("ops_check_reconcile");
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
  });

  test("a throwing sweep and a throwing lifecycle lane never escape the handler", async () => {
    const db = seededDb();
    await claim(db);
    db.raw.prepare(`DELETE FROM github_app_installations WHERE app_id = ?`).run(APP);
    const broken = {
      prepare(sql: string): never | { bind: () => { all: () => Promise<{ results: never[] }> } } {
        if (sql.includes("review_runtime_settings WHERE key IN")) {
          return { bind: () => ({ all: async () => ({ results: [] }) }) };
        }
        throw new Error("d1 down");
      },
      batch: async () => [],
    } as unknown as TestD1;

    const events = await captureComposition({ DB: broken as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE });

    expect(events[0]).toBe("retention_swept_failed");
    expect(events).toContain("ops_sweep_failed");
    expect(events).toContain("ops_lifecycle_reconcile_failed");
    expect(events).not.toContain("ops_check_reconcile");

    const events2 = await captureComposition({ DB: db as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE });
    expect(events2).toContain("ops_lifecycle_reconcile");
    expect(events2).not.toContain("ops_check_reconcile");
  });

  test("routes by controller.cron: the minute expression runs the Checks lane ALONE", async () => {
    const db = seededDb();
    for (let i = 0; i < SWEEP_FAILURE_THRESHOLD + 1; i += 1) {
      db.raw
        .prepare(
          `INSERT INTO review_failures (installation_id, owner, repo, pr_number, head_sha, stage, error, created_at)
           VALUES (1, 'acme', 'widgets', 1, '', 'runner', ?, datetime('now'))`,
        )
        .run(`boom-${i}`);
    }
    const { attempt } = await claim(db);
    db.raw.prepare(`DELETE FROM github_app_installations WHERE app_id = ?`).run(APP);
    const env = { DB: db as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE };

    const minute = await captureComposition(env, "* * * * *");
    expect(minute).not.toContain("ops_sweep_alert");
    expect(minute).not.toContain("ops_lifecycle_reconcile");
    expect(minute).toContain("ops_check_reconcile");
    expect((await rawRow(db, attempt.identity.attemptId)).recovery_state).toBe("suspended");

    const quarter = await captureComposition(env, "*/15 * * * *");
    expect(quarter).toContain("ops_sweep_alert");
    expect(quarter).toContain("ops_lifecycle_reconcile");
    expect(quarter).not.toContain("ops_check_reconcile");
  });
});


describe("claim repeats the selector's eligibility (L2 fix 1 finding 1)", () => {
  async function withPostSelectionMutation(
    mutate: (db: TestD1, id: string) => void,
  ): Promise<{ summary: CheckReconcileSummary; row: Record<string, string | number | null>; urls: string[] }> {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async () => {
          mutate(db, attempt.identity.attemptId);
          return {
            kind: "ok",
            paused: false,
            adapter: {
              adoptCheckRun: async () => {
                creates += 1;
                return { kind: "absent" } as const;
              },
              beginCheck: async ({ identity }) => {
                creates += 1;
                return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
              },
              fetchCheckRun: async ({ identity }) => ({
                kind: "found" as const,
                remote: remoteFor(identity, { status: "completed", conclusion: "failure" }),
              }),
              completeCheck: async ({ identity }) => ({
                kind: "completed" as const,
                remote: remoteFor(identity, { conclusion: "failure" }),
              }),
            },
          };
        },
      });
      expect(creates).toBe(0);
      return { summary, row: await rawRow(db, attempt.identity.attemptId), urls: fetchStub.urls };
    } finally {
      fetchStub.restore();
    }
  }

  test("a backoff that moves into the future after selection blocks the claim", async () => {
    const { summary, row, urls } = await withPostSelectionMutation((db, id) => {
      db.raw.prepare(`UPDATE review_checks SET next_attempt_ms = ? WHERE id = ?`).run(T0 + 60_000, id);
    });
    expect(summary.examined).toBe(1);
    expect(summary.completed).toBe(0);
    expect(summary.unconfirmed).toBe(0);
    expect(urls).toHaveLength(0);
    expect(row.lease_epoch).toBe(1);
    expect(row.lease_until_ms).toBe(EXPIRED_DEADLINE);
    expect(row.attempts).toBe(0);
    expect(row.holder).toBe("consumer-run");
    expect(row.next_attempt_ms).toBe(T0 + 60_000);
  });

  test("reaching the attempt cap after selection blocks the claim", async () => {
    const { summary, row, urls } = await withPostSelectionMutation((db, id) => {
      db.raw.prepare(`UPDATE review_checks SET attempts = ? WHERE id = ?`).run(RECONCILE_DEFAULTS.checkMaxAttempts, id);
    });
    expect(summary.examined).toBe(1);
    expect(summary.gaveUp).toBe(0);
    expect(urls).toHaveLength(0);
    expect(row.attempts).toBe(RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(row.holder).toBe("consumer-run");
    expect(row.terminal_ms).toBeNull();
  });

  test("a row that returns to in_progress inside its execution deadline blocks the claim", async () => {
    const { summary, row, urls } = await withPostSelectionMutation((db, id) => {
      db.raw
        .prepare(`UPDATE review_checks SET desired = 'in_progress', execution_deadline_ms = ? WHERE id = ?`)
        .run(T0 + 900_000, id);
    });
    expect(summary.examined).toBe(1);
    expect(summary.completed).toBe(0);
    expect(urls).toHaveLength(0);
    expect(row.execution_deadline_ms).toBe(T0 + 900_000);
    expect(row.holder).toBe("consumer-run");
    expect(row.attempts).toBe(0);
  });

  test("a lease that goes live after selection blocks the claim", async () => {
    const { summary, row, urls } = await withPostSelectionMutation((db, id) => {
      db.raw
        .prepare(`UPDATE review_checks SET holder = 'other-run', lease_epoch = 9, lease_until_ms = ? WHERE id = ?`)
        .run(T0 + CHECK_RECOVERY_LEASE_MS, id);
    });
    expect(summary.examined).toBe(1);
    expect(urls).toHaveLength(0);
    expect(row.holder).toBe("other-run");
    expect(row.lease_epoch).toBe(9);
    expect(row.attempts).toBe(0);
  });

  test("a suspended row selected earlier is not claimed", async () => {
    const { summary, row, urls } = await withPostSelectionMutation((db, id) => {
      db.raw.prepare(`UPDATE review_checks SET recovery_state = 'suspended' WHERE id = ?`).run(id);
    });
    expect(summary.examined).toBe(1);
    expect(urls).toHaveLength(0);
    expect(row.recovery_state).toBe("suspended");
    expect(row.attempts).toBe(0);
  });
});

describe("suspension is fenced to free rows (L2 fix 1 finding 2)", () => {
  test("a live holder/lease on the same pair survives suspension untouched", async () => {
    const db = seededDb();
    const free = await claim(db, { action: "free" });
    await setCheckDesired(db, free.attempt.identity.attemptId, free.lease, {
      desired: "failure",
      title: CHECK_NAME,
      summary: "unconfirmed",
    }, null, T0);
    await deferCheckRecovery(db, free.attempt.identity.attemptId, free.lease, {
      state: "pending",
      nextAttemptMs: T0,
      reason: "release",
    }, T0);
    const live = await claim(db, { action: "live", triggeredBy: "other", nowMs: T0, executionDeadlineMs: T0 + 900_000 });
    const before = await rawRow(db, live.attempt.identity.attemptId);

    const suspended = await suspendCheckRecovery(
      db,
      { appId: APP, installationId: SCOPE.installationId },
      "app disabled",
      T0,
    );
    expect(suspended).toBe(1);
    expect((await rawRow(db, free.attempt.identity.attemptId)).recovery_state).toBe("suspended");
    const after = await rawRow(db, live.attempt.identity.attemptId);
    expect(after.holder).toBe(before.holder);
    expect(after.lease_epoch).toBe(before.lease_epoch);
    expect(after.lease_until_ms).toBe(before.lease_until_ms);
    expect(after.updated_ms).toBe(before.updated_ms);
    expect(after.recovery_state).toBe("pending");
    expect(
      await setCheckCreateState(db, live.attempt.identity.attemptId, live.lease, "unknown", "still down", T0),
    ).toBe(true);
  });

  test("an EXPIRED holder's row is suspendable (fire-and-forget leftover lease)", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    await setCheckDesired(db, attempt.identity.attemptId, lease, {
      desired: "failure",
      title: CHECK_NAME,
      summary: "unconfirmed",
    }, null, CLAIM_AT);
    const suspended = await suspendCheckRecovery(
      db,
      { appId: APP, installationId: SCOPE.installationId },
      "app disabled",
      T0,
    );
    expect(suspended).toBe(1);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.recovery_state).toBe("suspended");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
  });
});

describe("pause / kill switch (L2 fix 1 finding 3)", () => {
  test("a paused App TERMINALIZES an already-known Check (read-only adoption then update)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET create_state = 'sending' WHERE id = ?`).run(attempt.identity.attemptId);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }),
          }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => ({ kind: "completed", remote: remoteFor(identity, { id: 909, conclusion: "failure", summary: conclusion.summary }) }),
        }, undefined, SCOPE, true),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.observed).toBe("failure");
    expect(row.recovery_state).toBe("done");
  });

  test("a paused App's never-sent row with a complete absent walk issues NO create and leaves the due batch", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
        }, undefined, SCOPE, true),
      });
      expect(summary.completed).toBe(0);
      expect(summary.gaveUp).toBe(0);
      expect(summary.unconfirmed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.recovery_state).toBe("suspended");
    expect(row.create_state).toBe("not-sent");
    expect(row.check_run_id).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
  });

  test("an UNPAUSED App with the same shape still creates exactly once", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, {
              status: "completed",
              conclusion: "failure",
              summary: frozenSummaryOf(db, identity.attemptId),
            }),
          }),
        }, undefined, SCOPE, false),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(1);
    expect((await rawRow(db, attempt.identity.attemptId)).observed).toBe("failure");
  });
});

describe("budget refusal releases the claim (L2 fix 1 finding 4)", () => {
  test("an exhausted RUN budget leaves later rows unclaimed and completely untouched", async () => {
    const db = seededDb();
    const rows: { id: string; before: Record<string, string | number | null> }[] = [];
    for (let i = 0; i < 20; i += 1) {
      const { attempt, lease } = await claim(db, {
        scope: { ...SCOPE, installationId: 1000 + i },
        action: `row-${i}`,
      });
      await setCheckDesired(db, attempt.identity.attemptId, lease, {
        desired: "failure",
        title: CHECK_NAME,
        summary: "unconfirmed",
      }, null, CLAIM_AT);
      await deferCheckRecovery(
        db,
        attempt.identity.attemptId,
        lease,
        { state: "pending", nextAttemptMs: CLAIM_AT, reason: "release" },
        CLAIM_AT,
      );
      db.raw.prepare(`UPDATE review_checks SET created_ms = ? WHERE id = ?`).run(CLAIM_AT + i, attempt.identity.attemptId);
      rows.push({ id: attempt.identity.attemptId, before: await rawRow(db, attempt.identity.attemptId) });
    }

    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async ({ transport }) => {
          for (let i = 0; i < 5; i += 1) {
            try {
              await transport.fetchImpl("https://api.github.com/probe");
            } catch {
              return { kind: "unavailable", reason: "missing" };
            }
          }
          return {
            kind: "ok",
            paused: false,
            adapter: scriptedAdapter(db, {
              adopt: async () => ({ kind: "absent" }),
              begin: async (identity) => {
                creates += 1;
                return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
              },
            }, transport),
          };
        },
      });
      expect(summary.examined).toBe(20);
      expect(summary.completed).toBe(0);
      expect(summary.gaveUp).toBe(0);
    } finally {
      fetchStub.restore();
    }

    expect(fetchStub.urls.length).toBe(RECONCILE_DEFAULTS.checkMaxRequests);
    expect(creates).toBe(0);

    for (const row of rows) {
      const after = await rawRow(db, row.id);
      expect(after.holder).toBeNull();
      expect(after.lease_until_ms).toBeNull();
      expect(after.terminal_ms).toBeNull();
      expect(after.attempts).toBe(row.before.attempts);
      expect(after.recovery_state).toBe("pending");
    }

    const unreached: string[] = [];
    for (const row of rows) {
      if (JSON.stringify(await rawRow(db, row.id)) === JSON.stringify(row.before)) unreached.push(row.id);
    }
    expect(unreached.length).toBeGreaterThan(0);
  });

  test("a per-row refusal mid-operation releases the claim without spending an attempt", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          requestsPerCall: 5,
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
        }),
      });
      expect(summary.unconfirmed).toBe(0);
      expect(summary.gaveUp).toBe(0);
      expect(summary.errors).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.recovery_state).toBe("pending");
    expect(row.desired).not.toBe("in_progress");
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
    const reclaim = await claimCheckRecovery(db, attempt.identity.attemptId, "reconciler", T0, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(reclaim, "the released row must be immediately reclaimable").not.toBeNull();
  });

  test("a refusal inside ADOPTION releases the claim too", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests + 1,
          adopt: async () => ({ kind: "absent" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.recovery_state).toBe("pending");
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("a refusal inside the owned-run FETCH releases the claim too", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests + 1,
          fetch: async () => ({ kind: "unavailable", reason: "should not be reached" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.recovery_state).toBe("pending");
    expect(row.check_run_id).toBe(321);
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("a refusal inside the terminal UPDATE releases the claim too", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          requestsPerCall: RECONCILE_DEFAULTS.checkRowMaxRequests,
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 321, status: "in_progress", conclusion: null }),
          }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.recovery_state).toBe("pending");
    expect(row.observed).toBe("unknown");
    expect(row.check_run_id).toBe(321);
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });
});

describe("zero-dispatch create refusal is left due (integrated seam fix 2)", () => {
  test("sending → live fence refuses → requests: 0 → rollback, released, no attempt, immediately due", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => {
            creates += 1;
            return { kind: "unavailable", reason: "lease expired before the create request", requests: 0 };
          },
        }),
      });
      expect(summary.completed).toBe(0);
      expect(summary.gaveUp).toBe(0);
      expect(summary.unconfirmed).toBe(0);
      expect(summary.errors).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.create_state).toBe("not-sent");
    expect(row.check_run_id).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.last_error).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
    expect(await claimCheckRecovery(db, id, "reconciler", T0, RECONCILE_DEFAULTS.checkMaxAttempts)).not.toBeNull();
    void creates;
  });

  test("a zero-dispatch refusal still releases when the clock passes T3's own recovery lease", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    let clock = T0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => {
            clock = T0 + CHECK_RECOVERY_LEASE_MS + 1;
            return { kind: "unavailable", reason: "lease expired before the create request", requests: 0 };
          },
        }),
      });
      expect(summary.completed).toBe(0);
      expect(summary.gaveUp).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.create_state).toBe("not-sent");
    expect(row.check_run_id).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.last_error).toBeNull();
    expect(await listCheckReconcileBatch(db, clock, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
    expect(await claimCheckRecovery(db, id, "reconciler", clock, RECONCILE_DEFAULTS.checkMaxAttempts)).not.toBeNull();
  });

  test("requests > 0 stays possibly-sent: a spent attempt with backoff, no rollback", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "check create failed: socket hang up", requests: 1 }),
        }),
      });
      expect(summary.unconfirmed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.create_state).toBe("sending");
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[0]!);
  });

  test("an older adapter that cannot report requests stays conservative", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "no create scripted" }),
        }),
      });
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.create_state).toBe("sending");
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.attempts).toBe(1);
  });

  test("a stale-epoch rollback race leaves a newer holder's row untouched", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    const id = attempt.identity.attemptId;
    expect(await setCheckCreateState(db, id, lease, "sending", undefined, CLAIM_AT)).toBe(true);
    db.raw
      .prepare(`UPDATE review_checks SET holder = 'other-run', lease_epoch = ?, lease_until_ms = ? WHERE id = ?`)
      .run(lease.epoch + 1, T0 + CHECK_RECOVERY_LEASE_MS, id);

    expect(await rollbackCheckCreateDispatch(db, id, lease, CLAIM_AT)).toBe(false);
    const row = await rawRow(db, id);
    expect(row.holder).toBe("other-run");
    expect(row.lease_epoch).toBe(lease.epoch + 1);
    expect(row.create_state).toBe("sending");
    expect(row.attempts).toBe(0);
  });
});

describe("zero-dispatch fetch/complete refusals stay due (no attempt spent)", () => {
  test("a client-resolution failure on the terminal UPDATE keeps the row due instead of giving up", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(id);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 321, status: "in_progress", conclusion: null }),
          }),
          complete: async () => ({
            kind: "unavailable",
            reason: "no review-write Checks client for this App: token mint failed",
            requests: 0,
          }),
        }),
      });
      expect(summary.gaveUp).toBe(0);
      expect(summary.unconfirmed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.last_error).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
    expect(row.desired).toBe("failure");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("a zero-dispatch read refusal releases the claim without spending an attempt", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(id);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          fetch: async () => ({
            kind: "unavailable",
            reason: "no review-write Checks client for this App: token mint failed",
            requests: 0,
          }),
        }),
      });
      expect(summary.gaveUp).toBe(0);
      expect(summary.unconfirmed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.last_error).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
    expect(row.holder).toBeNull();
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });
});

describe("a live zero-request terminalize refusal leaves the row due (QC wave 9 F-023)", () => {
  test("the refusal spends no attempt, and the reconciler sends exactly once at max_attempts = 1", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, { nowMs: T0, executionDeadlineMs: T0 + CHECK_LEASE_MS });
    const id = attempt.identity.attemptId;
    await attachProvenRun(db, id, lease, T0 + 1);
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run("platform.reconcile.check.max_attempts", "1", "now");

    let liveSends = 0;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          create: async () => {
            throw new Error("the fenced live send must not create");
          },
          update: async () => {
            liveSends += 1;
            throw new Error("the fenced live send must not reach GitHub");
          },
          get: async () => {
            throw new Error("unexpected get");
          },
          listForRef: async () => {
            throw new Error("unexpected list");
          },
        },
      },
    };
    const base = createChecksAdapter({ db: db as never, nowMs: () => T0, getOctokit: async () => octokit });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () => ({
        ...base,
        completeCheck: async (input) => {
          // The recovery take lands after the live early guard and before the
          // dispatch claim — the race QC3 F-021/F-023 describes.
          seedRecoveryTake(db, id, "review-attempt-live-refusal");
          return base.completeCheck(input);
        },
      }),
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });

    await lifecycle.terminalize({
      handle: { attemptId: id, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: null,
      // A neutral intent: the recovery lane may send it without waiting for a
      // publication proof, so the refusal itself is the only variable.
      outcome: "skipped",
    });

    expect(liveSends).toBe(0);
    let row = await rawRow(db, id);
    expect(row.terminal_dispatch_ms).toBeNull();
    expect(row.observed).toBe("unknown");
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();
    expect(row.next_attempt_ms).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(await listCheckReconcileBatch(db, T0, 1, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);

    const recoverySends: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _checkRunId, conclusion) => {
            recoverySends.push(conclusion);
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }),
            };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(recoverySends).toHaveLength(1);
    row = await rawRow(db, id);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.observed).not.toBe("unknown");
  });
});

describe("a live zero-send skip or missing-adapter refusal leaves the row due (QC wave 10 F-025)", () => {
  const MAX_ONE = "platform.reconcile.check.max_attempts";

  async function attachedRun(db: TestD1): Promise<{ lease: Lease; id: string }> {
    const { attempt, lease } = await claim(db, {
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
      attachDeliveryId: "skip-delivery",
    });
    const id = attempt.identity.attemptId;
    await attachProvenRun(db, id, lease, T0 + 1);
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run(MAX_ONE, "1", "now");
    return { lease, id };
  }

  async function expectOneRecoverySend(db: TestD1): Promise<void> {
    const sends: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _checkRunId, conclusion) => {
            sends.push(conclusion);
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }),
            };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(sends).toHaveLength(1);
  }

  test("the skip completion refusal spends no attempt, and the reconciler sends exactly once", async () => {
    const db = seededDb();
    const { lease, id } = await attachedRun(db);
    await releaseAttachedCheck(db, id, lease, T0, T0);
    const base = createChecksAdapter({
      db: db as never,
      nowMs: () => T0,
      getOctokit: async () => {
        throw new Error("the skip adapter never reaches GitHub");
      },
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () => ({
        ...base,
        completeCheck: async () => ({
          kind: "unavailable",
          reason: "no review-write Checks client for this App: token mint failed",
          requests: 0,
        }),
      }),
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });

    const settled = await lifecycle.settleSkipped({
      scope: SCOPE,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      attachDeliveryId: "skip-delivery",
      reason: "already reviewed for this head",
    });

    expect(settled).toBe(false);
    let row = await rawRow(db, id);
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();
    expect(row.next_attempt_ms).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.desired).toBe("neutral");
    expect(await listCheckReconcileBatch(db, T0, 1, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);

    await expectOneRecoverySend(db);
    row = await rawRow(db, id);
    expect(row.terminal_ms).not.toBeNull();
    expect(row.observed).not.toBe("unknown");
  });

  test("the pre-send missing adapter spends no attempt, and the reconciler sends exactly once", async () => {
    const db = seededDb();
    const { lease, id } = await attachedRun(db);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () => null,
      getCheckGate: async () => ({ minScore: 0, passVerdicts: ["ship it"] }),
    });

    await lifecycle.terminalize({
      handle: { attemptId: id, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: null,
      outcome: "skipped",
    });

    let row = await rawRow(db, id);
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();
    expect(row.holder).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.desired).toBe("neutral");
    expect(await listCheckReconcileBatch(db, T0, 1, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);

    await expectOneRecoverySend(db);
    row = await rawRow(db, id);
    expect(row.terminal_ms).not.toBeNull();
  });
});

describe("operator retry accepts a recorded in-progress observation (L2 fix 1 finding 5)", () => {
  test("an in_progress observation survives give-up and is reopened by retry with its identity intact", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321, observed = 'in_progress', recovery_state = 'local-error', terminal_ms = ?, attempts = ? WHERE id = ?`)
      .run(T0, RECONCILE_DEFAULTS.checkMaxAttempts, id);

    const reacquired = await claimCheckRecovery(db, id, "reconciler", T0 - 1, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(reacquired).toBeNull();

    expect(await retryCheckRecovery(db, { scope: SCOPE, attemptId: id, nowMs: T0 })).toBe(true);
    const row = await rawRow(db, id);
    expect(row.recovery_state).toBe("pending");
    expect(row.terminal_ms).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.check_run_id).toBe(321);
    expect(row.external_id).toBe(attempt.identity.externalId);
    expect(row.generation).toBe(attempt.identity.generation);
    expect(row.observed).toBe("in_progress");
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("a TERMINAL observation is still refused (settled evidence is not reopened)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET observed = 'success', recovery_state = 'done', terminal_ms = ? WHERE id = ?`)
      .run(T0, id);
    expect(await retryCheckRecovery(db, { scope: SCOPE, attemptId: id, nowMs: T0 + 1 })).toBe(false);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).toBe(T0);
    expect(row.recovery_state).toBe("done");
  });
});


describe("credential suspension is durable, not churn (P68-QC-003)", () => {
  async function seedSuspended(
    db: TestD1,
    kind: Parameters<typeof checkSuspensionReason>[0],
    fingerprint: string,
    appId = APP,
  ): Promise<string> {
    const { attempt } = await claim(db, { scope: { ...SCOPE, appId }, action: `attempt-${kind}-${appId}` });
    db.raw
      .prepare(
        `UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, recovery_state = 'suspended', attempts = 0, last_error = ? WHERE id = ?`,
      )
      .run(checkSuspensionReason(kind, "suspended", fingerprint), attempt.identity.attemptId);
    return attempt.identity.attemptId;
  }

  test("a suspension WRITES the kind and the envelope digest the verdict was proven against", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const envelope = db.raw.prepare(`SELECT private_key_enc FROM github_apps WHERE id = ?`).get(APP) as {
      private_key_enc: string;
    };
    const DIGEST = await sha256Hex(envelope.private_key_enc);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: async () => ({ kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: DIGEST }),
      });
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.recovery_state).toBe("suspended");
    expect(checkSuspensionKindOf(row.last_error as string)).toBe("identity-mismatch");
    expect(row.last_error).toContain(`cred=${DIGEST}`);
    let probes = 0;
    const second = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0 + 15 * 60_000,
        credentials: async () => {
          probes += 1;
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: DIGEST };
        },
      });
      expect(summary.examined).toBe(0);
      expect(summary.suspended).toBe(0);
    } finally {
      second.restore();
    }
    expect(probes).toBe(0);
  });

  test("an UNCHANGED credential failure is never re-probed and never re-enters the batch", async () => {
    const db = seededDb();
    const envelope = db.raw.prepare(`SELECT private_key_enc FROM github_apps WHERE id = ?`).get(APP) as {
      private_key_enc: string;
    };
    const digest = await sha256Hex(envelope.private_key_enc);
    const id = await seedSuspended(db, "identity-mismatch", digest);

    let probes = 0;
    const fetchStub = stubFetch();
    try {
      for (const at of [T0, T0 + 15 * 60_000]) {
        const summary = await run(db, {
          now: () => at,
          credentials: async () => {
            probes += 1;
            return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: digest };
          },
        });
        expect(summary.examined).toBe(0);
        expect(summary.suspended).toBe(0);
      }
    } finally {
      fetchStub.restore();
    }
    expect(probes).toBe(0);
    expect(fetchStub.urls).toHaveLength(0);
    const row = await rawRow(db, id);
    expect(row.recovery_state).toBe("suspended");
    expect(row.attempts).toBe(0);
    expect(await listCheckReconcileBatch(db, T0 + 15 * 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
  });

  test("an operator-corrected envelope reopens the pair and resumes the SAME attempt identity", async () => {
    const db = seededDb();
    const envelope = db.raw.prepare(`SELECT private_key_enc FROM github_apps WHERE id = ?`).get(APP) as {
      private_key_enc: string;
    };
    const oldDigest = await sha256Hex(envelope.private_key_enc);
    const id = await seedSuspended(db, "identity-mismatch", oldDigest);
    db.raw.prepare(`UPDATE github_apps SET private_key_enc = 'enc-pem-rotated' WHERE id = ?`).run(APP);

    let probes = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async (input) => {
          probes += 1;
          return scriptedCredentials(db, agreeingScript(db))(input);
        },
      });
      expect(probes).toBeGreaterThanOrEqual(1);
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.observed).toBe("failure");
    expect(row.generation).toBe(1);
    expect(row.external_id).toBe((await rawRow(db, id)).external_id);
  });

  async function seedSuspendedBacklog(db: TestD1, unchanged: number) {
    const suspend = async (appId: string, githubAppId: number, installationId: number) => {
      seedApp(db, appId, githubAppId, { installationId });
      const { attempt } = await claim(db, {
        scope: { ...SCOPE, appId, installationId },
        githubAppId,
        action: `stuck-${installationId}`,
      });
      db.raw
        .prepare(
          `UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, recovery_state = 'suspended', attempts = 0, last_error = ? WHERE id = ?`,
        )
        .run(
          checkSuspensionReason("identity-mismatch", "suspended", await sha256Hex("enc-pem")),
          attempt.identity.attemptId,
        );
      return attempt.identity.attemptId;
    };
    const stuckIds: string[] = [];
    for (let index = 0; index < unchanged; index += 1) {
      const appId = `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`;
      stuckIds.push(await suspend(appId, 5_000 + index, 200 + index));
    }
    const repairedScope = { ...SCOPE, appId: "ffffffff-ffff-ffff-ffff-ffffffffffff", installationId: 9_999 };
    const repairedId = await suspend(repairedScope.appId, 9_999, repairedScope.installationId);
    db.raw.prepare(`UPDATE github_apps SET private_key_enc = 'enc-pem-rotated' WHERE id = ?`).run(repairedScope.appId);
    return { stuckIds, repairedId, repairedScope };
  }

  async function passUntilResumed(db: TestD1, repairedId: string, repairedScope: Scope, maxPasses: number) {
    const probed: string[] = [];
    const fetchStub = stubFetch();
    let passes = 0;
    try {
      while (passes < maxPasses && (await rawRow(db, repairedId)).recovery_state === "suspended") {
        passes += 1;
        await run(db, {
          now: () => T0,
          credentials: async (input) => {
            probed.push(input.scope.appId);
            return scriptedCredentials(db, agreeingScript(db), undefined, repairedScope)(input);
          },
        });
      }
    } finally {
      fetchStub.restore();
    }
    return { passes, probed };
  }

  test("unchanged pairs filling a whole scan page never starve a repaired pair that sorts after them", async () => {
    const db = seededDb();
    const { stuckIds, repairedId, repairedScope } = await seedSuspendedBacklog(db, RECONCILE_DEFAULTS.checkSelectLimit);

    const { passes, probed } = await passUntilResumed(db, repairedId, repairedScope, 3);

    expect(passes).toBe(2);
    expect(new Set(probed)).toEqual(new Set([repairedScope.appId]));
    expect((await rawRow(db, repairedId)).recovery_state).toBe("done");
    for (const id of stuckIds) {
      expect((await rawRow(db, id)).recovery_state).toBe("suspended");
    }
  });

  test("the re-enable scan rotates through a backlog of several pages and wraps back to the start", async () => {
    const db = seededDb();
    const backlog = RECONCILE_DEFAULTS.checkSelectLimit * 3;
    const { stuckIds, repairedId, repairedScope } = await seedSuspendedBacklog(db, backlog);

    const { passes } = await passUntilResumed(db, repairedId, repairedScope, 10);

    expect(passes).toBe(Math.ceil((backlog + 1) / RECONCILE_DEFAULTS.checkSelectLimit));
    expect((await rawRow(db, repairedId)).recovery_state).toBe("done");
    const wrappedPairs = passes * RECONCILE_DEFAULTS.checkSelectLimit - (backlog + 1);
    const cursor = db.raw.prepare(`SELECT installation_id FROM check_reenable_cursor`).get() as { installation_id: number };
    expect(cursor.installation_id).toBe(200 + wrappedPairs - 1);
    for (const id of stuckIds) {
      expect((await rawRow(db, id)).recovery_state).toBe("suspended");
    }
  });

  test("a KEPT-failing corrected envelope re-stamps with the new digest instead of churning", async () => {
    const db = seededDb();
    const envelope = db.raw.prepare(`SELECT private_key_enc FROM github_apps WHERE id = ?`).get(APP) as {
      private_key_enc: string;
    };
    const oldDigest = await sha256Hex(envelope.private_key_enc);
    const id = await seedSuspended(db, "identity-mismatch", oldDigest);
    db.raw.prepare(`UPDATE github_apps SET private_key_enc = 'enc-pem-rotated' WHERE id = ?`).run(APP);
    const newDigest = await sha256Hex("enc-pem-rotated");

    let probes = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async () => {
          probes += 1;
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: newDigest };
        },
      });
      expect(probes).toBe(1);
      expect(summary.examined).toBe(0);
      const second = await run(db, {
        now: () => T0 + 15 * 60_000,
        credentials: async () => {
          probes += 1;
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: newDigest };
        },
      });
      expect(second.examined).toBe(0);
      expect(probes).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.recovery_state).toBe("suspended");
    expect(checkSuspensionKindOf(row.last_error as string)).toBe("identity-mismatch");
    expect(row.last_error).toContain(newDigest);
  });

  test("a DISABLED suspension still resumes on App status alone, with no probe", async () => {
    const db = seededDb();
    const id = await seedSuspended(db, "disabled", "a".repeat(64));
    let probes = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async (input) => {
          probes += 1;
          return scriptedCredentials(db, agreeingScript(db))(input);
        },
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(probes).toBe(1);
    expect((await rawRow(db, id)).observed).toBe("failure");
  });
});

describe("paused work leaves the due batch and resumes without attempt spend (P68-QC-006)", () => {
  test("a paused never-sent row is deferred once, costs nothing per pass, and resumes with the same identity", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const externalId = attempt.identity.externalId;
    db.raw.prepare(`UPDATE github_apps SET review_enabled = 0 WHERE id = ?`).run(APP);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
        }, undefined, SCOPE, true),
      });
      expect(summary.suspended).toBe(1);
      const row = await rawRow(db, id);
      expect(row.recovery_state).toBe("suspended");
      expect(row.attempts).toBe(0);
      expect(checkSuspensionKindOf(row.last_error as string)).toBe("paused");
      expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);

      let probes = 0;
      const second = await run(db, {
        now: () => T0 + 15 * 60_000,
        credentials: async () => {
          probes += 1;
          return { kind: "unavailable", reason: "missing" };
        },
      });
      expect(second.examined).toBe(0);
      expect(probes).toBe(0);
      expect(creates).toBe(0);

      db.raw.prepare(`UPDATE github_apps SET review_enabled = 1 WHERE id = ?`).run(APP);
      const resumed = await run(db, {
        now: () => T0 + 30 * 60_000,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, {
              status: "completed",
              conclusion: "failure",
              summary: frozenSummaryOf(db, identity.attemptId),
            }),
          }),
        }),
      });
      expect(resumed.completed).toBe(1);
      expect(creates).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.external_id).toBe(externalId);
    expect(row.generation).toBe(1);
    expect(row.attempts).toBe(0);
    expect(row.observed).toBe("failure");
  });

  test("a paused App STILL adopt-and-terminalizes an already-known run", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET create_state = 'sending' WHERE id = ?`).run(attempt.identity.attemptId);
    db.raw.prepare(`UPDATE github_apps SET review_enabled = 0 WHERE id = ?`).run(APP);
    let creates = 0;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }),
          }),
          begin: async (identity) => {
            creates += 1;
            return { kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) };
          },
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { id: 909, status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => ({
            kind: "completed",
            remote: remoteFor(identity, { id: 909, conclusion: "failure", summary: conclusion.summary }),
          }),
        }, undefined, SCOPE, true),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(creates).toBe(0);
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.observed).toBe("failure");
    expect(row.recovery_state).toBe("done");
  });
});

describe("pre-dispatch refusal is typed end to end (P68-QC-005)", () => {
  test("the lane's own transport throws the SHARED marker, which the adapter classifies as zero-dispatch", async () => {
    const db = seededDb();
    await claim(db);
    let transport: CheckTransport | undefined;
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: async ({ transport: t }) => {
          transport = t;
          return { kind: "unavailable", reason: "missing" };
        },
      });
      expect(transport).toBeDefined();
      for (let i = 0; i < RECONCILE_DEFAULTS.checkMaxRequests; i += 1) {
        await transport!.fetchImpl("https://api.github.com/probe");
      }
      const err = await transport!.fetchImpl("https://api.github.com/checks").then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CheckRequestNotDispatched);
      expect(isRequestNotDispatched(err)).toBe(true);
    } finally {
      fetchStub.restore();
    }
  });

  test("a possibly-sent create failure stays conservatively adopt-only (requests > 0)", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "check create failed: socket hang up", requests: 1 }),
        }),
      });
      expect(summary.unconfirmed).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.create_state).toBe("sending");
    expect(row.check_run_id).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toBe(T0 + CHECK_BACKOFF_MS[0]!);
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.terminal_ms).toBeNull();
  });
});


describe("the re-enable probe is admission-gated and never invents a verdict (F-004)", () => {
  async function correctedPair(db: TestD1): Promise<{ id: string; before: Record<string, string | number | null> }> {
    const { attempt, lease } = await claim(db, { action: "corrected" });
    const id = attempt.identity.attemptId;
    await setCheckDesired(db, id, lease, { desired: "failure", title: CHECK_NAME, summary: "unconfirmed" }, null, T0);
    await deferCheckRecovery(db, id, lease, { state: "pending", nextAttemptMs: T0, reason: "release" }, T0);
    expect(
      await suspendCheckRecovery(db, { appId: APP, installationId: SCOPE.installationId },
        checkSuspensionReason("identity-mismatch", "mismatch", "a".repeat(64)), T0),
    ).toBe(1);
    return { id, before: await rawRow(db, id) };
  }

  test("an unaffordable probe is skipped: zero factory calls, zero writes, prior state intact", async () => {
    const db = seededDb();
    const { id, before } = await correctedPair(db);
    const DISTRACTOR = 100;
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES ('inst-distractor', ?, ?, 'acme', datetime('now'))`,
      )
      .run(APP, DISTRACTOR);
    await claim(db, { scope: { ...SCOPE, installationId: DISTRACTOR } });
    expect(
      await suspendCheckRecovery(
        db,
        { appId: APP, installationId: DISTRACTOR },
        checkSuspensionReason("identity-mismatch", "mismatch", "a".repeat(64)),
        T0,
      ),
    ).toBe(1);

    let factoryCalls = 0;
    const warned: { event: string; detail: string }[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        log: { warn: (fields) => void warned.push(fields), info: () => {} },
        credentials: async ({ scope, transport }) => {
          if (scope.installationId === DISTRACTOR) {
            for (let i = 0; i < RECONCILE_DEFAULTS.checkMaxRequests + 5; i += 1) {
              try {
                await transport.fetchImpl(`https://api.github.com/burn/${i}`);
              } catch {
                break;
              }
            }
            return { kind: "unavailable", reason: "identity-mismatch" };
          }
          factoryCalls += 1;
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: "b".repeat(64) };
        },
      });
      expect(summary.errors).toBe(0);
      expect(summary.examined).toBe(0);
      expect(
        warned
          .filter((entry) => entry.event === "ops_check_reconcile_reenable_probe_deferred")
          .map((entry) => entry.detail),
      ).toContain(`pair=(${APP}, ${SCOPE.installationId})`);
    } finally {
      fetchStub.restore();
    }
    expect(factoryCalls).toBe(0);
    expect(await rawRow(db, id)).toEqual(before);
  });

  test("a probe refused before dispatch writes NO verdict and remains eligible next pass", async () => {
    const db = seededDb();
    const { id, before } = await correctedPair(db);
    const warned: { event: string }[] = [];
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        log: { warn: (fields) => void warned.push(fields), info: () => {} },
        credentials: async ({ scope }) => {
          if (scope.appId !== APP) return { kind: "unavailable", reason: "missing" };
          throw new CheckRequestNotDispatched("test: probe refused before dispatch");
        },
      });
      expect(summary.errors).toBe(0);
      expect(warned.map((entry) => entry.event)).toContain("ops_check_reconcile_reenable_probe_deferred");
    } finally {
      fetchStub.restore();
    }
    const after = await rawRow(db, id);
    expect(after).toEqual(before);
    expect(after.recovery_state).toBe("suspended");
    expect(after.last_error).toBe(before.last_error);
    expect(warned.some((entry) => entry.event === "ops_check_reconcile_reenable_probe_deferred")).toBe(true);
    expect(
      await listReenableableCheckPairs(db, [
        { appId: APP, installationId: SCOPE.installationId, currentFingerprint: "b".repeat(64) },
      ]),
    ).toEqual([{ appId: APP, installationId: SCOPE.installationId }]);
  });

  test("a factory that RETURNS unavailable after a refused request is a deferral too", async () => {
    const db = seededDb();
    const { id, before } = await correctedPair(db);
    const warned: { event: string }[] = [];
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        log: { warn: (fields) => void warned.push(fields), info: () => {} },
        credentials: async ({ scope, transport }) => {
          if (scope.appId !== APP) return { kind: "unavailable", reason: "missing" };
          try {
            for (let i = 0; i <= RECONCILE_DEFAULTS.checkMaxRequests; i += 1) {
              await transport.fetchImpl("https://api.github.com/probe");
            }
          } catch {
            return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: "b".repeat(64) };
          }
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: "b".repeat(64) };
        },
      });
    } finally {
      fetchStub.restore();
    }
    expect(await rawRow(db, id)).toEqual(before);
    expect(warned.some((entry) => entry.event === "ops_check_reconcile_reenable_probe_deferred")).toBe(true);
  });

  test("a genuine (non-refusal) probe failure DOES re-stamp, so the next pass is D1-only", async () => {
    const db = seededDb();
    const { id, before } = await correctedPair(db);
    const NEW = "d".repeat(64);
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: async ({ scope }) => {
          if (scope.appId !== APP) return { kind: "unavailable", reason: "missing" };
          return { kind: "unavailable", reason: "identity-mismatch", credentialFingerprint: NEW };
        },
      });
    } finally {
      fetchStub.restore();
    }
    const after = await rawRow(db, id);
    expect(after.last_error).not.toBe(before.last_error);
    expect(checkSuspensionKindOf(after.last_error as string)).toBe("identity-mismatch");
    expect(after.last_error).toContain(NEW);
  });

  test("a successful probe resumes the pair (the operator path still works)", async () => {
    const db = seededDb();
    const { id } = await correctedPair(db);
    const fetchStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: async ({ scope, transport }) => {
          if (scope.appId !== APP) return { kind: "unavailable", reason: "missing" };
          return { kind: "ok", paused: false, adapter: scriptedAdapter(db, agreeingScript(db), transport) };
        },
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    const row = await rawRow(db, id);
    expect(row.recovery_state).toBe("done");
    expect(row.observed).toBe("failure");
  });
});

describe("configured Check update budget (spec §7.10)", () => {
  function capturingCredentials(db: TestD1, seen: Array<number | undefined>): CheckCredentialFactory {
    return async (input) => {
      seen.push(input.updateBudgetMs);
      return input.scope.appId === SCOPE.appId
        ? { kind: "ok", paused: false, adapter: scriptedAdapter(db, agreeingScript(db), input.transport) }
        : { kind: "unavailable", reason: "missing" };
    };
  }

  test("the operator-configured value reaches the credential lane", async () => {
    const db = seededDb();
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?1, ?2, ?3)")
      .run("review.check.update_timeout_ms", "700", new Date().toISOString());
    await claim(db);
    const seen: Array<number | undefined> = [];
    await run(db, { now: () => T0, credentials: capturingCredentials(db, seen) });
    expect(seen).toEqual([700]);
  });

  test("an absent row answers the documented default", async () => {
    const db = seededDb();
    await claim(db);
    const seen: Array<number | undefined> = [];
    await run(db, { now: () => T0, credentials: capturingCredentials(db, seen) });
    expect(seen).toEqual([CHECK_UPDATE_DEFAULT]);
  });

  test("a degraded read uses the defaults and logs exactly one warn", async () => {
    const db = seededDb();
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?1, ?2, ?3)")
      .run("review.check.update_timeout_ms", "not-a-number", new Date().toISOString());
    await claim(db);
    const seen: Array<number | undefined> = [];
    const warns: string[] = [];
    const credentials = capturingCredentials(db, seen);
    const summary = await run(db, {
      now: () => T0,
      credentials,
      log: {
        warn: (fields) => { warns.push(fields.event); },
        info: () => {},
      },
    });
    expect(seen).toEqual([CHECK_UPDATE_DEFAULT]);
    expect(warns.filter((event) => event === "ops_check_reconcile_budgets_degraded")).toHaveLength(1);
    expect(summary.errors).toBe(0);
  });
});


const FUTURE_DEADLINE = T0 + 900_000;

async function abandonedAttempt(
  db: TestD1,
  deadlineMs: number = FUTURE_DEADLINE,
  action = "review",
): Promise<{ attempt: CheckAttempt; id: string }> {
  const transport: CheckTransport = {
    boundMs: () => RECONCILE_DEFAULTS.checkPerRequestMs,
    fetchImpl: (input, init) => fetch(input, init),
  };
  const lifecycle = createCheckLifecycle({
    db,
    nowMs: () => T0,
    getAdapter: () =>
      scriptedAdapter(
        db,
        {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
        },
        transport,
      ),
    getCheckGate: async () => null,
  });
  const latch = createCheckBeginLatch();
  latch.abandon();

  const handle = await lifecycle.begin({
    scope: SCOPE,
    githubAppId: NUMERIC_APP,
    headSha: SHA,
    triggeredBy: "octocat",
    action,
    executionDeadlineMs: deadlineMs,
    latch,
  });
  expect(handle).toBeNull();

  const row = (await db.prepare(`SELECT * FROM review_checks WHERE head_sha = ?`).bind(SHA).first()) as
    | { id: string }
    | null;
  const id = row?.id;
  if (id === undefined || id === null) throw new Error("the abandoned begin left no attempt row");
  const attempt = await getCheckAttempt(db, id);
  if (attempt === null) throw new Error("the abandoned begin left no readable attempt");

  expect(attempt.desired).toBe("in_progress");
  expect(attempt.createState).toBe("known");
  expect(attempt.recoveryState).toBe("remote-unconfirmed");
  return { attempt, id };
}

function publishingScript(sent: { desired?: string; summary?: string }): AdapterScript {
  return {
    adopt: async () => ({ kind: "absent" }),
    begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
    fetch: async (identity, checkRunId) => ({
      kind: "found",
      remote: remoteFor(identity, { id: checkRunId, status: "in_progress", conclusion: null }),
    }),
    complete: async (identity, _runId, conclusion) => {
      sent.desired = conclusion.desired;
      sent.summary = conclusion.summary;
      return { kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) };
    },
  };
}

function recordFailure(db: TestD1, stage: string, error: string, createdAtMs: number = Date.now()): void {
  db.raw
    .prepare(
      `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      SCOPE.installationId,
      SCOPE.owner,
      SCOPE.repo,
      SCOPE.prNumber,
      SHA,
      stage,
      error,
      new Date(createdAtMs).toISOString().slice(0, 19).replace("T", " "),
    );
}

describe("the publication-proof wait decides when abandonment may conclude (spec §7.9)", () => {
  test("an abandoned duplicate opened-key Check concludes neutral before the deadline", async () => {
    const db = seededDb();
    const { id } = await abandonedAttempt(db, FUTURE_DEADLINE, "opened");
    const twin = await claim(db, {
      headSha: SHA,
      action: "synchronize",
      nowMs: T0 + 1_000,
      executionDeadlineMs: FUTURE_DEADLINE,
    });
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, desired = 'neutral', observed = 'neutral' WHERE id = ?")
      .run(T0 + 2_000, twin.attempt.identity.attemptId);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
      expect(summary.deferred).toBe(0);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("neutral");
    expect(sent.summary).toBe(CHECK_SUMMARIES.superseded(SHA.slice(0, 7)));
    const row = await rawRow(db, id);
    expect(row.desired).toBe("neutral");
    expect(row.observed).toBe("neutral");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("an abandoned duplicate opened-key Check concludes neutral after the deadline", async () => {
    const db = seededDb();
    const deadline = T0 + 60_000;
    const { id } = await abandonedAttempt(db, deadline, "opened");
    const twin = await claim(db, {
      headSha: SHA,
      action: "synchronize",
      nowMs: T0 + 1_000,
      executionDeadlineMs: FUTURE_DEADLINE,
    });
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ?, desired = 'neutral', observed = 'neutral' WHERE id = ?")
      .run(T0 + 2_000, twin.attempt.identity.attemptId);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => deadline + 1_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
      expect(summary.deferred).toBe(0);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("neutral");
    expect(sent.summary).toBe(CHECK_SUMMARIES.superseded(SHA.slice(0, 7)));
    const row = await rawRow(db, id);
    expect(row.desired).toBe("neutral");
    expect(row.observed).toBe("neutral");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a checkout-superseded Check concludes neutral with its author-friendly summary before the deadline", async () => {
    const db = seededDb();
    const transport: CheckTransport = {
      boundMs: () => RECONCILE_DEFAULTS.checkPerRequestMs,
      fetchImpl: (input, init) => fetch(input, init),
    };
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () =>
        scriptedAdapter(
          db,
          {
            adopt: async () => ({ kind: "absent" }),
            begin: async (identity) => ({
              kind: "ready",
              remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
            }),
          },
          transport,
        ),
      getCheckGate: async () => null,
    });
    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: NUMERIC_APP,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "opened",
      executionDeadlineMs: FUTURE_DEADLINE,
    });
    if (handle === null) throw new Error("fixture: the Check was not claimed");
    await lifecycle.abandonTerminalize({
      handle,
      reason: "the checkout proved a newer commit than the claim",
      outcome: "superseded",
    });
    const abandoned = await rawRow(db, handle.attemptId);
    expect(abandoned.desired).toBe("neutral");
    expect(abandoned.desired_summary).toBe(CHECK_SUMMARIES.superseded(SHA.slice(0, 7)));

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
      expect(summary.deferred).toBe(0);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("neutral");
    expect(sent.summary).toBe(CHECK_SUMMARIES.superseded(SHA.slice(0, 7)));
    const row = await rawRow(db, handle.attemptId);
    expect(row.observed).toBe("neutral");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("no proof and a future deadline: the pass claims, gives the claim back and spends no attempt", async () => {
    const db = seededDb();
    const { id } = await abandonedAttempt(db);
    expect(await listCheckReconcileBatch(db, T0 + 120_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
    const stub = stubFetch();
    let factoryCalls = 0;
    const events: Array<Record<string, unknown>> = [];
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        log: { warn: () => {}, info: (fields) => void events.push(fields) },
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.examined).toBe(1);
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
      expect(summary.unconfirmed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const row = await rawRow(db, id);
    expect(row.terminal_ms).toBeNull();
    expect(row.execution_deadline_ms).toBe(FUTURE_DEADLINE);
    expect(row.attempts).toBe(1);
    expect(row.desired).toBe("in_progress");
    expect(row.desired_title).toBeNull();
    expect(row.desired_summary).toBeNull();
    expect(row.observed).toBe("unknown");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.next_attempt_ms).toBe(T0 + 120_000 + CHECK_BACKOFF_MS[0]!);

    const deferred = events.filter((fields) => fields.event === "check_recovery_deferred_pending_publication");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!.probe_state).toBe("none");
  });

  test("a deadline inside the deferred rung selects the row on the pass after it, not only after next_attempt_ms", async () => {
    const db = seededDb();
    const deadline = T0 + 150_000;
    const deferredAt = T0 + 120_000;
    expect(deadline).toBeLessThan(deferredAt + CHECK_BACKOFF_MS[0]!);
    const { id } = await abandonedAttempt(db, deadline);
    const stub = stubFetch();
    try {
      const waiting = await run(db, {
        now: () => deferredAt,
        credentials: scriptedCredentials(db),
      });
      expect(waiting.deferred).toBe(1);
      expect((await rawRow(db, id)).next_attempt_ms).toBe(deadline);

      expect(await listCheckReconcileBatch(db, deadline + 1_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
      const summary = await run(db, {
        now: () => deadline + 1_000,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          complete: async (identity, _id, conclusion) => ({ kind: "completed", remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }) }),
        }),
      });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }
    expect((await rawRow(db, id)).terminal_ms).not.toBeNull();
  });

  test("a proof linked to THIS attempt ends the wait before the deadline and decides", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, id, proof.publicationId);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    let deferred = -1;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(deferred).toBe(0);
    expect(sent.desired).toBe("success");
    expect(sent.summary).toContain(`Review gate met for ${SHA.slice(0, 7)}`);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("an applied payload that fails the gate decides, not a passing live score", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    seedReview(db, SCOPE, SHA, "ship it", 95);
    db.raw.prepare(`UPDATE reviews SET app_id = ? WHERE head_sha = ?`).run(SCOPE.appId, SHA);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "applied", reviewPayload(SCOPE, SHA, "needs fixes", 40));
    linkPublication(db, id, proof.publicationId);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("failure");
    expect(sent.summary).toContain("Review gate missed");
    expect(sent.summary).toContain("needs fixes");
    expect(sent.summary).toContain("score 40");
    const row = await rawRow(db, id);
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("an admission-drop row never ends the wait: the publication still decides", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    recordFailure(
      db,
      "pipeline",
      "review dropped after 3 refused retries: pr-held (admission)",
      T0 + 1_000,
    );

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const waitingRow = await rawRow(db, id);
    expect(waitingRow.terminal_ms).toBeNull();
    expect(waitingRow.attempts).toBe(1);
    expect(waitingRow.desired).toBe("in_progress");
    expect(waitingRow.observed).toBe("unknown");

    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, id, proof.publicationId);
    const dueAt = Number((await rawRow(db, id)).next_attempt_ms);
    const sent: { desired?: string; summary?: string } = {};
    const secondStub = stubFetch();
    let secondDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => dueAt,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      secondDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      secondStub.restore();
    }

    expect(secondDeferred).toBe(0);
    expect(sent.desired).toBe("success");
    const row = await rawRow(db, id);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a reviews row from an EARLIER attempt never ends the wait: this attempt's own proof decides", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    seedReview(db, SCOPE, SHA, "needs fixes", 40);

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const waitingRow = await rawRow(db, id);
    expect(waitingRow.terminal_ms).toBeNull();
    expect(waitingRow.attempts).toBe(1);
    expect(waitingRow.desired).toBe("in_progress");
    expect(waitingRow.desired_summary).toBeNull();
    expect(waitingRow.observed).toBe("unknown");

    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, id, proof.publicationId);
    const dueAt = Number((await rawRow(db, id)).next_attempt_ms);
    const sent: { desired?: string; summary?: string } = {};
    const secondStub = stubFetch();
    let secondDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => dueAt,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      secondDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      secondStub.restore();
    }

    expect(secondDeferred).toBe(0);
    expect(sent.desired).toBe("success");
    expect(sent.summary).toContain(`Review gate met for ${SHA.slice(0, 7)}`);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a PRIOR attempt's proof never ends the wait: only a proof linked to this attempt can", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const prior = { ...proofFor(attempt.identity), publicationId: `pub-prior-${attempt.identity.attemptId}` };
    seedPublication(db, SCOPE, SHA, prior, "applied", reviewPayload(SCOPE, SHA, "ship it", 90));

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const waitingRow = await rawRow(db, id);
    expect(waitingRow.publication_id).toBeNull();
    expect(waitingRow.terminal_ms).toBeNull();
    expect(waitingRow.attempts).toBe(1);
    expect(waitingRow.desired).toBe("in_progress");
    expect(waitingRow.observed).toBe("unknown");

    const secondStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0 + 180_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      secondStub.restore();
    }
    expect(factoryCalls).toBe(0);
    expect((await rawRow(db, id)).terminal_ms).toBeNull();

    const own = { ...proofFor(attempt.identity, "degraded"), publicationId: `pub-own-${attempt.identity.attemptId}` };
    seedPublication(db, SCOPE, SHA, own, "confirmed");
    linkPublication(db, id, own.publicationId);
    const sent: { desired?: string; summary?: string } = {};
    const thirdStub = stubFetch();
    let thirdDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => T0 + 240_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      thirdDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      thirdStub.restore();
    }

    expect(thirdDeferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, id);
    expect(row.publication_id).toBe(own.publicationId);
    expect(row.observed).toBe("failure");
  });

  test("a re-trigger publishing on a pre-existing journal row concludes success from its last write", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const proof = proofFor(attempt.identity);
    seedPublication(
      db,
      SCOPE,
      SHA,
      proof,
      "applied",
      reviewPayload(SCOPE, SHA, "ship it", 85),
      T0 - 5_000,
    );

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    let deferred = -1;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(deferred).toBe(0);
    expect(sent.desired).toBe("success");
    expect(sent.summary).toContain(`Review gate met for ${SHA.slice(0, 7)}`);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a re-trigger whose journal row was never written after admission stays unconfirmed at the deadline", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "applied", reviewPayload(SCOPE, SHA, "ship it", 85));

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    let deferred = -1;
    try {
      const summary = await run(db, {
        now: () => FUTURE_DEADLINE + 60_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(deferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, id);
    expect(row.publication_id).toBeNull();
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a re-trigger whose pre-existing journal row is claimed mid-wait never concludes from it", async () => {
    const db = seededDb();
    const { id } = await abandonedAttempt(db);
    const journalId = seedJournal(db, SCOPE, SHA, "prepared", T0 - 5_000);
    expect(await claimPublication(db, journalId, "earlier-generation", T0 + 5_000, "prepared")).not.toBeNull();

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const waitingRow = await rawRow(db, id);
    expect(waitingRow.publication_id).toBeNull();
    expect(waitingRow.terminal_ms).toBeNull();
    expect(waitingRow.attempts).toBe(1);
    expect(waitingRow.desired).toBe("in_progress");
    expect(waitingRow.observed).toBe("unknown");

    const sent: { desired?: string; summary?: string } = {};
    const deadlineStub = stubFetch();
    let deadlineDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => FUTURE_DEADLINE + 60_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deadlineDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      deadlineStub.restore();
    }

    expect(deadlineDeferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, id);
    expect(row.publication_id).toBeNull();
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a parse-stage failure row stays open: the degraded publication still decides", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    recordFailure(db, "parse", "model output failed validation");

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const deferredRow = await rawRow(db, id);
    expect(deferredRow.terminal_ms).toBeNull();
    expect(deferredRow.attempts).toBe(1);
    expect(deferredRow.desired).toBe("in_progress");
    expect(deferredRow.desired_summary).toBeNull();
    expect(deferredRow.observed).toBe("unknown");

    const degraded = proofFor(attempt.identity, "degraded");
    seedPublication(db, SCOPE, SHA, degraded, "applied");
    linkPublication(db, id, degraded.publicationId);

    const dueAt = Number((await rawRow(db, id)).next_attempt_ms);
    const sent: { desired?: string; summary?: string } = {};
    const secondStub = stubFetch();
    let secondDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => dueAt,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      secondDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      secondStub.restore();
    }

    expect(secondDeferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("a retryable infra failure keeps the row open: the retry can still publish", async () => {
    const db = seededDb();
    const { id } = await abandonedAttempt(db);
    recordFailure(db, "runner", "the review run exited 1");

    const stub = stubFetch();
    const events: Array<Record<string, unknown>> = [];
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        log: { warn: () => {}, info: (fields) => void events.push(fields) },
        credentials: scriptedCredentials(db),
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    const row = await rawRow(db, id);
    expect(row.terminal_ms).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.observed).toBe("unknown");
    expect(
      events.some((fields) => fields.event === "check_recovery_deferred_pending_publication"),
    ).toBe(true);
  });

  test("an elapsed deadline still concludes failure/unconfirmed (existing semantics)", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    const id = attempt.identity.attemptId;
    expect(
      await setCheckDesired(db, id, lease, { desired: "failure", title: CHECK_NAME, summary: UNCONFIRMED }, null, CLAIM_AT),
    ).toBe(true);
    expect(
      await deferCheckRecovery(
        db,
        id,
        lease,
        { state: "remote-unconfirmed", nextAttemptMs: EXPIRED_DEADLINE, reason: "terminalize budget exceeded" },
        CLAIM_AT,
      ),
    ).toBe(true);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    let deferred = -1;
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(deferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(UNCONFIRMED);
    const row = await rawRow(db, id);
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(checkFactsOf(db).filter((fact) => fact.outcome === "unconfirmed")).toHaveLength(1);
  });

  test("a category frozen under the recovery lease is DELIVERED, never re-decided as unknown", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    const frozen = await claimCheckRecovery(db, id, "recovery:fixture", T0, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(frozen).not.toBeNull();
    expect(
      await setCheckDesired(
        db,
        id,
        frozen!,
        {
          desired: "failure",
          title: CHECK_NAME,
          summary: TERMINAL_FAILURE_TEXT["cap-stop"],
          failureStatus: "cap-stop",
        },
        null,
        T0,
      ),
    ).toBe(true);
    expect(await releaseCheckClaim(db, id, frozen!, T0)).toBe(true);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["cap-stop"]);
    const row = await rawRow(db, id);
    expect(row.terminal_failure_status).toBe("cap-stop");
    expect(row.terminal_ms).not.toBeNull();
  });
});


describe("the deadline conclusion carries the approved wording", () => {
  test("(b) a staged journal row without proof concludes the approved wording, never a proof-less success", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const journalId = seedJournal(db, SCOPE, SHA, "confirmed", T0 + 1_000);
    linkPublication(db, attempt.identity.attemptId, journalId);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("(c) a staged journal row whose proof read fails still concludes the approved wording", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const journalId = seedJournal(db, SCOPE, SHA, "confirmed", T0 + 1_000);
    linkPublication(db, attempt.identity.attemptId, journalId);
    const unreadable = withFailingReads(db, /SELECT proof_json FROM review_publications/);

    const stub = stubFetch();
    const sent: { desired?: string; summary?: string } = {};
    try {
      const summary = await run(unreadable, {
        now: () => T0,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("(d) an unlinked attempt's staged row with malformed proof bytes defers, then concludes the approved wording", async () => {
    const db = seededDb();
    const { id } = await abandonedAttempt(db);
    const journalId = seedJournal(db, SCOPE, SHA, "confirmed", T0 + 1_000);
    db.raw
      .prepare(`UPDATE review_publications SET proof_json = ? WHERE id = ?`)
      .run('{"publicationId":', journalId);

    const stub = stubFetch();
    let factoryCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 120_000,
        credentials: async (input) => {
          factoryCalls += 1;
          return scriptedCredentials(db)(input);
        },
      });
      expect(summary.deferred).toBe(1);
      expect(summary.completed).toBe(0);
    } finally {
      stub.restore();
    }

    expect(factoryCalls).toBe(0);
    const waitingRow = await rawRow(db, id);
    expect(waitingRow.publication_id).toBeNull();
    expect(waitingRow.terminal_ms).toBeNull();
    expect(waitingRow.attempts).toBe(1);
    expect(waitingRow.desired).toBe("in_progress");
    expect(waitingRow.observed).toBe("unknown");

    const sent: { desired?: string; summary?: string } = {};
    const deadlineStub = stubFetch();
    let deadlineDeferred = -1;
    try {
      const summary = await run(db, {
        now: () => FUTURE_DEADLINE + 60_000,
        credentials: scriptedCredentials(db, publishingScript(sent)),
      });
      deadlineDeferred = summary.deferred;
      expect(summary.completed).toBe(1);
    } finally {
      deadlineStub.restore();
    }

    expect(deadlineDeferred).toBe(0);
    expect(sent.desired).toBe("failure");
    expect(sent.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const row = await rawRow(db, id);
    expect(row.publication_id).toBeNull();
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });
});

describe("an owed Check settlement has a reader and a clearer", () => {
  test("the sweep clears only a CONCLUDED Check: a missing row is not a conclusion", async () => {
    const db = seededDb();
    const launchId = `attempt-row-${crypto.randomUUID()}`;
    db.raw
      .prepare(`INSERT INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`)
      .run(launchId, T0);
    db.raw
      .prepare(
        `UPDATE review_launches SET check_owed_ms = ?, check_key = ?, check_generation = ? WHERE attempt_id = ?`,
      )
      .run(T0, "key-with-no-check-row", 1, launchId);

    expect(await clearConcludedCheckOwed(db)).toBe(0);
    const still = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(launchId) as { check_owed_ms: number | null };
    expect(still.check_owed_ms).toBe(T0);
  });


  test("a failed attempt advances the obligation's due instant, so the backoff is honoured", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, executionDeadlineMs: FUTURE_DEADLINE });
    const attemptId = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = 1 WHERE id = ?`)
      .run(attemptId);
    const identity = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    const launchId = `attempt-row-${crypto.randomUUID()}`;
    db.raw
      .prepare(`INSERT INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`)
      .run(launchId, T0);
    db.raw
      .prepare(
        `UPDATE review_launches SET check_owed_ms = ?, check_key = ?, check_generation = ? WHERE attempt_id = ?`,
      )
      .run(T0 + 60_000, identity.attempt_key, identity.generation, launchId);
    expect(await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);

    expect(await bumpCheckOwed(db, attemptId, T0 + 120_000)).toBe(true);
    expect(await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
    expect(await listCheckReconcileBatch(db, T0 + 120_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });


  test("the owed attempt row makes its Check due now, and concluding it clears the flag", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, executionDeadlineMs: FUTURE_DEADLINE });
    const attemptId = attempt.identity.attemptId;
    db.raw
      .prepare(`UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = 1 WHERE id = ?`)
      .run(attemptId);
    expect(await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);

    const checkIdentity = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    const checkKey = checkIdentity.attempt_key;
    const launchId = `attempt-row-${crypto.randomUUID()}`;
    expect(launchId).not.toBe(attemptId);
    db.raw
      .prepare(`INSERT INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`)
      .run(launchId, T0);
    db.raw
      .prepare(
        `UPDATE review_launches SET check_owed_ms = ?, check_key = ?, check_generation = ? WHERE attempt_id = ?`,
      )
      .run(T0 + 60_000, checkKey, checkIdentity.generation, launchId);

    expect((await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).map((row) => row.identity.attemptId)).toEqual([attemptId]);

    const proof = proofFor(attempt.identity, "review");
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, attemptId, proof.publicationId);
    const fetchStub = stubFetch();
    let completeCalls = 0;
    try {
      const summary = await run(db, {
        now: () => T0 + 60_000,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            completeCalls += 1;
            expect(conclusion.desired).toBe("success");
            return { kind: "completed", remote: remoteFor(identity, { conclusion: "success", summary: conclusion.summary }) };
          },
        }),
      });
      expect(summary.examined).toBe(1);
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }
    expect(completeCalls).toBe(1);

    const row = await rawRow(db, attemptId);
    expect(row.observed).toBe("success");
    expect(row.terminal_ms).toBe(T0 + 60_000);
    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_key, check_generation FROM review_launches WHERE attempt_id = ?")
      .get(launchId) as { check_owed_ms: number | null; check_key: string | null; check_generation: number | null };
    expect(launch.check_owed_ms).toBeNull();
    expect(launch.check_key).toBeNull();
    expect(launch.check_generation).toBeNull();
    expect(await listCheckReconcileBatch(db, T0 + 60_000, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(0);
  });
});

describe("owed Check own-lease release (spec §7.11.2)", () => {
  const REVIEW_ATTEMPT_ID = "review-attempt-owed";
  const OTHER_REVIEW_ATTEMPT_ID = "review-attempt-other";
  const DEADLINE = T0 + 900_000;
  const DUE_MS = T0 + 60_000;
  const RELEASED_AT = T0 + 1_000;

  async function owedCheck(
    db: TestD1,
    options: { holder?: string; desired?: "success" | "failure"; terminal?: boolean; attached?: boolean } = {},
  ): Promise<{
    id: string;
    lease: Lease;
    identity: { attempt_key: string; generation: number };
  }> {
    const holder = options.holder ?? `consumer:attempt:${REVIEW_ATTEMPT_ID}`;
    const { attempt, lease } = await claim(db, { holder, nowMs: T0, executionDeadlineMs: DEADLINE });
    const id = attempt.identity.attemptId;
    await setCheckCreateState(db, id, lease, "sending", undefined, T0);
    if (options.attached !== false) {
      expect(await attachCheckRunId(db, id, lease, 4242, T0)).toBe(true);
    }
    if (options.desired !== undefined) {
      expect(
        await setCheckDesired(
          db,
          id,
          lease,
          { desired: options.desired, title: CHECK_NAME, summary: `owed ${options.desired}` },
          null,
          T0,
        ),
      ).toBe(true);
    }
    if (options.terminal === true) {
      db.raw.prepare(`UPDATE review_checks SET terminal_ms = ? WHERE id = ?`).run(T0, id);
    }
    const identity = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(id) as { attempt_key: string; generation: number };
    db.raw
      .prepare(`INSERT INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`)
      .run(REVIEW_ATTEMPT_ID, T0);
    return { id, lease, identity };
  }

  function owed(db: TestD1, identity: { attempt_key: string; generation: number }, releaseLease?: boolean) {
    return noteCheckOwed(db, {
      attemptId: REVIEW_ATTEMPT_ID,
      checkKey: identity.attempt_key,
      checkGeneration: identity.generation,
      dueMs: DUE_MS,
      nowMs: RELEASED_AT,
      releaseLease,
    });
  }

  test("the same attempt's lease is released and the owed row is recoverable at check_owed_ms before the deadline", async () => {
    const db = seededDb();
    const { id, lease, identity } = await owedCheck(db);
    expect(
      await listCheckReconcileBatch(db, DUE_MS, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit),
    ).toEqual([]);

    expect(await owed(db, identity)).toBe(true);

    const released = await rawRow(db, id);
    expect(released.holder).toBeNull();
    expect(released.lease_until_ms).toBeNull();
    expect(released.lease_epoch).toBe(lease.epoch);
    expect(released.desired).toBe("in_progress");
    expect(released.execution_deadline_ms).toBe(DEADLINE);
    const launch = db.raw
      .prepare("SELECT check_owed_ms, check_key, check_generation FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as {
      check_owed_ms: number | null;
      check_key: string | null;
      check_generation: number | null;
    };
    expect(launch).toEqual({
      check_owed_ms: DUE_MS,
      check_key: identity.attempt_key,
      check_generation: identity.generation,
    });

    expect(
      await listCheckReconcileBatch(db, DUE_MS - 1, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit),
    ).toEqual([]);
    expect(
      (await listCheckReconcileBatch(db, DUE_MS, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).map(
        (row) => row.identity.attemptId,
      ),
    ).toEqual([id]);
    const recovery = await claimCheckRecovery(db, id, "reconciler", DUE_MS, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(recovery).not.toBeNull();
    expect(DUE_MS).toBeLessThan(DEADLINE);
  });

  test("a second owed note is idempotent: false, holder stays NULL, epoch and check_owed_ms unchanged", async () => {
    const db = seededDb();
    const { id, lease, identity } = await owedCheck(db);
    expect(await owed(db, identity)).toBe(true);
    const firstRow = await rawRow(db, id);
    expect(firstRow.holder).toBeNull();
    expect(firstRow.lease_until_ms).toBeNull();
    const firstLaunch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(firstLaunch.check_owed_ms).toBe(DUE_MS);

    expect(await owed(db, identity)).toBe(false);

    const secondRow = await rawRow(db, id);
    expect(secondRow.holder).toBeNull();
    expect(secondRow.lease_until_ms).toBeNull();
    expect(secondRow.lease_epoch).toBe(firstRow.lease_epoch);
    expect(secondRow.lease_epoch).toBe(lease.epoch);
    const secondLaunch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(secondLaunch.check_owed_ms).toBe(DUE_MS);
  });

  test("claimCheckRecovery refuses one millisecond before check_owed_ms and claims at check_owed_ms", async () => {
    const db = seededDb();
    const { id, identity } = await owedCheck(db);
    expect(await owed(db, identity)).toBe(true);
    const released = await rawRow(db, id);

    expect(await claimCheckRecovery(db, id, "reconciler", DUE_MS - 1, RECONCILE_DEFAULTS.checkMaxAttempts)).toBeNull();
    const beforeDue = await rawRow(db, id);
    expect(beforeDue.holder).toBeNull();
    expect(beforeDue.lease_until_ms).toBeNull();
    expect(beforeDue.lease_epoch).toBe(released.lease_epoch);

    const claimed = await claimCheckRecovery(db, id, "reconciler", DUE_MS, RECONCILE_DEFAULTS.checkMaxAttempts);
    expect(claimed).not.toBeNull();
    expect(claimed!.holder).toBe("reconciler");
    const afterDue = await rawRow(db, id);
    expect(afterDue.holder).toBe("reconciler");
    expect(afterDue.lease_epoch).toBe(Number(released.lease_epoch) + 1);
  });

  test("a delivery lease is never released by the owed handoff", async () => {
    const db = seededDb();
    const { id, lease, identity } = await owedCheck(db, { holder: "delivery:attach-owed" });
    expect(await owed(db, identity)).toBe(true);
    const row = await rawRow(db, id);
    expect(row.holder).toBe("delivery:attach-owed");
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.desired).toBe("in_progress");
  });

  test("another attempt's consumer lease is never released", async () => {
    const db = seededDb();
    const holder = `consumer:attempt:${OTHER_REVIEW_ATTEMPT_ID}`;
    const { id, lease, identity } = await owedCheck(db, { holder });
    expect(await owed(db, identity)).toBe(true);
    const row = await rawRow(db, id);
    expect(row.holder).toBe(holder);
    expect(row.lease_until_ms).toBe(lease.untilMs);
  });

  for (const desired of ["success", "failure"] as const) {
    test(`a frozen ${desired} intent keeps its lease`, async () => {
      const db = seededDb();
      const holder = `consumer:attempt:${REVIEW_ATTEMPT_ID}`;
      const { id, lease, identity } = await owedCheck(db, { holder, desired });
      expect(await owed(db, identity)).toBe(true);
      const row = await rawRow(db, id);
      expect(row.holder).toBe(holder);
      expect(row.lease_until_ms).toBe(lease.untilMs);
      expect(row.desired).toBe(desired);
    });
  }

  test("a terminal row keeps its lease", async () => {
    const db = seededDb();
    const holder = `consumer:attempt:${REVIEW_ATTEMPT_ID}`;
    const { id, lease, identity } = await owedCheck(db, { holder, terminal: true });
    expect(await owed(db, identity)).toBe(false);
    const row = await rawRow(db, id);
    expect(row.holder).toBe(holder);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBeNull();
  });

  test("a row whose create is still sending keeps its lease for the detached begin", async () => {
    const db = seededDb();
    const holder = `consumer:attempt:${REVIEW_ATTEMPT_ID}`;
    const { id, lease, identity } = await owedCheck(db, { holder, attached: false });
    const before = await rawRow(db, id);
    expect(before.create_state).toBe("sending");
    expect(before.check_run_id).toBeNull();

    expect(await owed(db, identity)).toBe(true);

    const row = await rawRow(db, id);
    expect(row.holder).toBe(holder);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.lease_epoch).toBe(lease.epoch);
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBe(DUE_MS);
  });

  test("releaseLease false on a known row records the obligation but keeps the held lease", async () => {
    const db = seededDb();
    const holder = `consumer:attempt:${REVIEW_ATTEMPT_ID}`;
    const { id, lease, identity } = await owedCheck(db, { holder });
    expect((await rawRow(db, id)).create_state).toBe("known");

    expect(await owed(db, identity, false)).toBe(true);

    const row = await rawRow(db, id);
    expect(row.holder).toBe(holder);
    expect(row.lease_until_ms).toBe(lease.untilMs);
    expect(row.lease_epoch).toBe(lease.epoch);
    const launch = db.raw
      .prepare("SELECT check_owed_ms FROM review_launches WHERE attempt_id = ?")
      .get(REVIEW_ATTEMPT_ID) as { check_owed_ms: number | null };
    expect(launch.check_owed_ms).toBe(DUE_MS);
  });
});

describe("runtime reconciler snapshot", () => {
  test("minimum request budgets complete a cold Check instead of leaving it pending every run", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", RECONCILE_LIMITS.checkMaxRequests.min],
      ["platform.reconcile.check.row_max_requests", RECONCILE_LIMITS.checkRowMaxRequests.min],
    ] as const) db.raw.prepare("INSERT INTO review_runtime_settings (key,value,updated_at) VALUES (?,?,'now')").run(key, String(value));
    let coldPairs = 0;
    const credentials: CheckCredentialFactory = async (input) => {
      coldPairs += 1;
      await input.transport.fetchImpl("https://api.github.com/app");
      await input.transport.fetchImpl("https://api.github.com/app/installations/123/access_tokens");
      return scriptedCredentials(db, {
        ...agreeingScript(db),
        fetch: async (identity) => ({ kind: "found", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
        complete: async (identity, _id, conclusion) => ({
          kind: "completed",
          remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }),
        }),
      })(input);
    };
    const summaries: CheckReconcileSummary[] = [];
    const fetch = stubFetch();
    try {
      for (const now of [T0, T0 + 60_000]) {
        summaries.push(await run(db, { now: () => now, credentials }));
        if (summaries.at(-1)!.completed > 0) break;
      }
      const row = await rawRow(db, attempt.identity.attemptId);
      expect(summaries.some((summary) => summary.completed === 1), JSON.stringify({ summaries, coldPairs, attempts: row.attempts, state: row.recovery_state })).toBe(true);
      expect(coldPairs).toBe(1);
      expect(row.recovery_state).toBe("done");
      expect(row.check_run_id).not.toBeNull();
    } finally {
      fetch.restore();
    }
  });

  test("an attempt at the configured cap is excluded with exactly one settings read", async () => {
    const db = seededDb();
    const first = await claim(db);
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run("platform.reconcile.check.max_attempts", "2", "now");
    db.raw.prepare("UPDATE review_checks SET attempts = 2 WHERE id = ?").run(first.attempt.identity.attemptId);
    const before = await rawRow(db, first.attempt.identity.attemptId);
    let reads = 0;
    const original = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = original(sql);
      if (sql.includes("review_runtime_settings WHERE key IN")) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          if (args.includes("platform.reconcile.check.max_attempts")) reads += 1;
          return bind(...args);
        };
      }
      return statement;
    };
    const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)) });
    expect(summary.examined).toBe(0);
    expect(reads).toBe(1);
    const after = await rawRow(db, first.attempt.identity.attemptId);
    expect(after.attempts).toBe(before.attempts);
    expect(after.holder).toBe(before.holder);
    expect(after.lease_until_ms).toBe(before.lease_until_ms);
    expect(after.lease_epoch).toBe(before.lease_epoch);
  });

  test("selection limit one examines only one of two eligible rows", async () => {
    const db = seededDb();
    await claim(db);
    await claim(db, { headSha: "b".repeat(40) });
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run("platform.reconcile.check.select_limit", "1", "now");
    const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)) });
    expect(summary.examined).toBe(1);
  });
});

describe("reconciler settings diagnostics", () => {
  test("invalid settings continue recovery with defaults and warn without the stored value", async () => {
    const db = seededDb();
    await claim(db);
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run("platform.reconcile.check.max_attempts", "private-invalid-value", "now");
    const warnings: Array<{ event: string; detail: string }> = [];
    const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)), log: { warn: (fields) => { warnings.push(fields); }, info: () => {} } });
    expect(summary.examined).toBe(1);
    const diagnostic = warnings.filter((entry) => entry.event === "ops_check_reconcile_settings_degraded");
    expect(diagnostic).toHaveLength(1);
    expect(JSON.parse(diagnostic[0]!.detail)).toEqual({ kind: "invalid_rows", keys: ["platform.reconcile.check.max_attempts"] });
  });

  test("a failed settings read continues recovery and logs a different redacted cause", async () => {
    const db = seededDb();
    await claim(db);
    const original = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = original(sql);
      if (sql.includes("review_runtime_settings WHERE key IN")) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          if (args.includes("platform.reconcile.check.max_attempts")) throw new Error("private read error");
          return bind(...args);
        };
      }
      return statement;
    };
    const warnings: Array<{ event: string; detail: string }> = [];
    const summary = await run(db, { now: () => T0, credentials: scriptedCredentials(db, agreeingScript(db)), log: { warn: (fields) => { warnings.push(fields); }, info: () => {} } });
    expect(summary.examined).toBe(1);
    const diagnostic = warnings.filter((entry) => entry.event === "ops_check_reconcile_settings_degraded");
    expect(diagnostic).toHaveLength(1);
    expect(JSON.parse(diagnostic[0]!.detail)).toEqual({ kind: "read_failed" });
  });
});

describe("the Check names the executing Bot from the row (migration 0126)", () => {
  test("the recovery lane's own first freeze composes the same line, with no job payload", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, id, proof.publicationId);
    // What `begin` stamps from the job payload in production; the reconciler
    // holds no payload at all and reads it back from this column.
    db.raw.prepare(`UPDATE review_checks SET executor_bot_id = ? WHERE id = ?`).run(APP, id);
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run(APP);
    db.raw.prepare(`UPDATE github_apps SET github_name = 'acme-bot' WHERE id = ?`).run(APP);

    const stub = stubFetch();
    const sent: { summary?: string } = {};
    try {
      const summary = await run(db, { now: () => T0 + 120_000, credentials: scriptedCredentials(db, publishingScript(sent)) });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }

    expect(sent.summary).toContain('Executed by review bot "infra-review"');
    expect(sent.summary).toContain('published as GitHub App "acme-bot"');
    expect((await rawRow(db, id)).desired_summary).toBe(sent.summary);
  });

  test("a row with no executor id still settles, and the sentence is omitted instead of inventing \"unknown\"", async () => {
    const db = seededDb();
    const { attempt, id } = await abandonedAttempt(db);
    const proof = proofFor(attempt.identity);
    seedPublication(db, SCOPE, SHA, proof, "confirmed", reviewPayload(SCOPE, SHA, "ship it", 85));
    linkPublication(db, id, proof.publicationId);

    const stub = stubFetch();
    const sent: { summary?: string } = {};
    try {
      const summary = await run(db, { now: () => T0 + 120_000, credentials: scriptedCredentials(db, publishingScript(sent)) });
      expect(summary.completed).toBe(1);
    } finally {
      stub.restore();
    }
    // `executor: null` is the documented absence: no id to name, no sentence.
    expect(sent.summary).toContain("Review gate met");
    expect(sent.summary).not.toContain("Executed by");
    expect((await rawRow(db, id)).desired_summary).toBe(sent.summary);
  });
});

/** Every durable Check fact this database holds, oldest first. */
function checkFactsOf(db: TestD1): Array<{
  attempt_id: string | null;
  outcome: unknown;
  check_id: unknown;
  desired?: unknown;
  observed?: unknown;
  failure_status?: unknown;
  conclusion_unproven?: unknown;
  owed_desired?: unknown;
  recomputed_desired?: unknown;
}> {
  const rows = db.raw
    .query("SELECT attempt_id, data_json FROM review_attempt_events WHERE event = 'check_recovery_finished' ORDER BY id")
    .all() as Array<{ attempt_id: string | null; data_json: string }>;
  return rows.map((row) => {
    const data = JSON.parse(row.data_json) as {
      outcome?: unknown;
      check_id?: unknown;
      desired?: unknown;
      observed?: unknown;
      failure_status?: unknown;
      conclusion_unproven?: unknown;
      owed_desired?: unknown;
      recomputed_desired?: unknown;
    };
    return {
      attempt_id: row.attempt_id,
      outcome: data.outcome,
      check_id: data.check_id,
      desired: data.desired,
      observed: data.observed,
      failure_status: data.failure_status,
      conclusion_unproven: data.conclusion_unproven,
      owed_desired: data.owed_desired,
      recomputed_desired: data.recomputed_desired,
    };
  });
}

/** One pass whose registered diagnostic writes are awaited by the test, not the lane. */
async function runTracked(db: TestD1, deps: CheckReconcileDeps = {}): Promise<Promise<unknown>[]> {
  const pending: Promise<unknown>[] = [];
  await run(db, { ...deps, waitUntil: (promise) => void pending.push(promise) });
  return pending;
}

describe("Check recovery facts are durable events (spec §Event catalog)", () => {
  test("a concluded Check stores the frozen launch pair's attempt id, never the Check row id", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const checkId = attempt.identity.attemptId;
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(checkId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES ('review-attempt-joined', 'provisioned', ?, ?, ?)`,
      )
      .run(CLAIM_AT, pair.attempt_key, pair.generation);

    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      // The write is registered with the invocation, not awaited by the lane.
      expect(pending.length).toBeGreaterThan(0);
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const facts = checkFactsOf(db);
    expect(facts.map((fact) => fact.outcome)).toEqual(["unconfirmed", "concluded"]);
    expect(facts[0]!.attempt_id).toBe("review-attempt-joined");
    expect(facts[0]!.check_id).toBe(checkId);
  });

  test("a Check with no frozen pair keeps its check_id and stores a null attempt id", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const facts = checkFactsOf(db);
    expect(facts.map((fact) => [fact.attempt_id, fact.outcome, fact.check_id])).toEqual([
      [null, "unconfirmed", attempt.identity.attemptId],
      [null, "concluded", attempt.identity.attemptId],
    ]);
  });

  test("a first failure is one deferred_recovery fact", async () => {
    const db = seededDb();
    await claim(db);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "check create failed: socket hang up" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const deferralFacts = checkFactsOf(db);
    expect(deferralFacts.map((fact) => fact.outcome)).toEqual(["unconfirmed", "deferred_recovery"]);
    expect(deferralFacts[1]).toMatchObject({ desired: "failure", observed: null });
  });

  test("the attempt cap is one gave_up fact", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw
      .prepare(
        `UPDATE review_checks SET holder = NULL, lease_until_ms = NULL, attempts = ?, create_state = 'known', check_run_id = 777 WHERE id = ?`,
      )
      .run(RECONCILE_DEFAULTS.checkMaxAttempts - 1, attempt.identity.attemptId);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, { fetch: async () => ({ kind: "unavailable", reason: "check get failed: 502" }) }),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const gaveUpFacts = checkFactsOf(db);
    expect(gaveUpFacts.map((fact) => fact.outcome)).toEqual(["unconfirmed", "gave_up"]);
    expect(gaveUpFacts[1]).toMatchObject({ desired: "failure", observed: null });
  });

  test("a zero-dispatch read refusal is one deferred_budget fact", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    db.raw.prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`)
      .run(attempt.identity.attemptId);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          fetch: async () => ({ kind: "unavailable", reason: "no review-write Checks client", requests: 0 }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const budgetFacts = checkFactsOf(db);
    expect(budgetFacts.map((fact) => fact.outcome)).toEqual(["unconfirmed", "deferred_budget"]);
    expect(budgetFacts[1]).toMatchObject({ desired: "failure", observed: null });
  });

  test("a claim that moved before the zero-dispatch release is one claim_moved fact", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const id = attempt.identity.attemptId;
    db.raw.prepare(`UPDATE review_checks SET create_state = 'known', check_run_id = 321 WHERE id = ?`).run(id);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          fetch: async () => {
            // A rival takes the row while this pass holds the old lease.
            db.raw.prepare(`UPDATE review_checks SET holder = 'rival', lease_epoch = lease_epoch + 1 WHERE id = ?`).run(id);
            return { kind: "unavailable", reason: "no review-write Checks client", requests: 0 };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    expect(checkFactsOf(db).map((fact) => fact.outcome)).toEqual(["unconfirmed", "claim_moved"]);
  });

  test("a paused App's never-sent Check is one deferred_paused fact", async () => {
    const db = seededDb();
    await claim(db);
    db.raw.prepare(`UPDATE github_apps SET review_enabled = 0 WHERE id = ?`).run(APP);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(
          db,
          {
            adopt: async () => ({ kind: "absent" }),
            begin: async (identity) => ({ kind: "ready", remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
          },
          undefined,
          SCOPE,
          true,
        ),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const pausedFacts = checkFactsOf(db);
    expect(pausedFacts.map((fact) => fact.outcome)).toEqual(["unconfirmed", "deferred_paused"]);
    // The row's frozen intent is `failure`; the selector's `in_progress` snapshot is not a fact.
    expect(pausedFacts[1]).toMatchObject({
      desired: "failure",
      observed: null,
      failure_status: "unknown-failure",
      conclusion_unproven: null,
    });
  });

  test("a pass that waits for its publication proof is one deferred_pending_publication fact", async () => {
    const db = seededDb();
    await abandonedAttempt(db);
    const stub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, { now: () => T0 + 120_000, credentials: async (input) => scriptedCredentials(db)(input) });
    } finally {
      stub.restore();
    }
    await Promise.all(pending);

    expect(checkFactsOf(db).map((fact) => fact.outcome)).toEqual(["deferred_pending_publication"]);
  });

  test("an unreadable stop evidence read is one stop_unreadable fact", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-events-unreadable', ?, '{}', 'created', ?, ?)`,
      )
      .run(attempt.identity.attemptId, CLAIM_AT, CLAIM_AT);
    const failing = withFailingReads(db, /AS launches/);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(failing, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    expect(checkFactsOf(db).map((fact) => fact.outcome)).toEqual(["stop_unreadable"]);
  });

  test("two launches on the frozen pair leave the fact unjoined", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const checkId = attempt.identity.attemptId;
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(checkId) as { attempt_key: string; generation: number };
    for (const rival of ["review-attempt-rival-a", "review-attempt-rival-b"]) {
      db.raw
        .prepare(
          `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
           VALUES (?, 'provisioned', ?, ?, ?)`,
        )
        .run(rival, CLAIM_AT, pair.attempt_key, pair.generation);
    }
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    const concluded = checkFactsOf(db).filter((fact) => fact.outcome === "concluded");
    expect(concluded).toHaveLength(1);
    expect(concluded[0]!.attempt_id).toBeNull();
    expect(concluded[0]!.check_id).toBe(checkId);
  });

  test("a later Check fact's write starts only after the earlier one resolves", async () => {
    const db = seededDb();
    await claim(db);
    const gate = Promise.withResolvers<void>();
    const firstBatch = Promise.withResolvers<void>();
    let eventBatches = 0;
    let lookups = 0;
    const blocked: TestD1 = {
      prepare(sql: string) {
        if (sql.includes("AS launches") && sql.includes("AS attempt_id")) lookups += 1;
        return db.prepare(sql);
      },
      async batch(statements) {
        eventBatches += 1;
        if (eventBatches === 1) {
          firstBatch.resolve();
          await gate.promise;
        }
        return db.batch(statements);
      },
      raw: db.raw,
    } as TestD1;
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(blocked, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
    } finally {
      fetchStub.restore();
    }

    // The first (unconfirmed) write is blocked; the later conclusion has not started.
    await firstBatch.promise;
    expect(eventBatches).toBe(1);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_attempt_events").get()).toEqual({ n: 0 });

    gate.resolve();
    await Promise.all(pending);

    expect(eventBatches).toBe(2);
    expect(checkFactsOf(db).map((fact) => fact.outcome)).toEqual(["unconfirmed", "concluded"]);
    // One frozen-pair lookup served both facts.
    expect(lookups).toBe(1);
  });

  test("independent reconcile invocations do not share one diagnostic tail", async () => {
    const dbA = seededDb();
    await claim(dbA);
    const dbB = seededDb();
    await claim(dbB);
    const gate = Promise.withResolvers<void>();
    const firstBatch = Promise.withResolvers<void>();
    let eventBatches = 0;
    const blockedA: TestD1 = {
      prepare: (sql: string) => dbA.prepare(sql),
      async batch(statements) {
        eventBatches += 1;
        if (eventBatches === 1) {
          firstBatch.resolve();
          await gate.promise;
        }
        return dbA.batch(statements);
      },
      raw: dbA.raw,
    } as TestD1;
    const deps = {
      now: () => T0,
      credentials: scriptedCredentials(dbA, agreeingScript(dbA, "failure")),
    };
    const fetchStub = stubFetch();
    try {
      const pendingA = await runTracked(blockedA, deps);
      await firstBatch.promise;
      expect(dbA.raw.query("SELECT COUNT(*) AS n FROM review_attempt_events").get()).toEqual({ n: 0 });

      const pendingB = await runTracked(dbB, {
        now: () => T0,
        credentials: scriptedCredentials(dbB, agreeingScript(dbB, "failure")),
      });
      await Promise.all(pendingB);

      // B's facts land while A's first write is still blocked.
      expect(checkFactsOf(dbB).length).toBeGreaterThan(0);
      expect(dbA.raw.query("SELECT COUNT(*) AS n FROM review_attempt_events").get()).toEqual({ n: 0 });

      gate.resolve();
      await Promise.all(pendingA);
      expect(checkFactsOf(dbA).length).toBeGreaterThan(0);
    } finally {
      gate.resolve();
      fetchStub.restore();
    }
  });

  test("a stalled Check association lookup answers null at the diagnostic budget", async () => {
    const db = seededDb();
    await claim(db);
    const held = Promise.withResolvers<void>();
    let stalled = false;
    const slowLookup: TestD1 = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (!stalled && sql.includes("AS launches") && sql.includes("AS attempt_id")) {
          stalled = true;
          return {
            bind: (...values: unknown[]) => ({
              first: async () => {
                await held.promise;
                return statement.bind(...values).first();
              },
            }),
          } as never;
        }
        return statement;
      },
      batch: (statements) => db.batch(statements),
      raw: db.raw,
    } as TestD1;
    const fetchStub = stubFetch();
    try {
      const pending = await runTracked(slowLookup, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      await Promise.all(pending);

      // The lookup never answered, yet the facts landed with no guessed identity.
      const facts = checkFactsOf(db);
      expect(stalled).toBe(true);
      expect(facts.length).toBeGreaterThan(0);
      expect(facts.every((fact) => fact.attempt_id === null)).toBe(true);
    } finally {
      held.resolve();
      fetchStub.restore();
    }
  });

  test("a Check fact joins the Workflow clock ahead of a lagging wall clock", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const attemptId = attempt.identity.attemptId;
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, CLAIM_AT, pair.attempt_key, pair.generation);
    // The Workflow issued a fact at a logical time the wall clock has not reached.
    const workflowAt = Date.now() + 60_000;
    await appendAttemptEvents(db, [
      {
        source: "workflow",
        event: "workflow_settlement_finished",
        attempt_id: attemptId,
        workflow_instance: attemptId,
        outcome: "ok",
        ts_ms: workflowAt,
        data: {},
      },
    ]);
    const fetchStub = stubFetch();
    try {
      const pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, agreeingScript(db, "failure")),
      });
      await Promise.all(pending);
    } finally {
      fetchStub.restore();
    }

    const rows = db.raw
      .query("SELECT event, ts_ms FROM review_attempt_events ORDER BY ts_ms, id")
      .all() as Array<{ event: string; ts_ms: number }>;
    const workflowAtRow = rows.findIndex((row) => row.event === "workflow_settlement_finished");
    const checkAtRow = rows.findIndex((row) => row.event === "check_recovery_finished");
    expect(workflowAtRow).toBeGreaterThanOrEqual(0);
    expect(checkAtRow).toBeGreaterThan(workflowAtRow);
    expect(rows[checkAtRow]!.ts_ms).toBeGreaterThan(workflowAt);
  });

  test("a row whose adapter threw is one row_failed fact and leaves no guessed conclusion", async () => {
    const db = seededDb();
    const { attempt } = await claim(db);
    const fetchStub = stubFetch();
    let pending: Promise<unknown>[] = [];
    try {
      pending = await runTracked(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => {
            throw new Error("adapter exploded");
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    await Promise.all(pending);

    expect(checkFactsOf(db).map((fact) => fact.outcome)).toEqual(["unconfirmed", "row_failed"]);
    expect((await rawRow(db, attempt.identity.attemptId)).terminal_ms).toBeNull();
  });
});

describe("owed Check reconciliation (§7.2)", () => {
  function seedPublicationWithoutProof(db: TestD1): void {
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms, recovery_state, recovery_action)
         VALUES ('pub-owed', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'unknown', '{}', ?, ?, 'local-error', 'blocked')`,
      )
      .run(APP, SHA, T0 - 1_000, T0 - 1_000);
  }

  function seedDebt(
    db: TestD1,
    triggerId = "comment:9001",
    fields: {
      cause?: string;
      checkAttemptId?: string | null;
      publicationId?: string | null;
      headSha?: string | null;
      triggeredBy?: string;
      action?: string;
    } = {},
  ): void {
    db.raw
      .prepare(
        `INSERT INTO check_recovery_owed
           (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
            head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
            attempts, next_attempt_ms, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, 123, 'acme', 'widgets', 42, ?, ?, ?,
                 ?, ?, ?, 'no Check could be created', 0, ?, ?, ?)`,
      )
      .run(
        `pub-owed:${triggerId}`,
        fields.publicationId === undefined ? "pub-owed" : fields.publicationId,
        triggerId,
        APP,
        fields.headSha === undefined ? SHA : fields.headSha,
        fields.triggeredBy ?? "issue_comment",
        fields.action ?? "opened",
        fields.cause ?? "no-adapter",
        fields.checkAttemptId === undefined || fields.checkAttemptId === null ? "not-sent" : "known",
        fields.checkAttemptId ?? null,
        T0 - 1_000,
        T0 - 1_000,
        T0 - 1_000,
      );
  }

  function seedWatermark(db: TestD1, headSha = SHA): void {
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, owner, repo, pr_number, state, head_sha)
         VALUES ('pr-owed', ?, 'acme', 'widgets', 42, 'open', ?)`,
      )
      .run(APP, headSha);
  }

  function checkRowsForHead(db: TestD1) {
    return db.raw
      .query(
        `SELECT id, attempt_key, generation, terminal_ms, publication_id
           FROM review_checks WHERE head_sha = ? ORDER BY generation`,
      )
      .all(SHA) as Array<{
      id: string;
      attempt_key: string;
      generation: number;
      terminal_ms: number | null;
      publication_id: string | null;
    }>;
  }

  function debtRow(db: TestD1, triggerId = "comment:9001") {
    return db.raw
      .query(
        `SELECT cause, create_state, check_attempt_id, attempts, alert, resolved_ms
           FROM check_recovery_owed WHERE trigger_id = ?`,
      )
      .get(triggerId) as {
      cause: string;
      create_state: string;
      check_attempt_id: string | null;
      attempts: number;
      alert: string;
      resolved_ms: number | null;
    };
  }

  function maybeCreate(db: TestD1) {
    return scriptedCredentials(db, {
      begin: async (identity) => ({
        kind: "ready" as const,
        remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
      }),
    });
  }

  function linkedCheck(db: TestD1) {
    return db.raw
      .query(
        `SELECT id, head_sha, publication_id, holder, lease_until_ms
           FROM review_checks WHERE publication_id = 'pub-owed'`,
      )
      .all() as Array<{ id: string; head_sha: string; publication_id: string; holder: string | null }>;
  }

  test("creates ONE Check at the owed head, links the publication and resolves the debt", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db);
    const credentials = scriptedCredentials(db, {
      begin: async (identity) => ({ kind: "ready" as const, remote: remoteFor(identity, { status: "in_progress", conclusion: null }) }),
    });
    await run(db, { now: () => T0, credentials });
    const checks = linkedCheck(db);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.head_sha).toBe(SHA);
    expect(checks[0]!.holder).toBeNull();
    const debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(checks[0]!.id);

    await run(db, { now: () => T0 + 1_000, credentials });
    expect(linkedCheck(db)).toHaveLength(1);
  });

  test("another trigger's linked Check at the same head does not discharge this debt", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    // A check of the SAME scope/head but a DIFFERENT trigger key (another mention).
    const { attempt, lease } = await claim(db, {
      triggeredBy: "octocat",
      action: "review",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    seedDebt(db);
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(2);
    const foreign = rows.find((row) => row.id === attempt.identity.attemptId)!;
    const own = rows.find((row) => row.id !== attempt.identity.attemptId)!;
    expect(foreign.publication_id).toBe("pub-owed");
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect(debtRow(db).check_attempt_id).toBe(own.id);
    expect(debtRow(db).check_attempt_id).not.toBe(attempt.identity.attemptId);
  });

  test("a Check created for THIS trigger that already concluded answers the debt without a second run", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    db.raw.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").run(T0 + 2, attempt.identity.attemptId);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    seedDebt(db, "comment:9001", { checkAttemptId: attempt.identity.attemptId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.terminal_ms).toBe(T0 + 2);
    const debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(attempt.identity.attemptId);
  });

  test("a crash after link/release but before debt resolve replays the exact identity", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    await deferCheckRecovery(
      db,
      attempt.identity.attemptId,
      lease,
      { state: "pending", nextAttemptMs: T0 + 10_000_000, reason: "check created from trigger recovery debt" },
      T0 + 2,
    );
    // The debt row never got its final resolve; the identity is what survived.
    seedDebt(db, "comment:9001", { checkAttemptId: attempt.identity.attemptId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(attempt.identity.attemptId);
    expect(rows[0]!.publication_id).toBe("pub-owed");
    const debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(attempt.identity.attemptId);
  });

  test("a persisted identity with no Check row releases and mints that exact id once", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    // A crash between the identity persist and the claim leaves the id with no row.
    const crashedId = "11111111-1111-4111-8111-111111111111";
    seedDebt(db, "comment:9001", { checkAttemptId: crashedId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const checks = linkedCheck(db);
    expect(checks).toHaveLength(1);
    const debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(checks[0]!.id);
    expect(checks[0]!.id).toBe(crashedId);
  });

  test("a head unknown at settlement is never inferred from the later PR watermark", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    // A publication and watermark exist NOW; neither may be adopted as the
    // trigger's target, because the trigger's own head was never known.
    seedWatermark(db, SHA);
    seedDebt(db, "comment:9001", {
      cause: "head-unresolved",
      publicationId: null,
      headSha: null,
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    expect(checkRowsForHead(db)).toHaveLength(0);
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.attempts).toBe(1);
    expect(debt.alert).toContain("only a reliable re-delivery");
    expect(
      db.raw
        .query("SELECT publication_id, head_sha FROM check_recovery_owed WHERE trigger_id = 'comment:9001'")
        .get(),
    ).toEqual({ publication_id: null, head_sha: null });
  });

  test("a head-known debt re-arms the original trigger before it creates the Check", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db, "comment:9001", {
      cause: "head-unresolved",
      publicationId: null,
      headSha: SHA,
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    expect(
      db.raw
        .query(
          "SELECT outcome, reason FROM review_publication_trigger_actions WHERE publication_id = 'pub-owed'",
        )
        .all(),
    ).toEqual([{ outcome: "armed", reason: "admitted" }]);
    expect(linkedCheck(db)).toHaveLength(1);
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });

  test("the head recorded when the trigger settled wins over a moved PR watermark", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const movedHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    seedWatermark(db, movedHead);
    seedDebt(db, "comment:9001", {
      cause: "head-unresolved",
      publicationId: null,
      headSha: SHA,
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const checks = linkedCheck(db);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.head_sha).toBe(SHA);
    expect(
      db.raw
        .query("SELECT publication_id, head_sha FROM check_recovery_owed WHERE trigger_id = 'comment:9001'")
        .get(),
    ).toEqual({ publication_id: "pub-owed", head_sha: SHA });
    expect(checkRowsForHead(db)).toHaveLength(1);
  });

  test("a terminal unlinked Check at the exact head is repaired and the debt resolves", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    db.raw.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").run(T0 + 2, attempt.identity.attemptId);
    seedDebt(db, "comment:9001", { checkAttemptId: attempt.identity.attemptId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    // The repair is provable: same row, same head, no existing publication.
    expect(rows[0]!.publication_id).toBe("pub-owed");
    const debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(attempt.identity.attemptId);
  });

  test("a linked terminal Check with an unfinished correction keeps the debt and resumes it", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    const pair = db.raw
      .prepare("SELECT generation FROM review_checks WHERE id = ?")
      .get(attempt.identity.attemptId) as { generation: number };
    // The crash window: link + terminal correction authorisation landed, the
    // correction itself did not. The row IS the durable correction-owed state.
    db.raw
      .prepare(
        `UPDATE review_checks
            SET terminal_ms = ?, desired = 'failure', observed = 'failure',
                recovery_state = 'remote-unconfirmed', publication_id = 'pub-owed',
                correction_desired = 'success', correction_generation = ?,
                correction_dispatched_ms = NULL
          WHERE id = ?`,
      )
      .run(T0 + 2, pair.generation, attempt.identity.attemptId);
    seedDebt(db, "comment:9001", { checkAttemptId: attempt.identity.attemptId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.alert).toContain("still owes a correction");
    expect(checkRowsForHead(db)).toHaveLength(1);
  });

  test("a repair whose late-correction read faults keeps the debt, and the replay sends the contradictory-proof correction", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      headSha: SHA,
      executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS,
    });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    let clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    // The publication's own proof CONTRADICTS the frozen failure conclusion.
    db.raw
      .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", 96)), journalId);
    const confirmedAt = clock + 60_000;
    const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(
        db as never,
        journalId,
        proofLease,
        {
          publicationId: journalId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 3,
          commentId: 9001,
          bodySha256: "a".repeat(64),
          confirmedMs: confirmedAt,
        },
        { atMs: confirmedAt },
      ),
    ).toBe(true);
    seedDebt(db, "comment:9001", {
      cause: "link-failed",
      checkAttemptId: attemptId,
      publicationId: journalId,
    });
    // The debt was recorded before this fixture's clock; make it due.
    db.raw
      .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = 'comment:9001'")
      .run(CLAIM_AT);
    clock = confirmedAt + 1_000;

    // First pass: the proof read faults. That is "undetermined", not "nothing
    // to correct": the debt must stay.
    await run(withFailingReads(db, /SELECT proof_json FROM review_publications/), {
      now: () => clock,
      credentials: maybeCreate(db),
    });
    let debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.alert).toContain("could not decide");

    // Replay: the same linked terminal row is resumed and the correction is
    // actually sent from the proof. The faulted pass moved the due time, so
    // the replay runs later with the debt due again.
    db.raw
      .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = 'comment:9001'")
      .run(clock);
    // Replay: the same linked terminal row is resumed and the correction is
    // actually sent from the proof.
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => clock,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }),
            };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
    expect(checkRowsForHead(db)).toHaveLength(1);
  });

  test("a contradictory proof with an unavailable App keeps the debt and corrects after recovery", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      headSha: SHA,
      executionDeadlineMs: CLAIM_AT + CHECK_LEASE_MS,
    });
    const attemptId = attempt.identity.attemptId;
    await attachProvenRun(db, attemptId, lease, CLAIM_AT + 1);
    const journalId = seedJournal(db, SCOPE, SHA, "sending", CLAIM_AT + 500);
    let clock = CLAIM_AT + 1_000;
    const lifecycle = terminalizeHarness(db, () => clock, []);
    await lifecycle.terminalize({
      handle: { attemptId, scope: SCOPE, githubAppId: NUMERIC_APP, headSha: SHA, lease },
      publicationId: journalId,
      outcome: "publication-unknown",
    });
    db.raw
      .prepare(`UPDATE review_publications SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify(reviewPayload(SCOPE, SHA, "ship it", 96)), journalId);
    const confirmedAt = clock + 60_000;
    const proofLease = await claimPublication(db as never, journalId, "proof-lane", confirmedAt, "sending");
    if (proofLease === null) throw new Error("fixture: the proof claim was refused");
    expect(
      await recordPublicationProof(
        db as never,
        journalId,
        proofLease,
        {
          publicationId: journalId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 3,
          commentId: 9001,
          bodySha256: "a".repeat(64),
          confirmedMs: confirmedAt,
        },
        { atMs: confirmedAt },
      ),
    ).toBe(true);
    seedDebt(db, "comment:9001", {
      cause: "link-failed",
      checkAttemptId: attemptId,
      publicationId: journalId,
    });
    db.raw
      .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = 'comment:9001'")
      .run(CLAIM_AT);
    // The App cannot act: proof is readable, but no conclusion is decided.
    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = ?").run(SCOPE.appId);
    clock = confirmedAt + 1_000;
    await run(db, { now: () => clock, credentials: maybeCreate(db) });
    let debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.alert).toContain("could not decide");

    // Recovery: the App is usable again; the same row corrects from the proof.
    db.raw.prepare("UPDATE github_apps SET status = 'active' WHERE id = ?").run(SCOPE.appId);
    const replayAt = clock + 120_000;
    db.raw
      .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = 'comment:9001'")
      .run(clock);
    const pushed: CheckConclusion[] = [];
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => replayAt,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            pushed.push(conclusion);
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: conclusion.desired, summary: conclusion.summary }),
            };
          },
        }),
      });
    } finally {
      fetchStub.restore();
    }
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.desired).toBe("success");
    debt = debtRow(db);
    expect(debt.resolved_ms).not.toBeNull();
  });

  test("a terminal Check whose head cannot be proven keeps the debt visible and blocked", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const otherHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const { attempt, lease } = await claim(db, {
      headSha: otherHead,
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    db.raw.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").run(T0 + 2, attempt.identity.attemptId);
    seedDebt(db, "comment:9001", { checkAttemptId: attempt.identity.attemptId });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.alert).toContain("operator action required");
    expect(debt.attempts).toBe(1);
    expect(
      db.raw
        .query("SELECT publication_id FROM review_checks WHERE id = ?")
        .get(attempt.identity.attemptId),
    ).toEqual({ publication_id: null });
  });

  test("a null-head obligation with no watermark stays due and creates nothing", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db, "comment:9001", {
      cause: "head-unresolved",
      publicationId: null,
      headSha: null,
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    expect(checkRowsForHead(db)).toHaveLength(0);
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.alert).toContain("settled before its head was knowable");
    expect(debt.attempts).toBe(1);
  });

  test("a store-fault re-arm is executed even when a terminal Check is linked", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    db.raw.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").run(T0 + 2, attempt.identity.attemptId);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    seedDebt(db, "comment:9001", {
      cause: "store-fault",
      checkAttemptId: attempt.identity.attemptId,
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    // The trigger action retry ran first and is persisted by the re-arm audit...
    expect(
      db.raw
        .query("SELECT outcome, reason FROM review_publication_trigger_actions WHERE publication_id = 'pub-owed'")
        .all(),
    ).toEqual([{ outcome: "armed", reason: "admitted" }]);
    // ...and the Check side accepts that exact terminal row as this trigger's answer.
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.terminal_ms).toBe(T0 + 2);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect(debtRow(db).check_attempt_id).toBe(attempt.identity.attemptId);
  });

  test("a throwing store-fault retry keeps the action debt and never resolves through an active Check", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    // Keep the faithful lane off this row so only the debt lane can touch it.
    db.raw.prepare("UPDATE review_checks SET next_attempt_ms = ? WHERE id = ?").run(T0 + 10_000_000, attempt.identity.attemptId);
    seedDebt(db, "comment:9001", {
      cause: "store-fault",
      checkAttemptId: attempt.identity.attemptId,
    });
    await run(withFailingReads(db, /review_publication_trigger_actions/), {
      now: () => T0,
      credentials: maybeCreate(db),
    });
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.cause).toBe("store-fault");
    expect(debt.attempts).toBe(1);
    expect(debt.alert).toContain("retry failed");
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.terminal_ms).toBeNull();
    expect(rows[0]!.publication_id).toBe("pub-owed");
  });

  test("a throwing store-fault retry never mints the owed Check", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db, "comment:9001", { cause: "store-fault" });
    await run(withFailingReads(db, /review_publication_trigger_actions/), {
      now: () => T0,
      credentials: maybeCreate(db),
    });
    expect(checkRowsForHead(db)).toHaveLength(0);
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.cause).toBe("store-fault");
    expect(debt.attempts).toBe(1);
    expect(debt.alert).toContain("retry failed");
  });

  test("an unavailable credential keeps the debt due and never creates a second Check", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db);
    const credentials = scriptedCredentials(
      db,
      {},
      undefined,
      { ...SCOPE, appId: "99999999-9999-9999-9999-999999999999" },
    );
    await run(db, { now: () => T0, credentials });
    expect(linkedCheck(db)).toHaveLength(0);
    const debt = debtRow(db);
    expect(debt.resolved_ms).toBeNull();
    expect(debt.attempts).toBe(1);
    expect(debt.alert).toContain("no Check created yet");
  });
  test("QC3-04 a saturated ordinary batch cannot starve the owed debt lane", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    // Ordinary work due first, each row far more expensive than one debt.
    await claim(db);
    await claim(db, { headSha: "b".repeat(40) });
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.row_max_requests", "6"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    const credentials = scriptedCredentials(db, {
      requestsPerCall: 3,
      begin: async (identity) => ({
        kind: "ready" as const,
        remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
      }),
      fetch: async (identity) => ({
        kind: "found" as const,
        remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
      }),
    });
    await run(db, { now: () => T0, credentials });
    // The ordinary lane may only spend what it can spare above the debt floor,
    // so the due debt is still minted when ordinary work is busy.
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect(linkedCheck(db)).toHaveLength(1);
  });

  test("QC3-04 an unfunded network debt does not hide a locally settleable debt behind it", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    // 9001 needs GitHub; 9002 already owns a terminal Check and needs no request.
    seedDebt(db, "comment:9001");
    const { attempt, lease } = await claim(db, {
      triggeredBy: "issue_comment",
      action: "opened",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    await attachCheckRunId(db, attempt.identity.attemptId, lease, 4242, T0 + 1);
    db.raw.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").run(T0 + 2, attempt.identity.attemptId);
    linkPublication(db, attempt.identity.attemptId, "pub-owed");
    seedDebt(db, "comment:9002", { checkAttemptId: attempt.identity.attemptId });
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
      .run("platform.reconcile.check.max_requests", String(RECONCILE_LIMITS.checkMaxRequests.min));
    // The credential probe spends the round: the first debt's next request is
    // refused, which must not end the batch.
    const costly: CheckCredentialFactory = async (input) => {
      for (let index = 0; index < 5; index += 1) await input.transport.fetchImpl("https://api.github.com/app");
      return scriptedCredentials(db, agreeingScript(db))(input);
    };
    await run(db, { now: () => T0, credentials: costly });
    const rows = db.raw
      .prepare("SELECT trigger_id, resolved_ms FROM check_recovery_owed ORDER BY trigger_id")
      .all() as Array<{ trigger_id: string; resolved_ms: number | null }>;
    const network = rows.find((row) => row.trigger_id === "comment:9001")!;
    const local = rows.find((row) => row.trigger_id === "comment:9002")!;
    expect(network.resolved_ms).toBeNull();
    expect(local.resolved_ms).not.toBeNull();
  });
  test("QC3-04 an ordinary request's timeout is clamped to the owed lane's reserved window", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    await claim(db);
    const roundMs = 6_000;
    const settings = {
      ...RECONCILE_DEFAULTS,
      checkMaxRequests: 12,
      checkPerRequestMs: 500,
      checkRunBudgetMs: roundMs,
    };
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "6000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    const reserve = checkOwedLaneReserve(settings);
    expect(reserve).toEqual({ requests: 5, ms: 2_500 });

    // Controlled clock: the first ordinary request ends inside the round but
    // leaves only 100ms before the owed lane's reserved window. The request
    // timeout must be clamped to that boundary, never the full per-request cap.
    let clock = T0;
    let calls = 0;
    let measuredDeadline: number | undefined;
    const aborts: boolean[] = [];
    // The registered abort deadline IS the subject: wall-clock elapsed time
    // only measures event-loop latency on the runner, never the clamp.
    const realTimeout = AbortSignal.timeout;
    const registered: number[] = [];
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) => {
      registered.push(ms);
      return realTimeout.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout);
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        // Leave only 100ms before the owed lane's reserved window opens.
        clock = T0 + roundMs - reserve.ms - 100;
        return new Response("{}", { status: 200 });
      }
      if (calls > 2) throw new Error("request refused after the measured one");
      // buildTransport registers the request's timeout immediately before this
      // stub runs, so the last recorded value is this request's deadline.
      measuredDeadline = registered.at(-1);
      const signal = init?.signal;
      const { promise, reject } = Promise.withResolvers<Response>();
      const fail = () => {
        aborts.push(true);
        reject(new Error("aborted"));
      };
      if (signal == null || signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
      return await promise;
    }) as unknown as typeof fetch;

    try {
      await run(db, {
        now: () => clock,
        fetchImpl,
        credentials: scriptedCredentials(db, agreeingScript(db)),
      });
    } finally {
      timeoutSpy.mockRestore();
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(aborts).toHaveLength(1);
    // 500ms would mean the ordinary request walked into the owed lane's time.
    expect(measuredDeadline).toBe(100);
    expect(registered.every((ms) => ms <= 500)).toBe(true);
  });
  test("QC3-04 the minimum legal round alternates lanes so neither side starves", async () => {
    const db = seededDb();
    // A persistent backlog (heads/publications still unknowable, so every owed
    // pass records attempts and spends no network) plus two pending ordinary
    // Checks: with a fixed service order one side starves forever. Six debts
    // keep at least one due across the four passes (per-debt backoff grows).
    for (let index = 0; index < 8; index += 1) {
      const triggerId = `comment:90${String(index + 1).padStart(2, "0")}`;
      seedDebt(db, triggerId, { headSha: null, publicationId: null });
      // Stagger them so at least one debt is due on EVERY pass: a fixed
      // service order would then reserve the round for owed forever.
      db.raw
        .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = ?")
        .run(T0 - 1_000 + index * 60_000, triggerId);
    }
    await claim(db);
    await claim(db, { headSha: "b".repeat(40) });
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", String(RECONCILE_LIMITS.checkMaxRequests.min)],
      ["platform.reconcile.check.row_max_requests", String(RECONCILE_LIMITS.checkRowMaxRequests.min)],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    // The legal minimum cannot fund a cold row AND a debt in one pass.
    expect(checkOwedLaneReserve({
      ...RECONCILE_DEFAULTS, checkMaxRequests: 6, checkRowMaxRequests: 6,
      checkPerRequestMs: 500, checkRunBudgetMs: 3_000,
    })).toEqual({ requests: 5, ms: 2_500 });
    expect(checkLanesMustRotate({ ...RECONCILE_DEFAULTS, checkMaxRequests: 6 })).toBe(true);
    // A full time share (no ordinary window at all) must rotate too.
    expect(checkLanesMustRotate({
      ...RECONCILE_DEFAULTS, checkMaxRequests: 100, checkPerRequestMs: 1_000, checkRunBudgetMs: 3_000,
    })).toBe(true);
    expect(checkLanesMustRotate({ ...RECONCILE_DEFAULTS, checkMaxRequests: 12 })).toBe(false);

    const credentials = scriptedCredentials(db, agreeingScript(db));
    const summaries: CheckReconcileSummary[] = [];
    for (const at of [T0, T0 + 60_000, T0 + 120_000, T0 + 180_000]) {
      summaries.push(await run(db, { now: () => at, credentials }));
    }
    const completed = summaries.reduce((total, summary) => total + summary.completed, 0);
    // Ordinary work completed a Check, and owed passes kept recording attempts.
    expect(completed).toBeGreaterThanOrEqual(1);
    const owedAttempts = (db.raw
      .prepare("SELECT SUM(attempts) AS total FROM check_recovery_owed")
      .get() as { total: number | null }).total ?? 0;
    expect(owedAttempts).toBeGreaterThanOrEqual(2);
    expect(debtRow(db, "comment:9001").resolved_ms).toBeNull();
  });

  test("QC3-04 ordinary local work hands the pass to the debt lane before its window opens", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    // Ordinary work on APP_B; the debt belongs to APP, so the fake clock can
    // advance for ordinary work only.
    await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B });
    await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B, headSha: "b".repeat(40) });
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    let ordinaryCalls = 0;
    const credentials: CheckCredentialFactory = async (input) => {
      if (input.scope.appId === APP_B) {
        ordinaryCalls += 1;
        // One ordinary row's local work already crosses the debt's window.
        clock += 1_600;
      }
      return scriptedCredentials(db, agreeingScript(db))(input);
    };
    const summary = await run(db, { now: () => clock, credentials });
    // The row list is cut at the debt's window: the SECOND ordinary row was
    // never examined, so its local work could not eat the debt's time.
    expect(ordinaryCalls).toBe(1);
    expect(summary.examined).toBe(1);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect(linkedCheck(db)).toHaveLength(1);
  });
  test("QC3-04 a full time share puts owed first, before any ordinary prologue", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    await claim(db);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "100"],
      ["platform.reconcile.check.per_request_ms", "1000"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    // The debt's time share is the WHOLE run: any ordinary prologue step before
    // it (cleanup, batch SELECT) would spend the debt's only window. Simulate
    // that step taking the full round.
    let clock = T0;
    let prologueQueries = 0;
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("SELECT * FROM review_checks") && sql.includes("terminal_ms IS NOT NULL")) {
          prologueQueries += 1;
          clock += 3_000;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    // Owed owned the whole pass: its debt was admitted and NO ordinary
    // prologue (that would have spent the only window) ever ran.
    expect(prologueQueries).toBe(0);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect(linkedCheck(db)).toHaveLength(1);
  });

  test("QC3-04 a re-enable that overruns the ordinary window still leaves the debt its share", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    await claim(db);
    const bad = await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B });
    await suspendCheckRecovery(
      db,
      { appId: SCOPE_B.appId, installationId: SCOPE_B.installationId },
      checkSuspensionReason("decrypt-failed", "credential decrypt failed"),
      T0,
    );
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    let probeAdvanced = false;
    // The ordinary prologue's batch SELECT alone would cross the debt window.
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("SELECT * FROM review_checks") && sql.includes("terminal_ms IS NOT NULL")) clock += 3_000;
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];
    const credentials: CheckCredentialFactory = async (input) => {
      if (!probeAdvanced && input.scope.appId === SCOPE_B.appId) {
        probeAdvanced = true;
        // The re-enable probe's own work overruns the ordinary window.
        clock += 2_000;
      }
      return scriptedCredentials(db, agreeingScript(db))(input);
    };

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials },
    );
    expect(probeAdvanced).toBe(true);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    // The suspended row is still a Check, not a completed one.
    expect((db.raw.prepare("SELECT recovery_state FROM review_checks WHERE id = ?").get(bad.attempt.identity.attemptId) as { recovery_state: string }).recovery_state)
      .not.toBe("done");
  });

  test("QC3-04 a full time share still rotates whole passes between owed and ordinary", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    // Four creatable debts, staggered one pass apart, keep owed due every pass.
    for (let index = 0; index < 4; index += 1) {
      const triggerId = `comment:91${String(index + 1).padStart(2, "0")}`;
      seedDebt(db, triggerId);
      db.raw
        .prepare("UPDATE check_recovery_owed SET next_attempt_ms = ? WHERE trigger_id = ?")
        .run(T0 - 1_000 + index * 60_000, triggerId);
    }
    await claim(db);
    await claim(db, { headSha: "b".repeat(40) });
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "100"],
      ["platform.reconcile.check.per_request_ms", "1000"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    // The debt's time share is the WHOLE run: each pass belongs to one lane,
    // and the durable cursor must give ordinary a full pass every other time.
    expect(checkLanesMustRotate({
      ...RECONCILE_DEFAULTS, checkMaxRequests: 100, checkPerRequestMs: 1_000, checkRunBudgetMs: 3_000,
    })).toBe(true);
    const credentials = scriptedCredentials(db, agreeingScript(db));
    const summaries: CheckReconcileSummary[] = [];
    for (const at of [T0, T0 + 60_000, T0 + 120_000, T0 + 180_000]) {
      summaries.push(await run(db, { now: () => at, credentials }));
    }
    const completed = summaries.reduce((total, summary) => total + summary.completed, 0);
    const resolvedDebts = (db.raw
      .prepare("SELECT COUNT(*) AS n FROM check_recovery_owed WHERE resolved_ms IS NOT NULL")
      .get() as { n: number }).n;
    expect(completed).toBeGreaterThanOrEqual(1);
    expect(resolvedDebts).toBeGreaterThanOrEqual(2);
    // Pass 1 owed, pass 2 ordinary, pass 3 owed, pass 4 ordinary.
    expect(
      (db.raw.prepare("SELECT last_lane FROM check_lane_rotation WHERE id = 1").get() as { last_lane: string }).last_lane,
    ).toBe("ordinary");
  });

  test("QC3-04 the re-enable candidate loop stops at the debt window", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const thirdApp = "dddddddd-1111-2222-3333-444444444444";
    seedApp(db, thirdApp, 1003, { installationId: 789 });
    const second = await claim(db, { scope: SCOPE_B, githubAppId: NUMERIC_APP_B });
    const third = await claim(db, { scope: { ...SCOPE_B, appId: thirdApp, installationId: 789 }, githubAppId: 1003 });
    for (const pair of [
      { appId: SCOPE_B.appId, installationId: SCOPE_B.installationId },
      { appId: thirdApp, installationId: 789 },
    ]) {
      await suspendCheckRecovery(db, pair, checkSuspensionReason("decrypt-failed", "credential decrypt failed"), T0);
    }
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    let routingReads = 0;
    // The candidate loop's per-pair routing read is LOCAL work: the debt window
    // is the only thing that can stop it, and it must.
    const dbProxy = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (sql.includes("FROM github_app_installations")) {
          const bind = statement.bind.bind(statement);
          statement.bind = (...args: unknown[]) => {
            if (args[0] === SCOPE_B.appId || args[0] === thirdApp) {
              routingReads += 1;
              clock += 2_000;
            }
            return bind(...args);
          };
        }
        return statement;
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    // The first pair's routing read crossed the window; the second was never
    // read and the debt still got its reserved share.
    expect(routingReads).toBe(1);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    expect((db.raw.prepare("SELECT recovery_state FROM review_checks WHERE id = ?").get(second.attempt.identity.attemptId) as { recovery_state: string }).recovery_state)
      .toBe("suspended");
    expect((db.raw.prepare("SELECT recovery_state FROM review_checks WHERE id = ?").get(third.attempt.identity.attemptId) as { recovery_state: string }).recovery_state)
      .toBe("suspended");
  });
  test("QC3-04 an ordinary row stops at each stage once the debt window opens", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    // A live-work row (execution window open) released to recovery: the probe
    // finds the staged publication and the row would defer on it.
    const runAt = T0 + 120_000;
    const { attempt, lease } = await claim(db, { executionDeadlineMs: T0 + 900_000 });
    await releaseCheckClaim(db, attempt.identity.attemptId, lease, T0);
    // Released live work needs its own due time to re-enter the selector while
    // its execution window is still open.
    db.raw.prepare("UPDATE review_checks SET next_attempt_ms = ? WHERE id = ?")
      .run(T0 + 1, attempt.identity.attemptId);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = runAt;
    let probes = 0;
    let proofReads = 0;
    // Stage 1 (publication probe) crosses the debt window; stage 2 (proof
    // read) would spend the whole remaining round.
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("has_proof FROM review_publications")) {
          probes += 1;
          clock = runAt + 600;
        }
        if (sql.includes("SELECT proof_json FROM review_publications")) {
          proofReads += 1;
          clock += 3_000;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    const before = await rawRow(db, attempt.identity.attemptId);
    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    // The probe itself ran, then the ordinary phase yielded BEFORE the proof
    // read (and before any claim/mutation) so the debt kept its share.
    expect(probes).toBe(1);
    expect(proofReads).toBe(0);
    expect(debtRow(db).resolved_ms).not.toBeNull();
    const row = await rawRow(db, attempt.identity.attemptId);
    // No claim, no attempt and no deferral: the row is exactly as it was.
    expect(row.attempts).toBe(before.attempts);
    expect(row.holder).toBe(before.holder);
    expect(row.next_attempt_ms).toBe(before.next_attempt_ms);
  });
  test("QC3-04 the first read after a claim yields instead of reading on", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const { attempt } = await claim(db, { headSha: "b".repeat(40) });
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    let ownershipReads = 0;
    let checkReads = 0;
    let proofReads = 0;
    // The FIRST read after the claim crosses the debt window: nothing after it
    // may run, and the claim is left to expire (no deferral, no extension).
    const dbProxy = {
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (sql.includes("AND holder = ?") && sql.includes("AND lease_until_ms > ?")) {
          const bind = statement.bind.bind(statement);
          statement.bind = (...args: unknown[]) => {
            if (args[0] === attempt.identity.attemptId && ownershipReads === 0) {
              ownershipReads += 1;
              clock = T0 + 600;
            }
            return bind(...args);
          };
        }
        if (sql.trim() === "SELECT * FROM review_checks WHERE id = ?") {
          const bind = statement.bind.bind(statement);
          statement.bind = (...args: unknown[]) => {
            if (args[0] === attempt.identity.attemptId) checkReads += 1;
            return bind(...args);
          };
        }
        if (sql.includes("SELECT proof_json FROM review_publications")) proofReads += 1;
        return statement;
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    expect(ownershipReads).toBe(1);
    expect(checkReads).toBe(0);
    expect(proofReads).toBe(0);
    // The claim is not deferred or extended; it simply expires.
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.next_attempt_ms).toBeNull();
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });
  test("QC3-04 stop evidence past the window leaves the intent unfrozen", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const { attempt } = await claim(db);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    const before = await rawRow(db, attempt.identity.attemptId);
    let clock = T0;
    let stopReads = 0;
    // The stop-evidence read is the last read the ordinary pass may start: it
    // crosses the debt window, so nothing may freeze after it.
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("AS launches") && sql.includes("AS leaf_type")) {
          stopReads += 1;
          clock = T0 + 600;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    expect(stopReads).toBe(1);
    const row = await rawRow(db, attempt.identity.attemptId);
    // Nothing was frozen, deferred or rewritten: the intent is still open and
    // the claim is left to expire for a later pass.
    expect(row.desired).toBe("in_progress");
    // The claim's own stamp is the last write; no freeze landed after it.
    expect(row.updated_ms).toBe(T0);
    expect(row.next_attempt_ms).toBe(before.next_attempt_ms);
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });
  test("QC3-04 a reopened correction past the window starts no further read", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const { attempt } = await claim(db, { headSha: "b".repeat(40) });
    const proof = proofFor(attempt.identity);
    seedPublication(db, attempt.identity.scope, attempt.identity.headSha, proof);
    db.raw
      .prepare(
        `UPDATE review_checks
            SET terminal_ms = ?, recovery_state = 'remote-unconfirmed',
                desired = 'failure', observed = 'failure', publication_id = ?
          WHERE id = ?`,
      )
      .run(T0 - 1_000, proof.publicationId, attempt.identity.attemptId);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    let checkReads = 0;
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("SET terminal_ms = NULL")) clock = T0 + 600;
        const statement = db.prepare(sql);
        if (sql.trim() === "SELECT * FROM review_checks WHERE id = ?") {
          const bind = statement.bind.bind(statement);
          statement.bind = (...args: unknown[]) => {
            if (args[0] === attempt.identity.attemptId) checkReads += 1;
            return bind(...args);
          };
        }
        return statement;
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    // The reopen CAS is the last step: its re-read never starts.
    expect((await rawRow(db, attempt.identity.attemptId)).terminal_ms).toBeNull();
    expect(checkReads).toBe(0);
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });

  test("QC3-04 dropping a moved correction past the window does not also release", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const { attempt } = await claim(db);
    db.raw
      .prepare(
        `UPDATE review_checks
            SET correction_generation = generation, correction_desired = 'success',
                correction_dispatched_ms = ?
          WHERE id = ?`,
      )
      .run(T0 - 1_000, attempt.identity.attemptId);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("correction_desired = NULL")) clock = T0 + 600;
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    // The drop landed (recoverable), the extra release did not: the claim is
    // left to expire instead of being written again.
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.correction_desired).toBeNull();
    expect(row.holder).toBe("check-reconcile");
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });

  test("QC3-04 an undetermined replacement past the window does not release", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedWatermark(db);
    seedDebt(db);
    const { attempt } = await claim(db);
    db.raw
      .prepare(
        `UPDATE review_checks
            SET correction_generation = generation, correction_desired = 'success',
                correction_dispatched_ms = NULL
          WHERE id = ?`,
      )
      .run(attempt.identity.attemptId);
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", "12"],
      ["platform.reconcile.check.per_request_ms", "500"],
      ["platform.reconcile.check.run_budget_ms", "3000"],
    ] as const) {
      db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')").run(key, value);
    }
    let clock = T0;
    const dbProxy = {
      prepare: (sql: string) => {
        if (sql.includes("correction_desired = ?")) {
          // The CAS loses AND the window opens: the outcome stays undetermined.
          clock = T0 + 600;
          const stub = {
            bind: () => stub,
            run: async () => ({ meta: { changes: 0 }, results: [] }),
          };
          return stub as never;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as ScheduledEnv["DB"];

    await reconcileReviewChecks(
      { ...asEnv(db), DB: dbProxy },
      { log: SILENT_LOG, now: () => clock, credentials: scriptedCredentials(db, agreeingScript(db)) },
    );
    const row = await rawRow(db, attempt.identity.attemptId);
    expect(row.correction_desired).toBe("success");
    expect(row.holder).toBe("check-reconcile");
    expect(debtRow(db).resolved_ms).not.toBeNull();
  });

  test("a recovered manual-rerun Check keeps its #manual:<rerun_request_id> attempt key", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db, "manual:req-1", {
      cause: "link-failed",
      triggeredBy: "manual_rerun",
      action: "manual_rerun",
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempt_key.endsWith("#manual:req-1")).toBe(true);
    const debt = debtRow(db, "manual:req-1");
    expect(debt.resolved_ms).not.toBeNull();
    expect(debt.check_attempt_id).toBe(rows[0]!.id);
  });

  test("two distinct manual reruns on the same head recover with distinct attempt keys", async () => {
    const db = seededDb();
    seedPublicationWithoutProof(db);
    seedDebt(db, "manual:req-1", {
      cause: "link-failed",
      triggeredBy: "manual_rerun",
      action: "manual_rerun",
    });
    seedDebt(db, "manual:req-2", {
      cause: "link-failed",
      triggeredBy: "manual_rerun",
      action: "manual_rerun",
    });
    await run(db, { now: () => T0, credentials: maybeCreate(db) });
    const rows = checkRowsForHead(db);
    expect(rows).toHaveLength(2);
    const keys = rows.map((row) => row.attempt_key);
    expect(new Set(keys).size).toBe(2);
    expect(keys.filter((key) => key.endsWith("#manual:req-1"))).toHaveLength(1);
    expect(keys.filter((key) => key.endsWith("#manual:req-2"))).toHaveLength(1);
    expect(debtRow(db, "manual:req-1").resolved_ms).not.toBeNull();
    expect(debtRow(db, "manual:req-2").resolved_ms).not.toBeNull();
    expect(debtRow(db, "manual:req-1").check_attempt_id).not.toBe(debtRow(db, "manual:req-2").check_attempt_id);
  });
});

describe("the frozen input-refused category survives recovery", () => {
  test("a deferred re-send delivers the same category and the approved sentence", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db, {
      nowMs: T0,
      holder: "consumer:x",
      executionDeadlineMs: T0 + 900_000,
    });
    const attemptId = attempt.identity.attemptId;
    // The live settlement's freeze: the intent, its approved text and the
    // category land in ONE fenced write; the send is still owed.
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        {
          desired: "failure",
          title: CHECK_NAME,
          summary: TERMINAL_FAILURE_TEXT["input-refused"],
          failureStatus: "input-refused",
        },
        null,
        T0,
      ),
    ).toBe(true);
    // Hand the row to recovery exactly as a lapsed live lease does.
    db.raw.prepare("UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?").run(attemptId);

    let delivered: { status?: string | null; summary: string } | null = null;
    const fetchStub = stubFetch();
    try {
      // Before its deadline a frozen failure waits for a publication proof, so
      // the re-send is the post-deadline pass — the same instant the live lease
      // would have lapsed.
      const summary = await run(db, {
        now: () => T0 + 900_001,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          // The remote run is still open, so the frozen conclusion must be SENT.
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            delivered = { status: conclusion.failureStatus, summary: conclusion.summary };
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }),
            };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      fetchStub.restore();
    }

    // The assignment happens inside the transport callback, so read it through
    // a widening cast rather than the narrowed initialiser.
    const seen = delivered as { status?: string | null; summary: string } | null;
    expect(seen).toEqual({
      status: "input-refused",
      summary: TERMINAL_FAILURE_TEXT["input-refused"],
    });
    const row = await rawRow(db, attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("input-refused");
    expect(row.desired_summary).toBe(TERMINAL_FAILURE_TEXT["input-refused"]);
    expect(row.observed).toBe("failure");
    // A FROZEN refusal is classified before the proof wait: no generic
    // publication-deadline unconfirmed diagnostic is emitted for it.
    expect(checkFactsOf(db).filter((fact) => fact.outcome === "unconfirmed")).toHaveLength(0);
    // A matched remote completion PROVES the frozen conclusion on every pass,
    // including this re-send of an intent frozen by an earlier host.
    const concluded = checkFactsOf(db).filter((fact) => fact.outcome === "concluded");
    expect(concluded).toEqual([
      expect.objectContaining({ failure_status: "input-refused", conclusion_unproven: false }),
    ]);
  });
});

describe("a dead instance's input refusal is concluded from its own durable fact", () => {
  /** The refusal pair, as the prepare's atomic batch commits it. */
  async function recordRefusalPair(db: TestD1, attemptId: string, headSha = SHA): Promise<void> {
    await db.batch([
      inputRefusalStatement(db, {
        attemptId,
        refusal: { code: "review.input.oversized", headSha, bytes: 2_048, limit: 1_024, sections: ["diffText"] },
        nowMs: T0,
      }),
      requiredClassifiedEventStatement(db, {
        source: "workflow",
        event: "workflow_review_classified",
        attempt_id: attemptId,
        workflow_instance: attemptId,
        phase: "prepare",
        outcome: "refused",
        error_code: "review.input.oversized",
        data: { class: "adoption_input_overflow", max_bytes: 1_024, required_bytes: 2_048, overflow_sections: ["diffText"] },
      }),
    ] as never);
  }

  test("a live consumer lease is never stolen; recovery delivers input-refused on the SAME Check", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, holder: "consumer:x", executionDeadlineMs: T0 + 900_000 });
    const attemptId = attempt.identity.attemptId;
    // The pair a live prepare freezes, and the attempt's own handoff carrier.
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, T0, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-refusal', ?, '{}', 'created', ?, ?)`,
      )
      .run(attemptId, T0, T0);
    await recordRefusalPair(db, attemptId);

    // Pass 1, while the consumer's lease is still live: nothing is sent and the
    // row keeps its holder and its open intent.
    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "network" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    const live = await rawRow(db, attemptId);
    expect(live.holder).toBe("consumer:x");
    expect(live.desired).toBe("in_progress");
    expect(live.terminal_failure_status).toBeNull();

    // Pass 2, after the frozen deadline: the same Check is concluded from the
    // typed fact alone — no publication, no stop fact, no second Check row.
    let delivered: { status?: string | null; summary: string } | null = null;
    const secondStub = stubFetch();
    try {
      const summary = await run(db, {
        now: () => T0 + 900_001,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async (identity) => ({
            kind: "ready",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          fetch: async (identity) => ({
            kind: "found",
            remote: remoteFor(identity, { status: "in_progress", conclusion: null }),
          }),
          complete: async (identity, _id, conclusion) => {
            delivered = { status: conclusion.failureStatus, summary: conclusion.summary };
            return {
              kind: "completed",
              remote: remoteFor(identity, { conclusion: "failure", summary: conclusion.summary }),
            };
          },
        }),
      });
      expect(summary.completed).toBe(1);
    } finally {
      secondStub.restore();
    }

    const seen = delivered as { status?: string | null; summary: string } | null;
    expect(seen).toEqual({
      status: "input-refused",
      summary: TERMINAL_FAILURE_TEXT["input-refused"],
    });
    const done = await rawRow(db, attemptId);
    expect(done.desired).toBe("failure");
    expect(done.terminal_failure_status).toBe("input-refused");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_checks").get()).toEqual({ n: 1 });

    // The operator diagnostic states the ACTUAL conclusion: a matched remote
    // completion proves a refusal derived from its own durable fact.
    const concluded = checkFactsOf(db).filter((fact) => fact.outcome === "concluded");
    expect(concluded).toEqual([
      expect.objectContaining({
        attempt_id: attemptId,
        failure_status: "input-refused",
        conclusion_unproven: false,
      }),
    ]);
  });

  test("a derived refusal whose send is unavailable stays UNPROVEN", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, holder: "consumer:x", executionDeadlineMs: T0 + 900_000 });
    const attemptId = attempt.identity.attemptId;
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, T0, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-refusal-unavailable', ?, '{}', 'created', ?, ?)`,
      )
      .run(attemptId, T0, T0);
    await recordRefusalPair(db, attemptId);

    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0 + 900_001,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          // The transport never becomes available: nothing was confirmed.
          begin: async () => ({ kind: "unavailable", reason: "network" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }

    // The refusal is the CLASSIFICATION (the frozen intent carries it), while the
    // transport never confirmed anything: the row must stay unobserved and no
    // concluded fact may exist.
    const facts = checkFactsOf(db);
    expect(facts.filter((fact) => fact.outcome === "concluded")).toHaveLength(0);
    const row = await rawRow(db, attemptId);
    expect(row.desired).toBe("failure");
    expect(row.terminal_failure_status).toBe("input-refused");
    expect(row.observed).not.toBe("failure");
    expect(row.recovery_state).toBe("remote-unconfirmed");
  });

  test("half the pair never concludes input-refused", async () => {
    const db = seededDb();
    const { attempt } = await claim(db, { nowMs: T0, holder: "consumer:x", executionDeadlineMs: T0 + 900_000 });
    const attemptId = attempt.identity.attemptId;
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, T0, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-refusal-half', ?, '{}', 'created', ?, ?)`,
      )
      .run(attemptId, T0, T0);
    // Only the carrier: the required event has not committed.
    await db.batch([
      inputRefusalStatement(db, {
        attemptId,
        refusal: { code: "review.input.oversized", headSha: SHA, bytes: 2_048, limit: 1_024, sections: ["diffText"] },
        nowMs: T0,
      }),
    ] as never);

    const fetchStub = stubFetch();
    try {
      await run(db, {
        now: () => T0 + 900_001,
        credentials: scriptedCredentials(db, {
          adopt: async () => ({ kind: "absent" }),
          begin: async () => ({ kind: "unavailable", reason: "network" }),
        }),
      });
    } finally {
      fetchStub.restore();
    }
    // Whatever the generic lane does with an unreadable deadline, it must never
    // claim the refusal's category from half the pair.
    const half = await rawRow(db, attemptId);
    expect(half.terminal_failure_status).not.toBe("input-refused");
    expect(
      checkFactsOf(db).filter((fact) => fact.outcome === "concluded" && fact.failure_status === "input-refused"),
    ).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_checks").get()).toEqual({ n: 1 });
  });
});

describe("orphaned manual rerun claims in the Check reconciler pass", () => {
  test("a stuck claim with terminal D1 evidence is healed before its TTL expires", async () => {
    const db = seededDb();
    expect(
      await claimManualRerun(db, {
        id: "stuck-claim",
        appId: APP,
        targetId: `target-${APP}`,
        workspaceId: "default",
        installationId: SCOPE.installationId,
        owner: SCOPE.owner,
        repo: SCOPE.repo,
        prNumber: SCOPE.prNumber,
        headSha: SHA,
        requestedBy: "user-1",
        nowMs: T0,
        claimTtlMs: 60 * 60 * 1000,
      }),
    ).toEqual({ kind: "claimed", id: "stuck-claim" });
    db.raw
      .prepare(
        `INSERT INTO reviews
           (id, installation_id, owner, repo, pr_number, head_sha, verdict, rerun_request_id)
         VALUES (?, ?, ?, ?, ?, ?, 'ship it', ?)`,
      )
      .run("review-stuck", SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, "stuck-claim");

    const summary = await run(db, {
      now: () => T0 + 60_000,
      credentials: scriptedCredentials(db),
    });

    expect(summary.errors).toBe(0);
    expect((await findReviewRerunClaim(db, "stuck-claim"))?.state).toBe("completed");
  });

  test("a reconciler fault is non-fatal and logged during the pass", async () => {
    const db = seededDb();
    const warnings: Array<{ event: string; detail: string }> = [];
    const log = {
      warn: (fields: { event: string; detail: string }) => warnings.push(fields),
      info: () => {},
    };
    const failing = {
      prepare(sql: string) {
        if (sql.includes("review_rerun_claims")) throw new Error("claim store down");
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as TestD1;

    const summary = await run(failing, {
      now: () => T0,
      log,
      credentials: scriptedCredentials(db),
    });

    expect(summary.errors).toBe(0);
    expect(
      warnings.some(
        (warning) =>
          warning.event === "ops_check_manual_rerun_claims_failed" &&
          warning.detail.includes("claim store down"),
      ),
    ).toBe(true);
    expect(warnings.some((warning) => warning.event === "ops_check_reconcile_failed")).toBe(false);
  });

  async function seedExpiredManualClaim(db: TestD1): Promise<void> {
    expect(
      await claimManualRerun(db, {
        id: "claim-owed-reserve",
        appId: APP,
        targetId: `target-${APP}`,
        workspaceId: "default",
        installationId: SCOPE.installationId,
        owner: SCOPE.owner,
        repo: SCOPE.repo,
        prNumber: SCOPE.prNumber,
        headSha: SHA,
        requestedBy: "user-1",
        nowMs: T0 - 10_000,
        expiresMs: T0 - 5_000,
      }),
    ).toEqual({ kind: "claimed", id: "claim-owed-reserve" });
  }

  function seedOwedDebtRow(db: TestD1): void {
    db.raw
      .prepare(
        `INSERT INTO check_recovery_owed
           (id, publication_id, trigger_id, app_id, installation_id, owner, repo, pr_number,
            head_sha, triggered_by, action, cause, create_state, check_attempt_id, alert,
            attempts, next_attempt_ms, created_ms, updated_ms)
         VALUES ('owed-reserve-debt', NULL, 'comment:9101', ?, 123, 'acme', 'widgets', 42,
                 NULL, 'issue_comment', 'opened', 'no-adapter', 'not-sent', NULL,
                 'no Check could be created', 0, ?, ?, ?)`,
      )
      .run(APP, T0 - 1_000, T0 - 1_000, T0 - 1_000);
  }

  function setCheckRound(
    db: TestD1,
    values: { maxRequests: number; perRequestMs: number; runBudgetMs: number },
  ): void {
    for (const [key, value] of [
      ["platform.reconcile.check.max_requests", String(values.maxRequests)],
      ["platform.reconcile.check.per_request_ms", String(values.perRequestMs)],
      ["platform.reconcile.check.run_budget_ms", String(values.runBudgetMs)],
    ] as const) {
      db.raw
        .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
        .run(key, value);
    }
  }

  function seedRotationLane(db: TestD1, lane: "ordinary" | "owed"): void {
    db.raw
      .prepare(
        `INSERT INTO check_lane_rotation (id, last_lane) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_lane = excluded.last_lane`,
      )
      .run(lane);
  }

  /** Slow the claim page to `advanceTo` (epoch ms) as it is prepared. */
  function claimPageClockProxy(
    db: TestD1,
    clock: { now: number },
    advanceTo: number,
  ): { proxy: TestD1; claimReads: () => number } {
    let reads = 0;
    const proxy = {
      prepare(sql: string) {
        if (sql.includes("FROM review_rerun_claims") && sql.includes("WHERE state = 'active'")) {
          reads += 1;
          clock.now = advanceTo;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as TestD1;
    return { proxy, claimReads: () => reads };
  }

  test("reconcile keeps the owed lane's reserved time floor when a debt is due", async () => {
    const db = seededDb();
    await seedExpiredManualClaim(db);
    seedOwedDebtRow(db);
    // reserve = min(5 * 500, 6000) = 2500ms, leaving the reconcile 3500ms.
    setCheckRound(db, { maxRequests: 12, perRequestMs: 500, runBudgetMs: 6_000 });
    const clock = { now: T0 };
    const { proxy, claimReads } = claimPageClockProxy(db, clock, T0 + 3_500);

    await run(proxy, { now: () => clock.now, credentials: scriptedCredentials(db) });

    // The page read reaches the 3500ms boundary; with the reserve subtracted
    // the loop examines nothing and leaves the claim for the next pass.
    expect(claimReads()).toBe(1);
    expect((await findReviewRerunClaim(db, "claim-owed-reserve"))?.state).toBe("active");
  });

  test("reconcile keeps the full budget when no debt is due", async () => {
    const db = seededDb();
    await seedExpiredManualClaim(db);
    setCheckRound(db, { maxRequests: 12, perRequestMs: 500, runBudgetMs: 6_000 });
    const clock = { now: T0 };
    const { proxy, claimReads } = claimPageClockProxy(db, clock, T0 + 3_500);

    await run(proxy, { now: () => clock.now, credentials: scriptedCredentials(db) });

    // Without a debt the 3500ms point is still inside the 6000ms round.
    expect(claimReads()).toBe(1);
    expect((await findReviewRerunClaim(db, "claim-owed-reserve"))?.state).toBe("superseded");
  });

  test("reconcile does zero D1 work when the owed lane owns the whole clock", async () => {
    const db = seededDb();
    await seedExpiredManualClaim(db);
    seedOwedDebtRow(db);
    // reserve = min(5 * 1000, 3000) = 3000ms = the whole round; the cursor
    // `ordinary` makes this rotating pass owed-first.
    setCheckRound(db, { maxRequests: 100, perRequestMs: 1_000, runBudgetMs: 3_000 });
    seedRotationLane(db, "ordinary");
    let claimReads = 0;
    const proxy = {
      prepare(sql: string) {
        if (sql.includes("FROM review_rerun_claims") && sql.includes("WHERE state = 'active'")) {
          claimReads += 1;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as TestD1;

    await run(proxy, { now: () => T0, credentials: scriptedCredentials(db) });

    expect(claimReads).toBe(0);
    expect((await findReviewRerunClaim(db, "claim-owed-reserve"))?.state).toBe("active");
  });

  test("reconcile keeps the full budget when a rotating pass serves ordinary first", async () => {
    const db = seededDb();
    await seedExpiredManualClaim(db);
    seedOwedDebtRow(db);
    // reserve = 3000ms = the whole round, so rotation applies; the cursor `owed`
    // makes this pass ordinary-first, which owns the whole clock (reservedMs 0).
    setCheckRound(db, { maxRequests: 100, perRequestMs: 1_000, runBudgetMs: 3_000 });
    seedRotationLane(db, "owed");
    const clock = { now: T0 };
    const { proxy, claimReads } = claimPageClockProxy(db, clock, T0 + 1_000);

    await run(proxy, { now: () => clock.now, credentials: scriptedCredentials(db) });

    expect(claimReads()).toBe(1);
    expect((await findReviewRerunClaim(db, "claim-owed-reserve"))?.state).toBe("superseded");
  });

  test("a debt-probe failure still runs claim reconciliation and the ordinary lane", async () => {
    const db = seededDb();
    await seedExpiredManualClaim(db);
    const warnings: Array<{ event: string; detail: string }> = [];
    const log = {
      warn: (fields: { event: string; detail: string }) => warnings.push(fields),
      info: () => {},
    };
    let ordinaryQueries = 0;
    const failing = {
      prepare(sql: string) {
        if (sql.includes("FROM check_recovery_owed")) throw new Error("owed probe down");
        if (sql.includes("SELECT * FROM review_checks") && sql.includes("ORDER BY")) {
          ordinaryQueries += 1;
        }
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as TestD1;

    const summary = await run(failing, {
      now: () => T0,
      log,
      credentials: scriptedCredentials(db),
    });

    expect(summary.errors).toBe(0);
    expect(ordinaryQueries).toBeGreaterThan(0);
    expect((await findReviewRerunClaim(db, "claim-owed-reserve"))?.state).toBe("superseded");
    expect(warnings.some((warning) => warning.event === "ops_check_recovery_owed_probe_failed")).toBe(true);
  });
});

describe("production Check credentials details_url wiring", () => {
  test("passes deploymentMode with self-hosted fallback so configured public_origin reaches Check creation", async () => {
    const db = seededDb();
    const boxKey = Buffer.alloc(32, 7).toString("base64");
    const encrypted = await createSecretbox(boxKey).encryptSecret(
      await testAppPem(),
      `github_apps.private_key_enc:${APP}`,
    );
    db.raw.prepare("UPDATE github_apps SET private_key_enc = ? WHERE id = ?").run(encrypted, APP);
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES (?, 'https://reviews.example.com', '2026-12-27T00:00:00.000Z', 'operator')`,
      )
      .run(PUBLIC_ORIGIN_KEY);
    const createParams: Record<string, unknown>[] = [];
    const fetchImpl: CommenterFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/app") {
        return new Response(JSON.stringify({ id: NUMERIC_APP, slug: "checks-test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/access_tokens")) {
        return new Response(
          JSON.stringify({
            token: "ghs_test",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            repositories: [{ id: 1, name: SCOPE.repo }],
            permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write", checks: "write" },
            repository_selection: "selected",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/check-runs")) {
        const params = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        createParams.push(params);
        return new Response(
          JSON.stringify({
            id: 4242,
            name: CHECK_NAME,
            head_sha: params.head_sha,
            external_id: params.external_id,
            status: "queued",
            conclusion: null,
            app: { id: NUMERIC_APP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected request ${url}`);
    };
    const env: ScheduledEnv = { ...asEnv(db), DASHBOARD_ENCRYPTION_KEY: boxKey };
    const resolved = await productionCheckCredentials({
      db,
      env,
      scope: SCOPE,
      now: () => T0,
      transport: { boundMs: () => 5_000, fetchImpl },
    });
    expect(resolved.kind).toBe("ok");
    if (resolved.kind !== "ok") throw new Error(`expected ok credentials, got ${resolved.reason}`);

    const { attempt, lease } = await claim(db, { nowMs: T0, executionDeadlineMs: T0 + CHECK_LEASE_MS });
    const begun = await resolved.adapter.beginCheck({ identity: attempt.identity, lease });
    expect(begun.kind).toBe("ready");
    expect(createParams).toHaveLength(1);
    const detailsUrl = createParams[0]!.details_url;
    expect(detailsUrl).toBe(
      `https://reviews.example.com/dashboard/default/repos/target-${APP}` +
        `?tab=pull-requests&pr=${SCOPE.owner}/${SCOPE.repo}/${SCOPE.prNumber}`,
    );
    expect(String(detailsUrl)).not.toContain("rerun=1");
  });
});
