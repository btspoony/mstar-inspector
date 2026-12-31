import { readFileSync } from "node:fs";
import { RECONCILE_DEFAULTS, RECONCILE_LIMITS, RECONCILE_REQUEST_ESTIMATES } from "../../src/contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import type { MstarReviewFinding, MstarReviewV1 } from "@mstar-harness/engine/review-qc";
import { idemKey } from "../../src/contracts/idem";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import {
  authorizePublicationRepublish,
  claimPublication,
  claimPublicationRecovery,
  claimPublicationRepublish,
  markPublicationAdoptionCandidate,
  publicationEvidenceOf,
  recordPublicationAbsence,
  captureLineComments,
  PUBLICATION_LEASE_MS,
  listPublicationRecovery,
  listLineBatchRecovery,
  listResolutionRecovery,
  recordPublicationProof,
  readLineBatchState,
  recordLineDiscoveryFailure,
  resetLineDiscoveryFailures,
  findPublicationJournal,
  PUBLICATION_PROOF_WAIT_PHASES,
  stagePublication,
  suspendPublicationRecovery,
  suspendResolutionRecovery,
  type LifecycleRound,
  type LineIntent,
  type PublicationPayload,
  type PublicationProof,
  type VerifiedResolution,
} from "../../src/store/finding-lifecycle";
import { CHECK_LEASE_MS, claimAttempt, linkCheckPublication, releaseCheckClaim } from "../../src/store/review-checks";
import type { D1Like } from "../../src/store/types";
import {
  buildLineCommentBody,
  createReviewThreads,
  fetchThreadConversation,
  issueDigestOf,
  sha256Hex,
  threadDigestOf,
  type GraphqlOctokit,
} from "../../src/pipeline/review-threads";
import type { PublicationObservation, PublicationObservationEvidence } from "../../src/pipeline/publication-observation";
import {
  reconcileReviewLifecycle,
  type LifecycleReconcileDeps,
  type ReconcileReviewer,
  type ReconcileTransport,
  type ReviewerResolution,
} from "../../src/worker/lifecycle-reconcile";
import type { UpsertPlan } from "../../src/pipeline/comment";
import { createSecretbox } from "../../src/dashboard/secretbox";
import type { ScheduledEnv } from "../../src/worker/env";
import {
  createReviewCommenter,
  PreparedSendRejected,
  PublicationAuthorityUnavailable,
  PublicationDispatchDrift,
} from "../../src/pipeline/comment";
import { syncSplitPair, createMigratedTestD1, seedBot, seedTarget, type TestD1, syncReviewBotColumn } from "../store/helpers";
import { refundPlatformFaultExecution } from "../../src/store/billing-refund";
import { authorizeReviewExecution } from "../../src/store/review-credits";
import { chargeUsage } from "../../src/store/usage-store";
import { readAttemptHandoff, reserveAttemptHandoff } from "../../src/store/review-route-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { testAppPem } from "../helpers/rsa-key";
import { RecoveryBudgetRefused } from "../../src/contracts/recovery-budget";

const APP = "11111111-2222-3333-4444-555555555555";
const APP_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SCOPE: Scope = { appId: APP, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const SCOPE_B: Scope = { appId: APP_B, installationId: 456, owner: "other", repo: "gadgets", prNumber: 7 };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const T0 = 1_000_000;

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

const SILENT_LOG = { warn: () => {}, info: () => {} };

const NOOP_QUEUE = { send: async () => {} } as unknown as ScheduledEnv["REVIEW_QUEUE"];

/**
 * Real D1 batches are independent; the SQLite test double serialises them on
 * one connection. Serialising the batches here keeps a concurrent diagnostic
 * write from nesting inside a domain transaction.
 */
function serializedBatches(db: TestD1): D1Like {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query) => db.prepare(query),
    batch: (statements) => {
      const run = tail.then(() => db.batch(statements));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

function asEnv(db: TestD1): ScheduledEnv {
  return { DB: serializedBatches(db) as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE };
}

async function reconcile(db: TestD1, deps: Omit<LifecycleReconcileDeps, "log"> = {}): Promise<
  Awaited<ReturnType<typeof reconcileReviewLifecycle>>
> {
  return reconcileReviewLifecycle(asEnv(db), { ...deps, log: SILENT_LOG });
}


type AppSeed = {
  githubAppId?: number;
  status?: string;
  deletedAt?: string | null;
  reviewEnabled?: number;
  install?: boolean;
  installationId?: number;
};

function seedApp(db: TestD1, id: string, seed: AppSeed = {}): void {
  const {
    githubAppId = 1001,
    status = "active",
    deletedAt = null,
    reviewEnabled = 1,
    install = true,
    installationId = SCOPE.installationId,
  } = seed;
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, review_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'enc-pem', 'enc-secret', 'tester', ?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(id, `reconcile-${id}`, githubAppId, `reconcile-${id}`, status, deletedAt, reviewEnabled);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  seedTarget(db, id, { id: `target-${id}` });
  if (install) {
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, ?, 'acme', datetime('now'))`,
      )
      .run(`inst-${id}-${installationId}`, id, installationId);
  }
}

function enginePayload(): MstarReviewV1 {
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
  };
}

function artifactDoc(scope: Scope, headSha: string) {
  return {
    kind: "review" as const,
    key: idemKey({
      installation_id: scope.installationId,
      owner: scope.owner,
      repo: scope.repo,
      pr_number: scope.prNumber,
      head_sha: headSha,
    }),
    schema: "mstar.review/v1" as const,
    payload: enginePayload(),
    appId: scope.appId,
    targetId: `target-${scope.appId}`,
  };
}

function lifecycleRound(seenRowIds: string[]): LifecycleRound {
  return {
    selectedRowIds: [],
    assessments: [],
    seen: seenRowIds.map((rowId) => ({
      rowId,
      findingId: `finding-${rowId}`,
      original: {
        title: "Null deref risk",
        body: "Dereferencing possibly-null value.",
        filePath: "src/a.ts",
        lineStart: 10,
        lineEnd: 12,
        mergeClass: "should-fix" as const,
        category: "bug",
        fingerprintHint: "fp-1",
      },
    })),
    resolutions: [],
    coverage: { totalOpen: 1, selected: 0, assessed: 0, omitted: 0, capped: 0, contextCoverage: "complete" },
  };
}

const DEFAULT_ADMITTED_ATTEMPT = "attempt-no-check-0001";

function reviewPayload(scope: Scope, overrides: Partial<PublicationPayload> = {}): PublicationPayload {
  return {
    version: 1,
    scope,
    admittedAttemptId: DEFAULT_ADMITTED_ATTEMPT,
    headSha: SHA,
    kind: "review",
    round: 1,
    targetCommentId: null,
    body: "review body",
    bodySha256: "b".repeat(64),
    artifact: artifactDoc(scope, SHA),
    lifecycle: lifecycleRound(["finding-row-1"]),
    lineIntents: [],
    ...overrides,
  };
}

function degradedPayload(scope: Scope, overrides: Partial<PublicationPayload> = {}): PublicationPayload {
  return {
    version: 1,
    scope,
    admittedAttemptId: DEFAULT_ADMITTED_ATTEMPT,
    headSha: SHA,
    kind: "degraded",
    round: 1,
    targetCommentId: null,
    body: "degraded body",
    bodySha256: "c".repeat(64),
    artifact: null,
    lifecycle: null,
    lineIntents: [],
    ...overrides,
  };
}

function proofOf(id: string, pay: PublicationPayload, confirmedMs: number): PublicationProof {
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

async function seedConfirmedCrashed(db: TestD1, id: string, pay: PublicationPayload, nowMs = T0): Promise<void> {
  await stagePublication(db, { id, payload: pay, nowMs });
  const lease = await claimPublication(db, id, "consumer", nowMs + 1, "prepared");
  if (lease === null) throw new Error("test setup: claim failed");
  const recorded = await recordPublicationProof(db, id, lease, proofOf(id, pay, nowMs + 2), { atMs: nowMs + 2 });
  if (!recorded) throw new Error("test setup: proof recording failed");
  db.raw.prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = ?`).run(nowMs - 1, id);
}

async function seedPrepared(db: TestD1, id: string, pay: PublicationPayload, ageMs: number): Promise<void> {
  await stagePublication(db, { id, payload: pay, nowMs: T0 - ageMs });
  if (pay.admittedAttemptId === DEFAULT_ADMITTED_ATTEMPT) {
    db.raw
      .prepare(`INSERT OR IGNORE INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`)
      .run(DEFAULT_ADMITTED_ATTEMPT, T0 - ageMs);
  }
}

async function seedRealApp(db: TestD1, id: string, githubAppId: number): Promise<void> {
  const pem = await testAppPem();
  const encrypted = await createSecretbox(TEST_ENCRYPTION_KEY).encryptSecret(
    pem,
    `github_apps.private_key_enc:${id}`,
  );
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, review_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'enc-secret', 'tester', 'active', NULL, 1, datetime('now'), datetime('now'))`,
    )
    .run(id, `reconcile-${id}`, githubAppId, `reconcile-${id}`, encrypted);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
       VALUES (?, ?, ?, 'acme', datetime('now'))`,
    )
    .run(`inst-${id}-${SCOPE.installationId}`, id, SCOPE.installationId);
  seedTarget(db, id, { id: `target-${id}` });
}

function seedFindingRow(db: TestD1, id: string, publicationId: string, scope: Scope, state = "addressed"): void {
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
    )
    .run(id, scope.appId, scope.installationId, scope.owner, scope.repo, scope.prNumber, `finding-${id}`, publicationId, publicationId, SHA, SHA, state, T0, T0);
}

function seedThreadRow(
  db: TestD1,
  input: {
    id: string;
    publicationId: string;
    findingRowId: string;
    scope: Scope;
    verified: VerifiedResolution;
    state?: string;
    attempts?: number;
  },
): void {
  const intent: LineIntent = {
    associationId: input.id,
    findingRowId: input.findingRowId,
    publicationId: input.publicationId,
    scope: input.scope,
    originalSha: SHA,
    round: 1,
    path: "src/a.ts",
    line: 10,
    body: "Please fix this.",
    bodySha256: "a".repeat(64),
  };
  db.raw
    .prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, resolution_state, verified_json, attempts, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id, input.findingRowId, input.publicationId,
      input.scope.appId, input.scope.installationId, input.scope.owner, input.scope.repo, input.scope.prNumber,
      SHA, JSON.stringify(intent), input.state ?? "pending", JSON.stringify(input.verified), input.attempts ?? 0, T0, T0,
    );
}

function verifiedFor(associationId: string, findingRowId: string): VerifiedResolution {
  return {
    assessment: {
      rowId: findingRowId,
      disposition: "addressed",
      reason: "verified-fix",
      evidence: null,
      relatedCurrentFindingIndexes: [],
    },
    snapshot: {
      associationId,
      threadId: "thread-1",
      commentId: 11,
      headSha: SHA,
      digest: "d".repeat(64),
      commentCount: 1,
      capturedMs: 1_000,
      coverage: "complete",
      modelCoverage: "complete",
    },
    issueDigest: "e".repeat(64),
    issueCoverage: "complete",
  };
}

function okResolution(
  overrides: Partial<ReconcileReviewer> = {},
  opts: { paused?: boolean; botLogin?: string; githubAppId?: number } = {},
): Extract<ReviewerResolution, { kind: "ok" }> {
  return {
    kind: "ok",
    paused: opts.paused ?? false,
    botLogin: opts.botLogin ?? "reconcile-bot[bot]",
    githubAppId: opts.githubAppId ?? 1001,
    reviewer: {
      planReviewUpsert: async () => {
        throw new Error("planReviewUpsert not expected");
      },
      postPreparedReview: async () => {
        throw new Error("postPreparedReview not expected");
      },
      postPreparedDegraded: async () => {
        throw new Error("postPreparedDegraded not expected");
      },
      postLineComments: async () => {
        throw new Error("postLineComments not expected");
      },
      recoverLineComments: async () => {
        throw new Error("recoverLineComments not expected");
      },
      listDiscussion: async () => {
        throw new Error("listDiscussion not expected");
      },
      observePublication: async () => {
        throw new Error("observePublication not expected");
      },
      resolveFindingThread: async () => {
        throw new Error("resolveFindingThread not expected");
      },
      ...overrides,
    },
  };
}

function okReviewer(
  overrides: Partial<ReconcileReviewer> = {},
  opts: { paused?: boolean; routed?: string[]; botLogin?: string; githubAppId?: number } = {},
): NonNullable<LifecycleReconcileDeps["reviewer"]> {
  return async ({ appId, installationId }) => {
    opts.routed?.push(`${appId}:${installationId}`);
    return okResolution(overrides, opts);
  };
}

async function meterRequests(transport: ReconcileTransport, count: number): Promise<number> {
  const realFetch = globalThis.fetch;
  let dispatched = 0;
  try {
    globalThis.fetch = (async () => {
      dispatched += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    for (let i = 0; i < count; i += 1) {
      try {
        await transport.fetchImpl(`https://api.github.com/x?n=${i}`);
      } catch {
        break;
      }
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  return dispatched;
}

function pubRow(db: TestD1, id: string): { phase: string; recovery_state: string; attempts: number; lease_until_ms: number | null; last_error: string | null } {
  return db.raw
    .prepare(`SELECT phase, recovery_state, attempts, lease_until_ms, last_error FROM review_publications WHERE id = ?`)
    .get(id) as never;
}

function threadRow(db: TestD1, id: string): { resolution_state: string; attempts: number; next_attempt_ms: number | null; lease_until_ms: number | null; last_error: string | null } {
  return db.raw
    .prepare(`SELECT resolution_state, attempts, next_attempt_ms, lease_until_ms, last_error FROM review_threads WHERE id = ?`)
    .get(id) as never;
}


describe("publication lane — confirmed apply", () => {
  test("applies a confirmed publication after a crashed window, purely locally", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));

    let reviewerCalls = 0;
    const summary = await reconcile(db, {
      now: () => T0 + 1_000,
      reviewer: async () => {
        reviewerCalls += 1;
        throw new Error("no GitHub expected for a local apply");
      },
    });

    expect(summary.applied).toBe(1);
    expect(reviewerCalls).toBe(0);
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    const findings = db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number };
    expect(reviews.n).toBe(1);
    expect(findings.n).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("the apply that completes a recovered publication also settles its attempt", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    const attemptId = "attempt-recovered-apply";
    await seedConfirmedCrashed(db, "pub-settled", reviewPayload(SCOPE, { attemptId }));
    const payload: ReviewJobPayload = {
      installation_id: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      pr_number: SCOPE.prNumber,
      head_sha: SHA,
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
      targetId: `target-${SCOPE.appId}`,
    };
    await reserveAttemptHandoff(db as never, {
      deliveryKey: "delivery-recovered-apply",
      attemptId,
      payload,
      nowMs: T0,
      createdMs: T0,
      enqueuedMs: T0 - 2_000,
      deadlineMs: T0 + 600_000,
    });

    const summary = await reconcile(db, { now: () => T0 + 1_000 });

    expect(summary.applied).toBe(1);
    const handoff = await readAttemptHandoff(db as never, "delivery-recovered-apply");
    expect(handoff?.settledMs).toEqual(expect.any(Number));
    expect(handoff?.settledEffects).toContain("publication");
  });

  test("a recovery apply records the publication but leaves an open Check's attempt unmeasured", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    const attemptId = "attempt-recovered-open-check";
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 1001,
      headSha: SHA,
      triggeredBy: "pull_request",
      action: "opened",
      holder: `consumer:${attemptId}`,
      nowMs: T0,
      executionDeadlineMs: T0 + 600_000,
    });
    if (claimed.kind !== "claimed") throw new Error(`test setup: claim failed: ${claimed.kind}`);
    const check = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(claimed.attempt.identity.attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome,
            attempt_key, attempt_generation)
         VALUES (?, 'persisted', ?, ?, ?, '{}', 'persisted', ?, ?)`,
      )
      .run(attemptId, T0, T0 + 1, T0 + 2, check.attempt_key, check.generation);
    await seedConfirmedCrashed(db, "pub-open-check", reviewPayload(SCOPE, { attemptId }));
    const payload: ReviewJobPayload = {
      installation_id: SCOPE.installationId,
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      pr_number: SCOPE.prNumber,
      head_sha: SHA,
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: SCOPE.appId, botId: SCOPE.appId },
      targetId: `target-${SCOPE.appId}`,
    };
    await reserveAttemptHandoff(db as never, {
      deliveryKey: "delivery-open-check",
      attemptId,
      payload,
      nowMs: T0,
      createdMs: T0,
      enqueuedMs: T0 - 2_000,
      deadlineMs: T0 + 600_000,
    });

    const summary = await reconcile(db, { now: () => T0 + 1_000 });

    expect(summary.applied).toBe(1);
    const handoff = await readAttemptHandoff(db as never, "delivery-open-check");
    expect(handoff?.settledMs).toBeNull();
    expect(handoff?.settledEffects).toContain("publication");
  });

  test("re-apply is idempotent; a crash between store.put and the applied mark re-runs the artifact as a no-op", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));

    const first = await reconcile(db, { now: () => T0 + 1_000, reviewer: okReviewer() });
    expect(first.applied).toBe(1);

    db.raw
      .prepare(
        `UPDATE review_publications SET phase = 'confirmed', recovery_state = 'pending',
           applied_ms = NULL, lease_until_ms = ?, holder = NULL WHERE id = 'pub-1'`,
      )
      .run(T0 - 1);

    const inserts: string[] = [];
    const env = asEnv(db);
    const inner = env.DB as unknown as D1Like;
    const countingDb: D1Like = {
      prepare(query: string) {
        if (query.includes("INSERT INTO reviews")) inserts.push(query);
        return inner.prepare(query);
      },
      batch: (statements) => inner.batch(statements),
    };
    const second = await reconcileReviewLifecycle(
      { ...env, DB: countingDb as unknown as ScheduledEnv["DB"] },
      { log: SILENT_LOG, now: () => T0 + 2_000, reviewer: okReviewer() },
    );

    expect(second.applied).toBe(1);
    expect(inserts).toHaveLength(1);
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    const findings = db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number };
    const rounds = db.raw.query("SELECT COUNT(*) AS n FROM review_finding_rounds").get() as { n: number };
    expect(reviews.n).toBe(1);
    expect(findings.n).toBe(1);
    expect(rounds.n).toBe(0);
  });

  test("a second reconcile pass after a completed apply re-selects nothing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));

    const first = await reconcile(db, { now: () => T0 + 1_000, reviewer: okReviewer() });
    const second = await reconcile(db, { now: () => T0 + 2_000, reviewer: okReviewer() });

    expect(first.applied).toBe(1);
    expect(second.examined).toBe(0);
    expect(second.applied).toBe(0);
    const reopen = db.raw.query("SELECT reopen_count AS n FROM review_findings").get() as { n: number };
    expect(reopen.n).toBe(0);
  });
});

describe("publication lane — prepared send", () => {
  test("supersedes a stale prepared round after the read-only pre-check, never sending", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE, { round: 1 }), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async () => ({ action: "update", commentId: 9, round: 2 }),
      }),
    });

    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "superseded", recovery_state: "done", attempts: 0 });
  });

  test("sends a current prepared publication once with the same identity, then proves and applies", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE, { round: 2 }), 120_000);

    const sent: Array<{ publicationId: string; round: number; body: string }> = [];
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async () => ({ action: "update", commentId: 9, round: 2 }),
        postPreparedReview: async (input) => {
          sent.push({ publicationId: input.publicationId, round: input.round, body: input.body });
          return { commentId: 555 };
        },
      }),
    });

    expect(summary.applied).toBe(1);
    expect(sent).toEqual([{ publicationId: "pub-1", round: 2, body: "review body" }]);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    expect(reviews.n).toBe(1);
  });

  test("a prepared row younger than 60s is left for the consumer, untouched", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE), 1_000);

    let routed = 0;
    const factory = okReviewer();
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async (input) => {
        routed += 1;
        return factory({ db, env: asEnv(db), appId: input.appId, installationId: input.installationId });
      },
    });

    expect(summary.examined).toBe(1);
    expect(routed).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "prepared", recovery_state: "pending", attempts: 0 });
  });
});

describe("§7.9a condition 1 — a Check-backed send and its recovery share one action lease", () => {
  const ADMITTED_ATTEMPT = "attempt-two-lane-0001";

  async function seedCheckAdmittedPrepared(db: TestD1, id: string): Promise<string> {
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, id, reviewPayload(SCOPE, { round: 2, admittedAttemptId: ADMITTED_ATTEMPT }), 120_000);
    const claimed = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 1001,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      holder: "run-a",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    if (claimed.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${claimed.kind}`);
    const attemptId = claimed.attempt.identity.attemptId;
    const identity = db.raw
      .prepare(`SELECT attempt_key, generation FROM review_checks WHERE id = ?`)
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(ADMITTED_ATTEMPT, T0, identity.attempt_key, identity.generation);
  syncReviewBotColumn(db);
    expect(await releaseCheckClaim(db as never, attemptId, claimed.lease, T0)).toBe(true);
    db.raw.prepare(`UPDATE review_checks SET terminal_ms = ? WHERE id = ?`).run(T0, attemptId);
    const decoy = await claimAttempt(db as never, {
      scope: SCOPE,
      githubAppId: 1001,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      holder: "run-b",
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    if (decoy.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${decoy.kind}`);
    expect(await linkCheckPublication(db as never, decoy.attempt.identity.attemptId, decoy.lease, id, T0)).toBe(true);
    return attemptId;
  }

  test("foreground mid-send and recovery on the same admitted action produce exactly one mutation", async () => {
    const db = createMigratedTestD1();
    const attemptId = await seedCheckAdmittedPrepared(db, "pub-lease");
    const clock = { now: T0 };
    const fg = { posts: 0 };
    const bg = { posts: 0 };
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const token = (name: string) =>
      json(200, {
        token: name,
        expires_at: new Date(T0 + 3_600_000).toISOString(),
        repositories: [{ id: 1, name: "widgets" }],
        permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
        repository_selection: "selected",
      });

    const planGate = Promise.withResolvers<void>();
    const planReached = Promise.withResolvers<void>();
    let planSuspensionUsed = false;
    const backgroundFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/app")) return json(200, { id: 1001, slug: "acme-inspector" });
      if (url.endsWith("/access_tokens")) return token("ghs_bg");
      if (url.includes("/issues/42/comments")) {
        if (init?.method === "POST") {
          bg.posts += 1;
          return json(201, { id: 9100, body: "second" });
        }
        if (!planSuspensionUsed) {
          planSuspensionUsed = true;
          planReached.resolve();
          await planGate.promise;
        }
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    const realFetch = globalThis.fetch;
    globalThis.fetch = backgroundFetch;
    const env = { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE };
    const running = reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => clock.now });
    await planReached.promise;
    const journalLease = await claimPublication(db as never, "pub-lease", "consumer:fg", T0 - PUBLICATION_LEASE_MS - 1, "prepared");
    if (journalLease === null) throw new Error("fixture: the foreground journal claim was refused");
    clock.now = T0;

    const foregroundFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) return token("ghs_fg");
      if (url.includes("/issues/42/comments")) {
        if (init?.method === "POST") {
          fg.posts += 1;
          return json(201, { id: 9001, body: "posted" });
        }
        planGate.resolve();
        await running;
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    try {
      const commenter = createReviewCommenter(
        { APP_ID: "1001", PRIVATE_KEY: await testAppPem() },
        { db, nowMs: () => clock.now, fetchImpl: foregroundFetch },
      );
      const sent = await commenter.postPreparedReview({
        installationId: 123,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: SHA,
        round: 2,
        targetCommentId: null,
        body: "review body",
        publicationId: "pub-lease",
        attemptId,
        journalClaim: journalLease,
      });

      expect(sent.commentId).toBe(9001);
      expect(fg.posts).toBe(1);
      expect(bg.posts).toBe(0);
      expect(pubRow(db, "pub-lease")).toMatchObject({ phase: "sending", attempts: 1, last_error: null });
    } finally {
      globalThis.fetch = realFetch;
      await running;
    }
  });

  test("the no-Check lane: foreground and recovery contend on the SAME journal claim — one mutation", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, "pub-journal", reviewPayload(SCOPE, { round: 2 }), 120_000);
    const clock = { now: T0 };
    const fg = { posts: 0 };
    const bg = { posts: 0 };
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const token = (name: string) =>
      json(200, {
        token: name,
        expires_at: new Date(T0 + 3_600_000).toISOString(),
        repositories: [{ id: 1, name: "widgets" }],
        permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
        repository_selection: "selected",
      });

    const planGate = Promise.withResolvers<void>();
    const planReached = Promise.withResolvers<void>();
    let planSuspensionUsed = false;
    const backgroundFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/app")) return json(200, { id: 1001, slug: "acme-inspector" });
      if (url.endsWith("/access_tokens")) return token("ghs_bg");
      if (url.includes("/issues/42/comments")) {
        if (init?.method === "POST") {
          bg.posts += 1;
          return json(201, { id: 9100, body: "second" });
        }
        if (!planSuspensionUsed) {
          planSuspensionUsed = true;
          planReached.resolve();
          await planGate.promise;
        }
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    const realFetch = globalThis.fetch;
    globalThis.fetch = backgroundFetch;
    const env = { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE };
    const running = reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => clock.now });

    await planReached.promise;
    const journalLease = await claimPublication(db as never, "pub-journal", "consumer:fg", T0, "prepared");
    if (journalLease === null) throw new Error("fixture: the foreground journal claim was refused");
    clock.now = T0;

    const foregroundFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) return token("ghs_fg");
      if (url.includes("/issues/42/comments")) {
        if (init?.method === "POST") {
          fg.posts += 1;
          return json(201, { id: 9001, body: "posted" });
        }
        planGate.resolve();
        await running;
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    try {
      const commenter = createReviewCommenter(
        { APP_ID: "1001", PRIVATE_KEY: await testAppPem() },
        { db, nowMs: () => clock.now, fetchImpl: foregroundFetch },
      );
      const sent = await commenter.postPreparedReview({
        installationId: 123,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: SHA,
        round: 2,
        targetCommentId: null,
        body: "review body",
        publicationId: "pub-journal",
        journalClaim: journalLease,
      });

      expect(sent.commentId).toBe(9001);
      expect(fg.posts).toBe(1);
      expect(bg.posts).toBe(0);
      const row = db.raw
        .prepare(`SELECT holder, lease_epoch, phase FROM review_publications WHERE id = ?`)
        .get("pub-journal") as { holder: string | null; lease_epoch: number; phase: string };
      expect(row.holder).toBe(journalLease.holder);
      expect(row.lease_epoch).toBe(journalLease.epoch);
      expect(row.phase).toBe("sending");
    } finally {
      globalThis.fetch = realFetch;
      await running;
    }
  });
});

describe("§7.9a condition 1 — a recovery acts only on the state it resumed", () => {
  test("a row that left `prepared` while recovery was planning is refused inside the claim", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, "pub-stale", reviewPayload(SCOPE, { round: 2 }), 120_000);
    const clock = { now: T0 };
    const bg = { posts: 0 };
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    const planGate = Promise.withResolvers<void>();
    const planReached = Promise.withResolvers<void>();
    let planSuspensionUsed = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/app")) return json(200, { id: 1001, slug: "acme-inspector" });
      if (url.endsWith("/access_tokens")) {
        return json(200, {
          token: "ghs_stale",
          expires_at: new Date(T0 + 3_600_000).toISOString(),
          repositories: [{ id: 1, name: "widgets" }],
          permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
          repository_selection: "selected",
        });
      }
      if (url.includes("/issues/42/comments")) {
        if (init?.method === "POST") {
          bg.posts += 1;
          return json(201, { id: 9300 });
        }
        if (!planSuspensionUsed) {
          planSuspensionUsed = true;
          planReached.resolve();
          await planGate.promise;
        }
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    try {
      const running = reconcileReviewLifecycle(
        { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE },
        { log: SILENT_LOG, now: () => clock.now },
      );
      await planReached.promise;
      expect(
        await claimPublication(db as never, "pub-stale", "consumer:crashed", T0, "prepared"),
      ).not.toBeNull();
      db.raw.prepare(`UPDATE review_publications SET lease_until_ms = ? WHERE id = ?`).run(T0 - 1, "pub-stale");
      clock.now = T0;
      planGate.resolve();
      await running;

      expect(bg.posts).toBe(0);
      const row = db.raw
        .prepare(`SELECT phase, holder FROM review_publications WHERE id = ?`)
        .get("pub-stale") as { phase: string; holder: string | null };
      expect(row.phase).toBe("sending");
      expect(row.holder).toBe("consumer:crashed");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("§7.9a condition 2 — a pre-intent line batch is discovery-only", () => {
  test("a row staged before dispatch intents existed is never sent by the recovery lane", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    const intent: LineIntent = {
      associationId: "assoc-old",
      findingRowId: "finding-old",
      publicationId: "pub-old",
      scope: SCOPE,
      originalSha: SHA,
      round: 1,
      path: "src/a.ts",
      line: 10,
      body: "fix",
      bodySha256: "a".repeat(64),
    };
    await seedPrepared(db, "pub-old", reviewPayload(SCOPE, { lineIntents: [intent] }), 120_000);
    db.raw
      .prepare(`UPDATE review_publications SET phase = 'applied', applied_ms = ?, recovery_state = 'done', line_dispatch_ms = -1 WHERE id = ?`)
      .run(T0, "pub-old");
    seedFindingRow(db, "finding-old", "pub-old", SCOPE);
    db.raw
      .prepare(
        `INSERT INTO review_threads
           (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
            original_sha, round, intent_json, resolution_state, verified_json, attempts, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', 'pending', NULL, 0, ?, ?)`,
      )
      .run("assoc-old", "finding-old", "pub-old", SCOPE.appId, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);

    const seen = { creates: 0, reviews: 0 };
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/app")) return json(200, { id: 1001, slug: "acme-inspector" });
      if (url.endsWith("/access_tokens")) {
        return json(200, {
          token: "ghs_old",
          expires_at: new Date(T0 + 3_600_000).toISOString(),
          repositories: [{ id: 1, name: "widgets" }],
          permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
          repository_selection: "selected",
        });
      }
      if (url.includes("/pulls/") && url.includes("/reviews")) {
        if (init?.method === "POST") {
          seen.creates += 1;
          return json(201, { id: 9200 });
        }
        seen.reviews += 1;
        return json(200, []);
      }
      return json(200, {});
    }) as unknown as typeof fetch;

    try {
      await reconcileReviewLifecycle(
        { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE },
        { log: SILENT_LOG, now: () => T0 },
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(seen.creates).toBe(0);
    expect(seen.reviews).toBeGreaterThanOrEqual(1);
    const row = db.raw
      .prepare(`SELECT phase, line_dispatch_ms FROM review_publications WHERE id = ?`)
      .get("pub-old") as { phase: string; line_dispatch_ms: number | null };
    expect(row.phase).toBe("applied");
    expect(row.line_dispatch_ms).toBe(-1);
  });
});

describe("line-batch discovery bound — an unmatchable batch stops starving newer ones", () => {
  type BatchColumns = {
    line_dispatch_ms: number | null;
    line_discovery_attempts: number;
    line_unresolvable_ms: number | null;
    line_unresolvable_reason: string | null;
  };

  function batchColumns(db: TestD1, id: string): BatchColumns {
    return db.raw
      .prepare(
        `SELECT line_dispatch_ms, line_discovery_attempts, line_unresolvable_ms, line_unresolvable_reason
           FROM review_publications WHERE id = ?`,
      )
      .get(id) as BatchColumns;
  }

  async function seedAppliedLineBatch(
    db: TestD1,
    input: {
      id: string;
      appliedAgeMs: number;
      dispatched: boolean;
      discoveryAttempts?: number;
      headSha?: string;
      intentCount?: number;
    },
  ): Promise<void> {
    const headSha = input.headSha ?? SHA;
    const intents: LineIntent[] = Array.from({ length: input.intentCount ?? 1 }, (_, i) => ({
      associationId: `assoc-${input.id}${i === 0 ? "" : `-${i}`}`,
      findingRowId: `finding-${input.id}`,
      publicationId: input.id,
      scope: SCOPE,
      originalSha: headSha,
      round: 1,
      path: "src/a.ts",
      line: 10,
      body: "fix",
      bodySha256: "a".repeat(64),
    }));
    await seedPrepared(db, input.id, reviewPayload(SCOPE, { headSha, lineIntents: intents }), input.appliedAgeMs + 1);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'applied', applied_ms = ?, recovery_state = 'done',
                line_dispatch_ms = ?, line_discovery_attempts = ?
          WHERE id = ?`,
      )
      .run(T0 - input.appliedAgeMs, input.dispatched ? T0 - 5_000 : null, input.discoveryAttempts ?? 0, input.id);
    seedFindingRow(db, `finding-${input.id}`, input.id, SCOPE);
    for (const intent of intents) {
      seedThreadRow(db, {
        id: intent.associationId,
        publicationId: input.id,
        findingRowId: intent.findingRowId,
        scope: SCOPE,
        verified: verifiedFor(intent.associationId, intent.findingRowId),
      });
    }
  }

  function recordingLog() {
    const warns: { event: string; detail: string }[] = [];
    return { warns, log: { warn: (fields: { event: string; detail: string }) => warns.push(fields), info: () => {} } };
  }

  test("an older unmatchable batch is reported once and a fresh batch is still selected", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, {
      id: "pub-stuck",
      appliedAgeMs: 200_000,
      dispatched: true,
      discoveryAttempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
    });
    await seedAppliedLineBatch(db, { id: "pub-fresh", appliedAgeMs: 100_000, dispatched: false, headSha: "fedcba9876543210fedcba9876543210fedcba98" });

    const { warns, log } = recordingLog();
    const calls = { discovered: 0, sent: 0 };
    const reviewer = async () =>
      okResolution({
        recoverLineComments: async () => {
          calls.discovered += 1;
          return { posted: [], ambiguous: [], captured: false, reviewId: null, failure: "marker-missing" };
        },
        postLineComments: async () => {
          calls.sent += 1;
          return {
            posted: [{ associationId: "assoc-pub-fresh", commentId: 5001, path: "src/a.ts", line: 10 }],
            ambiguous: [],
            captured: true,
            reviewId: 5000,
          };
        },
      });

    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer, log });

    expect(calls.sent).toBe(1);
    expect(batchColumns(db, "pub-fresh").line_dispatch_ms).toBe(T0);
    expect(batchColumns(db, "pub-stuck")).toEqual({
      line_dispatch_ms: T0 - 5_000,
      line_discovery_attempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts,
      line_unresolvable_ms: T0,
      line_unresolvable_reason: "marker-missing",
    });
    const reported = warns.filter((warn) => warn.event === "ops_lifecycle_line_unresolvable");
    expect(reported).toHaveLength(1);
    expect(reported[0]!.detail).toContain("publication=pub-stuck");
    expect(reported[0]!.detail).toContain("reason=marker-missing");
    expect(await listLineBatchRecovery(db, T0 + 1, RECONCILE_DEFAULTS.lifecycleSelectLimit)).toEqual([]);

    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 1_000, reviewer, log });
    expect(warns.filter((warn) => warn.event === "ops_lifecycle_line_unresolvable")).toHaveLength(1);
    expect(batchColumns(db, "pub-stuck").line_discovery_attempts).toBe(RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(calls.discovered).toBe(1);
  });

  test("line recovery uses the snapshot batch size and discovery cap without losing fairness", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    db.raw.prepare("INSERT INTO review_runtime_settings (key,value,updated_at) VALUES (?,?,'now')")
      .run("platform.reconcile.lifecycle.select_limit", "1");
    db.raw.prepare("INSERT INTO review_runtime_settings (key,value,updated_at) VALUES (?,?,'now')")
      .run("platform.reconcile.lifecycle.max_attempts", "2");
    await seedAppliedLineBatch(db, { id: "pub-stuck", appliedAgeMs: 200_000, dispatched: true, discoveryAttempts: 1 });
    await seedAppliedLineBatch(db, { id: "pub-fresh", appliedAgeMs: 100_000, dispatched: false, headSha: "fedcba9876543210fedcba9876543210fedcba98" });
    const limits: unknown[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("SELECT * FROM review_publications p") && sql.includes("line_unresolvable_ms IS NULL")) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          limits.push(args.at(-1));
          return bind(...args);
        };
      }
      return statement;
    };
    await reconcileReviewLifecycle(asEnv(db), {
      now: () => T0,
      reviewer: async () => okResolution({
        recoverLineComments: async () => ({ posted: [], ambiguous: [], captured: false, reviewId: null, failure: "marker-missing" }),
        postLineComments: async () => ({
          posted: [{ associationId: "assoc-pub-fresh", commentId: 5001, path: "src/a.ts", line: 10 }],
          ambiguous: [], captured: true, reviewId: 5000,
        }),
      }),
    });
    expect(limits.length).toBeGreaterThan(1);
    expect(limits.every((limit) => limit === 1)).toBe(true);
    expect(batchColumns(db, "pub-stuck").line_discovery_attempts).toBe(2);
    expect(batchColumns(db, "pub-stuck").line_unresolvable_ms).toBe(T0);
    expect(batchColumns(db, "pub-fresh").line_dispatch_ms).toBe(T0);
    expect(await listLineBatchRecovery(db, T0 + 1, 1)).toEqual([]);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(
      publicationFactsOf(db).filter((fact) => fact.lane === "line" && fact.outcome === "sent"),
    ).toHaveLength(1);
  });

  test("a batch that succeeds on its second discovery attempt resolves and is not marked unresolvable", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-retry", appliedAgeMs: 100_000, dispatched: false });

    const lost = okResolution({
      postLineComments: async () => {
        throw new Error("the send's reply was lost");
      },
    });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer: async () => lost, log: SILENT_LOG });
    expect(batchColumns(db, "pub-retry").line_dispatch_ms).toBe(T0);

    const found = okResolution({
      recoverLineComments: async () => ({
        posted: [{ associationId: "assoc-pub-retry", commentId: 6001, path: "src/a.ts", line: 10 }],
        ambiguous: [],
        captured: true,
        reviewId: 6000,
      }),
    });
    await reconcileReviewLifecycle(asEnv(db), {
      now: () => T0 + PUBLICATION_LEASE_MS + 1_000,
      reviewer: async () => found,
      log: SILENT_LOG,
    });

    const threads = db.raw
      .prepare(`SELECT review_id, comment_id FROM review_threads WHERE publication_id = ?`)
      .all("pub-retry") as Array<{ review_id: number | null; comment_id: number | null }>;
    expect(threads).toEqual([{ review_id: 6000, comment_id: 6001 }]);
    expect(batchColumns(db, "pub-retry")).toMatchObject({
      line_discovery_attempts: 0,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });
  });

  test("a pass reaches a fresh batch behind more stuck batches than the selection width", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    const stuck = RECONCILE_DEFAULTS.lifecycleSelectLimit + 2;
    for (let i = 0; i < stuck; i += 1) {
      await seedAppliedLineBatch(db, {
        id: `pub-stuck-${i}`,
        appliedAgeMs: 300_000 + i,
        dispatched: true,
        discoveryAttempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
        headSha: i.toString(16).padStart(2, "0").repeat(20),
      });
    }
    await seedAppliedLineBatch(db, {
      id: "pub-behind",
      appliedAgeMs: 100_000,
      dispatched: false,
      headSha: "feedface".repeat(5),
    });

    const { warns, log } = recordingLog();
    const calls = { discovered: 0, sent: 0 };
    const reviewer = async () =>
      okResolution({
        recoverLineComments: async () => {
          calls.discovered += 1;
          return { posted: [], ambiguous: [], captured: false, reviewId: null, failure: "marker-missing" };
        },
        postLineComments: async () => {
          calls.sent += 1;
          return {
            posted: [{ associationId: "assoc-pub-behind", commentId: 8001, path: "src/a.ts", line: 10 }],
            ambiguous: [],
            captured: true,
            reviewId: 8000,
          };
        },
      });

    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer, log });

    expect(calls.discovered).toBe(stuck);
    expect(calls.sent).toBe(1);
    expect(warns.filter((warn) => warn.event === "ops_lifecycle_line_unresolvable")).toHaveLength(stuck);
    for (let i = 0; i < stuck; i += 1) {
      expect(batchColumns(db, `pub-stuck-${i}`)).toEqual({
        line_dispatch_ms: T0 - 5_000,
        line_discovery_attempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts,
        line_unresolvable_ms: T0,
        line_unresolvable_reason: "marker-missing",
      });
    }
    expect(batchColumns(db, "pub-behind").line_dispatch_ms).toBe(T0);
  });

  test("a successful discovery resets the failed-readback count", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-reset", appliedAgeMs: 100_000, dispatched: true });

    const failing = async () =>
      okResolution({
        recoverLineComments: async () => ({ posted: [], ambiguous: [], captured: false, reviewId: null, failure: "marker-missing" }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer: failing, log: SILENT_LOG });
    expect(batchColumns(db, "pub-reset").line_discovery_attempts).toBe(1);

    const succeeding = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [{ associationId: "assoc-pub-reset", commentId: 7001, path: "src/a.ts", line: 10 }],
          ambiguous: [],
          captured: true,
          reviewId: 7000,
        }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 1_000, reviewer: succeeding, log: SILENT_LOG });

    expect(batchColumns(db, "pub-reset")).toMatchObject({
      line_discovery_attempts: 0,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });
  });

  test("a stale failure cannot mark a batch another pass just completed", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, {
      id: "pub-raced",
      appliedAgeMs: 100_000,
      dispatched: true,
      discoveryAttempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
    });

    await captureLineComments(db, "pub-raced", 9000, [{ associationId: "assoc-pub-raced", commentId: 9001 }], T0);
    expect(await recordLineDiscoveryFailure(db, "pub-raced", "marker-missing", 0, T0, RECONCILE_DEFAULTS.lifecycleMaxAttempts)).toBeNull();
    expect(batchColumns(db, "pub-raced")).toMatchObject({
      line_discovery_attempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });
  });

  test("a stale failure cannot mark a partially captured batch", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, {
      id: "pub-partial",
      appliedAgeMs: 100_000,
      dispatched: true,
      discoveryAttempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
      intentCount: 2,
    });

    expect((await readLineBatchState(db, "pub-partial")).captures).toBe(0);

    await captureLineComments(db, "pub-partial", 9100, [{ associationId: "assoc-pub-partial", commentId: 9101 }], T0);
    expect(await readLineBatchState(db, "pub-partial")).toMatchObject({ pending: true, captures: 1 });

    expect(await recordLineDiscoveryFailure(db, "pub-partial", "comment-gone", 0, T0, RECONCILE_DEFAULTS.lifecycleMaxAttempts)).toBeNull();
    expect(batchColumns(db, "pub-partial")).toMatchObject({
      line_discovery_attempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });
  });

  test("a capture write that fails counts as a failed attempt and does not reset", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-fault", appliedAgeMs: 100_000, dispatched: true, discoveryAttempts: 1 });

    const failingDb = new Proxy(db as unknown as Record<string, unknown>, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "prepare" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (sql.includes("SET review_id")) {
            return { bind: () => { throw new Error("capture write failed"); } };
          }
          return value.call(target, sql);
        };
      },
    });
    const reviewer = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [{ associationId: "assoc-pub-fault", commentId: 9201, path: "src/a.ts", line: 10 }],
          ambiguous: [],
          captured: true,
          reviewId: 9200,
        }),
      });

    await reconcileReviewLifecycle(
      { DB: failingDb as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE },
      { now: () => T0, reviewer, log: SILENT_LOG },
    );

    expect(batchColumns(db, "pub-fault")).toMatchObject({
      line_discovery_attempts: 2,
      line_unresolvable_ms: null,
    });
  });

  test("a partial capture counts as progress, so the next miss cannot retire the batch", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, {
      id: "pub-progress",
      appliedAgeMs: 100_000,
      dispatched: true,
      discoveryAttempts: RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1,
      intentCount: 2,
    });

    const partial = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [{ associationId: "assoc-pub-progress", commentId: 9301, path: "src/a.ts", line: 10 }],
          ambiguous: [],
          captured: false,
          reviewId: 9300,
          failure: "comment-gone",
        }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer: partial, log: SILENT_LOG });
    expect(batchColumns(db, "pub-progress")).toMatchObject({
      line_discovery_attempts: 0,
      line_unresolvable_ms: null,
    });

    const miss = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [],
          ambiguous: [],
          captured: false,
          reviewId: 9300,
          failure: "comment-gone",
        }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 1_000, reviewer: miss, log: SILENT_LOG });
    expect(batchColumns(db, "pub-progress")).toMatchObject({
      line_discovery_attempts: 1,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });

    expect(await listLineBatchRecovery(db, T0 + 2_000, RECONCILE_DEFAULTS.lifecycleSelectLimit)).toHaveLength(1);
    const pending = db.raw
      .prepare(`SELECT id FROM review_threads WHERE publication_id = ? AND review_id IS NULL`)
      .all("pub-progress") as Array<{ id: string }>;
    expect(pending).toEqual([{ id: "assoc-pub-progress-1" }]);
  });

  test("re-listing an already captured id is not progress", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-rewrite", appliedAgeMs: 100_000, dispatched: true, intentCount: 2 });

    const reader = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [{ associationId: "assoc-pub-rewrite", commentId: 9401, path: "src/a.ts", line: 10 }],
          ambiguous: [],
          captured: false,
          reviewId: 9400,
          failure: "comment-gone",
        }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer: reader, log: SILENT_LOG });
    expect(batchColumns(db, "pub-rewrite").line_discovery_attempts).toBe(0);

    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 1_000, reviewer: reader, log: SILENT_LOG });
    expect(batchColumns(db, "pub-rewrite")).toMatchObject({
      line_discovery_attempts: 1,
      line_unresolvable_ms: null,
    });
  });

  test("the count and the reset never stamp updated_ms, so a same-head row stays unattributed", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-old", appliedAgeMs: 100_000, dispatched: true, discoveryAttempts: 1 });
    const writtenAt = (
      db.raw.prepare(`SELECT updated_ms FROM review_publications WHERE id = ?`).get("pub-old") as { updated_ms: number }
    ).updated_ms;
    const admittedMs = T0;

    expect((await recordLineDiscoveryFailure(db, "pub-old", "marker-missing", 0, T0, RECONCILE_DEFAULTS.lifecycleMaxAttempts))?.attempts).toBe(2);
    await resetLineDiscoveryFailures(db, "pub-old");

    const after = db.raw
      .prepare(`SELECT updated_ms, line_discovery_attempts FROM review_publications WHERE id = ?`)
      .get("pub-old") as { updated_ms: number; line_discovery_attempts: number };
    expect(after).toEqual({ updated_ms: writtenAt, line_discovery_attempts: 0 });

    expect(
      await findPublicationJournal(db, {
        scope: SCOPE,
        headSha: SHA,
        phases: PUBLICATION_PROOF_WAIT_PHASES,
        order: "newest",
        writtenAtOrAfterMs: admittedMs,
      }),
    ).toBeNull();
  });

  test("a budget refusal is not a discovery attempt", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-budget", appliedAgeMs: 100_000, dispatched: true, discoveryAttempts: 3 });

    const refused = async () =>
      okResolution({
        recoverLineComments: async () => ({
          posted: [],
          ambiguous: [],
          captured: false,
          reviewId: null,
          failure: "budget-refused",
        }),
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer: refused, log: SILENT_LOG });
    expect(batchColumns(db, "pub-budget")).toMatchObject({
      line_discovery_attempts: 3,
      line_unresolvable_ms: null,
      line_unresolvable_reason: null,
    });

    const thrown = async () =>
      okResolution({
        recoverLineComments: async () => {
          throw Object.assign(new Error("Request failed"), {
            cause: new RecoveryBudgetRefused("recovery request budget exhausted"),
          });
        },
      });
    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 2_000, reviewer: thrown, log: SILENT_LOG });
    expect(batchColumns(db, "pub-budget").line_discovery_attempts).toBe(3);

    expect(await listLineBatchRecovery(db, T0 + 3_000, RECONCILE_DEFAULTS.lifecycleSelectLimit)).toHaveLength(1);
  });

  test("a deterministic HTTP 422 send is refused, released and terminally retired — next pass selects nothing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedAppliedLineBatch(db, { id: "pub-422", appliedAgeMs: 100_000, dispatched: false });

    const calls = { sent: 0, discovered: 0 };
    const reviewer = async () =>
      okResolution({
        postLineComments: async () => {
          calls.sent += 1;
          throw Object.assign(new Error("Validation Failed: line could not be resolved"), { status: 422 });
        },
        recoverLineComments: async () => {
          calls.discovered += 1;
          return { posted: [], ambiguous: [], captured: false, reviewId: null };
        },
      });
    const { warns, log } = recordingLog();
    const pending: Promise<unknown>[] = [];
    await reconcileReviewLifecycle(asEnv(db), {
      now: () => T0,
      reviewer,
      log,
      waitUntil: (promise) => void pending.push(promise),
    });
    await Promise.all(pending);

    expect(calls).toEqual({ sent: 1, discovered: 0 });
    expect(batchColumns(db, "pub-422")).toEqual({
      line_dispatch_ms: null,
      line_discovery_attempts: 1,
      line_unresolvable_ms: T0,
      line_unresolvable_reason: "refused",
    });
    const lease = db.raw
      .prepare(`SELECT holder, lease_until_ms FROM review_publications WHERE id = ?`)
      .get("pub-422") as { holder: string | null; lease_until_ms: number | null };
    expect(lease).toEqual({ holder: null, lease_until_ms: null });
    const reported = warns.filter((warn) => warn.event === "ops_lifecycle_line_unresolvable");
    expect(reported).toHaveLength(1);
    expect(reported[0]!.detail).toContain("publication=pub-422");
    expect(reported[0]!.detail).toContain("reason=refused");
    expect(publicationFactsOf(db)).toContainEqual({
      attempt_id: DEFAULT_ADMITTED_ATTEMPT,
      lane: "line",
      outcome: "unresolvable",
    });
    expect(await listLineBatchRecovery(db, T0 + 1, RECONCILE_DEFAULTS.lifecycleSelectLimit)).toEqual([]);

    await reconcileReviewLifecycle(asEnv(db), { now: () => T0 + 1_000, reviewer, log });
    expect(calls).toEqual({ sent: 1, discovered: 0 });
    expect(warns.filter((warn) => warn.event === "ops_lifecycle_line_unresolvable")).toHaveLength(1);
  });

  for (const [label, error] of [
    ["HTTP 500", Object.assign(new Error("Server Error"), { status: 500 })],
    ["network error", new Error("socket hang up")],
    ["timeout", Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })],
    ["HTTP 429", Object.assign(new Error("secondary rate limit"), { status: 429 })],
  ] as const) {
    test(`reconcile ${label}: stays unknown, intent retained, next pass only discovers and never re-sends`, async () => {
      const db = createMigratedTestD1();
      seedApp(db, APP);
      await seedAppliedLineBatch(db, { id: "pub-ambiguous", appliedAgeMs: 100_000, dispatched: false });

      const calls = { sent: 0, discovered: 0 };
      const reviewer = async () =>
        okResolution({
          postLineComments: async () => {
            calls.sent += 1;
            throw error;
          },
          recoverLineComments: async () => {
            calls.discovered += 1;
            return { posted: [], ambiguous: [], captured: false, reviewId: null, failure: "marker-missing" };
          },
        });
      await reconcileReviewLifecycle(asEnv(db), { now: () => T0, reviewer, log: SILENT_LOG });
      expect(calls).toEqual({ sent: 1, discovered: 0 });
      expect(batchColumns(db, "pub-ambiguous")).toMatchObject({
        line_dispatch_ms: T0,
        line_discovery_attempts: 0,
        line_unresolvable_ms: null,
        line_unresolvable_reason: null,
      });

      await reconcileReviewLifecycle(asEnv(db), {
        now: () => T0 + PUBLICATION_LEASE_MS + 1_000,
        reviewer,
        log: SILENT_LOG,
      });
      expect(calls).toEqual({ sent: 1, discovered: 1 });
      expect(batchColumns(db, "pub-ambiguous")).toMatchObject({
        line_dispatch_ms: T0,
        line_unresolvable_ms: null,
      });
    });
  }
});

describe("thread lane — retry, backoff, give-up (real §7.5 surface)", () => {
  test("retries back off 1/2/4/8 min and the fifth failure lands a visible local-error", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const clock = { now: T0 };
    const threads = createReviewThreads({
      db,
      nowMs: () => clock.now,
      getAppIdentity: async () => null,
      getOctokit: async () => null,
    });
    const backoffsSeen: number[] = [];
    let lastAttempts = 0;
    for (let round = 0; round < 5; round++) {
      const summary = await reconcile(db, {
        now: () => clock.now,
        reviewer: okReviewer({ resolveFindingThread: threads.resolveFindingThread }),
      });
      const row = threadRow(db, "assoc-1");
      lastAttempts = row.attempts;
      if (row.next_attempt_ms !== null) backoffsSeen.push(row.next_attempt_ms - clock.now);
      expect(row.lease_until_ms).toBeNull();
      if (round < 4) {
        expect(summary.errors).toBe(1);
        expect(row.resolution_state).toBe("retry");
        expect(row.attempts).toBe(round + 1);
        clock.now += (backoffsSeen[backoffsSeen.length - 1] ?? 0) + 1_000;
      } else {
        expect(row.attempts).toBe(5);
        expect(row.resolution_state).toBe("local-error");
        expect(row.next_attempt_ms).toBeNull();
        expect(row.last_error).toContain("gave up after 5 attempts");
        expect(row.last_error).toContain("work=assoc-1");
      }
    }
    expect(backoffsSeen).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(lastAttempts).toBe(5);
    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_threads WHERE id = 'assoc-1'").get() as { n: number };
    expect(count.n).toBe(1);
  });

  test("a needs-recheck outcome stops the cycling without touching the concern", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        resolveFindingThread: async () => ({ kind: "needs-recheck", reason: "head-changed" }),
      }),
    });

    expect(summary.unknown).toBe(1);
    expect(summary.errors).toBe(0);
    const row = threadRow(db, "assoc-1");
    expect(row.resolution_state).toBe("needs-recheck");
    const pending = await listResolutionRecovery(db, T0 + 1_000_000, 10, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(pending.map((r) => r.associationId)).not.toContain("assoc-1");
  });

  test("a resolved outcome counts without extra bookkeeping", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        resolveFindingThread: async () => ({ kind: "resolved", threadId: "thread-1", adopted: true, outdated: false, lateChange: false }),
      }),
    });

    expect(summary.resolved).toBe(1);
    expect(summary.errors).toBe(0);
    expect(threadRow(db, "assoc-1").next_attempt_ms).toBeNull();
  });
});

describe("credential routing — suspension and re-enable (spec §7.6/§7.11.1)", () => {
  test("missing, disabled and deleted Apps suspend their rows durably with untouched attempts", async () => {
    const db = createMigratedTestD1();
    const APP_C = "cccccccc-dddd-eeee-ffff-000000000001";
    const SCOPE_C: Scope = { appId: APP_C, installationId: 789, owner: "third", repo: "tools", prNumber: 9 };
    seedApp(db, APP, { install: false });
    seedApp(db, APP_B, { githubAppId: 1002, status: "disabled", installationId: SCOPE_B.installationId });
    seedApp(db, APP_C, { githubAppId: 1003, deletedAt: new Date().toISOString(), installationId: SCOPE_C.installationId });
    await seedPrepared(db, "pub-a", degradedPayload(SCOPE), 120_000);
    await seedPrepared(db, "pub-b", degradedPayload(SCOPE_B), 120_000);
    await seedPrepared(db, "pub-c", degradedPayload(SCOPE_C), 120_000);
    seedFindingRow(db, "finding-row-1", "pub-a", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-a",
      publicationId: "pub-a",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-a", "finding-row-1"),
    });

    const summary = await reconcile(db, { now: () => T0 });

    expect(summary.suspended).toBe(4);
    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-a")).toMatchObject({ recovery_state: "suspended", attempts: 0 });
    expect(pubRow(db, "pub-b")).toMatchObject({ recovery_state: "suspended", attempts: 0 });
    expect(pubRow(db, "pub-c")).toMatchObject({ recovery_state: "suspended", attempts: 0 });
    const thread = threadRow(db, "assoc-a");
    expect(thread.resolution_state).toBe("suspended");
    expect(thread.attempts).toBe(0);
    expect(thread.last_error).toContain("no GitHub mutation");
  });

  test("re-enabling the App resumes suspended rows with fresh fencing (same IDs)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP, { status: "disabled" });
    await seedPrepared(db, "pub-a", degradedPayload(SCOPE), 120_000);
    await reconcile(db, { now: () => T0 });
    expect(pubRow(db, "pub-a").recovery_state).toBe("suspended");

    db.raw.prepare(`UPDATE github_apps SET status = 'active' WHERE id = ?`).run(APP);
    await reconcile(db, { now: () => T0 + 1_000, reviewer: okReviewer() });

    expect(pubRow(db, "pub-a")).toMatchObject({ recovery_state: "pending", phase: "prepared" });
    expect(pubRow(db, "pub-a").last_error).toBeNull();
  });
});

describe("suspended-pair scan fairness", () => {
  test.each(["publication", "thread"] as const)("%s recovery rotates past more than a batch of unavailable pairs", async (lane) => {
    const db = createMigratedTestD1();
    const fingerprint = await sha256Hex("enc-pem");
    const kinds = ["disabled", "missing", "deleted", "identity-mismatch"] as const;
    const repairedAssociationId = "22222222-3333-4444-5555-666666666666";
    for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleSelectLimit + 2; i += 1) {
      const appId = `scan-${String(i).padStart(3, "0")}`;
      const scope = { ...SCOPE, appId };
      const repaired = i === RECONCILE_DEFAULTS.lifecycleSelectLimit + 1;
      const suspensionKind = repaired ? "disabled" : kinds[i % kinds.length]!;
      seedApp(db, appId, {
        githubAppId: 2000 + i,
        status: suspensionKind === "disabled" && !repaired ? "disabled" : "active",
        install: suspensionKind !== "missing",
        deletedAt: suspensionKind === "deleted" ? new Date(T0).toISOString() : null,
      });
      const suspension = { kind: suspensionKind, reason: "operator correction required", credentialFingerprint: fingerprint };
      const publicationId = lane === "thread" && repaired ? "33333333-4444-5555-6666-777777777777" : `pub-${i}`;
      await seedPrepared(db, publicationId, degradedPayload(scope), 0);
      if (lane === "thread") {
        const associationId = repaired ? repairedAssociationId : `assoc-${i}`;
        seedFindingRow(db, `finding-${i}`, publicationId, scope, "addressed");
        seedThreadRow(db, { id: associationId, publicationId, findingRowId: `finding-${i}`, scope,
          verified: verifiedFor(associationId, `finding-${i}`) });
        await suspendResolutionRecovery(db, scope, suspension, T0);
      } else {
        await suspendPublicationRecovery(db, scope, suspension, T0);
      }
    }

    const repairedId = RECONCILE_DEFAULTS.lifecycleSelectLimit + 1;
    let now = T0;
    let reviewer = okReviewer();
    if (lane === "thread") {
      const associationId = repairedAssociationId;
      const stored = db.raw.prepare("SELECT intent_json FROM review_threads WHERE id = ?").get(associationId) as { intent_json: string };
      const intent = JSON.parse(stored.intent_json) as LineIntent;
      let remotelyResolved = false;
      const octokit = {
        graphql: async (query: string) => {
          if (query.includes("resolveReviewThread")) {
            remotelyResolved = true;
            return { resolveReviewThread: { thread: { id: "thread-1", isResolved: true } } };
          }
          const comments = { totalCount: 0, pageInfo: { hasPreviousPage: false }, nodes: [] };
          if (query.includes("node(")) {
            return { node: {
              id: "thread-1", isResolved: remotelyResolved, isOutdated: false, path: intent.path, line: intent.line,
              pullRequest: { number: SCOPE.prNumber, headRefOid: SHA, repository: { nameWithOwner: `${SCOPE.owner}/${SCOPE.repo}` } },
              comments: { ...comments, totalCount: 1, nodes: [{
                id: "comment-11", fullDatabaseId: "11", body: buildLineCommentBody(intent),
                createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
                author: { __typename: "Bot", login: "reconcile-bot" },
              }] },
            } };
          }
          return { repository: { pullRequest: { headRefOid: SHA, comments } } };
        },
      } as unknown as GraphqlOctokit;
      const capture = await fetchThreadConversation(octokit, "thread-1");
      const verified = verifiedFor(associationId, `finding-${repairedId}`);
      verified.snapshot.digest = await threadDigestOf({ threadId: "thread-1", rootCommentId: "11", headSha: SHA, comments: capture.comments });
      verified.issueDigest = await issueDigestOf({ headSha: SHA, comments: [] });
      db.raw.prepare("UPDATE review_threads SET review_id = 777, comment_id = 11, thread_id = 'thread-1', verified_json = ? WHERE id = ?")
        .run(JSON.stringify(verified), associationId);
      const threads = createReviewThreads({
        db,
        nowMs: () => now,
        getAppIdentity: async () => ({ githubAppId: 2000 + repairedId, slug: "reconcile-bot" }),
        getOctokit: async () => octokit,
      });
      reviewer = okReviewer({ resolveFindingThread: threads.resolveFindingThread });
    }
    for (let pass = 0; pass < 3; pass += 1) {
      now = T0 + pass;
      await reconcile(db, { now: () => now, reviewer });
    }

    if (lane === "publication") {
      expect(pubRow(db, `pub-${repairedId}`).recovery_state).toBe("pending");
      expect(pubRow(db, "pub-0").recovery_state).toBe("suspended");
    } else {
      expect(threadRow(db, repairedAssociationId)).toMatchObject({
        resolution_state: "resolved",
        attempts: 1,
        last_error: null,
        next_attempt_ms: null,
        lease_until_ms: null,
      });
      expect(threadRow(db, "assoc-0").resolution_state).toBe("suspended");
    }
    db.raw.close();
  });

  test("a throwing identity probe does not pin the next scan to that pair", async () => {
    const db = createMigratedTestD1();
    for (let i = 0; i <= RECONCILE_DEFAULTS.lifecycleSelectLimit; i += 1) {
      const appId = `scan-${String(i).padStart(3, "0")}`;
      const scope = { ...SCOPE, appId };
      seedApp(db, appId, { githubAppId: 3000 + i });
      await seedPrepared(db, `pub-${i}`, degradedPayload(scope), 0);
      await suspendPublicationRecovery(db, scope, { kind: "identity-mismatch", reason: "needs proof" }, T0);
    }
    await reconcile(db, { now: () => T0, reviewer: async () => { throw new Error("probe failed"); } });
    expect(pubRow(db, "pub-0").recovery_state).toBe("suspended");
    await reconcile(db, { now: () => T0 + 1, reviewer: okReviewer() });
    expect(pubRow(db, `pub-${RECONCILE_DEFAULTS.lifecycleSelectLimit}`).recovery_state).toBe("pending");
    db.raw.close();
  });
});

describe("frozen paused policy (spec §7.6)", () => {
  test("paused: confirmed apply and resolution retry continue; prepared sends do not", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP, { reviewEnabled: 0 });
    await seedConfirmedCrashed(db, "pub-confirmed", reviewPayload(SCOPE));
    await seedPrepared(db, "pub-prepared", degradedPayload(SCOPE, { round: 1 }), 120_000);
    seedFindingRow(db, "finding-row-1", "pub-confirmed", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-confirmed",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const githubCalls: string[] = [];
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer(
        {
          resolveFindingThread: async () => ({ kind: "resolved", threadId: "thread-1", adopted: true, outdated: false, lateChange: false }),
          planReviewUpsert: async () => {
            githubCalls.push("plan");
            return { action: "create", round: 1 };
          },
        },
        { paused: true, routed: githubCalls },
      ),
    });

    expect(summary.applied).toBe(1);
    expect(pubRow(db, "pub-confirmed")).toMatchObject({ phase: "applied" });
    expect(summary.resolved).toBe(1);
    expect(pubRow(db, "pub-prepared")).toMatchObject({ phase: "prepared", recovery_state: "pending", attempts: 0 });
    const postCalls = db.raw.query("SELECT COUNT(*) AS n FROM review_publications WHERE phase = 'sending'").get() as { n: number };
    expect(postCalls.n).toBe(0);
  });
});

describe("budgets (spec §7.11.1)", () => {
  test("deadline exhaustion stops the thread lane without spending an attempt", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    db.raw.prepare(`UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'pub-1'`).run();
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    let call = 0;
    const now = () => {
      const value = call++ < 1 ? T0 : T0 + RECONCILE_DEFAULTS.lifecycleRunBudgetMs + 1_000;
      return value;
    };
    let resolved = 0;
    const summary = await reconcile(db, {
      now,
      reviewer: okReviewer({
        resolveFindingThread: async () => {
          resolved += 1;
          return { kind: "resolved", threadId: "t", adopted: false, outdated: false, lateChange: false };
        },
      }),
    });

    expect(resolved).toBe(0);
    expect(summary.examined).toBe(0);
    expect(threadRow(db, "assoc-1")).toMatchObject({ resolution_state: "pending", attempts: 0, lease_until_ms: null });
  });
});

describe("tenant/App isolation", () => {
  test("only the broken pair is suspended; the healthy pair resolves", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    seedApp(db, APP_B, { githubAppId: 1002, install: false, installationId: SCOPE_B.installationId });
    await seedConfirmedCrashed(db, "pub-a", reviewPayload(SCOPE));
    await seedPrepared(db, "pub-b", degradedPayload(SCOPE_B), 120_000);
    seedFindingRow(db, "finding-row-1", "pub-a", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-a",
      publicationId: "pub-a",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-a", "finding-row-1"),
    });
    seedFindingRow(db, "finding-row-b", "pub-b", SCOPE_B, "addressed");
    seedThreadRow(db, {
      id: "assoc-b",
      publicationId: "pub-b",
      findingRowId: "finding-row-b",
      scope: SCOPE_B,
      verified: verifiedFor("assoc-b", "finding-row-b"),
    });

    const routed: string[] = [];
    const resolvedScopes: Scope[] = [];
    const healthy = okReviewer(
      {
        resolveFindingThread: async (input) => {
          resolvedScopes.push(input.scope);
          return { kind: "resolved", threadId: "t", adopted: false, outdated: false, lateChange: false };
        },
      },
      { routed },
    );
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async (input) => {
        routed.push(`${input.appId}:${input.installationId}`);
        if (input.appId === APP_B) return { kind: "unavailable", reason: "missing" as const };
        return healthy(input);
      },
    });

    expect(summary.applied).toBe(1);
    expect(summary.resolved).toBe(1);
    expect(summary.suspended).toBe(2);
    expect(pubRow(db, "pub-a")).toMatchObject({ phase: "applied" });
    expect(pubRow(db, "pub-b")).toMatchObject({ recovery_state: "suspended" });
    expect(threadRow(db, "assoc-b").resolution_state).toBe("suspended");
    expect(resolvedScopes).toEqual([SCOPE]);
    expect(routed).toContain(`${APP}:123`);
    expect(routed).toContain(`${APP_B}:456`);
  });
});

describe("throw-proof wrapper (spec §7.11)", () => {
  test("a throwing reviewer factory never escapes the handler", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async () => {
        throw new Error("credential path exploded");
      },
    });

    expect(summary.suspended).toBeGreaterThanOrEqual(1);
    expect(pubRow(db, "pub-1").recovery_state).toBe("suspended");
  });

  test("a throwing clock never escapes the handler", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    const summary = await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => {
        throw new Error("clock exploded");
      },
      reviewer: okReviewer(),
    });
    expect(summary).toEqual({ examined: 0, applied: 0, resolved: 0, unknown: 0, suspended: 0, errors: 1 });
  });
});

describe("enforced per-request transport bound (spec §7.11.1)", () => {
  async function captureTransport(db: TestD1, clock: { now: number }): Promise<{
    transport: ReconcileTransport;
    boundedMs: () => number;
  }> {
    let captured: ReconcileTransport | undefined;
    await reconcile(db, {
      now: () => clock.now,
      reviewer: async (input) => {
        captured = input.transport;
        return { kind: "unavailable", reason: "missing" };
      },
    });
    if (captured === undefined) throw new Error("the run never built a transport");
    return { transport: captured, boundedMs: captured.boundMs };
  }

  test("a request is clamped to the REMAINING run time, not only the 5s cap", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);
    const clock = { now: T0 };
    const { transport } = await captureTransport(db, clock);

    expect(transport.boundMs()).toBe(RECONCILE_DEFAULTS.lifecyclePerRequestMs);
    clock.now = T0 + RECONCILE_DEFAULTS.lifecycleRunBudgetMs - 30;
    expect(transport.boundMs()).toBe(30);
    clock.now = T0 + RECONCILE_DEFAULTS.lifecycleRunBudgetMs + 10_000;
    expect(transport.boundMs()).toBe(1);

    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal == null) {
            reject(new Error("the bounded seam issued a request with no abort signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason));
        })) as unknown as typeof fetch;
      clock.now = T0 + RECONCILE_DEFAULTS.lifecycleRunBudgetMs - 40;
      const started = performance.now();
      await expect(transport.fetchImpl("https://api.github.com/app")).rejects.toMatchObject({
        name: "TimeoutError",
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a caller-supplied signal is preserved, not replaced, by the clamp", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);
    const clock = { now: T0 };
    const { transport } = await captureTransport(db, clock);

    const realFetch = globalThis.fetch;
    try {
      let seen: AbortSignal | null | undefined;
      globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
        seen = init?.signal;
        return Promise.resolve(new Response("{}", { status: 200 }));
      }) as unknown as typeof fetch;

      const caller = AbortSignal.timeout(60_000);
      await transport.fetchImpl("https://api.github.com/app", { signal: caller });
      expect(seen).not.toBe(caller);
      expect(seen?.aborted).toBe(false);

      const aborting = new AbortController();
      const promise = transport.fetchImpl("https://api.github.com/app", { signal: aborting.signal });
      aborting.abort(new Error("caller cancelled"));
      expect(seen?.aborted).toBe(true);
      await promise;
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("thread lane request budget (spec §7.11.1)", () => {
  test("the resolution lane admits on its per-operation envelope, and every ACTUAL request is metered", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    db.raw
      .prepare(`UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'pub-1'`)
      .run();
    for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleSelectLimit; i += 1) {
      const rowId = `finding-row-${i}`;
      const assocId = `assoc-${i}`;
      seedFindingRow(db, rowId, "pub-1", SCOPE, "addressed");
      seedThreadRow(db, {
        id: assocId,
        publicationId: "pub-1",
        findingRowId: rowId,
        scope: SCOPE,
        verified: verifiedFor(assocId, rowId),
      });
    }

    const perOperationRequests = 25;
    let requests = 0;
    let resolved = 0;
    let transport: ReconcileTransport | undefined;
    const summary = await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => T0,
      reviewer: async (input) => {
        transport = input.transport;
        const runTransport = input.transport!;
        return okResolution({
          resolveFindingThread: async (input2) => {
            resolved += 1;
            requests += await meterRequests(runTransport, perOperationRequests);
            db.raw
              .prepare(
                `UPDATE review_threads SET attempts = attempts + 1, holder = 't2', lease_until_ms = ?,
                   resolution_state = 'resolved', updated_ms = ? WHERE id = ?`,
              )
              .run(T0 + 60_000, T0, input2.associationId);
            return { kind: "resolved", threadId: "t", adopted: false, outdated: false, lateChange: false };
          },
        });
      },
    });
    expect(resolved).toBe(3);
    expect(requests).toBe(75);
    expect(requests).toBeLessThanOrEqual(RECONCILE_DEFAULTS.lifecycleMaxRequests);
    expect(summary.examined).toBe(3);

    const untouched = db.raw
      .query(`SELECT COUNT(*) AS n FROM review_threads WHERE attempts = 0 AND lease_until_ms IS NULL AND resolution_state = 'pending'`)
      .get() as { n: number };
    expect(untouched.n).toBe(RECONCILE_DEFAULTS.lifecycleSelectLimit - 3);
    expect(transport).toBeDefined();

    const realFetch = globalThis.fetch;
    const alreadySpent = requests;
    try {
      let dispatched = 0;
      globalThis.fetch = (async () => {
        dispatched += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;
      for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleMaxRequests - alreadySpent; i += 1) {
        await transport!.fetchImpl("https://api.github.com/x");
      }
      expect(dispatched).toBe(RECONCILE_DEFAULTS.lifecycleMaxRequests - alreadySpent);
      await expect(transport!.fetchImpl("https://api.github.com/x")).rejects.toThrow(/budget exhausted/);
      expect(dispatched).toBe(RECONCILE_DEFAULTS.lifecycleMaxRequests - alreadySpent);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("publication-lane spend is shared with the thread lane, shrinking how many rows may enter", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE, { round: 1 }), 120_000);
    for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleSelectLimit; i += 1) {
      const rowId = `finding-row-${i}`;
      const assocId = `assoc-${i}`;
      seedFindingRow(db, rowId, "pub-1", SCOPE, "addressed");
      seedThreadRow(db, {
        id: assocId,
        publicationId: "pub-1",
        findingRowId: rowId,
        scope: SCOPE,
        verified: verifiedFor(assocId, rowId),
      });
    }

    let threadRequests = 0;
    let entered = 0;
    let publicationRequests = 0;
    await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => T0,
      reviewer: async (input) => {
        const runTransport = input.transport!;
        return okResolution({
          planReviewUpsert: async () => {
            publicationRequests += await meterRequests(runTransport, 1);
            return { action: "create", round: 1 };
          },
          postPreparedDegraded: async () => {
            publicationRequests += await meterRequests(runTransport, 39);
            return { posted: true, commentId: 777 };
          },
          resolveFindingThread: async () => {
            entered += 1;
            threadRequests += await meterRequests(runTransport, 20);
            return { kind: "resolved", threadId: "t", adopted: false, outdated: false, lateChange: false };
          },
        });
      },
    });

    expect(publicationRequests).toBe(RECONCILE_DEFAULTS.lifecyclePublicationLaneMaxRequests);
    expect(threadRequests).toBe(RECONCILE_DEFAULTS.lifecycleMaxRequests - RECONCILE_DEFAULTS.lifecyclePublicationLaneMaxRequests);
    expect(publicationRequests + threadRequests).toBe(RECONCILE_DEFAULTS.lifecycleMaxRequests);
    expect(entered).toBeGreaterThan(0);
  });
});

describe("actual-request metering at the transport (spec §7.11.1 ≤80, P67-QC-009)", () => {
  test("pagination pages are metered individually, not as one operation", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    db.raw
      .prepare(`UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'pub-1'`)
      .run();
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    let transport: ReconcileTransport | undefined;
    await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => T0,
      reviewer: async (input) => {
        transport = input.transport;
        return { kind: "unavailable", reason: "missing" };
      },
    });
    expect(transport).toBeDefined();

    const realFetch = globalThis.fetch;
    try {
      let dispatched = 0;
      globalThis.fetch = (async () => {
        dispatched += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      for (let page = 0; page < 40; page += 1) {
        await transport!.fetchImpl(`https://api.github.com/items?page=${page}`);
      }
      expect(dispatched).toBe(40);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("actual requests cannot exceed the whole-run cap even across a failing operation", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    db.raw
      .prepare(`UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'pub-1'`)
      .run();
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    let transport: ReconcileTransport | undefined;
    await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => T0,
      reviewer: async (input) => {
        transport = input.transport;
        return { kind: "unavailable", reason: "missing" };
      },
    });
    expect(transport).toBeDefined();

    const realFetch = globalThis.fetch;
    try {
      let dispatched = 0;
      globalThis.fetch = (async () => {
        dispatched += 1;
        throw new Error("transport exploded");
      }) as unknown as typeof fetch;

      let refused = 0;
      for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleMaxRequests + 20; i += 1) {
        try {
          await transport!.fetchImpl("https://api.github.com/x");
        } catch (err) {
          if (err instanceof Error && /budget exhausted/.test(err.message)) refused += 1;
        }
      }
      expect(dispatched).toBe(RECONCILE_DEFAULTS.lifecycleMaxRequests);
      expect(refused).toBe(20);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a request without admission fails BEFORE dispatch and leaves durable work pending", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 0);
    db.raw
      .prepare(`UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'pub-1'`)
      .run();
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    let transport: ReconcileTransport | undefined;
    await reconcileReviewLifecycle(asEnv(db), {
      log: SILENT_LOG,
      now: () => T0,
      reviewer: async (input) => {
        transport = input.transport;
        return okResolution();
      },
    });

    const realFetch = globalThis.fetch;
    try {
      let dispatched = 0;
      globalThis.fetch = (async () => {
        dispatched += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      for (let i = 0; i < RECONCILE_DEFAULTS.lifecycleMaxRequests; i += 1) {
        await transport!.fetchImpl("https://api.github.com/x");
      }
      dispatched = 0;
      await expect(transport!.fetchImpl("https://api.github.com/x")).rejects.toThrow(/budget exhausted/);
      expect(dispatched).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(threadRow(db, "assoc-1")).toMatchObject({
      resolution_state: "pending",
      attempts: 0,
      lease_until_ms: null,
    });
  });
});

describe("live App identity mismatch → durable suspension (spec §7.6/§7.11.1)", () => {
  test("the production factory suspends the exact pair on a live identity mismatch, mutating nothing", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const realFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string }> = [];
    try {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, method: init?.method ?? "GET" });
        return new Response(JSON.stringify({ id: 9999, slug: "someone-else" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const summary = await reconcileReviewLifecycle(
        { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE },
        { log: SILENT_LOG, now: () => T0 },
      );

      expect(summary.suspended).toBe(2);
      expect(summary.applied).toBe(0);
      expect(pubRow(db, "pub-1")).toMatchObject({ recovery_state: "suspended", attempts: 0 });
      const thread = threadRow(db, "assoc-1");
      expect(thread.resolution_state).toBe("suspended");
      expect(thread.attempts).toBe(0);
      expect(thread.last_error).toContain("live App identity does not match");

      expect(requests).toEqual([{ url: "https://api.github.com/app", method: "GET" }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a MATCHING live identity proceeds (the mismatch suspension is caused by the identity, not a blanket failure)", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE, { round: 1 }), 120_000);

    const realFetch = globalThis.fetch;
    const posts: string[] = [];
    try {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST") posts.push(url);
        if (url.endsWith("/app")) {
          return new Response(JSON.stringify({ id: 1001, slug: "acme-inspector" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/access_tokens")) {
          return new Response(
            JSON.stringify({
              token: "ghs_test",
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              repositories: [{ id: 1, name: "widgets" }],
              permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" },
              repository_selection: "selected",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/issues/42/comments")) {
          return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/issues/42/comments")) {
          return new Response(JSON.stringify({ id: 777, body: "posted" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: 777 }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;

      const summary = await reconcileReviewLifecycle(
        { DB: db as unknown as ScheduledEnv["DB"], DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, REVIEW_QUEUE: NOOP_QUEUE },
        { log: SILENT_LOG, now: () => T0 },
      );

      expect(summary.suspended).toBe(0);
      expect(summary.applied).toBe(1);
      expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("an identity-mismatch suspension is DURABLE: unchanged credentials issue nothing and never re-enable (P67-QC-007)", async () => {
    const db = createMigratedTestD1();
    await seedRealApp(db, APP, 1001);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);
    seedFindingRow(db, "finding-row-1", "pub-1", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "assoc-1",
      publicationId: "pub-1",
      findingRowId: "finding-row-1",
      scope: SCOPE,
      verified: verifiedFor("assoc-1", "finding-row-1"),
    });

    const realFetch = globalThis.fetch;
    const requests: string[] = [];
    try {
      globalThis.fetch = (async (input: unknown) => {
        requests.push(String(input));
        return new Response(JSON.stringify({ id: 9999, slug: "someone-else" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const env = {
        DB: db as unknown as ScheduledEnv["DB"],
        DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
        REVIEW_QUEUE: NOOP_QUEUE,
      };
      const first = await reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => T0 });
      expect(first.suspended).toBe(2);
      expect(pubRow(db, "pub-1").recovery_state).toBe("suspended");
      const identityProbesAfterFirst = requests.filter((u) => u.endsWith("/app")).length;
      expect(identityProbesAfterFirst).toBe(1);

      requests.length = 0;
      const second = await reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => T0 + 60_000 });
      const third = await reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => T0 + 120_000 });
      expect(second.suspended).toBe(0);
      expect(third.suspended).toBe(0);
      expect(requests).toEqual([]);
      expect(pubRow(db, "pub-1")).toMatchObject({ recovery_state: "suspended", attempts: 0 });
      expect(threadRow(db, "assoc-1").resolution_state).toBe("suspended");
      expect(threadRow(db, "assoc-1").last_error).toContain("live App identity does not match");

      const correctedPem = await testAppPem();
      const corrected = await createSecretbox(TEST_ENCRYPTION_KEY).encryptSecret(
        correctedPem,
        `github_apps.private_key_enc:${APP}`,
      );
      db.raw.prepare(`UPDATE github_apps SET private_key_enc = ? WHERE id = ?`).run(corrected, APP);
      globalThis.fetch = (async (input: unknown) => {
        requests.push(String(input));
        return new Response(JSON.stringify({ id: 1001, slug: "acme-inspector" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const resumed = await reconcileReviewLifecycle(env, { log: SILENT_LOG, now: () => T0 + 180_000 });
      expect(requests.some((u) => u.endsWith("/app"))).toBe(true);
      expect(pubRow(db, "pub-1").recovery_state).not.toBe("suspended");
      expect(resumed.suspended).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a disabled App still resumes by status alone — the durable rule targets identity mismatch, not churn (P67-QC-007)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP, { status: "disabled" });
    await seedPrepared(db, "pub-a", degradedPayload(SCOPE), 120_000);
    await reconcile(db, { now: () => T0 });
    expect(pubRow(db, "pub-a").recovery_state).toBe("suspended");
    expect(pubRow(db, "pub-a").last_error).toContain("suspend:disabled:");

    db.raw.prepare(`UPDATE github_apps SET status = 'active' WHERE id = ?`).run(APP);
    await reconcile(db, { now: () => T0 + 1_000, reviewer: okReviewer() });
    expect(pubRow(db, "pub-a")).toMatchObject({ recovery_state: "pending", phase: "prepared" });
  });
});

describe("definitive pre-send rejection → durable failed phase (spec §7.7, P67-QC-010)", () => {
  test("M8 records a definitive rejection as failed, never unknown — and never re-sends it", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE, { round: 2 }), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "update", commentId: 7, round: 2 }),
        postPreparedDegraded: async () => {
          throw new PreparedSendRejected(
            "a bot degraded marker (comment 9) appeared after the pre-staging plan — refusing to create a second publication (spec §7.7)",
          );
        },
      }),
    });

    expect(pubRow(db, "pub-1")).toMatchObject({
      phase: "failed",
      attempts: 1,
      lease_until_ms: null,
    });
    expect(pubRow(db, "pub-1").last_error).toContain("refusing to create a second publication");
    expect(summary.errors).toBe(1);
    expect(summary.unknown).toBe(0);

    const payload = db.raw
      .query(`SELECT payload_json, proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { payload_json: string; proof_json: string | null };
    expect(JSON.parse(payload.payload_json).body).toBe("degraded body");
    expect(payload.proof_json).toBeNull();

    let reSendAttempted = false;
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "update", commentId: 7, round: 2 }),
        postPreparedDegraded: async () => {
          reSendAttempted = true;
          return { posted: true, commentId: 777 };
        },
      }),
    });
    expect(reSendAttempted).toBe(false);
    expect(pubRow(db, "pub-1").phase).toBe("failed");
  });

  test("an uncertain post-attempt send stays unknown, not failed (the distinction is real, not cosmetic)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE, { round: 2 }), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "update", commentId: 7, round: 2 }),
        postPreparedDegraded: async () => {
          throw new Error("socket hang up after the request left the Worker");
        },
      }),
    });

    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    expect(summary.unknown).toBe(1);
    expect(summary.errors).toBe(1);
  });
});

describe("terminal publication failure auto-refunds a charged execution exactly once (M1)", () => {
  const ATTEMPT = "attempt-m1-refund-1";
  const EXECUTION_TOKEN = `usage-attempt:${ATTEMPT}`;
  const REFUNDABLE_CODE = "review.output.invalid";

  function seedQuotaProfile(db: TestD1, now: Date): void {
    const effective = new Date(now.getTime() - 1_000).toISOString();
    db.raw
      .prepare(
        `INSERT INTO quota_profiles (
           id, version, effective_from, base_quick, base_standard, base_deep,
           rp_per_credit, byok_rate_bps, notes, created_at, created_by
         ) VALUES (
           'quota-m1', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
           ?, 10, 20, 60, 20, 500, 'fixture', ?, 'test')`,
      )
      .run(effective, now.toISOString());
    db.raw
      .prepare(
        `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
           ('quota-m1', 'free', 2000), ('quota-m1', 'pro', 20000)`,
      )
      .run();
  }

  function refundRows(db: TestD1): { lots: Array<Record<string, unknown>>; entries: Array<Record<string, unknown>> } {
    const lots = db.raw
      .query(`SELECT * FROM billing_credit_lots WHERE id = ?`)
      .all(`refund:${EXECUTION_TOKEN}`) as Array<Record<string, unknown>>;
    const entries = db.raw
      .query(`SELECT * FROM billing_credit_entries WHERE execution_token = ? AND kind = 'grant'`)
      .all(EXECUTION_TOKEN) as Array<Record<string, unknown>>;
    return { lots, entries };
  }

  test("PreparedSendRejected terminal publication refunds once and replay does not double-refund", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    const now = new Date();
    seedBot(db, "bot-m1-refund", 9901);
    seedQuotaProfile(db, now);

    const reviewId = `review-${ATTEMPT}`;
    const authorization = await authorizeReviewExecution(db, {
      mode: "saas",
      workspaceId: "default",
      reviewId,
      executionToken: EXECUTION_TOKEN,
      level: "quick",
      source: "byok",
      multiplier: 1,
      now,
    });
    expect(authorization.kind).toBe("authorized");
    if (authorization.kind !== "authorized") throw new Error("expected an authorized charge");
    const charged = await chargeUsage(db, {
      reviewId,
      executionToken: EXECUTION_TOKEN,
      workspaceId: "default",
      occurredAt: now.toISOString(),
      month: now.toISOString().slice(0, 7),
      level: "quick",
      multiplier: 1,
      source: "byok",
      botId: "bot-m1-refund",
      creditAuthorization: authorization,
    });
    expect(charged).toEqual({ charged: true });
    const consumedRow: unknown = db.raw
      .query(
        `SELECT CAST(COALESCE(SUM(-amount_micros), 0) AS INTEGER) AS consumed
           FROM billing_credit_entries
          WHERE execution_token = ? AND kind = 'consume'`,
      )
      .get(EXECUTION_TOKEN);
    if (
      consumedRow === null ||
      typeof consumedRow !== "object" ||
      !("consumed" in consumedRow) ||
      typeof consumedRow.consumed !== "number"
    ) {
      throw new Error("unexpected consumed amount row");
    }
    const consumed = consumedRow.consumed;
    expect(consumed).toBeGreaterThan(0);

    db.raw
      .prepare(
        `INSERT INTO review_failures (
           id, target_id, installation_id, owner, repo, pr_number, head_sha,
           stage, error, error_code, track_id, message
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'runner stalled', ?, ?, 'terminal failure')`,
      )
      .run(
        `failure-${ATTEMPT}`,
        `target-${APP}`,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        REFUNDABLE_CODE,
        ATTEMPT,
      );

    await stagePublication(db, {
      id: "pub-m1-refund",
      payload: degradedPayload(SCOPE, { admittedAttemptId: ATTEMPT, round: 2 }),
      nowMs: T0 - 120_000,
    });
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO review_launches (attempt_id, state, claimed_at_ms) VALUES (?, 'provisioned', ?)`,
      )
      .run(ATTEMPT, T0 - 120_000);

    // While the publication is still prepared it blocks the refund.
    expect(
      await refundPlatformFaultExecution(db, {
        attemptId: ATTEMPT,
        failureCode: REFUNDABLE_CODE,
        now,
      }),
    ).toEqual({ kind: "noop", reason: "publication-exists" });
    expect(refundRows(db)).toEqual({ lots: [], entries: [] });

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "update", commentId: 7, round: 2 }),
        postPreparedDegraded: async () => {
          throw new PreparedSendRejected(
            "a bot degraded marker appeared after the pre-staging plan — refusing to create a second publication",
          );
        },
      }),
    });

    expect(summary.errors).toBe(1);
    expect(pubRow(db, "pub-m1-refund").phase).toBe("failed");

    const afterFailure = refundRows(db);
    expect(afterFailure.lots).toHaveLength(1);
    expect(afterFailure.entries).toHaveLength(1);
    expect(afterFailure.lots[0]).toMatchObject({
      id: `refund:${EXECUTION_TOKEN}`,
      workspace_id: "default",
      source: "comp",
      granted_micros: consumed,
      remaining_micros: consumed,
      expires_at: null,
      source_ref: EXECUTION_TOKEN,
    });
    expect(afterFailure.entries[0]).toMatchObject({
      id: `refund:${EXECUTION_TOKEN}`,
      workspace_id: "default",
      lot_id: `refund:${EXECUTION_TOKEN}`,
      kind: "grant",
      amount_micros: consumed,
      execution_token: EXECUTION_TOKEN,
    });

    // Replay: a second reconciliation pass and a direct refund call add nothing.
    await reconcile(db, { now: () => T0 + 600_000, reviewer: okReviewer() });
    expect(
      await refundPlatformFaultExecution(db, {
        attemptId: ATTEMPT,
        failureCode: REFUNDABLE_CODE,
        now,
      }),
    ).toEqual({ kind: "noop", reason: "already-refunded" });
    expect(refundRows(db)).toEqual(afterFailure);
  });
});

describe("budget refusal inside a claimed send (spec §7.11.1, P67-QC-018)", () => {
  async function spendThrough(transport: ReconcileTransport, count: number): Promise<void> {
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
      for (let i = 0; i < count; i += 1) {
        await transport.fetchImpl(`https://api.github.com/x?n=${i}`);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test("a pre-dispatch refusal releases the claim: row back to due prepared, no attempt spent, re-sendable", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async (input) => {
        const runTransport = input.transport!;
        return okResolution({
          planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
          postPreparedDegraded: async () => {
            await spendThrough(runTransport, RECONCILE_DEFAULTS.lifecycleMaxRequests + 1);
            return { posted: true, commentId: 777 };
          },
        });
      },
    });

    expect(pubRow(db, "pub-1")).toMatchObject({
      phase: "prepared",
      recovery_state: "pending",
      attempts: 0,
      lease_until_ms: null,
    });
    expect(summary.unknown).toBe(0);

    const dueAgain = await listPublicationRecovery(db, T0, RECONCILE_DEFAULTS.lifecycleSelectLimit, RECONCILE_DEFAULTS.lifecycleMaxAttempts);
    expect(dueAgain.map((r) => r.id)).toContain("pub-1");

    let sent = 0;
    await reconcile(db, {
      now: () => T0 + 1_000,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          sent += 1;
          return { posted: true, commentId: 777 };
        },
      }),
    });
    expect(sent).toBe(1);
  });

  test("the refusal is recognized through the cause chain a real transport rejection carries", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async (input) => {
        const runTransport = input.transport!;
        return okResolution({
          planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
          postPreparedDegraded: async () => {
            try {
              await spendThrough(runTransport, RECONCILE_DEFAULTS.lifecycleMaxRequests + 1);
            } catch (refusal) {
              throw new Error("Request failed", { cause: refusal });
            }
            return { posted: true, commentId: 777 };
          },
        });
      },
    });

    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "prepared", attempts: 0, lease_until_ms: null });
    expect(summary.unknown).toBe(0);
  });

  test("a post-attempt failure at the same boundary still becomes unknown (the distinction is not a blanket excuse)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          throw new Error("request failed while reporting: recovery request budget exhausted");
        },
      }),
    });

    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    expect(summary.unknown).toBe(1);
  });
});

/** One observation evidence record for a fake exact observer. */
function observationEvidence(overrides: Partial<PublicationObservationEvidence> = {}): PublicationObservationEvidence {
  return {
    publicationId: "pub-1",
    scope: { owner: SCOPE.owner, repo: SCOPE.repo, prNumber: SCOPE.prNumber },
    observedAtMs: T0,
    app: { githubAppId: 1001, appLogin: "acme-inspector[bot]" },
    coverage: "complete",
    pagesRead: 2,
    commentsRead: 3,
    finalPageStable: true,
    headSha: SHA,
    target: { commentId: null, state: "not-applicable", bodySha256: null },
    exactCandidateIds: [],
    exactCandidateProvenance: null,
    conflicts: [],
    bodySha256: "b".repeat(64),
    ...overrides,
  };
}

function observingReactor(
  result: PublicationObservation,
  opts: { botLogin?: string; githubAppId?: number } = {},
): Partial<ReconcileReviewer> {
  return {
    observePublication: async () => result,
    ...(opts.botLogin === undefined && opts.githubAppId === undefined ? {} : {}),
  };
}

function observing(
  result: PublicationObservation,
  opts: { botLogin?: string; githubAppId?: number } = {},
): NonNullable<LifecycleReconcileDeps["reviewer"]> {
  return okReviewer(observingReactor(result), opts);
}

/** An uncertain row: staged, then moved to `sending` by a lost response. */
async function seedUncertain(db: TestD1, body = "degraded body"): Promise<void> {
  await seedPrepared(db, "pub-1", degradedPayload(SCOPE, { body }), 120_000);
  db.raw.prepare(`UPDATE review_publications SET phase = 'sending', attempts = 1 WHERE id = 'pub-1'`).run();
}

describe("uncertain-publication exact discovery (recovery §5.3/§6)", () => {
  test("one exact observation is adopted, proved and applied without any send", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    // The fake's send verbs throw, so any publish attempt would fail the test.
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: observing(
        { kind: "found", commentId: 8002, evidence: observationEvidence() },
        { botLogin: "acme-inspector[bot]" },
      ),
    });

    expect(summary.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    const row = db.raw
      .query(`SELECT proof_json, recovery_action FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string; recovery_action: string };
    expect((JSON.parse(row.proof_json) as PublicationProof).commentId).toBe(8002);
    expect(row.recovery_action).toBe("adopted");
  });

  test("a wrong-App / conflict observation is never adopted and sends nothing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: observing(
        {
          kind: "conflict",
          reason: "foreign-app",
          evidence: observationEvidence({
            conflicts: [{ commentId: 8002, reason: "foreign-app" }],
          }),
        },
        { botLogin: "acme-inspector[bot]" },
      ),
    });

    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    const unproven = db.raw
      .query(`SELECT proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null };
    expect(unproven.proof_json).toBeNull();
  });

  test("an ambiguous observation sends nothing and stays unconfirmable", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: observing({
        kind: "ambiguous",
        reason: "duplicate-exact",
        evidence: observationEvidence({ exactCandidateIds: [8001, 8002] }),
      }),
    });

    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    const unproven = db.raw
      .query(`SELECT proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null };
    expect(unproven.proof_json).toBeNull();
  });

  test("an incomplete observation never certifies absence and sends nothing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: observing({
        kind: "incomplete",
        reason: "page-limit",
        evidence: observationEvidence({ coverage: "incomplete", finalPageStable: false }),
      }),
    });

    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
  });

  test("a failed proof write leaves the row unconfirmed and the next pass adopts it", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);
    let proofWrites = 0;
    const inner = serializedBatches(db);
    const failingProofDb: D1Like = {
      prepare(query: string) {
        if (query.includes("SET phase = 'confirmed'")) {
          proofWrites += 1;
          const statement = inner.prepare(query);
          return {
            bind: (...binds: unknown[]) =>
              proofWrites === 1 ? ({ run: async () => ({ results: [], meta: { changes: 0 } }) } as never) : statement.bind(...binds),
            first: () => statement.first(),
            all: () => statement.all(),
            run: () => statement.run(),
          } as never;
        }
        return inner.prepare(query);
      },
      batch: (statements) => inner.batch(statements),
    };

    const first = await reconcileReviewLifecycle(
      { ...asEnv(db), DB: failingProofDb as unknown as ScheduledEnv["DB"] },
      {
        log: SILENT_LOG,
        now: () => T0,
        reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
      },
    );

    expect(first.applied).toBe(0);
    expect(proofWrites).toBe(1);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    const unproven = db.raw
      .query(`SELECT proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null };
    expect(unproven.proof_json).toBeNull();

    const second = await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
    });
    expect(second.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("a row proven while this pass was planning is applied locally, not observed again", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    // Interleave: after the observer has been selected but before this pass
    // claims, another lane proves the row. The claim-then-read fence must see
    // the proof and apply, instead of observing over a proven publication.
    let observed = 0;
    const interleaved: D1Like = {
      prepare(query: string) {
        const statement = db.prepare(query);
        if (query.includes("recovery_action = 'discovering'") && query.includes("RETURNING holder")) {
          const bound = statement.bind.bind(statement);
          return {
            bind: (...binds: unknown[]) => {
              const outer = bound(...binds);
              return {
                run: async () => {
                  // Another lane proves the row and releases its claim between
                  // this pass's selection and this claim.
                  const lease = await claimPublication(db, "pub-1", "other-lane", T0, "sending");
                  if (lease !== null) {
                    await recordPublicationProof(db, "pub-1", lease, proofOf("pub-1", degradedPayload(SCOPE), T0), { atMs: T0 });
                  }
                  db.raw
                    .prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`)
                    .run();
                  return outer.run();
                },
                first: () => outer.first(),
                all: () => outer.all(),
              };
            },
            first: () => statement.first(),
            all: () => statement.all(),
            run: () => statement.run(),
          } as never;
        }
        return statement;
      },
      batch: (statements) => db.batch(statements),
    };

    const summary = await reconcileReviewLifecycle(
      { ...asEnv(db), DB: interleaved as unknown as ScheduledEnv["DB"] },
      {
        log: SILENT_LOG,
        now: () => T0,
        reviewer: okReviewer({
          observePublication: async () => {
            observed += 1;
            throw new Error("a proven row is never observed again");
          },
        }),
      },
    );

    expect(observed).toBe(0);
    expect(summary.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    expect(pubRow(db, "pub-1").last_error).toBeNull();
  });

  test("production adoption leaves the proof-liveness clock to SQL, and an expired lease is refused", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    // Capture the exact bind list the production-shape run sends to the proof
    // write. Production derives `now` from the wall clock, so the reconciler
    // must NOT pre-sample it: the last bind is the SQL clock override.
    const env = asEnv(db);
    const inner = env.DB as unknown as D1Like;
    let proofBinds: unknown[] | undefined;
    const recordingDb: D1Like = {
      prepare(query: string) {
        const statement = inner.prepare(query);
        if (!query.includes("SET phase = 'confirmed'")) return statement;
        const bind = statement.bind.bind(statement);
        return {
          bind: (...values: unknown[]) => {
            proofBinds = values;
            return bind(...values);
          },
          first: () => statement.first(),
          all: () => statement.all(),
          run: () => statement.run(),
        } as never;
      },
      batch: (statements) => inner.batch(statements),
    };

    const summary = await reconcileReviewLifecycle(
      { ...env, DB: recordingDb as unknown as ScheduledEnv["DB"] },
      {
        log: SILENT_LOG,
        // No `now` injected: this is the production shape.
        reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
      },
    );

    expect(summary.applied).toBe(1);
    // Production passes no clock override, so COALESCE falls through to the
    // database's own strftime('now') at statement execution.
    expect(proofBinds).toBeDefined();
    expect(proofBinds![proofBinds!.length - 1]).toBeNull();

    // The negative half: the very same statement shape refuses a lease that
    // the database clock sees as already expired.
    // The SQL clock is second-granular, so "expired" must be unambiguously in
    // the past, not one millisecond ago.
    const expiredUntilMs = Date.now() - 120_000;
    db.raw
      .prepare(
        `UPDATE review_publications
           SET phase = 'sending', proof_json = NULL, recovery_state = 'pending',
               holder = 'expired-holder', lease_epoch = lease_epoch + 1,
               lease_until_ms = ?
         WHERE id = 'pub-1'`,
      )
      .run(expiredUntilMs);
    const expired = {
      publicationId: "pub-1",
      scope: SCOPE,
      headSha: SHA,
      kind: "degraded" as const,
      round: 1,
      commentId: 8003,
      bodySha256: degradedPayload(SCOPE).bodySha256,
      confirmedMs: Date.now(),
    };
    const lease = { holder: "expired-holder", epoch: 2, untilMs: expiredUntilMs };
    expect(await recordPublicationProof(db, "pub-1", lease, expired)).toBe(false);
    const row = db.raw
      .query(`SELECT phase, proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { phase: string; proof_json: string | null };
    expect(row.phase).toBe("sending");
    expect(row.proof_json).toBeNull();
  });

  test("first adoption whose apply fails at the attempt cap still converges", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    // A REVIEW payload: its apply writes artifact + lifecycle chunks through
    // `db.batch`, which is where the failure is injected below.
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE), 120_000);
    db.raw.prepare(`UPDATE review_publications SET phase = 'sending', attempts = 1 WHERE id = 'pub-1'`).run();
    // One discovery attempt left: the claim spends it, proof lands, apply fails.
    db.raw
      .prepare(`UPDATE review_publications SET attempts = ? WHERE id = 'pub-1'`)
      .run(RECONCILE_DEFAULTS.lifecycleMaxAttempts - 1);

    const env = asEnv(db);
    const inner = env.DB as unknown as D1Like;
    const failingApply: D1Like = {
      prepare: (query) => inner.prepare(query),
      batch: async () => {
        throw new Error("local apply write failed");
      },
    };

    const failed = await reconcileReviewLifecycle(
      { ...env, DB: failingApply as unknown as ScheduledEnv["DB"] },
      {
        log: SILENT_LOG,
        now: () => T0,
        reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
      },
    );

    // Proof is durable, so the failure is an APPLY failure: the row must stay
    // proven and due, never become a discovery local-error.
    expect(failed.applied).toBe(0);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "confirmed", recovery_state: "pending" });
    expect(pubRow(db, "pub-1").last_error).toContain("local apply write failed");
    const proven = db.raw
      .query(`SELECT proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null };
    expect(proven.proof_json).not.toBeNull();

    // The very next pass past the backoff applies it with no observation.
    const converged = await reconcile(db, {
      now: () => T0 + 2_000_000,
      reviewer: okReviewer({
        observePublication: async () => {
          throw new Error("a proven row needs no observation");
        },
      }),
    });
    expect(converged.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    const row = db.raw
      .query(`SELECT recovery_action FROM review_publications WHERE id = 'pub-1'`)
      .get() as { recovery_action: string };
    expect(row.recovery_action).toBe("adopted");
  });

  test("a failed local apply of a proven row defers instead of parking local-error", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));
    // The discovery attempt cap is already spent: an apply failure must still
    // be retried, never converted into a discovery exhaustion.
    db.raw
      .prepare(`UPDATE review_publications SET attempts = ? WHERE id = 'pub-1'`)
      .run(RECONCILE_DEFAULTS.lifecycleMaxAttempts);

    const env = asEnv(db);
    const inner = env.DB as unknown as D1Like;
    const failingDb: D1Like = {
      prepare: (query) => inner.prepare(query),
      batch: async () => {
        throw new Error("local write failed");
      },
    };

    const failed = await reconcileReviewLifecycle(
      { ...env, DB: failingDb as unknown as ScheduledEnv["DB"] },
      { log: SILENT_LOG, now: () => T0 + 1_000, reviewer: okReviewer() },
    );

    expect(failed.applied).toBe(0);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "confirmed", recovery_state: "pending" });
    expect(pubRow(db, "pub-1").last_error).toContain("local write failed");
    expect(pubRow(db, "pub-1").lease_until_ms).toBeNull();

    const recovered = await reconcile(db, { now: () => T0 + 2_000_000, reviewer: okReviewer() });
    expect(recovered.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("a partial-chunk apply failure keeps the row confirmed and the next pass converges", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));
    // A failed APPLY must never be capped away by discovery attempts either.
    db.raw
      .prepare(`UPDATE review_publications SET attempts = ? WHERE id = 'pub-1'`)
      .run(RECONCILE_DEFAULTS.lifecycleMaxAttempts);

    // The artifact chunk lands, then the throw leaves the lifecycle half
    // unwritten: a genuinely partial apply with its proof intact.
    const env = asEnv(db);
    const inner = env.DB as unknown as D1Like;
    let chunks = 0;
    const partialDb: D1Like = {
      prepare: (query) => inner.prepare(query),
      batch: async (statements) => {
        chunks += 1;
        const written = await inner.batch(statements);
        if (chunks === 1) throw new Error("lifecycle chunk failed after the artifact half");
        return written;
      },
    };

    const failed = await reconcileReviewLifecycle(
      { ...env, DB: partialDb as unknown as ScheduledEnv["DB"] },
      { log: SILENT_LOG, now: () => T0 + 1_000, reviewer: okReviewer() },
    );

    expect(failed.applied).toBe(0);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "confirmed", recovery_state: "pending" });
    expect(pubRow(db, "pub-1").last_error).not.toBeNull();
    const artifact = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    expect(artifact.n).toBe(1);

    // The retry stays due behind a bounded backoff — never parked — and the
    // selector still surfaces the proven row past the discovery cap.
    const converged = await reconcile(db, { now: () => T0 + 2_000_000, reviewer: okReviewer() });
    expect(converged.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    const findings = db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number };
    expect(reviews.n).toBe(1);
    expect(findings.n).toBe(1);
  });

  test("observation is issued under the claimed action with the stored payload identity", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);
    let seen: unknown;

    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer(
        {
          observePublication: async (input) => {
            seen = input;
            return { kind: "found", commentId: 8002, evidence: observationEvidence() };
          },
        },
        { githubAppId: 1001 },
      ),
    });

    expect(seen).toMatchObject({
      publicationId: "pub-1",
      githubAppId: 1001,
      headSha: SHA,
      kind: "degraded",
      round: 1,
      targetCommentId: null,
      body: "degraded body",
      bodySha256: "c".repeat(64),
      owner: SCOPE.owner,
      repo: SCOPE.repo,
      prNumber: SCOPE.prNumber,
    });
    const row = db.raw
      .query(`SELECT lease_epoch, recovery_action, action_success FROM review_publications WHERE id = 'pub-1'`)
      .get() as { lease_epoch: number; recovery_action: string; action_success: string | null };
    // The observation ran under a real recovery claim (a new action generation),
    // and the terminal action is the adoption the proof justified.
    expect(row.lease_epoch).toBe(1);
    expect(row.recovery_action).toBe("adopted");
  });

  test("a crash between adoption proof and apply converges on the next pass with no observation", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE), 120_000);
    db.raw.prepare(`UPDATE review_publications SET phase = 'sending', attempts = 1 WHERE id = 'pub-1'`).run();

    const first = await reconcile(db, {
      now: () => T0,
      reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
    });
    expect(first.applied).toBe(1);

    // Rewind to the post-proof / pre-apply window the crash would leave.
    db.raw
      .prepare(
        `UPDATE review_publications SET phase = 'confirmed', recovery_state = 'pending',
           applied_ms = NULL, holder = NULL, lease_until_ms = ? WHERE id = 'pub-1'`,
      )
      .run(T0 - 1);
    db.raw.prepare("DELETE FROM reviews").run();
    db.raw.prepare("DELETE FROM review_findings").run();

    let observed = 0;
    const second = await reconcile(db, {
      now: () => T0 + 1_000,
      reviewer: okReviewer({
        observePublication: async () => {
          observed += 1;
          throw new Error("a confirmed row needs no observation");
        },
      }),
    });

    expect(observed).toBe(0);
    expect(second.applied).toBe(1);
    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    expect(reviews.n).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("adoption writes no review, no finding, no usage and calls no model", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    await reconcile(db, {
      now: () => T0,
      reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
    });

    const reviews = db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    const findings = db.raw.query("SELECT COUNT(*) AS n FROM review_findings").get() as { n: number };
    const usage = db.raw.query("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number };
    const tokenUsage = db.raw.query("SELECT COUNT(*) AS n FROM review_token_usage").get() as { n: number };
    expect(reviews.n).toBe(0);
    expect(findings.n).toBe(0);
    expect(usage.n).toBe(0);
    expect(tokenUsage.n).toBe(0);
  });
});

describe("runtime lifecycle selection", () => {
  function minimumRequestSettings(db: TestD1) {
    for (const [field, key] of [
      ["lifecycleMaxRequests", "max_requests"],
      ["lifecyclePublicationLaneMaxRequests", "publication_lane_max_requests"],
      ["lifecycleThreadOperationRequests", "thread_operation_requests"],
    ] as const) db.raw.prepare("INSERT INTO review_runtime_settings (key,value,updated_at) VALUES (?,?,'now')")
      .run(`platform.reconcile.lifecycle.${key}`, String(RECONCILE_LIMITS[field].min));
  }

  test("minimum request budgets publish one cold prepared row", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    minimumRequestSettings(db);
    await seedPrepared(db, "minimum-publication", reviewPayload(SCOPE), 120_000);
    const { credentials, plan, send } = RECONCILE_REQUEST_ESTIMATES;
    let dispatched = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async ({ transport }) => {
        dispatched += await meterRequests(transport!, credentials);
        return okResolution({
          planReviewUpsert: async () => {
            dispatched += await meterRequests(transport!, plan);
            return { action: "create", round: 1 };
          },
          postPreparedReview: async () => {
            const sent = await meterRequests(transport!, send);
            dispatched += sent;
            if (sent !== send) throw new Error("send budget refused");
            return { commentId: 777 };
          },
        });
      },
    });
    expect(dispatched).toBe(credentials + plan + send);
    expect(summary.applied).toBe(1);
    expect(pubRow(db, "minimum-publication")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("minimum request budgets resolve one cold thread row", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    minimumRequestSettings(db);
    await seedPrepared(db, "minimum-thread", degradedPayload(SCOPE), 0);
    db.raw.prepare("UPDATE review_publications SET phase='superseded', recovery_state='done' WHERE id='minimum-thread'").run();
    seedFindingRow(db, "minimum-finding", "minimum-thread", SCOPE, "addressed");
    seedThreadRow(db, {
      id: "minimum-association", publicationId: "minimum-thread", findingRowId: "minimum-finding",
      scope: SCOPE, verified: verifiedFor("minimum-association", "minimum-finding"),
    });
    const { credentials, discovery, plan } = RECONCILE_REQUEST_ESTIMATES;
    let dispatched = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async ({ transport }) => {
        dispatched += await meterRequests(transport!, credentials);
        return okResolution({
          resolveFindingThread: async () => {
            for (const requests of [discovery, discovery, plan, discovery]) {
              const sent = await meterRequests(transport!, requests);
              dispatched += sent;
              if (sent !== requests) return { kind: "retry", reason: "api" };
            }
            return { kind: "resolved", threadId: "thread-minimum", adopted: false, outdated: false, lateChange: false };
          },
        });
      },
    });
    expect(dispatched).toBe(credentials + discovery + discovery + plan + discovery);
    expect(summary.resolved).toBe(1);
  });

  test("minimum budgets leave cold credential headroom for a different thread pair", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    seedApp(db, APP_B, { githubAppId: 1002, installationId: SCOPE_B.installationId });
    minimumRequestSettings(db);
    await seedPrepared(db, "headroom-publication", reviewPayload(SCOPE), 120_000);
    await seedPrepared(db, "headroom-thread", degradedPayload(SCOPE_B), 0);
    db.raw.prepare("UPDATE review_publications SET phase='superseded', recovery_state='done' WHERE id='headroom-thread'").run();
    seedFindingRow(db, "headroom-finding", "headroom-thread", SCOPE_B, "addressed");
    seedThreadRow(db, {
      id: "headroom-association", publicationId: "headroom-thread", findingRowId: "headroom-finding",
      scope: SCOPE_B, verified: verifiedFor("headroom-association", "headroom-finding"),
    });
    const { credentials, discovery, plan, send } = RECONCILE_REQUEST_ESTIMATES;
    let publicationRequests = 0;
    let threadRequests = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async ({ appId, transport }) => {
        const cold = await meterRequests(transport!, credentials);
        if (appId === APP) publicationRequests += cold;
        else threadRequests += cold;
        return okResolution({
          planReviewUpsert: async () => {
            publicationRequests += await meterRequests(transport!, plan);
            return { action: "create", round: 1 };
          },
          postPreparedReview: async () => {
            const sent = await meterRequests(transport!, send);
            publicationRequests += sent;
            if (sent !== send) throw new Error("send budget refused");
            return { commentId: 777 };
          },
          resolveFindingThread: async () => {
            for (const requests of [discovery, discovery, plan, discovery]) {
              const sent = await meterRequests(transport!, requests);
              threadRequests += sent;
              if (sent !== requests) return { kind: "retry", reason: "api" };
            }
            return { kind: "resolved", threadId: "thread-headroom", adopted: false, outdated: false, lateChange: false };
          },
        });
      },
    });
    expect(publicationRequests).toBe(RECONCILE_LIMITS.lifecyclePublicationLaneMaxRequests.min);
    expect(summary, JSON.stringify({ summary, publicationRequests, threadRequests })).toMatchObject({ applied: 1, resolved: 1, errors: 0 });
    expect(threadRequests).toBe(credentials + discovery + discovery + plan + discovery);
    expect(threadRow(db, "headroom-association").resolution_state).not.toBe("local-error");
  });

  test("a parked row cannot starve a newly due one, and terminal rows are never selected", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    for (let index = 0; index < 3; index += 1) {
      await seedPrepared(db, `old-${index}`, reviewPayload({ ...SCOPE, prNumber: 300 + index }), 500_000);
      db.raw.prepare("UPDATE review_publications SET attempts = 2, phase = 'unknown' WHERE id = ?").run(`old-${index}`);
    }
    await seedPrepared(db, "fresh-1", reviewPayload({ ...SCOPE, prNumber: 400 }), 100);
    db.raw
      .prepare("UPDATE review_publications SET phase = 'superseded', recovery_state = 'done' WHERE id = 'old-0'")
      .run();
    db.raw
      .prepare("UPDATE review_publications SET phase = 'failed' WHERE id = 'old-1'")
      .run();

    const selected = await listPublicationRecovery(db, T0, 2, 5);
    const ids = selected.map((row) => row.id);
    // Reserved slot: one never-attempted row joins the batch even though the
    // older deferred rows are due first; terminal phases never appear.
    expect(ids).toContain("fresh-1");
    expect(ids).not.toContain("old-0");
    expect(ids).not.toContain("old-1");
    expect(ids).toEqual(["old-2", "fresh-1"]);
    db.raw.close();
  });

  test("a scan reservation that cannot fit leaves the row unclaimed and spends no attempt", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "scan-a", reviewPayload(SCOPE, { round: 1 }), 120_000);
    await seedPrepared(db, "scan-b", reviewPayload({ ...SCOPE, prNumber: 43 }, { round: 1 }), 120_000);
    db.raw.prepare("UPDATE review_publications SET phase = 'unknown' WHERE id IN ('scan-a','scan-b')").run();
    // The lane's minimum allowance cannot also hold the credential probe plus
    // one complete scan, so discovery must never claim either row.
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('platform.reconcile.lifecycle.publication_lane_max_requests', ?, 'now')")
      .run(String(RECONCILE_LIMITS.lifecyclePublicationLaneMaxRequests.min));

    let reviewerCalls = 0;
    let discussions = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async (input) => {
        reviewerCalls += 1;
        await meterRequests(input.transport!, 4);
        return okResolution({
          listDiscussion: async () => {
            discussions += 1;
            throw new Error("discovery must not start without scan headroom");
          },
        });
      },
    });

    expect(discussions).toBe(0);
    expect(reviewerCalls).toBe(1);
    expect(summary.examined).toBe(2);
    for (const id of ["scan-a", "scan-b"]) {
      expect(pubRow(db, id)).toMatchObject({ phase: "unknown", attempts: 0, lease_until_ms: null, recovery_state: "pending" });
    }
    db.raw.close();
  });

  test("configured selection limit and attempt cap bound a pass with one snapshot", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    for (let index = 0; index < 3; index += 1) await seedConfirmedCrashed(db, `runtime-${index}`, reviewPayload({ ...SCOPE, prNumber: 200 + index }));
    db.raw.prepare("UPDATE review_publications SET attempts = 2 WHERE id = 'runtime-0'").run();
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run("platform.reconcile.lifecycle.select_limit", "1", "now");
    db.raw.prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)").run("platform.reconcile.lifecycle.max_attempts", "2", "now");
    let reads = 0;
    const original = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = original(sql);
      if (sql.includes("review_runtime_settings WHERE key IN")) reads += 1;
      return statement;
    };
    const result = await reconcile(db, { now: () => T0 });
    expect(result.examined).toBe(1);
    expect(reads).toBe(1);
    // A confirmed row carrying proof is applyable regardless of the automatic
    // attempt cap: apply must never be starved (§8.1, Task 2 selection).
    expect(pubRow(db, "runtime-0").phase).toBe("applied");
    db.raw.close();
  });
});

/** Every durable publication fact this database holds, oldest first. */
function publicationFactsOf(
  db: TestD1,
): Array<{ attempt_id: string | null; lane: unknown; outcome: unknown }> {
  const rows = db.raw
    .query("SELECT attempt_id, data_json FROM review_attempt_events WHERE event = 'reconcile_publication_finished' ORDER BY id")
    .all() as Array<{ attempt_id: string | null; data_json: string }>;
  return rows.map((row) => {
    const data = JSON.parse(row.data_json) as { lane?: unknown; outcome?: unknown };
    return { attempt_id: row.attempt_id, lane: data.lane, outcome: data.outcome };
  });
}

describe("publication reconciliation facts are durable events", () => {
  test("a confirmed publication's apply is one applied fact, registered with the invocation", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedConfirmedCrashed(db, "pub-1", reviewPayload(SCOPE));

    const pending: Promise<unknown>[] = [];
    await reconcile(db, {
      now: () => T0 + 1_000,
      waitUntil: (promise) => void pending.push(promise),
      reviewer: async () => {
        throw new Error("no GitHub expected for a local apply");
      },
    });
    // The write is registered with the scheduled invocation, not awaited by the lane.
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    expect(publicationFactsOf(db)).toEqual([
      { attempt_id: DEFAULT_ADMITTED_ATTEMPT, lane: "publication", outcome: "applied" },
    ]);
  });

  test("a stale prepared round is one superseded fact", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE, { round: 1 }), 120_000);

    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({ planReviewUpsert: async () => ({ action: "update", commentId: 9, round: 2 }) }),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(publicationFactsOf(db).map((fact) => [fact.lane, fact.outcome])).toEqual([
      ["publication", "superseded"],
    ]);
  });

  test("a prepared send is one sent fact on the publication lane", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", reviewPayload(SCOPE, { round: 2 }), 120_000);

    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async () => ({ action: "update", commentId: 9, round: 2 }),
        postPreparedReview: async () => ({ commentId: 555 }),
      }),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(publicationFactsOf(db).map((fact) => [fact.lane, fact.outcome])).toEqual([
      ["publication", "sent"],
    ]);
  });

  test("an adopted publication is one adopted fact on the publication lane", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    const pending: Promise<unknown>[] = [];
    await reconcile(db, {
      now: () => T0,
      waitUntil: (promise) => void pending.push(promise),
      reviewer: observing(
        { kind: "found", commentId: 8002, evidence: observationEvidence() },
        { botLogin: "acme-inspector[bot]" },
      ),
    });
    await Promise.all(pending);

    expect(publicationFactsOf(db).map((fact) => [fact.lane, fact.outcome])).toEqual([
      ["publication", "discovered"],
      ["publication", "applied"],
    ]);
  });
});

/** An uncertain row whose prior dispatch ended in a COMPLETED exchange (a
 *  502, say): quiescent, so a later complete absence observation may certify. */
async function seedQuiescent(db: TestD1, dispatch = "completed", evidence = "HTTP 502: bad gateway"): Promise<void> {
  await seedUncertain(db);
  db.raw
    .prepare(`UPDATE review_publications SET dispatch_state = ?, dispatch_evidence_json = ? WHERE id = 'pub-1'`)
    .run(dispatch, evidence);
}

describe("conditional stored-payload republish (recovery §5)", () => {
  test("complete absence plus quiescent dispatch sends the stored payload exactly once", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    const sends: Array<Record<string, unknown>> = [];
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async (input) => {
          sends.push({ ...input });
          return { posted: true, commentId: 9001 };
        },
      }),
    });

    expect(sends).toHaveLength(1);
    // The send is the IMMUTABLE stored payload: same id, body, target, round.
    expect(sends[0]).toMatchObject({
      publicationId: "pub-1",
      headSha: SHA,
      round: 1,
      targetCommentId: null,
      body: "degraded body",
    });
    expect(summary.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
    const row = db.raw
      .query(`SELECT id, recovery_action, proof_json, action_evidence_digest FROM review_publications`)
      .all() as Array<{ id: string; recovery_action: string; proof_json: string | null; action_evidence_digest: string | null }>;
    // No second publication row, no round change, proof landed, terminal action.
    expect(row).toHaveLength(1);
    expect(row[0]!.recovery_action).toBe("republished");
    expect((JSON.parse(row[0]!.proof_json!) as PublicationProof).commentId).toBe(9001);
    expect(row[0]!.action_evidence_digest).not.toBeNull();
  });

  test("an absence observation without quiescence refuses to certify or send", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);

    let sends = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
        postPreparedDegraded: async () => {
          sends += 1;
          return { posted: true, commentId: 9001 };
        },
      }),
    });

    expect(sends).toBe(0);
    expect(summary.applied).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    const row = db.raw
      .query(`SELECT action_evidence_digest, proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { action_evidence_digest: string | null; proof_json: string | null };
    expect(row.action_evidence_digest).toBeNull();
    expect(row.proof_json).toBeNull();
  });

  test("a possibly-sent dispatch stays unconfirmable across passes — no blind second send", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedUncertain(db);
    db.raw
      .prepare(`UPDATE review_publications SET dispatch_state = 'possibly-sent', dispatch_evidence_json = 'no response observed' WHERE id = 'pub-1'`)
      .run();

    let sends = 0;
    const reviewer = okReviewer({
      observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
      postPreparedDegraded: async () => {
        sends += 1;
        return { posted: true, commentId: 9001 };
      },
    });
    await reconcile(db, { now: () => T0, reviewer });
    await reconcile(db, { now: () => T0 + 600_000, reviewer });

    expect(sends).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
  });

  test("a 502 is recorded as a completed exchange and never re-sent in the same pass", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    const badGateway = Object.assign(new Error("Bad Gateway"), { status: 502 });
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          throw badGateway;
        },
      }),
    });

    expect(summary.unknown).toBe(1);
    const row = db.raw
      .query(`SELECT phase, dispatch_state, dispatch_evidence_json, publication_evidence, proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as {
        phase: string; dispatch_state: string; dispatch_evidence_json: string;
        publication_evidence: string | null; proof_json: string | null;
      };
    // Quiescent (a completed exchange), but still no statement about whether
    // the comment exists: the stored class stays unset and reads unconfirmable.
    expect(row).toMatchObject({ phase: "unknown", dispatch_state: "completed" });
    expect(row.dispatch_evidence_json).toContain("502");
    expect(publicationEvidenceOf(row)).toBe("unconfirmable");
  });

  test("a first-send 502 row is adopted when the comment exists and republished only from complete absence", async () => {
    // Exactly the row the consumer's first send leaves behind after a 502:
    // claimed (`sending`), one attempt, the durable completed exchange, no proof.
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'sending', attempts = 1,
                dispatch_state = 'completed', dispatch_evidence_json = 'HTTP 502: error code: 502'
          WHERE id = 'pub-1'`,
      )
      .run();

    let sends = 0;
    const send = async () => {
      sends += 1;
      return { posted: true, commentId: 9100 };
    };
    // Quiescence alone is not send authority: an incomplete enumeration can
    // neither certify absence nor dispatch the stored payload.
    const incomplete = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "incomplete",
          reason: "page-limit",
          evidence: observationEvidence({ coverage: "incomplete", finalPageStable: false }),
        }),
        postPreparedDegraded: send,
      }),
    });
    expect(sends).toBe(0);
    expect(incomplete.applied).toBe(0);
    expect(pubRow(db, "pub-1").phase).toBe("unknown");
    expect(
      (db.raw
        .prepare(`SELECT action_evidence_digest, proof_json FROM review_publications WHERE id = 'pub-1'`)
        .get() as { action_evidence_digest: string | null; proof_json: string | null }).action_evidence_digest,
    ).toBeNull();

    // The comment did land after all: exact discovery adopts it, never a send.
    const adopted = await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async () => ({ kind: "found", commentId: 9100, evidence: observationEvidence() }),
        postPreparedDegraded: send,
      }),
    });
    expect(sends).toBe(0);
    expect(adopted.applied).toBe(1);
    expect(pubRow(db, "pub-1")).toMatchObject({ phase: "applied", recovery_state: "done" });
  });

  test("a lost response records possibly-sent and the next pass adopts instead of resending", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    let sends = 0;
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          sends += 1;
          throw new Error("socket hang up");
        },
      }),
    });
    expect(sends).toBe(1);
    expect(
      (db.raw.prepare(`SELECT dispatch_state FROM review_publications WHERE id = 'pub-1'`).get() as { dispatch_state: string }).dispatch_state,
    ).toBe("possibly-sent");

    const applied = await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: observing({ kind: "found", commentId: 9001, evidence: observationEvidence() }),
    });
    expect(sends).toBe(1);
    expect(applied.applied).toBe(1);
  });

  test("a typed zero-dispatch refusal refunds and returns to a fenced recoverable state", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    let sends = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
        postPreparedDegraded: async () => {
          sends += 1;
          throw new PublicationAuthorityUnavailable("the journal claim is no longer held — nothing was sent");
        },
      }),
    });

    expect(sends).toBe(1);
    expect(summary.applied).toBe(0);
    const row = db.raw
      .query(`SELECT phase, recovery_action, action_success, attempts, dispatch_state, proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as {
        phase: string; recovery_action: string; action_success: string | null;
        attempts: number; dispatch_state: string; proof_json: string | null;
      };
    // The phase is whatever the authorization left (`sending` for a row that
    // was already possibly-sent); the action is the fenced recoverable state.
    expect(row).toMatchObject({
      phase: "sending",
      recovery_action: "ready-to-send",
      action_success: null,
      dispatch_state: "zero-dispatch",
    });
    expect(row.proof_json).toBeNull();
    // Refunded: the discovery claim's attempt survives, the refused send's does not.
    expect(row.attempts).toBe(1);
    // Neither the ordinary first-send path nor a blind sender can take it.
    expect(await claimPublication(db, "pub-1", "consumer", T0 + 1000, "prepared")).toBeNull();
  });

  test("a certificate older than its freshness window authorizes nothing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    let sends = 0;
    const reviewer = okReviewer({
      observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
      postPreparedDegraded: async () => {
        sends += 1;
        return { posted: true, commentId: 9001 };
      },
    });
    // First pass certifies but the send is refused before dispatch.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
        postPreparedDegraded: async () => {
          sends += 1;
          throw new PublicationAuthorityUnavailable("nothing was sent");
        },
      }),
    });
    expect(sends).toBe(1);
    expect(
      (db.raw.prepare(`SELECT recovery_action FROM review_publications WHERE id = 'pub-1'`).get() as { recovery_action: string }).recovery_action,
    ).toBe("ready-to-send");

    // Well past the window the certificate is stale: the row falls back to
    // discovery instead of sending on old evidence.
    await reconcile(db, { now: () => T0 + 10 * 60_000, reviewer });
    expect(
      (db.raw.prepare(`SELECT recovery_action FROM review_publications WHERE id = 'pub-1'`).get() as { recovery_action: string }).recovery_action,
    ).toBe("discovering");
  });
});

describe("dispatch quiescence is never reused across an authorization (L2)", () => {
  test("authorization flips the prior dispatch fact so a crash cannot certify absence again", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // A send whose fence refuses: zero dispatch, refund, ready-to-send again.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({ kind: "absent", evidence: observationEvidence() }),
        postPreparedDegraded: async () => {
          throw new PublicationAuthorityUnavailable("nothing was sent");
        },
      }),
    });
    const digest = (
      db.raw.prepare(`SELECT action_evidence_digest FROM review_publications WHERE id = 'pub-1'`).get() as {
        action_evidence_digest: string | null;
      }
    ).action_evidence_digest;
    expect(digest).not.toBeNull();

    // Authorize under a fresh claim, then simulate a crash before any outcome:
    // the PREVIOUS completed(502) fact must no longer describe the row.
    const lease = (await claimPublicationRepublish(db, { publicationId: "pub-1", holder: "sender", nowMs: T0 + 1000 }))!;
    expect(lease).not.toBeNull();
    expect(await authorizePublicationRepublish(db, "pub-1", lease, digest!, T0 + 1000)).toEqual(lease);
    const row = db.raw
      .query(`SELECT dispatch_state, dispatch_evidence_json, recovery_action FROM review_publications WHERE id = 'pub-1'`)
      .get() as { dispatch_state: string; dispatch_evidence_json: string; recovery_action: string };
    expect(row).toMatchObject({ dispatch_state: "possibly-sent", recovery_action: "sending" });
    expect(row.dispatch_evidence_json).toContain("no dispatch outcome recorded");

    // A later complete absence observation cannot certify: the row is no longer
    // quiescent, so a certificate claiming the old dispatch fact is refused.
    db.raw
      .prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL, recovery_action = 'discovering' WHERE id = 'pub-1'`)
      .run();
    const again = (await claimPublicationRecovery(db, { publicationId: "pub-1", holder: "recovery", nowMs: T0 + 2000 }))!;
    const certificate = {
      publicationId: "pub-1",
      scope: SCOPE,
      headSha: SHA,
      kind: "degraded" as const,
      round: 1,
      targetCommentId: null,
      bodySha256: "c".repeat(64),
      observationId: "obs",
      observedMs: T0 + 2000,
      claimEpoch: again.lease.epoch,
      actionGeneration: again.action.generation,
      appId: APP,
      provenance: "rest:performed_via_github_app:1001",
      dispatch: { state: "completed" as const, evidence: "HTTP 502: bad gateway" },
      coverage: { pages: 2, complete: true, finalCount: 3, stable: true },
      targetObservation: "absent" as const,
      targetBodySha256: null,
      candidates: { exact: 0, samePublicationId: 0, sameTarget: 0, newerRound: 0, foreignApp: 0 },
      evidenceDigest: "f".repeat(64),
    };
    expect(await recordPublicationAbsence(db, "pub-1", again.lease, certificate, T0 + 2001)).toBe(false);
  });

  test("a plain Error that merely says 'timed out' is possibly-sent, not quiescent", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          throw new Error("request timed out while publishing");
        },
      }),
    });
    expect(
      (db.raw.prepare(`SELECT dispatch_state FROM review_publications WHERE id = 'pub-1'`).get() as { dispatch_state: string })
        .dispatch_state,
    ).toBe("possibly-sent");
  });

  test("a named abort/timeout error is still only possibly-sent — no name guessing", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", degradedPayload(SCOPE), 120_000);

    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        planReviewUpsert: async (): Promise<UpsertPlan> => ({ action: "create", round: 1 }),
        postPreparedDegraded: async () => {
          throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
        },
      }),
    });
    expect(
      (db.raw.prepare(`SELECT dispatch_state FROM review_publications WHERE id = 'pub-1'`).get() as { dispatch_state: string })
        .dispatch_state,
    ).toBe("possibly-sent");
  });
});

describe("an update whose target still shows the verified previous round (L2)", () => {
  async function seedQuiescentUpdate(pay: PublicationPayload): Promise<TestD1> {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "pub-1", pay, 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications SET phase = 'sending', attempts = 1,
           dispatch_state = 'completed', dispatch_evidence_json = 'HTTP 502: bad gateway' WHERE id = 'pub-1'`,
      )
      .run();
    return db;
  }

  test("degraded: a 502 update republishes over the verified previous-round target", async () => {
    const pay = degradedPayload(SCOPE, { round: 2, targetCommentId: 7, body: "degraded round 2" });
    const db = await seedQuiescentUpdate(pay);
    const sends: Array<Record<string, unknown>> = [];
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({
            target: { commentId: 7, state: "previous-round", bodySha256: "b".repeat(64) },
          }),
        }),
        postPreparedDegraded: async (input) => {
          sends.push({ ...input });
          return { posted: true, commentId: 9100 };
        },
      }),
    });

    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ publicationId: "pub-1", targetCommentId: 7, round: 2, body: "degraded round 2" });
    // The send is bound to the certified operation, never a fresh choice.
    expect(sends[0]!.authorizedDispatch).toMatchObject({ operation: "update" });
    expect(summary.applied).toBe(1);
    const row = db.raw
      .query(`SELECT phase, recovery_action, proof_json, action_evidence_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { phase: string; recovery_action: string; proof_json: string; action_evidence_json: string };
    expect(row).toMatchObject({ phase: "applied", recovery_action: "republished" });
    expect((JSON.parse(row.proof_json) as PublicationProof).commentId).toBe(9100);
    expect(JSON.parse(row.action_evidence_json).targetObservation).toBe("expected-previous-target");
  });

  test("review: a 502 update republishes the stored round over the previous-round target", async () => {
    const pay = reviewPayload(SCOPE, { round: 2, targetCommentId: 7, body: "review round 2" });
    const db = await seedQuiescentUpdate(pay);
    const sends: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({
            target: { commentId: 7, state: "previous-round", bodySha256: "b".repeat(64) },
          }),
        }),
        postPreparedReview: async (input) => {
          sends.push({ ...input });
          return { commentId: 9200 };
        },
      }),
    });

    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ publicationId: "pub-1", targetCommentId: 7, round: 2, body: "review round 2" });
    expect(sends[0]!.authorizedDispatch).toMatchObject({ operation: "update" });
    const row = db.raw
      .query(`SELECT proof_json, action_evidence_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null; action_evidence_json: string };
    expect((JSON.parse(row.proof_json!) as PublicationProof).commentId).toBe(9200);
    expect(JSON.parse(row.action_evidence_json).targetObservation).toBe("expected-previous-target");
  });

  test("a certified dispatch whose state moved drops the certificate and returns to discovery (QC2-01)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    let sent: Record<string, unknown> | undefined;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async (input) => {
          sent = { ...input };
          throw new PublicationDispatchDrift("the PR head moved since the certificate");
        },
      }),
    });

    // The sender was bound to the certified CREATE, never a fresh choice.
    expect(sent?.authorizedDispatch).toMatchObject({ operation: "create" });
    expect(summary.applied).toBe(0);
    const row = db.raw
      .query(
        `SELECT recovery_action, action_evidence_digest, action_evidence_json, dispatch_state, proof_json
           FROM review_publications WHERE id = 'pub-1'`,
      )
      .get() as {
        recovery_action: string;
        action_evidence_digest: string | null;
        action_evidence_json: string | null;
        dispatch_state: string;
        proof_json: string | null;
      };
    // The stale certificate is gone, the dispatch is provably zero-effect, and
    // the row owes a fresh observation before any new send.
    expect(row).toMatchObject({
      recovery_action: "discovering",
      action_evidence_digest: null,
      action_evidence_json: null,
      dispatch_state: "zero-dispatch",
      proof_json: null,
    });
  });

  test("a DISPATCHED drift charges the attempt; a zero-dispatch one refunds it (BUG-02)", async () => {
    // Two identical rows, two drift proofs: the refused update (403/404)
    // reached GitHub, so only the pre-dispatch drift may return the attempt.
    async function drift(refusalStatus?: number): Promise<Record<string, unknown>> {
      const db = createMigratedTestD1();
      seedApp(db, APP);
      await seedQuiescent(db);
      db.raw
        .prepare(
          `UPDATE review_publications
              SET attempts = 2, trigger_action_armed = 1, trigger_attempts = 0, trigger_max_attempts = 2
            WHERE id = 'pub-1'`,
        )
        .run();
      await reconcile(db, {
        now: () => T0,
        reviewer: okReviewer({
          observePublication: async () => ({
            kind: "absent",
            evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
          }),
          postPreparedDegraded: async () => {
            // Exactly what the sender throws: the refusal's own status, never
            // a hand-attached field that production does not set.
            throw new PublicationDispatchDrift(
              refusalStatus === undefined
                ? "the PR head moved since the certificate"
                : `certified degraded update of comment 7 was refused (HTTP ${refusalStatus}) — a recovery certificate never falls back to a create`,
              refusalStatus,
            );
          },
        }),
      });
      const row = db.raw
        .query(
          `SELECT recovery_action, action_evidence_digest, dispatch_state, attempts, trigger_attempts, proof_json
             FROM review_publications WHERE id = 'pub-1'`,
        )
        .get() as Record<string, unknown>;
      return row;
    }

    expect(await drift(404)).toMatchObject({
      recovery_action: "discovering",
      action_evidence_digest: null,
      dispatch_state: "completed",
      proof_json: null,
      // 2 seeded + 1 republish claim, never refunded.
      attempts: 3,
      trigger_attempts: 1,
    });
    expect(await drift()).toMatchObject({
      recovery_action: "discovering",
      dispatch_state: "zero-dispatch",
      proof_json: null,
      // The same claim is returned: nothing left the Worker.
      attempts: 2,
      trigger_attempts: 0,
    });
  });

  test("a certified but NOT YET AUTHORIZED create may not claim a new comment id (QC2-02/A3)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: the absence was certified, but the send was refused BEFORE
    // dispatch — the certificate is retained and nothing was authorized.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new PreparedSendRejected("refused before dispatch");
        },
      }),
    });
    const row = db.raw
      .query(`SELECT recovery_action, action_success, action_evidence_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { recovery_action: string; action_success: string | null; action_evidence_json: string | null };
    // Certificate retained, send right NOT granted.
    expect(row).toMatchObject({ recovery_action: "ready-to-send", action_success: null });
    expect(JSON.parse(row.action_evidence_json!).targetObservation).toBe("absent");

    // Pass 2: the certificate is stale, so discovery runs — without any create
    // authorization, an exact comment at a NEW id stays a target conflict.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "conflict",
            reason: "target-mismatch",
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9400],
            }),
          };
        },
      }),
    });

    expect(observed[0]?.authorizedCreate).toBeUndefined();
  });

  test("a failed discovery read keeps the authorized create claim for the next claim (A3)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: authorized create dispatched, response lost.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new Error("socket hang up");
        },
      }),
    });

    // Pass 2: discovery's own read fails — the row must keep its authorization.
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async () => {
          throw new Error("network unreachable");
        },
      }),
    });
    expect(
      (db.raw
        .prepare(`SELECT action_success, action_evidence_json FROM review_publications WHERE id = 'pub-1'`)
        .get() as { action_success: string | null; action_evidence_json: string | null }).action_success,
    ).toBe("republished");

    // Pass 3: the next claim still resumes as an AUTHORIZED create.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 1_200_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "found",
            commentId: 9500,
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9500],
            }),
          };
        },
      }),
    });
    expect(observed[0]?.authorizedCreate).toBe(true);
  });

  test("an unauthorized certificate with a candidate and no proof cannot claim a new id (A3)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: absence certified, the send refused BEFORE dispatch — the
    // certificate remains but no send was authorized (the refund cleared it).
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new PreparedSendRejected("refused before dispatch");
        },
      }),
    });
    // Discovery wrote the candidate for the comment it found; its proof never
    // landed (the claim was released by the crash) and the row was migrated.
    const orphan = (await claimPublicationRecovery(db, {
      publicationId: "pub-1",
      holder: "crashed-discovery",
      nowMs: T0 + 1000,
    }))!;
    expect(await markPublicationAdoptionCandidate(db, "pub-1", orphan.lease, T0 + 1100)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();
    const migrated = db.raw
      .prepare(`SELECT send_authorized_ms, adoption_candidate_ms FROM review_publications WHERE id = 'pub-1'`)
      .get() as { send_authorized_ms: number | null; adoption_candidate_ms: number | null };
    expect(migrated).toEqual({ send_authorized_ms: null, adoption_candidate_ms: T0 + 1100 });

    // The next discovery must NOT claim the found id as its own create.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "conflict",
            reason: "target-mismatch",
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9700],
            }),
          };
        },
      }),
    });
    expect(observed[0]?.authorizedCreate).toBeUndefined();
  });

  test("a migrated row whose authorization is provable keeps claiming its create (A3)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: an authorized create whose response was lost.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new Error("socket hang up");
        },
      }),
    });

    // The PRE-0151 row shape: the authorization existed only in action_success.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET send_authorized_ms = NULL, adoption_candidate_ms = NULL,
                action_success = 'republished', action_ms = ?, updated_ms = ?
          WHERE id = 'pub-1'`,
      )
      .run(T0 + 1000, T0 + 1000);
    const backfill = readFileSync(
      new URL("../../migrations/0151_publication_send_authority.sql", import.meta.url),
      "utf8",
    ).match(/UPDATE[\s\S]*?;/g) ?? [];
    for (const statement of backfill) db.raw.run(statement);
    expect(
      (db.raw.prepare(`SELECT send_authorized_ms FROM review_publications WHERE id = 'pub-1'`).get() as {
        send_authorized_ms: number | null;
      }).send_authorized_ms,
    ).not.toBeNull();

    // The next discovery still resumes the authorized create.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "found",
            commentId: 9800,
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9800],
            }),
          };
        },
      }),
    });
    expect(observed[0]?.authorizedCreate).toBe(true);
  });

  test("a candidate whose proof never landed still lets discovery claim the authorized create (A3)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: the authorized create was dispatched and its response was lost.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new Error("socket hang up");
        },
      }),
    });
    // The discovery candidate was persisted through the real store call; its
    // proof write never landed (the claim was released by the crash).
    const orphan = (await claimPublicationRecovery(db, {
      publicationId: "pub-1",
      holder: "crashed-discovery",
      nowMs: T0 + 1000,
    }))!;
    expect(await markPublicationAdoptionCandidate(db, "pub-1", orphan.lease, T0 + 1100)).toBe(true);
    db.raw.prepare(`UPDATE review_publications SET holder = NULL, lease_until_ms = NULL WHERE id = 'pub-1'`).run();

    // Pass 2: the next discovery still claims the create and adopts the comment.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "found",
            commentId: 9600,
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9600],
            }),
          };
        },
      }),
    });
    expect(observed[0]?.authorizedCreate).toBe(true);
    const row = db.raw
      .query(`SELECT phase, recovery_action, proof_json, adoption_candidate_ms, send_authorized_ms FROM review_publications WHERE id = 'pub-1'`)
      .get() as {
        phase: string;
        recovery_action: string;
        proof_json: string | null;
        adoption_candidate_ms: number | null;
        send_authorized_ms: number | null;
      };
    expect((JSON.parse(row.proof_json!) as PublicationProof).commentId).toBe(9600);
    // The candidate is the observation's outcome: the terminal action is adopted.
    expect(row).toMatchObject({ phase: "applied", recovery_action: "adopted" });
    expect(row.adoption_candidate_ms).not.toBeNull();
  });

  test("a lost create response leaves discovery allowed to adopt the new comment id (QC2-02)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedQuiescent(db);

    // Pass 1: absence certified, the create dispatched, its response lost.
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "absent",
          evidence: observationEvidence({ target: { commentId: null, state: "not-applicable", bodySha256: null } }),
        }),
        postPreparedDegraded: async () => {
          throw new Error("socket hang up");
        },
      }),
    });
    const certified = db.raw
      .query(`SELECT recovery_action, action_evidence_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { recovery_action: string; action_evidence_json: string | null };
    // The certificate survives an uncertain dispatch (the action stays
    // `sending`): it is what authorizes the bounded adoption of the comment
    // that create may have left behind.
    expect(certified.recovery_action).toBe("sending");
    expect(JSON.parse(certified.action_evidence_json!).targetObservation).toBe("absent");

    // Pass 2: the certificate is stale, so the row is rediscovered — and the
    // observer is told a CREATE was certified, so the new id is adoptable.
    const observed: Array<Record<string, unknown>> = [];
    await reconcile(db, {
      now: () => T0 + 600_000,
      reviewer: okReviewer({
        observePublication: async (input) => {
          observed.push({ ...input });
          return {
            kind: "found",
            commentId: 9300,
            evidence: observationEvidence({
              target: { commentId: null, state: "not-applicable", bodySha256: null },
              exactCandidateIds: [9300],
            }),
          };
        },
      }),
    });

    expect(observed[0]?.authorizedCreate).toBe(true);
    const proof = db.raw
      .query(`SELECT proof_json FROM review_publications WHERE id = 'pub-1'`)
      .get() as { proof_json: string | null };
    expect((JSON.parse(proof.proof_json!) as PublicationProof).commentId).toBe(9300);
  });

});

/**
 * Final QC (Track C): recovery budget refusals, the two independent attempt
 * lanes, selection fairness for a paused App, and the legacy proof→apply lane.
 */
describe("final QC — recovery budgets, lane counts and selection fairness", () => {
  function pubState(db: TestD1, id: string) {
    return db.raw
      .prepare(
        `SELECT phase, recovery_state, recovery_action, action_reason, attempts, trigger_attempts,
                next_attempt_ms, lease_until_ms, last_error
           FROM review_publications WHERE id = ?`,
      )
      .get(id) as {
      phase: string;
      recovery_state: string;
      recovery_action: string;
      action_reason: string | null;
      attempts: number;
      trigger_attempts: number;
      next_attempt_ms: number | null;
      lease_until_ms: number | null;
      last_error: string | null;
    };
  }

  test("QC3-01 a two-page scan refused mid-walk returns the attempt and finishes next pass", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "scan-multi", reviewPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'discovering', dispatch_state = 'possibly-sent'
          WHERE id = 'scan-multi'`,
      )
      .run();
    // The lane's minimum funds the credential probe and one page's walk, but
    // not the second page's stability re-pass: the refusal lands AFTER the claim.
    const laneKey = "platform.reconcile.lifecycle.publication_lane_max_requests";
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
      .run(laneKey, String(RECONCILE_LIMITS.lifecyclePublicationLaneMaxRequests.min));

    let pagesFetched = 0;
    let headsRead = 0;
    let refusedPasses = 0;
    // Mirrors the production observer's two-page walk (walk + stability pass +
    // head read) over the run transport, including its refusal classification.
    const reviewer: NonNullable<LifecycleReconcileDeps["reviewer"]> = async ({ transport }) => {
      await meterRequests(transport!, RECONCILE_REQUEST_ESTIMATES.credentials);
      return okResolution({
        observePublication: async () => {
          const read = async (label: string): Promise<boolean> => {
            try {
              await transport!.fetchImpl(`https://api.github.com/repos/acme/widgets/issues/42/comments?${label}`);
              return true;
            } catch {
              return false;
            }
          };
          for (const page of [1, 2, 1, 2]) {
            if (!(await read(`page=${page}`))) {
              refusedPasses += 1;
              return {
                kind: "unavailable" as const,
                reason: "budget-refused" as const,
                evidence: observationEvidence({
                  coverage: "unavailable",
                  finalPageStable: false,
                  pagesRead: pagesFetched,
                  declaredPages: 2,
                }),
              };
            }
            pagesFetched += 1;
          }
          if (!(await read("head"))) {
            refusedPasses += 1;
            return {
              kind: "unavailable" as const,
              reason: "budget-refused" as const,
              evidence: observationEvidence({
                coverage: "unavailable",
                finalPageStable: false,
                pagesRead: pagesFetched,
                declaredPages: 2,
              }),
            };
          }
          headsRead += 1;
          return {
            kind: "absent" as const,
            evidence: observationEvidence({ declaredPages: 2, observedAtMs: T0 }),
          };
        },
      });
    };

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    try {
    await reconcile(db, { now: () => T0, reviewer });
    expect(refusedPasses).toBe(1);
    const afterFirst = pubState(db, "scan-multi");
    expect(afterFirst).toMatchObject({
      attempts: 0, recovery_state: "pending", recovery_action: "idle", lease_until_ms: null,
    });
    expect(pagesFetched).toBe(3);
    expect(headsRead).toBe(0);

    // Next pass, raised headroom: the same scan completes and normal lane
    // accounting resumes (one attempt, a deferred unproven absence).
    db.raw.prepare("UPDATE review_runtime_settings SET value = ? WHERE key = ?")
      .run(String(RECONCILE_DEFAULTS.lifecyclePublicationLaneMaxRequests), laneKey);
    await reconcile(db, { now: () => T0 + 1_000, reviewer });
    expect(pagesFetched).toBe(7);
    expect(headsRead).toBe(1);
    expect(pubState(db, "scan-multi")).toMatchObject({ attempts: 1, recovery_state: "pending" });
    } finally {
      globalThis.fetch = realFetch;
    }
    db.raw.close();
  });

  test("QC3-01 a scan wider than the whole round cap is parked with its reason, not retried", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "scan-wide", reviewPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'discovering'
          WHERE id = 'scan-wide'`,
      )
      .run();
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "incomplete",
          reason: "budget-spent",
          evidence: observationEvidence({
            coverage: "incomplete",
            finalPageStable: false,
            pagesRead: 3,
            declaredPages: 100,
          }),
        }),
      }),
    });
    const row = pubState(db, "scan-wide");
    expect(row.recovery_state).toBe("local-error");
    expect(row.last_error).toContain("round cap");
    db.raw.close();
  });
  test("QC3-01 a target-bearing scan is parked when only its missing target read does not fit (BUG-01)", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    // 40 pages: walk + stability re-pass + head read is exactly the 81-request
    // round cap; the update's direct target read makes it 82.
    await seedPrepared(db, "scan-update", reviewPayload(SCOPE, { round: 2, targetCommentId: 7 }), 120_000);
    await seedPrepared(db, "scan-create", reviewPayload(SCOPE, { headSha: "f".repeat(40) }), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'discovering'
          WHERE id IN ('scan-update', 'scan-create')`,
      )
      .run();
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
      .run("platform.reconcile.lifecycle.max_requests", "81");
    await reconcile(db, {
      now: () => T0,
      reviewer: okReviewer({
        observePublication: async () => ({
          kind: "incomplete",
          reason: "budget-spent",
          evidence: observationEvidence({
            coverage: "incomplete",
            finalPageStable: false,
            pagesRead: 3,
            declaredPages: 40,
          }),
        }),
      }),
    });
    // The update can never certify absence inside the round: operator-visible
    // debt, not a recurring budget-refused livelock.
    const update = pubState(db, "scan-update");
    expect(update.recovery_state).toBe("local-error");
    expect(update.last_error).toContain("scan needs 82 requests");
    // The identical create scan fits the same cap, so it stays due instead.
    expect(pubState(db, "scan-create")).toMatchObject({ attempts: 0, recovery_state: "pending" });
    db.raw.close();
  });

  test("QC3-02 the user lane settles on its own count and survives automatic exhaustion", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "user-lane", reviewPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'discovering', attempts = 5,
                trigger_action_armed = 1, trigger_attempts = 0, trigger_max_attempts = 2
          WHERE id = 'user-lane'`,
      )
      .run();

    let observations = 0;
    const failing: NonNullable<LifecycleReconcileDeps["reviewer"]> = async () =>
      okResolution({
        observePublication: async () => {
          observations += 1;
          throw new Error("provider read failed");
        },
      });
    await reconcile(db, { now: () => T0, reviewer: failing });
    const afterFirst = pubState(db, "user-lane");
    expect(afterFirst).toMatchObject({ recovery_state: "pending", attempts: 6, trigger_attempts: 1 });
    expect(afterFirst.action_reason).not.toBe("attempt-budget");

    await reconcile(db, {
      now: () => T0 + 61_000,
      reviewer: observing({ kind: "found", commentId: 8002, evidence: observationEvidence() }),
    });
    expect(observations).toBe(1);
    expect(pubState(db, "user-lane")).toMatchObject({ phase: "applied", recovery_state: "done" });
    db.raw.close();
  });

  test("QC3-02 a crash after the final automatic claim is parked, never a fake pending", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "auto-crash", reviewPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'discovering', attempts = 1, lease_until_ms = ?
          WHERE id = 'auto-crash'`,
      )
      .run(T0 - 1);
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
      .run("platform.reconcile.lifecycle.max_attempts", "1");

    let reviewerCalls = 0;
    const summary = await reconcile(db, {
      now: () => T0,
      reviewer: async () => {
        reviewerCalls += 1;
        throw new Error("no work is admissible for an exhausted row");
      },
    });
    expect(reviewerCalls).toBe(0);
    expect(summary.examined).toBe(1);
    expect(pubState(db, "auto-crash")).toMatchObject({
      recovery_state: "local-error", recovery_action: "blocked", action_reason: "attempt-budget",
    });
    db.raw.close();
  });

  test("QC3-03 a paused ready row cannot hold the only slot from a healthy App", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    seedApp(db, APP_B, { githubAppId: 1002, installationId: SCOPE_B.installationId });
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, 'now')")
      .run("platform.reconcile.lifecycle.select_limit", "1");
    await seedPrepared(db, "paused", degradedPayload(SCOPE), 500_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'unknown', recovery_action = 'ready-to-send'
          WHERE id = 'paused'`,
      )
      .run();
    await seedPrepared(db, "healthy", reviewPayload(SCOPE_B), 120_000);

    let posts = 0;
    const reviewer: NonNullable<LifecycleReconcileDeps["reviewer"]> = async ({ appId }) =>
      okResolution(
        {
          planReviewUpsert: async () => ({ action: "create", round: 1 }),
          postPreparedReview: async () => {
            posts += 1;
            return { commentId: 777 };
          },
        },
        { paused: appId === APP },
      );

    await reconcile(db, { now: () => T0, reviewer });
    expect(pubState(db, "paused")).toMatchObject({
      attempts: 0, recovery_state: "pending", recovery_action: "idle", next_attempt_ms: T0 + 60_000,
    });
    expect(posts).toBe(0);

    await reconcile(db, { now: () => T0 + 30_000, reviewer });
    expect(posts).toBe(1);
    expect(pubState(db, "healthy").phase).toBe("applied");
    expect(pubState(db, "paused").attempts).toBe(0);
    db.raw.close();
  });

  test("QC3-07 a legacy confirmed+proof local-error row applies with no GitHub or model call", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    // A real assessment in the payload: applying it proves the whole chain
    // (claim -> apply chunks -> mark applied), not only the terminal marker.
    const payload = reviewPayload(SCOPE, {
      lifecycle: {
        ...lifecycleRound(["finding-row-1"]),
        assessments: [{
          rowId: "finding-row-1",
          disposition: "addressed",
          reason: "verified-fix",
          evidence: null,
          relatedCurrentFindingIndexes: [],
        }],
      },
    });
    await seedConfirmedCrashed(db, "legacy-proof", payload);
    seedFindingRow(db, "finding-row-1", "legacy-proof", SCOPE, "open");
    // Exactly the shape migration 0148 leaves for a pre-action row whose local
    // apply ran out after its remote publication was already proven.
    db.raw
      .prepare(
        `UPDATE review_publications
            SET attempts = 5, recovery_state = 'local-error', recovery_action = 'blocked',
                action_reason = 'legacy-exhausted', publication_evidence = 'published'
          WHERE id = 'legacy-proof'`,
      )
      .run();

    const summary = await reconcile(db, {
      now: () => T0 + 1_000,
      reviewer: async () => {
        throw new Error("a proven local apply needs no GitHub");
      },
    });
    expect(summary.applied).toBe(1);
    // End to end: the selector exposed it, the ordinary claim took it (one more
    // attempt), and the apply landed — with the proof still readable.
    const applied = db.raw
      .prepare(
        `SELECT phase, recovery_state, attempts, proof_json, applied_ms, lease_epoch, holder
           FROM review_publications WHERE id = 'legacy-proof'`,
      )
      .get() as {
      phase: string;
      recovery_state: string;
      attempts: number;
      proof_json: string | null;
      applied_ms: number | null;
      lease_epoch: number;
      holder: string | null;
    };
    expect(applied).toMatchObject({ phase: "applied", recovery_state: "done", attempts: 6, holder: null });
    expect(applied.applied_ms).not.toBeNull();
    expect(applied.proof_json).not.toBeNull();
    // The ordinary claim fenced the apply: the epoch advanced under a fresh lease.
    expect(applied.lease_epoch).toBeGreaterThanOrEqual(2);
    // The apply body really ran: the lifecycle assessment and its round landed.
    const finding = db.raw
      .prepare("SELECT state, last_assessment_json FROM review_findings WHERE id = 'finding-row-1'")
      .get() as { state: string; last_assessment_json: string | null };
    expect(finding.state).toBe("addressed");
    expect(finding.last_assessment_json).not.toBeNull();
    expect(
      (db.raw
        .prepare("SELECT COUNT(*) AS n FROM review_finding_rounds WHERE finding_row_id = 'finding-row-1'")
        .get() as { n: number }).n,
    ).toBe(1);
    db.raw.close();
  });

  test("QC3 review: a paused prepared recovery row resumes through discovery, never a first send", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "prepared-ready", degradedPayload(SCOPE), 120_000);
    // Recovery-owned prepared row: a certificate exists, the send was never
    // authorized (exactly the mixed-deployment shape QC3-06 describes).
    db.raw
      .prepare(
        `UPDATE review_publications
            SET recovery_action = 'ready-to-send', action_evidence_ms = ?,
                action_evidence_digest = 'certificate-digest', action_evidence_json = '{}'
          WHERE id = 'prepared-ready'`,
      )
      .run(T0 - 1_000);

    let plans = 0;
    let posts = 0;
    let observations = 0;
    let paused = true;
    const reviewer: NonNullable<LifecycleReconcileDeps["reviewer"]> = async () =>
      okResolution(
        {
          planReviewUpsert: async () => {
            plans += 1;
            return { action: "create", round: 1 };
          },
          postPreparedReview: async () => {
            posts += 1;
            return { commentId: 777 };
          },
          observePublication: async () => {
            observations += 1;
            return { kind: "unavailable", reason: "page-error", evidence: observationEvidence() };
          },
        },
        { paused },
      );

    await reconcile(db, { now: () => T0, reviewer });
    expect(pubState(db, "prepared-ready")).toMatchObject({
      phase: "unknown", recovery_action: "idle", attempts: 0, next_attempt_ms: T0 + 60_000,
    });
    expect(plans + posts + observations).toBe(0);

    paused = false;
    await reconcile(db, { now: () => T0 + 61_000, reviewer });
    // Unpaused, the row must re-discover and re-certify: the retained
    // certificate can no longer authorize a send, and the ordinary first-send
    // path is never taken for a recovery-owned row.
    expect(observations).toBe(1);
    expect(plans).toBe(0);
    expect(posts).toBe(0);
    expect(pubState(db, "prepared-ready")).toMatchObject({ phase: "unknown", attempts: 1 });
    db.raw.close();
  });

  test("QC3 review: a scan budget refund on a prepared row leaves it discovery-only", async () => {
    const db = createMigratedTestD1();
    seedApp(db, APP);
    await seedPrepared(db, "prepared-scan", reviewPayload(SCOPE), 120_000);
    db.raw
      .prepare(
        `UPDATE review_publications
            SET phase = 'prepared', recovery_action = 'discovering'
          WHERE id = 'prepared-scan'`,
      )
      .run();

    let plans = 0;
    let posts = 0;
    let observations = 0;
    let refuseScan = true;
    const reviewer: NonNullable<LifecycleReconcileDeps["reviewer"]> = async () =>
      okResolution({
        planReviewUpsert: async () => {
          plans += 1;
          return { action: "create", round: 1 };
        },
        postPreparedReview: async () => {
          posts += 1;
          return { commentId: 777 };
        },
        observePublication: async () => {
          observations += 1;
          if (refuseScan) {
            return {
              kind: "unavailable",
              reason: "budget-refused",
              evidence: observationEvidence({
                coverage: "unavailable",
                finalPageStable: false,
                pagesRead: 1,
                declaredPages: 2,
              }),
            };
          }
          return { kind: "unavailable", reason: "page-error", evidence: observationEvidence() };
        },
      });

    await reconcile(db, { now: () => T0, reviewer });
    expect(pubState(db, "prepared-scan")).toMatchObject({
      phase: "unknown", recovery_action: "idle", attempts: 0,
    });

    refuseScan = false;
    await reconcile(db, { now: () => T0 + 1_000, reviewer });
    expect(observations).toBe(2);
    expect(plans).toBe(0);
    expect(posts).toBe(0);
    expect(pubState(db, "prepared-scan")).toMatchObject({ phase: "unknown", attempts: 1 });
    db.raw.close();
  });
});
