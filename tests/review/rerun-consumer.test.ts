import { beforeEach, describe, expect, test } from "bun:test";
import type { MstarReviewFinding, MstarReviewV1 } from "@mstar-harness/engine/review-qc";
import { idemKey, manualRerunIdemKey } from "../../src/contracts/idem";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { createArtifactStore, type ReviewArtifactDoc } from "../../src/store/artifact-store";
import {
  applyPublishedLifecycle,
  claimPublication,
  PUBLICATION_HANDOFF_PHASES,
  recordPublicationProof,
  stagePublication,
  type PublicationPayload,
  type PublicationProof,
} from "../../src/store/finding-lifecycle";
import {
  attachCheckRunId,
  attemptKey,
  CHECK_ATTACH_WINDOW_MS,
  CHECK_LEASE_MS,
  CHECK_NAME,
  claimAttachedCheckForSettlement,
  claimAttempt,
  markCheckQueuedBehindInflight,
  setCheckCreateState,
} from "../../src/store/review-checks";
import {
  claimManualRerun,
  findReviewRerunClaim,
  reconcileOrphanedManualRerunClaims,
  type ManualRerunClaimInput,
} from "../../src/store/review-rerun-claims";
import { acquireInflight } from "../../src/store/inflight-store";
import { deliveryKeyOf } from "../../src/store/review-route-store";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import { checkKeyOf } from "../../src/pipeline/review-attempt";
import {
  isExplicitTrigger,
  journalHandoffRow,
  releaseManualRerunClaimForPayload,
  settleSkippedRow,
  triggerIdentityOf,
} from "../../src/pipeline/review-attempt-execution";
import type { Scope } from "../../packages/shared/src/recheck-wire";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import {
  createConsumerHarness,
  failureRows,
  loadConsumer,
  makePayload,
} from "../helpers/consumer-harness";
import {
  createSeededTestD1,
  SHA,
  TEST_APP_ID,
  TEST_INSTALLATION_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  VALID_OUTPUT,
} from "../helpers/consumer-fixtures";

const { createReviewConsumer, createProcessDeps, QUEUE_MAX_ATTEMPTS } = await loadConsumer();

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

const TARGET_ID = `target-${TEST_APP_ID}`;
const SCOPE: Scope = {
  appId: TEST_APP_ID,
  installationId: TEST_INSTALLATION_ID,
  owner: TEST_OWNER,
  repo: TEST_REPO,
  prNumber: TEST_PR_NUMBER,
};
const KEY_TUPLE = {
  installation_id: TEST_INSTALLATION_ID,
  owner: TEST_OWNER,
  repo: TEST_REPO,
  pr_number: TEST_PR_NUMBER,
  head_sha: SHA,
};
const KEY = idemKey(KEY_TUPLE);

function manualPayload(rerunRequestId: string, overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return makePayload({
    triggered_by: "manual_rerun",
    action: "created",
    rerun_request_id: rerunRequestId,
    ...overrides,
  });
}

function autoPayload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return makePayload(overrides);
}

function reviewArtifactDoc(overrides: Partial<ReviewArtifactDoc> = {}): ReviewArtifactDoc {
  return {
    kind: "review",
    key: KEY,
    schema: "mstar.review/v1",
    payload: VALID_OUTPUT as unknown as MstarReviewV1,
    appId: TEST_APP_ID,
    targetId: TARGET_ID,
    ...overrides,
  };
}

async function seedActiveClaim(db: TestD1, id: string): Promise<void> {
  const input: ManualRerunClaimInput = {
    id,
    appId: TEST_APP_ID,
    targetId: TARGET_ID,
    workspaceId: "default",
    installationId: TEST_INSTALLATION_ID,
    owner: TEST_OWNER,
    repo: TEST_REPO,
    prNumber: TEST_PR_NUMBER,
    headSha: SHA,
    requestedBy: "user-1",
    nowMs: Date.now(),
    claimTtlMs: 60_000,
  };
  expect(await claimManualRerun(db, input)).toEqual({ kind: "claimed", id });
}

function reviewIds(db: TestD1): string[] {
  return (db.raw.query("SELECT id FROM reviews ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
}

function claimState(db: TestD1, id: string): Promise<string | undefined> {
  return findReviewRerunClaim(db, id).then((row) => row?.state);
}

/** A paid SaaS period with a funded Credit lot on the default workspace. */
function seedSaasFundedWorkspace(db: TestD1): void {
  const at = new Date(Date.now() - 1000).toISOString();
  const periodStart = new Date(Date.now() - 86_400_000).toISOString();
  const periodEnd = new Date(Date.now() + 86_400_000).toISOString();
  db.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (
         'quota-large-base', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
         ?, 10, 20, 60, 20, 500, 'fixture', ?, 'test')`,
    )
    .run(at, at);
  db.raw
    .prepare(
      `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
         ('quota-large-base', 'free', 2000),
         ('quota-large-base', 'pro', 20000),
         ('quota-large-base', 'unlimited', NULL)`,
    )
    .run();
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES ('cat-pro', 'pro', ?, 0, 5, 0, 0, 1, 0, 20, 500, ?)`,
    )
    .run(periodStart, at);
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (
         workspace_id, plan_id, status, created_at, updated_at,
         catalog_version_id, current_period_start, current_period_end
       ) VALUES ('default', 'pro', 'active', ?, ?, 'cat-pro', ?, ?)`,
    )
    .run(at, at, periodStart, periodEnd);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots
         (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence,
          catalog_version_id, source_ref, created_at)
       VALUES ('lot-funded', 'default', 'comp', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
    )
    .run(at);
}

/** A D1 whose replacement-publication INSERT fails only inside `batch()`. */
function failReplacementInBatch(db: TestD1): D1Like {
  let inBatch = false;
  return {
    prepare: (sql) => {
      const real = db.prepare(sql);
      if (!sql.includes("INSERT INTO review_publications")) return real;
      const wrap = (bound: D1StatementLike): D1StatementLike => ({
        bind: (...values: unknown[]) => wrap(bound.bind(...values)),
        first: () => bound.first(),
        all: () => bound.all(),
        run: () => (inBatch ? Promise.reject(new Error("injected replacement staging fault")) : bound.run()),
      });
      return wrap(real);
    },
    batch: (statements) => {
      inBatch = true;
      return db.batch(statements).finally(() => {
        inBatch = false;
      });
    },
  };
}

function enginePayload(): MstarReviewV1 {
  return {
    schema: "mstar.review/v1",
    verdict: "needs fixes",
    summary_md: "One finding.",
    findings: [
      {
        mergeClass: "should-fix",
        category: "logic",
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

function publicationPayload(overrides: Partial<PublicationPayload> = {}): PublicationPayload {
  return {
    version: 1,
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    targetCommentId: null,
    body: "review body",
    bodySha256: "b".repeat(64),
    artifact: reviewArtifactDoc({ payload: enginePayload() }),
    lifecycle: {
      selectedRowIds: [],
      assessments: [],
      seen: [],
      resolutions: [],
      coverage: { totalOpen: 0, selected: 0, assessed: 0, omitted: 0, capped: 0, contextCoverage: "complete" },
    },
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

async function seedAppliedPublication(db: TestD1, id: string, nowMs: number): Promise<void> {
  const pay = publicationPayload();
  await stagePublication(db, { id, payload: pay, nowMs });
  const lease = await claimPublication(db, id, "consumer", nowMs + 1, "prepared");
  if (lease === null) throw new Error("test setup: claim failed");
  const recorded = await recordPublicationProof(db, id, lease, proof(id, pay, nowMs + 2), { atMs: nowMs + 2 });
  if (!recorded) throw new Error("test setup: proof recording failed");
  expect(await applyPublishedLifecycle(db, id, lease, nowMs + 3)).toBe(true);
}

async function seededPublicationDb(): Promise<TestD1> {
  const db = createMigratedTestD1();
  seedBot(db, TEST_APP_ID, 1001);
  seedTarget(db, TEST_APP_ID, { id: TARGET_ID });
  return db;
}

describe("manual rerun trigger identity and keys", () => {
  test("isExplicitTrigger and triggerIdentityOf cover manual_rerun without changing existing identities", () => {
    const manual = manualPayload("req-1");
    expect(isExplicitTrigger(manual)).toBe(true);
    expect(triggerIdentityOf(manual)).toBe("manual:req-1");
    expect(isExplicitTrigger(manualPayload("req-1", { rerun_request_id: undefined }))).toBe(false);

    const mention = autoPayload({ triggered_by: "issue_comment", comment_id: 55, head_sha: null });
    expect(isExplicitTrigger(mention)).toBe(true);
    expect(triggerIdentityOf(mention)).toBe("comment:55");
    expect(isExplicitTrigger(autoPayload({ triggered_by: "issue_comment", head_sha: null }))).toBe(false);

    const rerequest = autoPayload({ triggered_by: "check_run", rerun_check_run_id: 77 });
    expect(isExplicitTrigger(rerequest)).toBe(true);
    expect(triggerIdentityOf(rerequest)).toBe("rerun:77");
    expect(isExplicitTrigger(autoPayload({ triggered_by: "check_run" }))).toBe(false);

    expect(isExplicitTrigger(autoPayload())).toBe(false);
  });

  test("attemptKey appends #manual: after any #rerun: suffix", () => {
    const base = {
      appId: TEST_APP_ID,
      installationId: TEST_INSTALLATION_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
      headSha: SHA,
      triggeredBy: "manual_rerun",
      action: "created",
    };
    const plain = attemptKey(base);
    expect(attemptKey({ ...base, rerunRequestId: "req-1" })).toBe(`${plain}#manual:req-1`);
    expect(attemptKey({ ...base, rerunCheckRunId: 4243, rerunRequestId: "req-1" })).toBe(
      `${plain}#rerun:4243#manual:req-1`,
    );
    expect(plain).not.toContain("#manual:");
  });

  test("checkKeyOf passes rerunRequestId through for manual reruns", () => {
    const manualKey = checkKeyOf(manualPayload("req-1"), SHA);
    expect(manualKey).not.toBeNull();
    expect(manualKey!.endsWith("#manual:req-1")).toBe(true);
    const autoKey = checkKeyOf(autoPayload(), SHA);
    expect(autoKey).not.toBeNull();
    expect(autoKey!).not.toContain("#manual:");
    expect(checkKeyOf(manualPayload("req-1"), null)).toBeNull();
  });

  test("deliveryKeyOf stays byte-identical for non-manual payloads and distinct for manual reruns", () => {
    const payload = autoPayload();
    expect(deliveryKeyOf(payload)).toBe(
      JSON.stringify([
        TEST_INSTALLATION_ID,
        TEST_OWNER,
        TEST_REPO,
        TEST_PR_NUMBER,
        SHA,
        null,
        null,
        null,
        null,
        TEST_APP_ID,
        TARGET_ID,
        "opened",
        "pull_request",
      ]),
    );
    expect(deliveryKeyOf(autoPayload({ rerun_request_id: undefined }))).toBe(deliveryKeyOf(payload));

    const first = deliveryKeyOf(manualPayload("req-1"));
    const second = deliveryKeyOf(manualPayload("req-2"));
    expect(first).not.toBe(second);
    expect(first.endsWith(',"req-1"]')).toBe(true);
    expect(second.endsWith(',"req-2"]')).toBe(true);
  });
});

describe("multi-round artifact persistence", () => {
  test("manual reruns persist distinct reviews.id and findings.review_id beside the automatic row", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    await store.put(reviewArtifactDoc());
    await store.put(reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 }));
    await store.put(reviewArtifactDoc({ rerunRequestId: "req-2", round: 3 }));

    expect(reviewIds(db)).toEqual([KEY, `${KEY}:manual:req-1`, `${KEY}:manual:req-2`].sort());
    const rows = db.raw
      .query("SELECT id, rerun_request_id FROM reviews ORDER BY id")
      .all() as Array<{ id: string; rerun_request_id: string | null }>;
    expect(rows).toEqual([
      { id: KEY, rerun_request_id: null },
      { id: `${KEY}:manual:req-1`, rerun_request_id: "req-1" },
      { id: `${KEY}:manual:req-2`, rerun_request_id: "req-2" },
    ]);

    const findings = db.raw
      .query("SELECT id, review_id FROM findings ORDER BY id")
      .all() as Array<{ id: string; review_id: string }>;
    expect(findings).toEqual([
      { id: `${KEY}#0`, review_id: KEY },
      { id: `${KEY}:manual:req-1#0`, review_id: `${KEY}:manual:req-1` },
      { id: `${KEY}:manual:req-2#0`, review_id: `${KEY}:manual:req-2` },
    ]);

    const rerun2 = await store.findByRerunRequestId("req-2");
    expect(rerun2?.id).toBe(`${KEY}:manual:req-2`);
    expect(await store.findByRerunRequestId("missing")).toBeNull();
    expect((await store.findByIdempotencyKey(KEY_TUPLE))?.id).toBe(KEY);
  });

  test("redelivery of one rerun_request_id is idempotent and does not duplicate rows or findings", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    const doc = reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 });
    await store.put(doc);
    await store.put(doc);

    expect(reviewIds(db)).toEqual([`${KEY}:manual:req-1`]);
    const findings = db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number };
    expect(findings.n).toBe(1);
    expect((await store.findByRerunRequestId("req-1"))?.id).toBe(`${KEY}:manual:req-1`);
  });

  test("findByIdempotencyKey falls back to a manual row when no automatic row exists", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    await store.put(reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 }));
    expect((await store.findByIdempotencyKey(KEY_TUPLE))?.id).toBe(`${KEY}:manual:req-1`);
  });

  test("the guarded statements path also uses target-less ON CONFLICT and stays idempotent", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    const doc = reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 });
    await store.put(doc, { guard: { sql: "?", binds: [1] } });
    await store.put(doc, { guard: { sql: "?", binds: [1] } });
    expect(reviewIds(db)).toEqual([`${KEY}:manual:req-1`]);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM findings").get() as { n: number }).n).toBe(1);
  });

  test("non-manual findings attach to the automatic row even when manual rounds share the head", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    await store.put(reviewArtifactDoc());
    await store.put(reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 }));
    const base = enginePayload();
    const twoFindings: MstarReviewV1 = {
      ...base,
      findings: [
        ...base.findings,
        {
          mergeClass: "must-fix",
          category: "security",
          file_path: "src/b.ts",
          line_start: 3,
          line_end: 4,
          title: "Second finding",
          body: "body",
          fingerprint_hint: "fp-2",
        } satisfies MstarReviewFinding,
      ],
    };
    await store.put(reviewArtifactDoc({ payload: twoFindings }));

    const second = db.raw
      .query("SELECT id, review_id FROM findings WHERE id = ?")
      .get(`${KEY}#1`) as { id: string; review_id: string } | null;
    expect(second).toEqual({ id: `${KEY}#1`, review_id: KEY });
  });
});

describe("stagePublication allowSupersedeApplied", () => {
  test("an applied row keeps blocking ordinary staging", async () => {
    const db = await seededPublicationDb();
    await seedAppliedPublication(db, "pub-1", 1000);
    const pay2 = publicationPayload({ body: "second body", round: 2 });

    const withoutFlag = await stagePublication(db, { id: "pub-2", payload: pay2, nowMs: 5000 });
    expect(withoutFlag?.id).toBe("pub-1");
    expect(withoutFlag?.phase).toBe("applied");

    const explicitFalse = await stagePublication(db, {
      id: "pub-2",
      payload: pay2,
      nowMs: 5000,
      allowSupersedeApplied: false,
    });
    expect(explicitFalse?.id).toBe("pub-1");
    expect(explicitFalse?.phase).toBe("applied");
    const rows = db.raw.query("SELECT id, phase FROM review_publications ORDER BY id").all();
    expect(rows).toEqual([{ id: "pub-1", phase: "applied" }]);
  });

  test("allowSupersedeApplied true supersedes the prior applied row and stages the new round", async () => {
    const db = await seededPublicationDb();
    await seedAppliedPublication(db, "pub-1", 1000);
    const pay2 = publicationPayload({ body: "second body", round: 2 });

    const staged = await stagePublication(db, {
      id: "pub-2",
      payload: pay2,
      nowMs: 5000,
      allowSupersedeApplied: true,
    });

    expect(staged?.id).toBe("pub-2");
    expect(staged?.phase).toBe("prepared");
    const rows = db.raw
      .query("SELECT id, phase, recovery_state, holder, lease_until_ms FROM review_publications ORDER BY id")
      .all() as Array<{ id: string; phase: string; recovery_state: string; holder: string | null; lease_until_ms: number | null }>;
    expect(rows).toEqual([
      { id: "pub-1", phase: "superseded", recovery_state: "done", holder: null, lease_until_ms: null },
      { id: "pub-2", phase: "prepared", recovery_state: "pending", holder: null, lease_until_ms: null },
    ]);
  });

  test("supersede and replacement staging commit in one D1 batch", async () => {
    const db = await seededPublicationDb();
    await seedAppliedPublication(db, "pub-1", 1000);
    const pay2 = publicationPayload({ body: "second body", round: 2 });
    const batches: string[][] = [];
    const sqlOf = new WeakMap<D1StatementLike, string>();
    const spy: D1Like = {
      prepare: (sql) => {
        const wrap = (bound: D1StatementLike): D1StatementLike => {
          const wrapped: D1StatementLike = {
            bind: (...values: unknown[]) => wrap(bound.bind(...values)),
            first: () => bound.first(),
            all: () => bound.all(),
            run: () => bound.run(),
          };
          sqlOf.set(wrapped, sql);
          return wrapped;
        };
        return wrap(db.prepare(sql));
      },
      batch: (statements) => {
        batches.push(statements.map((statement) => sqlOf.get(statement) ?? ""));
        return db.batch(statements);
      },
    };

    const staged = await stagePublication(spy, {
      id: "pub-2",
      payload: pay2,
      nowMs: 5000,
      allowSupersedeApplied: true,
    });

    expect(staged?.id).toBe("pub-2");
    expect(staged?.phase).toBe("prepared");
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    expect(batches[0]![0]).toContain("UPDATE review_publications");
    expect(batches[0]![0]).toContain("phase = 'superseded'");
    expect(batches[0]![1]).toContain("INSERT INTO review_publications");
  });

  test("a replacement staging fault rolls back the supersede so the prior row stays applied", async () => {
    const db = await seededPublicationDb();
    await seedAppliedPublication(db, "pub-1", 1000);
    const pay2 = publicationPayload({ body: "second body", round: 2 });

    await expect(
      stagePublication(failReplacementInBatch(db), {
        id: "pub-2",
        payload: pay2,
        nowMs: 5000,
        allowSupersedeApplied: true,
      }),
    ).rejects.toThrow(/injected replacement staging fault/);

    const rows = db.raw.query("SELECT id, phase FROM review_publications ORDER BY id").all();
    expect(rows).toEqual([{ id: "pub-1", phase: "applied" }]);
  });
});

describe("journalHandoffRow stays active-only", () => {
  test("an applied publication is not a handoff row; a non-terminal phase is", async () => {
    const appliedDb = await createSeededTestD1();
    appliedDb.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms, recovery_state)
         VALUES ('applied-row', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'applied', '{}', 1, 1, 'done')`,
      )
      .run(TEST_APP_ID, SHA);
    expect(await journalHandoffRow((await h.makeEnv({ DB: appliedDb as never })).DB, SCOPE, SHA)).toBeNull();

    const preparedDb = await createSeededTestD1();
    preparedDb.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms, recovery_state)
         VALUES ('prepared-row', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'prepared', '{}', 1, 1, 'pending')`,
      )
      .run(TEST_APP_ID, SHA);
    const row = await journalHandoffRow((await h.makeEnv({ DB: preparedDb as never })).DB, SCOPE, SHA);
    expect(row).not.toBeNull();
    expect(row?.id).toBe("prepared-row");
    expect(PUBLICATION_HANDOFF_PHASES).toEqual(["prepared", "sending", "unknown", "confirmed"]);
  });
});

describe("manual rerun check attempt keys", () => {
  const T0 = 1_700_000_000_000;
  const checkScope = SCOPE;
  const checkBase = {
    appId: TEST_APP_ID,
    installationId: TEST_INSTALLATION_ID,
    owner: TEST_OWNER,
    repo: TEST_REPO,
    prNumber: TEST_PR_NUMBER,
    headSha: SHA,
    triggeredBy: "manual_rerun",
    action: "created",
  };

  function attemptKeyOf(db: TestD1, id: string): string {
    return (db.raw.query("SELECT attempt_key FROM review_checks WHERE id = ?").get(id) as { attempt_key: string })
      .attempt_key;
  }

  test("claimAttempt keys manual reruns with #manual:<id>, distinct per request id and from the ordinary head key", async () => {
    const db = await seededPublicationDb();
    const deadline = T0 + CHECK_LEASE_MS;
    const claim = (holder: string, rerunRequestId?: string) =>
      claimAttempt(db, {
        scope: checkScope,
        githubAppId: 1001,
        headSha: SHA,
        triggeredBy: "manual_rerun",
        action: "created",
        ...(rerunRequestId === undefined ? {} : { rerunRequestId }),
        holder,
        nowMs: T0,
        executionDeadlineMs: deadline,
      });

    const first = await claim("run-1", "req-1");
    const second = await claim("run-2", "req-2");
    const ordinary = await claim("run-3");
    if (first.kind !== "claimed" || second.kind !== "claimed" || ordinary.kind !== "claimed") {
      throw new Error("fixture: expected every claim to be minted");
    }

    const firstKey = attemptKeyOf(db, first.attempt.identity.attemptId);
    const secondKey = attemptKeyOf(db, second.attempt.identity.attemptId);
    const ordinaryKey = attemptKeyOf(db, ordinary.attempt.identity.attemptId);
    expect(firstKey).toBe(attemptKey({ ...checkBase, rerunRequestId: "req-1" }));
    expect(firstKey).toBe(checkKeyOf(manualPayload("req-1"), SHA)!);
    expect(firstKey.endsWith("#manual:req-1")).toBe(true);
    expect(secondKey.endsWith("#manual:req-2")).toBe(true);
    expect(ordinaryKey).toBe(attemptKey(checkBase));
    expect(ordinaryKey).not.toContain("#manual:");
    expect(new Set([firstKey, secondKey, ordinaryKey]).size).toBe(3);
  });

  test("settlement claim and queued relabel resolve the manual attempt key and refuse a mismatched request id", async () => {
    const db = await seededPublicationDb();
    const mint = async (holder: string, attachDeliveryId: string, rerunRequestId: string) => {
      const result = await claimAttempt(db, {
        scope: checkScope,
        githubAppId: 1001,
        headSha: SHA,
        triggeredBy: "manual_rerun",
        action: "created",
        rerunRequestId,
        holder,
        nowMs: T0,
        executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
        attachDeliveryId,
      });
      if (result.kind !== "claimed") throw new Error("fixture: expected a claimed attempt");
      const id = result.attempt.identity.attemptId;
      expect(await setCheckCreateState(db, id, result.lease, "sending", undefined, T0)).toBe(true);
      expect(await attachCheckRunId(db, id, result.lease, 4242, T0)).toBe(true);
      return id;
    };

    const settleId = await mint("delivery:settle-1", "settle-1", "req-1");
    const settle = (rerunRequestId?: string) =>
      claimAttachedCheckForSettlement(db, {
        scope: checkScope,
        headSha: SHA,
        triggeredBy: "manual_rerun",
        action: "created",
        ...(rerunRequestId === undefined ? {} : { rerunRequestId }),
        attachDeliveryId: "settle-1",
        holder: "skip:settler",
        nowMs: T0,
      });

    expect(await settle()).toBeNull();
    expect(await settle("req-2")).toBeNull();
    const taken = await settle("req-1");
    expect(taken?.attempt.identity.attemptId).toBe(settleId);
    expect(attemptKeyOf(db, settleId)).toBe(attemptKey({ ...checkBase, rerunRequestId: "req-1" }));
    expect(taken?.lease.holder).toBe("skip:settler");

    const queueId = await mint("delivery:queue-1", "queue-1", "req-2");
    const relabel = (rerunRequestId?: string) =>
      markCheckQueuedBehindInflight(db, {
        scope: checkScope,
        headSha: SHA,
        triggeredBy: "manual_rerun",
        action: "created",
        ...(rerunRequestId === undefined ? {} : { rerunRequestId }),
        attachDeliveryId: "queue-1",
        title: CHECK_NAME,
        summary: "Queued behind the review in flight.",
        nowMs: T0 + 1,
      });

    expect(await relabel()).toBeNull();
    expect(await relabel("req-1")).toBeNull();
    expect(await relabel("req-2")).toEqual({ id: queueId, checkRunId: 4242 });
  });
});

describe("manual rerun claim release helper", () => {
  test("releases active claims to the requested terminal state and ignores non-manual payloads", async () => {
    for (const state of ["completed", "failed", "superseded"] as const) {
      const db = await createSeededTestD1();
      const env = await h.makeEnv({ DB: db as never });
      await seedActiveClaim(db, "req-1");

      await releaseManualRerunClaimForPayload(env.DB, manualPayload("req-1"), state, h.testLog);

      expect(await claimState(db, "req-1")).toBe(state);
    }

    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    await seedActiveClaim(db, "req-1");
    await releaseManualRerunClaimForPayload(env.DB, autoPayload(), "failed", h.testLog);
    expect(await claimState(db, "req-1")).toBe("active");
  });

  test("a transient release fault recovers on the immediate retry without a failure warning", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    await seedActiveClaim(db, "req-1");
    let releaseAttempts = 0;
    const transientDb = {
      prepare: (query: string) => {
        if (query.includes("UPDATE review_rerun_claims")) {
          releaseAttempts += 1;
          if (releaseAttempts === 1) throw new Error("D1_ERROR: transient");
        }
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    };

    await releaseManualRerunClaimForPayload(
      transientDb as unknown as typeof env.DB,
      manualPayload("req-1"),
      "failed",
      h.testLog,
    );

    expect(releaseAttempts).toBe(2);
    expect(await claimState(db, "req-1")).toBe("failed");
    expect(h.logLines.filter((line) => line.level === "warn")).toHaveLength(0);
  });

  test("a persistent release fault retries once, logs the structured warning, and never throws", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    await seedActiveClaim(db, "req-1");
    let releaseAttempts = 0;
    const failingDb = {
      prepare: (query: string) => {
        if (query.includes("UPDATE review_rerun_claims")) {
          releaseAttempts += 1;
          throw new Error("claim store down");
        }
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    };
    await releaseManualRerunClaimForPayload(
      failingDb as unknown as typeof env.DB,
      manualPayload("req-1"),
      "failed",
      h.testLog,
    );
    expect(releaseAttempts).toBe(2);
    expect(await claimState(db, "req-1")).toBe("active");
    const warning = h.logLines.find(
      (line) => line.level === "warn" && line.msg.includes("manual rerun claim release failed"),
    );
    expect(warning?.fields).toMatchObject({
      event: "manual_rerun_claim_release_failed",
      rerun_request_id: "req-1",
      target_state: "failed",
    });
    expect(warning?.msg).toContain("manual rerun claim release failed (failed): claim store down");
  });

  test("the reconciler heals a stuck claim before TTL expiry and unblocks a new manual rerun on the same head", async () => {
    const db = await createSeededTestD1();
    const base = Date.now();
    const claimTtlMs = 60 * 60 * 1000;
    const input: ManualRerunClaimInput = {
      id: "req-stuck",
      appId: TEST_APP_ID,
      targetId: TARGET_ID,
      workspaceId: "default",
      installationId: TEST_INSTALLATION_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
      headSha: SHA,
      requestedBy: "user-1",
      nowMs: base,
      claimTtlMs,
    };
    expect(await claimManualRerun(db, input)).toEqual({ kind: "claimed", id: "req-stuck" });
    const env = await h.makeEnv({ DB: db as never });
    const failingDb = {
      prepare: (query: string) => {
        if (query.includes("UPDATE review_rerun_claims")) throw new Error("claim store down");
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    };
    await releaseManualRerunClaimForPayload(
      failingDb as unknown as typeof env.DB,
      manualPayload("req-stuck"),
      "completed",
      h.testLog,
    );
    expect(await claimState(db, "req-stuck")).toBe("active");

    db.raw
      .prepare(
        `INSERT INTO reviews
           (id, installation_id, owner, repo, pr_number, head_sha, verdict, rerun_request_id)
         VALUES (?, ?, ?, ?, ?, ?, 'ship it', ?)`,
      )
      .run(
        "review-req-stuck",
        TEST_INSTALLATION_ID,
        TEST_OWNER,
        TEST_REPO,
        TEST_PR_NUMBER,
        SHA,
        "req-stuck",
      );

    const beforeExpiry = base + 5_000;
    expect(beforeExpiry).toBeLessThan(base + claimTtlMs);
    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: beforeExpiry })).toEqual({
      examined: 1,
      released: 1,
    });
    expect(await claimState(db, "req-stuck")).toBe("completed");

    expect(
      await claimManualRerun(db, { ...input, id: "req-next", nowMs: beforeExpiry }),
    ).toEqual({ kind: "claimed", id: "req-next" });
  });

  test("settleSkippedRow releases an active manual claim before its early-return guards", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never });
    await seedActiveClaim(db, "req-1");
    const deps = createProcessDeps(env, h.testLog, {});

    await settleSkippedRow(deps, manualPayload("req-1"), SHA, "already reviewed for this head");

    expect(await claimState(db, "req-1")).toBe("superseded");
  });
});

describe("consumer manual rerun flow", () => {
  test("new rerun proceeds past an automatic row, persists Round N+1, and releases the claim completed", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    await store.put(reviewArtifactDoc());
    await seedActiveClaim(db, "req-1");
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));

    expect(reviewIds(db)).toEqual([KEY, `${KEY}:manual:req-1`].sort());
    const manualFindings = db.raw
      .query("SELECT id, review_id FROM findings WHERE review_id = ?")
      .all(`${KEY}:manual:req-1`) as Array<{ id: string; review_id: string }>;
    expect(manualFindings).toEqual([{ id: `${KEY}:manual:req-1#0`, review_id: `${KEY}:manual:req-1` }]);
    const autoFindings = db.raw
      .query("SELECT id, review_id FROM findings WHERE review_id = ?")
      .all(KEY) as Array<{ id: string; review_id: string }>;
    expect(autoFindings).toEqual([{ id: `${KEY}#0`, review_id: KEY }]);
    expect((await store.findByIdempotencyKey(KEY_TUPLE))?.id).toBe(KEY);

    expect(await claimState(db, "req-1")).toBe("completed");
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect(h.kvPuts).toContainEqual({
      key: manualRerunIdemKey(KEY_TUPLE, "req-1"),
      value: "done",
      options: { expirationTtl: 86400 },
    });
  });

  test("consumer earlyReviewed dedupes on rerun_request_id: same id ACKs, a new id proceeds", async () => {
    const db = await createSeededTestD1();
    const store = createArtifactStore(db);
    await store.put(reviewArtifactDoc({ rerunRequestId: "req-1", round: 2 }));
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));
    expect(h.sandbox.calls).toHaveLength(0);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect(reviewIds(db)).toEqual([`${KEY}:manual:req-1`]);
    expect(h.kvPuts).toHaveLength(0);
    expect(h.logLines.some((line) => line.level === "info" && line.msg.includes("idempotency hit — ack"))).toBe(true);

    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    await consumer(h.makeBatch(manualPayload("req-2")));
    expect(reviewIds(db)).toEqual([`${KEY}:manual:req-1`, `${KEY}:manual:req-2`].sort());
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
  });

  test("active-only journal handoff ACKs with zero model execution and releases the claim superseded", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms, recovery_state)
         VALUES ('journal-prepared', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'prepared', '{}', 1, 1, 'pending')`,
      )
      .run(TEST_APP_ID, SHA);
    await seedActiveClaim(db, "req-1");
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));

    expect(h.sandbox.calls.some((call) => call.cmd.includes("--input"))).toBe(false);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n).toBe(0);
    expect((db.raw.query("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n).toBe(0);
    expect(h.logLines.some((line) => line.level === "info" && line.msg.includes("publication journal hit"))).toBe(true);
    expect(await claimState(db, "req-1")).toBe("superseded");
    const pub = db.raw
      .query("SELECT phase, recovery_state FROM review_publications WHERE id = 'journal-prepared'")
      .get() as { phase: string; recovery_state: string };
    expect(pub).toEqual({ phase: "prepared", recovery_state: "pending" });
  });

  test("an applied publication does not hand off a new manual rerun; Round N+1 supersedes it and applies", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms, recovery_state)
         VALUES ('prior-applied', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'applied', '{}', 1, 1, 'done')`,
      )
      .run(TEST_APP_ID, SHA);
    await seedActiveClaim(db, "req-1");
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));

    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(1);
    expect(reviewIds(db)).toEqual([`${KEY}:manual:req-1`]);
    const rows = db.raw
      .query("SELECT id, phase FROM review_publications ORDER BY id")
      .all() as Array<{ id: string; phase: string }>;
    expect(rows).toContainEqual({ id: "prior-applied", phase: "superseded" });
    expect(rows.some((row) => row.id !== "prior-applied" && row.phase === "applied")).toBe(true);
    expect(await claimState(db, "req-1")).toBe("completed");
  });

  test("paused manual rerun releases its claim superseded with zero model execution", async () => {
    const db = await createSeededTestD1();
    db.raw.prepare("UPDATE github_apps SET review_enabled = 0 WHERE id = ?").run(TEST_APP_ID);
    await seedActiveClaim(db, "req-1");
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));

    expect(await claimState(db, "req-1")).toBe("superseded");
    expect(h.sandbox.calls.some((call) => call.cmd.includes("--input"))).toBe(false);
    expect(h.commenterCalls.filter((call) => call.op === "post-prepared")).toHaveLength(0);
  });

  test("benign-duplicate guard-held drop releases the manual rerun claim so the head can be claimed again", async () => {
    const db = await createSeededTestD1();
    await seedActiveClaim(db, "req-1");
    const acquired = await acquireInflight(
      db as never,
      {
        installation_id: TEST_INSTALLATION_ID,
        owner: TEST_OWNER,
        repo: TEST_REPO,
        pr_number: TEST_PR_NUMBER,
        workspace_id: "default",
      },
      {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "holder-attempt",
        ttlSeconds: 1_320,
        headSha: SHA,
        now: new Date().toISOString(),
      },
    );
    expect(acquired).toEqual({ ok: true });
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await consumer(h.makeBatch(manualPayload("req-1")));

    expect(h.messageAckCalls).toHaveLength(1);
    expect(h.sandbox.calls.some((call) => call.cmd.includes("--input"))).toBe(false);
    expect(await claimState(db, "req-1")).toBe("superseded");

    db.raw.prepare("DELETE FROM review_inflight").run();
    const next: ManualRerunClaimInput = {
      id: "req-2",
      appId: TEST_APP_ID,
      targetId: TARGET_ID,
      workspaceId: "default",
      installationId: TEST_INSTALLATION_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
      headSha: SHA,
      requestedBy: "user-1",
      nowMs: Date.now(),
      claimTtlMs: 60_000,
    };
    expect(await claimManualRerun(db, next)).toEqual({ kind: "claimed", id: "req-2" });
  });

  test("manual rerun billing holds, usage and Credit entries bind to the manual reviews.id", async () => {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    seedSaasFundedWorkspace(db);
    await seedActiveClaim(db, "req-1");
    const consumer = createReviewConsumer(
      await h.makeEnv({ DB: db as never, DEPLOYMENT_MODE: "saas" }),
      h.testLog,
      h.overrides,
    );

    await consumer(h.makeBatch(manualPayload("req-1")));

    const manualReviewId = `${KEY}:manual:req-1`;
    expect(reviewIds(db)).toEqual([manualReviewId]);
    const holds = db.raw
      .query("SELECT review_id, status FROM billing_credit_holds WHERE execution_token LIKE 'usage-attempt:%'")
      .all() as Array<{ review_id: string; status: string }>;
    expect(holds).toEqual([{ review_id: manualReviewId, status: "consumed" }]);
    const usage = db.raw
      .query("SELECT review_id FROM usage_events WHERE execution_token LIKE 'usage-attempt:%'")
      .all() as Array<{ review_id: string }>;
    expect(usage).toEqual([{ review_id: manualReviewId }]);
    const entries = db.raw
      .query(
        "SELECT review_id FROM billing_credit_entries WHERE execution_token LIKE 'usage-attempt:%' AND kind = 'consume'",
      )
      .all() as Array<{ review_id: string }>;
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries.every((entry) => entry.review_id === manualReviewId)).toBe(true);
    expect(await claimState(db, "req-1")).toBe("completed");
  });

  test("runner failure settles the attempt and releases the claim failed", async () => {
    h.sandbox.runnerExitCode = 1;
    h.sandbox.runnerStderr = "boom";
    const db = await createSeededTestD1();
    await seedActiveClaim(db, "req-1");
    h.queueState.attempts = QUEUE_MAX_ATTEMPTS;
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, h.overrides);

    await expect(consumer(h.makeBatch(manualPayload("req-1")))).rejects.toThrow(/runner failed/);

    expect(failureRows(db)).toHaveLength(1);
    expect(await claimState(db, "req-1")).toBe("failed");
  });
});
