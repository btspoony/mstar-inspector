import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import {
  RUNNER_CMDS,
  SHA,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  createSeededTestD1,
  oversizedDiffReadStdout,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, failureRows, makePayload } from "../helpers/consumer-harness";
import { QUOTA_STAGE, SHARED_BOT_ENTITLEMENT_STAGE } from "../../src/contracts/failure-stages";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import {
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  assertCustomProviderModelIds,
  assertCustomProviderModelsMeta,
} from "../../src/dashboard/app-config-store";
import { PROVIDER_CONFIG_RESERVE_BYTES, RUNNER_DOCUMENT_MAX_BYTES } from "../../src/review-budget";
import { runnerProviderConfigDocumentBytes } from "../../src/pipeline/review-attempt";
import { terminalFailureSummary } from "../../src/pipeline/checks";
import { chargeUsage, type AuthorizedCredit } from "../../src/store/usage-store";
import { authorizeReviewExecution } from "../../src/store/review-credits";
import { recordInputAdmission } from "../../src/store/review-route-store";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { LLM_PROXY_ENABLED_KEY } from "../../src/dashboard/runtime-config-store";
import {
  cleanupAttempt,
  failureCodeOf,
  prepareAttempt,
  settleAttemptFailure,
  PhaseTransientError,
  type AttemptRef,
  type ProcessDeps,
} from "../../src/pipeline/review-attempt-execution";
// Dynamic on purpose: the workflow imports `cloudflare:workers`, which only
// resolves after the module mock above is registered (the suite's own seam).
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
import { inlineWorkflowStep } from "../helpers/workflow-route";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { TestD1 } from "../store/helpers";
import { deliveryKeyOf, reserveAttemptHandoff } from "../../src/store/review-route-store";

const ATTEMPT_ID = "attempt-credit-0001";
const WORKSPACE = "default";

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

/**
 * The production-shaped schema plus the large-base profile this suite prices
 * under. Its `effective_from` is one second ago, so it is always the profile in
 * force at the attempt's own clock whatever the calendar day is, and the
 * amounts stay 0.025 / 0.05 / 0.15 Credits at the default BYOK rate.
 */
async function newDatabase(): Promise<TestD1> {
  const db = await createSeededTestD1();
  const at = new Date(Date.now() - 1000).toISOString();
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
  return db;
}

/** A paid period whose catalog is pinned but which holds NO Credit lot. */
function seedUnfundedPaidWorkspace(db: TestD1): void {
  const at = new Date().toISOString();
  const periodStart = new Date(Date.now() - 86_400_000).toISOString();
  const periodEnd = new Date(Date.now() + 86_400_000).toISOString();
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
       ) VALUES (?, 'pro', 'active', ?, ?, 'cat-pro', ?, ?)`,
    )
    .run(WORKSPACE, at, at, periodStart, periodEnd);
}

/**
 * Tag every statement with the SQL it was prepared from, so a batch fault can
 * be aimed at ONE kind of write (the usage insert) without touching the
 * preflight's, the grant's or the release's batches.
 */
type TaggedStatement = D1StatementLike & { readonly sqlText: string };

function taggedStatement(statement: D1StatementLike, sql: string): TaggedStatement {
  return {
    bind: (...values: unknown[]) => taggedStatement(statement.bind(...values), sql),
    first: <T = Record<string, unknown>>() => statement.first<T>(),
    all: <T = Record<string, unknown>>() => statement.all<T>(),
    run: <T = Record<string, unknown>>() => statement.run<T>(),
    sqlText: sql,
  };
}

/** The operator's non-commercial tier: RP only, no reservation, no debit. */
function seedUnlimitedWorkspace(db: TestD1): void {
  const at = new Date().toISOString();
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, 'unlimited', 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
    )
    .run(WORKSPACE, at, at);
}

/** The database, with every batch containing `fragment` failing like a lost write. */
function failingBatches(db: TestD1, fragment: string, message: string): D1Like {
  return {
    prepare: (sql: string) => taggedStatement(db.prepare(sql), sql),
    batch: (statements) => {
      if (statements.some((statement) => (statement as TaggedStatement).sqlText.includes(fragment))) {
        return Promise.reject(new Error(message));
      }
      return db.batch(statements);
    },
  };
}

/** The database, with every `review_bots` read failing like a lost read. */
function failingBotReads(db: TestD1, message: string): D1Like {
  return {
    prepare: (sql) => {
      if (!/FROM review_bots/.test(sql)) return db.prepare(sql);
      const rejected = <T>() => Promise.reject(new Error(message)) as Promise<T>;
      const statement: D1StatementLike = {
        bind: () => statement,
        first: rejected,
        all: () => Promise.reject(new Error(message)),
        run: () => Promise.reject(new Error(message)),
      };
      return statement;
    },
    batch: (statements) => db.batch(statements),
  };
}

async function buildDeps(
  db: TestD1,
  options: { d1?: D1Like; deploymentMode?: string; onProvision?: () => void } = {},
): Promise<ProcessDeps> {
  const deps: ProcessDeps = {
    env: await h.makeEnv({
      DB: (options.d1 ?? db) as never,
      ...(options.deploymentMode === undefined ? {} : { DEPLOYMENT_MODE: options.deploymentMode }),
    }),
    store: createArtifactStore(db as never),
    targets: createTargetsStore(db as never),
    failureStore: createFailureStore(db as never),
    appCommenters: new Map(),
    createAppCommenter: () => h.fakeCommenter,
    log: h.testLog,
    getSandbox: async (binding, id) => {
      const sandbox = await h.overrides.getSandbox(binding, id);
      const onProvision = options.onProvision;
      if (onProvision === undefined) return sandbox;
      return {
        ...sandbox,
        provision: async (marker, opts) => {
          onProvision();
          return sandbox.provision(marker, opts);
        },
      };
    },
    selectPrHead: async () => null,
    findIncrementBase: async () => null,
    attemptCapMs: 900_000,
    runnerConfigs: new Map(),
    checkSettlements: new Map(),
    credentials: new Map(),
  };
  deps.appCommenters.set(TEST_APP_ID, {
    commenter: h.fakeCommenter,
    fingerprint: "test-fingerprint",
    githubAppId: 424242,
  });
  deps.runnerConfigs.set(`${TEST_APP_ID}:${TEST_APP_ID}`, {
    appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4-flash" },
    modelOverrides: undefined,
    customProviders: undefined,
  });
  return deps;
}

function makeRef(payload: ReviewJobPayload, level: ReviewLevel = "default"): AttemptRef {
  return {
    attemptId: ATTEMPT_ID,
    payload,
    level,
    roundStartedAt: Date.now(),
    budgetStartMs: Date.now(),
    deadlineMs: Date.now() + 900_000,
    githubAppId: 424242,
    usageWorkspaceId: WORKSPACE,
    usageSource: "byok",
    checkBudgets: null,
    checkClaimSha: null,
    inflight: {
      key: {
        installation_id: 123,
        owner: TEST_OWNER,
        repo: TEST_REPO,
        pr_number: TEST_PR_NUMBER,
        workspace_id: WORKSPACE,
      },
      attemptId: ATTEMPT_ID,
      ttlSeconds: 900,
    },
    attempts: 1,
  };
}

function usageRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .query("SELECT review_id, execution_token, rp, source FROM usage_events ORDER BY seq")
    .all() as Array<Record<string, unknown>>;
}

function holdOf(db: TestD1, executionToken: string): Record<string, unknown> | null {
  return db.raw
    .query("SELECT amount_micros, status FROM billing_credit_holds WHERE execution_token = ?")
    .get(executionToken) as Record<string, unknown> | null;
}

describe("prepareAttempt — a SaaS Credit refusal blocks before the sandbox", () => {
  test("insufficient Credits ends the attempt on the quota stage and writes one failure", async () => {
    const db = await newDatabase();
    seedUnfundedPaidWorkspace(db);
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    const step = await prepareAttempt(deps, ref);

    expect(step.kind).toBe("failed");
    if (step.kind !== "failed") throw new Error(`prepare did not fail: ${step.kind}`);
    expect(step.failure.stage).toBe(QUOTA_STAGE);
    expect(failureCodeOf(step.failure)).toBe("review.delivery.quota_exhausted");

    // A workspace that cannot pay never gets a container or a runner.
    expect(h.sandbox.provisionCalls).toBe(0);
    expect(h.sandbox.calls).toHaveLength(0);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    expect(usageRows(db)).toHaveLength(0);

    await settleAttemptFailure(deps, ref, step.failure, null);

    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: QUOTA_STAGE,
      error_code: "review.delivery.quota_exhausted",
      head_sha: SHA,
    });
    db.raw.close();
  });

  test("an unknown deployment shape performs no billing read at all", async () => {
    const db = await newDatabase();
    let billingReads = 0;
    const counting: D1Like = {
      prepare: (sql) => {
        if (/billing_|workspace_subscriptions/.test(sql)) billingReads += 1;
        return db.prepare(sql);
      },
      batch: (statements) => db.batch(statements),
    };
    const deps = await buildDeps(db, { d1: counting });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    expect(billingReads).toBe(0);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    db.raw.close();
  });
});

describe("prepareAttempt — proxy mode skips the upfront Credit hold and charge", () => {
  test("an unfunded SaaS workspace prepares with a fallback plan and no hold or usage row", async () => {
    const db = await newDatabase();
    seedUnfundedPaidWorkspace(db);
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '1', ?, 'fixture')",
      )
      .run(LLM_PROXY_ENABLED_KEY, new Date().toISOString());
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.llmProxy?.enabled).toBe(true);
    expect(step.llmProxy?.plan?.attemptId).toBe(ATTEMPT_ID);
    expect(step.llmProxy?.plan?.workspaceId).toBe(WORKSPACE);
    expect(step.llmProxy?.plan?.bots.length).toBeGreaterThan(0);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    expect(usageRows(db)).toHaveLength(0);
    db.raw.close();
  });
});

describe("prepareAttempt — a SaaS debit that does not land is blocking", () => {
  test("a lost settlement reply releases the hold and never degrades to 'review continues'", async () => {
    const db = await newDatabase();
    const failing = failingBatches(
      db,
      "INSERT INTO usage_events",
      "D1 write reply lost during the Credit settlement",
    );
    const deps = await buildDeps(db, { d1: failing, deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    const step = await prepareAttempt(deps, ref);

    expect(step.kind).toBe("failed");
    if (step.kind !== "failed") throw new Error(`prepare did not fail: ${step.kind}`);
    expect(step.failure.class).toBe("failure");
    expect(step.failure.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    // The debit is unproven, so the record must not claim a definitive outcome.
    expect(failureCodeOf(step.failure)).toBe("review.internal.unclassified");

    // The hold was released: an authorized-but-uncharged reservation never sits.
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "released" });
    expect(usageRows(db)).toHaveLength(0);
    expect(h.sandbox.calls.filter((call) => RUNNER_CMDS.has(call.cmd))).toHaveLength(0);
    // The old non-blocking path logged this and let the review continue.
    expect(h.logLines.some((line) => line.msg.includes("review continues"))).toBe(false);
    db.raw.close();
  });
});

describe("prepareAttempt — self-hosted keeps the RP-only path", () => {
  test("records RP on the unchanged path and starts no Credit reservation", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "self-hosted" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    const rows = usageRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ execution_token: `usage-attempt:${ATTEMPT_ID}`, source: "byok" });
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    db.raw.close();
  });

  test("an RP metering fault still continues the review", async () => {
    const db = await newDatabase();
    const failing = failingBatches(db, "INSERT INTO usage_events", "D1 write reply lost for the RP row");
    const deps = await buildDeps(db, { d1: failing, deploymentMode: "self-hosted" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    expect(usageRows(db)).toHaveLength(0);
    expect(h.logLines.some((line) => line.msg.includes("review continues"))).toBe(true);
    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "usage", error_code: "review.metering.unrecorded" });
    db.raw.close();
  });
});

describe("prepareAttempt — a retry keeps the reservation", () => {
  test("a retryable prepare failure keeps the hold and the same-token retry reuses it", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    h.sandbox.provisionOutcome = "unavailable";
    await expect(prepareAttempt(deps, ref)).rejects.toBeInstanceOf(PhaseTransientError);
    // Nothing was charged, but the step will be retried: the reservation stands.
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({
      amount_micros: 50_000,
      status: "active",
    });

    h.sandbox.provisionOutcome = "provisioned";
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, ref);

    expect(step.kind).toBe("prepared");
    // The retry replayed the reservation it already won: one hold, one charge.
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 1 });
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({
      amount_micros: 50_000,
      status: "consumed",
    });
    expect(usageRows(db)).toHaveLength(1);
    db.raw.close();
  });
});

describe("prepareAttempt — a retry reuses the pinned factor", () => {
  test("a changed current multiplier does not invalidate the retained authorization", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    h.sandbox.provisionOutcome = "unavailable";
    await expect(prepareAttempt(deps, ref)).rejects.toBeInstanceOf(PhaseTransientError);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({
      amount_micros: 50_000,
      status: "active",
    });

    // The operator reprices the bot while the attempt waits for its retry: it is
    // now a SHARED bot of another workspace, so `readBotMultiplier` reads 4
    // instead of the own-bot 1.
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
         VALUES ('other', 'other', 'Other', NULL, ?, NULL)`,
      )
      .run(at);
    db.raw
      .prepare("UPDATE review_bots SET workspace_id = 'other', multiplier = 4 WHERE id = ?")
      .run(TEST_APP_ID);

    h.sandbox.provisionOutcome = "provisioned";
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, ref);

    expect(step.kind).toBe("prepared");
    // The pinned 50 000 micro-Credits settle; the new factor never re-prices it.
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({
      amount_micros: 50_000,
      status: "consumed",
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 1 });
    expect(usageRows(db)).toHaveLength(1);
    db.raw.close();
  });
});

describe("prepareAttempt — terminal cleanup releases the retained hold", () => {
  test("an active hold retained across retryable failures is released by cleanup", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    // Two transient prepare failures model a retry that never gets further.
    h.sandbox.provisionOutcome = "unavailable";
    for (let retry = 0; retry < 2; retry += 1) {
      await expect(prepareAttempt(deps, ref)).rejects.toBeInstanceOf(PhaseTransientError);
    }
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "active" });

    await cleanupAttempt(deps, ref);

    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "released" });
    db.raw.close();
  });

  test("self-hosted and undeclared cleanup perform no billing read", async () => {
    for (const deploymentMode of ["self-hosted", undefined]) {
      const db = await newDatabase();
      const deps = await buildDeps(db, deploymentMode === undefined ? {} : { deploymentMode });
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      const step = await prepareAttempt(deps, makeRef(payload));
      expect(step.kind).toBe("prepared");

      let billingReads = 0;
      const counting: D1Like = {
        prepare: (sql) => {
          if (/billing_|workspace_subscriptions/.test(sql)) billingReads += 1;
          return db.prepare(sql);
        },
        batch: (statements) => db.batch(statements),
      };
      deps.env.DB = counting as never;

      await cleanupAttempt(deps, makeRef(payload));

      expect(billingReads).toBe(0);
      db.raw.close();
    }
  });

  test("a retry that exits at ensureRunnerConfig releases it", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    const ref = makeRef(payload);

    h.sandbox.provisionOutcome = "unavailable";
    await expect(prepareAttempt(deps, ref)).rejects.toBeInstanceOf(PhaseTransientError);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "active" });

    // The next invocation cannot assemble the runner config, so it settles
    // terminally without ever reaching `prepareAttempt` again.
    deps.runnerConfigs.clear();
    db.raw.prepare("DELETE FROM bot_model_chains WHERE bot_id = ?").run(TEST_APP_ID);
    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ error_code: "review.config.unresolved" });
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "released" });
    db.raw.close();
  });

  test("cleanup leaves a consumed hold and another attempt's hold untouched", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const step = await prepareAttempt(deps, makeRef(payload));
    expect(step.kind).toBe("prepared");

    const own = db.raw
      .query(
        `SELECT catalog_version_id, quota_profile_id FROM billing_credit_holds
          WHERE execution_token = ?`,
      )
      .get(`usage-attempt:${ATTEMPT_ID}`) as {
      catalog_version_id: string;
      quota_profile_id: string;
    };
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO billing_credit_holds (
           execution_token, workspace_id, amount_micros, status, catalog_version_id,
           review_id, quota_profile_id, level, source, multiplier, created_at, expires_at
         ) VALUES ('usage-attempt:other', ?, 1000, 'active', ?, 'review-other', ?, 'default', 'byok', 1, ?, ?)`,
      )
      .run(WORKSPACE, own.catalog_version_id, own.quota_profile_id, at, at);

    await cleanupAttempt(deps, makeRef(payload));

    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "consumed" });
    expect(holdOf(db, "usage-attempt:other")).toMatchObject({ status: "active" });
    db.raw.close();
  });
});

describe("prepareAttempt — unlimited metering survives a multiplier read fault", () => {
  test("a failed multiplier read stays an RP-only metering fault", async () => {
    const db = await newDatabase();
    seedUnlimitedWorkspace(db);
    const deps = await buildDeps(db, {
      d1: failingBotReads(db, "the bot multiplier read was lost"),
      deploymentMode: "saas",
    });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    expect(usageRows(db)).toHaveLength(0);
    // The non-blocking metering gate reports the same fault, exactly as before.
    expect(h.logLines.some((line) => line.msg.includes("review continues"))).toBe(true);
    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "usage", error_code: "review.metering.unrecorded" });
    db.raw.close();
  });
});

describe("prepareAttempt — the operator tier needs no price factor", () => {
  test("unlimited keeps RP-only metering when the bot's multiplier cannot be read", async () => {
    const db = await newDatabase();
    seedUnlimitedWorkspace(db);
    // The bot row is gone: the factor cannot be read, but the tier answers first.
    db.raw
      .prepare("UPDATE review_bots SET deleted_at = datetime('now') WHERE id = ?")
      .run(TEST_APP_ID);
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toBeNull();
    expect(usageRows(db)).toHaveLength(0);
    // The RP row cannot be priced, so it degrades exactly like self-hosted.
    expect(h.logLines.some((line) => line.msg.includes("review continues"))).toBe(true);
    const rows = failureRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "usage", error_code: "review.metering.unrecorded" });
    db.raw.close();
  });
});

describe("prepareAttempt — own-bot levels pin their Credits before the sandbox", () => {
  const CASES: Array<{ level: ReviewLevel; micros: number }> = [
    { level: "quick", micros: 25_000 },
    { level: "default", micros: 50_000 },
    { level: "deep", micros: 150_000 },
  ];

  for (const { level, micros } of CASES) {
    test(`${level} reserves ${micros} micro-Credits before provisioning`, async () => {
      const db = await newDatabase();
      const atProvision: Array<Record<string, unknown> | null> = [];
      const deps = await buildDeps(db, {
        deploymentMode: "saas",
        onProvision: () => atProvision.push(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)),
      });
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;

      const step = await prepareAttempt(deps, makeRef(payload, level));

      expect(step.kind).toBe("prepared");
      // The reservation exists, with the level's own amount, before the container.
      expect(atProvision).toHaveLength(1);
      expect(atProvision[0]).toMatchObject({ amount_micros: micros, status: "active" });
      // The charge then consumed it: the review paid exactly what it reserved.
      expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({
        amount_micros: micros,
        status: "consumed",
      });
      expect(usageRows(db)).toHaveLength(1);
      db.raw.close();
    });
  }
});

describe("chargeUsage — the charge carries the attempt's decision authority", () => {
  /** A funded paid period (same catalog as the admission suite). */
  function seedFunded(db: TestD1): void {
    seedUnfundedPaidWorkspace(db);
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots
           (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence,
            catalog_version_id, source_ref, created_at)
         VALUES ('lot-funded', ?, 'comp', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(WORKSPACE, at);
  }

  /** Apply a competing durable write immediately before a usage INSERT runs. */
  function beforeUsageInsert(apply: () => void) {
    return (deps: ProcessDeps): void => {
      let fired = false;
      const real = deps.env.DB as unknown as {
        prepare: (sql: string) => unknown;
        batch: (statements: unknown[]) => unknown;
      };
      deps.env = {
        ...deps.env,
        DB: {
          prepare: (sql: string) => {
            const statement = real.prepare(sql) as {
              bind: (...values: unknown[]) => { run: () => Promise<unknown>; first: () => Promise<unknown>; all: () => Promise<unknown> };
            };
            if (sql.includes("INSERT INTO usage_events")) {
              return {
                bind: (...values: unknown[]) => {
                  const bound = statement.bind(...values);
                  return {
                    run: async () => {
                      if (!fired) {
                        fired = true;
                        apply();
                      }
                      return bound.run();
                    },
                    first: () => bound.first(),
                    all: () => bound.all(),
                  };
                },
              };
            }
            return statement;
          },
          batch: (statements: unknown[]) => real.batch(statements),
        },
      } as never;
    };
  }

  /**
   * Lose the decision and interpose a competitor's usage row at the sequence the
   * settlement ALREADY selected: the hook fires while the charge batch is being
   * composed (after `prepareCreditSettlement` read `nextSeq`) and before any of
   * its statements runs.
   */
  function loseAtChargeComposition(db: TestD1, reviewId: string, lose: () => void) {
    const state = { fired: false };
    return {
      state,
      hook: (deps: ProcessDeps): void => {
        const real = deps.env.DB as unknown as {
          prepare: (sql: string) => unknown;
          batch: (statements: unknown[]) => unknown;
        };
        deps.env = {
          ...deps.env,
          DB: {
            prepare: (sql: string) => {
              if (!state.fired && sql.includes("INSERT INTO usage_events")) {
                state.fired = true;
                db.raw
                  .prepare(
                    `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
                     VALUES (?, 1, 'usage-attempt:other', ?, ?)`,
                  )
                  .run(reviewId, WORKSPACE, new Date().toISOString());
                lose();
              }
              return real.prepare(sql);
            },
            batch: (statements: unknown[]) => real.batch(statements),
          },
        } as never;
      },
    };
  }

  /** Assert the durable facts of a lost decision on the Credit path. */
  function expectNoCreditEffects(db: TestD1, reviewId: string): void {
    // The competitor's row survives; ours never landed.
    const competitor = db.raw
      .query("SELECT COUNT(*) AS n FROM usage_events WHERE execution_token = 'usage-attempt:other'")
      .get() as { n: number };
    expect(competitor.n).toBe(1);
    expect(usageRows(db).filter((row) => row.execution_token === `usage-attempt:${ATTEMPT_ID}`)).toHaveLength(0);
    // No ledger entry, no consumed hold, no debit against the selected seq.
    const entries = db.raw
      .query("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = ?")
      .get(`usage-attempt:${ATTEMPT_ID}`) as { n: number };
    expect(entries.n).toBe(0);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)?.status).not.toBe("consumed");
    const other = db.raw
      .query("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE review_id = ? AND seq = 1")
      .get(reviewId) as { n: number };
    expect(other.n).toBe(0);
    expect(h.sandbox.markedCalls).toHaveLength(0);
  }

  for (const guard of ["settled", "binding changed", "refusal present"] as const) {
    test(`a lost decision (${guard}) aborts the Credit settlement before any dependent effect`, async () => {
      const db = await newDatabase();
      seedFunded(db);
      const deps = await buildDeps(db, { deploymentMode: "saas" });
      const payload = makePayload();
      registerGitOpsCommands(h.sandbox, payload);
      h.sandbox.resolvedSha = SHA;
      const ref = makeRef(payload);
      const reviewId = `idem:${payload.installation_id}:${payload.owner}/${payload.repo}:${payload.pr_number}:${payload.head_sha}`;
      await reserveAttemptHandoff(db as never, {
        deliveryKey: deliveryKeyOf(payload),
        attemptId: ATTEMPT_ID,
        payload,
        nowMs: Date.now(),
        createdMs: Date.now(),
        enqueuedMs: 0,
        deadlineMs: ref.deadlineMs,
      });
      const lotBefore = db.raw
        .query("SELECT remaining_micros FROM billing_credit_lots WHERE id = 'lot-funded'")
        .get() as { remaining_micros: number };
      const { state, hook } = loseAtChargeComposition(db, reviewId, () => {
        if (guard === "settled") {
          db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = ? WHERE attempt_id = ?").run(Date.now(), ATTEMPT_ID);
        } else if (guard === "binding changed") {
          db.raw
            .prepare(
              `UPDATE review_attempt_handoffs
                  SET payload_json = json_set(payload_json, '$.knownInputAdmission.providerConfigDigest', ?)
                WHERE attempt_id = ?`,
            )
            .run("c".repeat(64), ATTEMPT_ID);
        } else {
          db.raw
            .prepare(
              `UPDATE review_attempt_handoffs
                  SET payload_json = json_set(payload_json, '$.knownInputRefusal', json(?))
                WHERE attempt_id = ?`,
            )
            .run(
              JSON.stringify({
                code: "review.input.oversized",
                headSha: SHA,
                bytes: 2_000_000,
                limit: 1_302_528,
                sections: ["provider_config"],
              }),
              ATTEMPT_ID,
            );
        }
      });
      hook(deps);

      await prepareAttempt(deps, ref).catch(() => undefined);

      // The interposition was NOT swallowed: the competitor owns seq 1.
      expect(state.fired).toBe(true);
      expectNoCreditEffects(db, reviewId);
      const lotAfter = db.raw
        .query("SELECT remaining_micros FROM billing_credit_lots WHERE id = 'lot-funded'")
        .get() as { remaining_micros: number };
      expect(lotAfter.remaining_micros).toBe(lotBefore.remaining_micros);
      db.raw.close();
    });
  }

  /** Put the attempt's launch row into a claimed/terminal state. */
  function claimLaunchState(
    db: TestD1,
    state: "provisioned" | "launched" | "persisted" | "failed" | "abandoned",
  ): void {
    const at = Date.now();
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms, abandoned_at_ms, result_json, result_outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ATTEMPT_ID,
        state,
        at,
        state === "launched" || state === "persisted" || state === "failed" ? at : null,
        state === "persisted" ? at : null,
        state === "failed" ? at : null,
        state === "abandoned" ? at : null,
        state === "persisted" ? JSON.stringify({ run: { stdout: "", exitCode: 0 }, recheck: null, report: null, appliedProvider: null }) : null,
        state === "persisted" ? "persisted" : state === "failed" ? "failed" : null,
      );
  }

  /** A valid unsettled attempt with a matching admitted digest. */
  async function validDecisionFixture(db: TestD1, payload: ReturnType<typeof makePayload>): Promise<AttemptRef> {
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    await recordInputAdmission(db as never, {
      attemptId: ATTEMPT_ID,
      admission: {
        code: "review.input.admitted",
        headSha: SHA,
        bytes: 1,
        limit: 1_302_528,
        digest: "a".repeat(64),
        providerConfigBytes: 1,
        providerConfigDigest: "a".repeat(64),
      },
      nowMs: Date.now(),
    });
    return ref;
  }

  function launchProvisioned(db: TestD1): void {
    claimLaunchState(db, "provisioned");
  }

  async function fundedCredit(db: TestD1, reviewId: string): Promise<AuthorizedCredit> {
    const at = new Date();
    const decision = await authorizeReviewExecution(db as never, {
      mode: "saas",
      workspaceId: WORKSPACE,
      reviewId,
      executionToken: `usage-attempt:${ATTEMPT_ID}`,
      level: "default",
      source: "byok",
      multiplier: 1,
      now: at,
    });
    expect(decision.kind).toBe("authorized");
    return decision as unknown as AuthorizedCredit;
  }

  function chargeInput(credit: AuthorizedCredit | undefined, reviewId: string) {
    const at = new Date().toISOString();
    return {
      reviewId,
      executionToken: `usage-attempt:${ATTEMPT_ID}`,
      workspaceId: WORKSPACE,
      occurredAt: at,
      month: at.slice(0, 7),
      level: "default" as const,
      multiplier: 1,
      source: "byok" as const,
      botId: TEST_APP_ID,
      decision: { attemptId: ATTEMPT_ID, providerConfigDigest: "a".repeat(64) },
      ...(credit === undefined ? {} : { creditAuthorization: credit }),
    };
  }

  test("a funded Credit charge is the LAUNCH predicate's abort, proven against a pre-claim control", async () => {
    // CONTROL: the same fixture with a provisioned launch charges successfully.
    const controlDb = await newDatabase();
    seedFunded(controlDb);
    const controlDeps = await buildDeps(controlDb, { deploymentMode: "saas" });
    const controlPayload = makePayload();
    await validDecisionFixture(controlDb, controlPayload);
    launchProvisioned(controlDb);
    const controlCredit = await fundedCredit(controlDb, "review-control");
    const control = await chargeUsage(controlDeps.env.DB as never, chargeInput(controlCredit, "review-control"));
    expect(control.charged).toBe(true);
    expect(holdOf(controlDb, `usage-attempt:${ATTEMPT_ID}`)?.status).toBe("consumed");
    controlDb.raw.close();

    // POST-CLAIM: only the launch state differs.
    const db = await newDatabase();
    seedFunded(db);
    const payload = makePayload();
    await validDecisionFixture(db, payload);
    claimLaunchState(db, "launched");
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const credit = await fundedCredit(db, "review-post-claim");
    const lotBefore = db.raw
      .prepare("SELECT remaining_micros FROM billing_credit_lots WHERE id = 'lot-funded'")
      .get() as { remaining_micros: number };

    let abort: string | null = null;
    try {
      await chargeUsage(deps.env.DB as never, chargeInput(credit, "review-post-claim"));
    } catch (err) {
      abort = err instanceof Error ? err.message : String(err);
    }

    // The ACTUAL decision-abort refusal, with Credit state untouched.
    expect(abort).toMatch(/NOT NULL constraint failed: usage_events\.review_id/);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "active" });
    const entries = db.raw
      .prepare("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = ?")
      .get(`usage-attempt:${ATTEMPT_ID}`) as { n: number };
    expect(entries.n).toBe(0);
    const lotAfter = db.raw
      .prepare("SELECT remaining_micros FROM billing_credit_lots WHERE id = 'lot-funded'")
      .get() as { remaining_micros: number };
    expect(lotAfter.remaining_micros).toBe(lotBefore.remaining_micros);
    expect(usageRows(db).filter((row) => row.execution_token === `usage-attempt:${ATTEMPT_ID}`)).toHaveLength(0);
    db.raw.close();
  });

  test("an RP-only charge after the claim aborts and pins no month binding, proven against a control", async () => {
    const controlDb = await newDatabase();
    const controlDeps = await buildDeps(controlDb, { deploymentMode: "self-hosted" });
    await validDecisionFixture(controlDb, makePayload());
    launchProvisioned(controlDb);
    const control = await chargeUsage(controlDeps.env.DB as never, chargeInput(undefined, "review-control-rp"));
    expect(control.charged).toBe(true);
    controlDb.raw.close();

    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "self-hosted" });
    await validDecisionFixture(db, makePayload());
    claimLaunchState(db, "launched");

    let abort: string | null = null;
    try {
      await chargeUsage(deps.env.DB as never, chargeInput(undefined, "review-post-claim-rp"));
    } catch (err) {
      abort = err instanceof Error ? err.message : String(err);
    }

    expect(abort).toMatch(/NOT NULL constraint failed: usage_events\.review_id/);
    expect(usageRows(db)).toHaveLength(0);
    const binding = db.raw
      .prepare("SELECT COUNT(*) AS n FROM workspace_quota_binding WHERE workspace_id = ?")
      .get(WORKSPACE) as { n: number };
    expect(binding.n).toBe(0);
    db.raw.close();
  });

  test("a lost RP-only decision leaves the month's quota binding unpinned", async () => {
    const db = await newDatabase();
    const deps = await buildDeps(db, { deploymentMode: "self-hosted" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });
    beforeUsageInsert(() => {
      db.raw
        .prepare(
          `UPDATE review_attempt_handoffs
              SET payload_json = json_set(payload_json, '$.knownInputRefusal', json(?))
            WHERE attempt_id = ?`,
        )
        .run(
          JSON.stringify({
            code: "review.input.oversized",
            headSha: SHA,
            bytes: 2_000_000,
            limit: 1_302_528,
            sections: ["provider_config"],
          }),
          ATTEMPT_ID,
        );
    })(deps);

    const step = await prepareAttempt(deps, ref);

    // The RP-only path keeps reviewing after a metering fault, but a lost
    // decision writes neither the usage row nor the month's profile pin.
    expect(step.kind).toBe("prepared");
    expect(usageRows(db)).toHaveLength(0);
    const binding = db.raw
      .prepare("SELECT COUNT(*) AS n FROM workspace_quota_binding WHERE workspace_id = ?")
      .get(WORKSPACE) as { n: number };
    expect(binding.n).toBe(0);
    db.raw.close();
  });
});

describe("authorizeReviewExecution — serving-segment attribution", () => {
  test("a segment hold stores bot_id/segment_id, replays them, and refuses a mismatched replay", async () => {
    const db = await newDatabase();
    const token = "usage-segment:attempt-seg-0001:bot-a";
    const input = {
      mode: "saas" as const,
      workspaceId: WORKSPACE,
      reviewId: "review-segment",
      executionToken: token,
      level: "default" as const,
      source: "byok" as const,
      multiplier: 1,
      botId: "bot-a",
      segmentId: "attempt-seg-0001:bot-a",
      now: new Date(),
    };

    const first = await authorizeReviewExecution(db as never, input);
    expect(first.kind).toBe("authorized");
    if (first.kind !== "authorized") throw new Error("expected an authorization");
    expect(first.botId).toBe("bot-a");
    expect(first.segmentId).toBe("attempt-seg-0001:bot-a");
    expect(
      db.raw
        .query(`SELECT bot_id, segment_id FROM billing_credit_holds WHERE execution_token = ?`)
        .get(token),
    ).toEqual({ bot_id: "bot-a", segment_id: "attempt-seg-0001:bot-a" });

    expect(await authorizeReviewExecution(db as never, input)).toEqual(first);
    await expect(
      authorizeReviewExecution(db as never, { ...input, botId: "bot-b" }),
    ).rejects.toThrow(/different bot/);
    await expect(
      authorizeReviewExecution(db as never, { ...input, segmentId: "attempt-seg-0001:bot-b" }),
    ).rejects.toThrow(/different segment/);
    db.raw.close();
  });
});

describe("prepareAttempt — the input admission happens before any charge", () => {
  /** A funded paid period: the same pro catalog, with Credits to reserve. */
  function seedFundedPaidWorkspace(db: TestD1): void {
    seedUnfundedPaidWorkspace(db);
    const at = new Date().toISOString();
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots
           (id, workspace_id, source, granted_micros, remaining_micros, expires_at, sequence,
            catalog_version_id, source_ref, created_at)
         VALUES ('lot-funded', ?, 'comp', 100000000, 100000000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(WORKSPACE, at);
  }

  test("an oversized input settles with no debit, a released hold and no paid command", async () => {
    const db = await newDatabase();
    seedFundedPaidWorkspace(db);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    // Production always owns the attempt's handoff before prepare: the refusal
    // carrier is written onto it.
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    const step = await prepareAttempt(deps, ref);

    expect(step.kind).toBe("failed");
    if (step.kind !== "failed") throw new Error(`prepare did not refuse: ${step.kind}`);
    expect(failureCodeOf(step.failure)).toBe("review.input.oversized");
    // The public summary must be honest about a WORKSPACE-bound refusal too (the
    // bound here is one byte), not only about the transport.
    const summary = FAILURE_SUMMARIES["review.input.oversized"];
    expect(summary).toContain("exceeds the platform's review input limit");
    expect(summary).toContain("review input transport");
    expect(summary).toContain("Nothing was charged");
    // The preflight DID reserve Credits; the finally surrendered that hold
    // because the refusal was decided before the charge.
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).toMatchObject({ status: "released" });
    expect(usageRows(db)).toHaveLength(0);
    expect(h.sandbox.markedCalls).toHaveLength(0);
    expect(h.sandbox.calls.filter((call) => RUNNER_CMDS.has(call.cmd))).toHaveLength(0);
    db.raw.close();
  });

  test("a VALID metadata-heavy configuration measured beyond the reserve refuses before any charge when the document cannot fit", async () => {
    const db = await newDatabase();
    seedFundedPaidWorkspace(db);
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    // A declaration that is fully VALID yet exceeds the nominal reserve through
    // its per-model metadata.
    const providers = Array.from({ length: 8 }, (_unused, index) => {
      const modelIds = Array.from({ length: 128 }, (_id, model) =>
        `model-${index}-${model}`.padEnd(128, "m"),
      );
      const modelsMeta = Object.fromEntries(
        modelIds.map((id) => [id, { name: "n".repeat(96), contextWindow: 200_000 }]),
      );
      return {
        provider_id: `provider-${index}`,
        base_url: `https://${"h".repeat(MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH - "https://".length - ".io/v1".length)}.io/v1`,
        api: "openai-completions" as const,
        model_ids: modelIds,
        models_meta: modelsMeta,
        api_keys: [],
      };
    });
    for (const provider of providers) {
      assertCustomProviderModelIds(provider.model_ids);
      assertCustomProviderModelsMeta(provider.models_meta, provider.model_ids);
    }
    const providerBytes = runnerProviderConfigDocumentBytes(undefined, providers as never);
    expect(providerBytes).toBeGreaterThan(PROVIDER_CONFIG_RESERVE_BYTES);
    expect(providerBytes).toBeGreaterThan(400_000);
    const [runnerKey, runnerConfig] = [...deps.runnerConfigs][0]!;
    // The metadata alone is measured beyond the NOMINAL reserve. The capture's
    // diff is bounded well below the new 8 MiB document cap, so the transport
    // overflow is forced by an unbounded model override beside the valid
    // declarations — the same pre-charge classification path.
    deps.runnerConfigs.set(runnerKey, {
      ...runnerConfig,
      customProviders: providers as never,
      modelOverrides: { primary: "p".repeat(RUNNER_DOCUMENT_MAX_BYTES) },
    });

    // A real capture whose artifact alone fits the admission ceiling.
    const lines = ["diff --git a/src/huge.ts b/src/huge.ts", "--- a/src/huge.ts", "+++ b/src/huge.ts", "@@ -1,1 +1,1 @@"];
    for (let index = 0; index < 11_400; index += 1) {
      lines.push(`+export const v${index} = "${"x".repeat(80)}";`);
    }
    h.sandbox.diffStdout = `${lines.join("\n")}\n`;
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    const step = await prepareAttempt(deps, ref);

    // Refused BEFORE any charge: no usage row, no debit, no paid command.
    expect(step.kind).toBe("failed");
    if (step.kind !== "failed") throw new Error(`prepare did not refuse: ${step.kind}`);
    expect(failureCodeOf(step.failure)).toBe("review.input.oversized");
    expect(usageRows(db)).toHaveLength(0);
    const entries = db.raw
      .query("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE execution_token = ?")
      .get(`usage-attempt:${ATTEMPT_ID}`) as { n: number };
    expect(entries.n).toBe(0);
    expect(h.sandbox.markedCalls).toHaveLength(0);
    const classified = db.raw
      .query("SELECT data_json FROM review_attempt_events WHERE event = 'workflow_review_classified' AND error_code = 'review.input.oversized'")
      .all() as Array<{ data_json: string }>;
    expect(classified.length).toBeGreaterThan(0);
    const eventData = JSON.parse(classified.at(-1)!.data_json) as {
      class: string;
      overflow_sections: string[];
      max_bytes: number;
      required_bytes: number;
    };
    expect(eventData).toMatchObject({
      class: "adoption_input_overflow",
      overflow_sections: ["provider_config"],
    });
    // Measurements stay in the operator diagnostic; the public Check uses the
    // fixed, measurement-free input-refused sentence.
    expect(eventData.max_bytes).toBeGreaterThan(0);
    expect(eventData.required_bytes).toBeGreaterThan(0);
    expect(terminalFailureSummary("input-refused")).not.toMatch(/\d/);
    db.raw.close();
  });

  test("the admitted decision survives a retry, and a fresh oversized attempt is refused", async () => {
    const db = await newDatabase();
    seedFundedPaidWorkspace(db);
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref = makeRef(payload);
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: ref.deadlineMs,
    });

    // First callback: admitted and charged. The durable admission is written
    // BEFORE the charge, so it already exists when the post-charge adoption
    // persistence fails and the step retries.
    const first = await prepareAttempt(deps, ref);
    expect(first.kind).toBe("prepared");
    expect(usageRows(db)).toHaveLength(1);
    const admission = db.raw
      .prepare("SELECT payload_json -> '$.knownInputAdmission' AS leaf FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT_ID) as { leaf: string | null };
    expect(admission.leaf).not.toBeNull();

    // The SAME attempt must not re-measure: it consumes the recorded decision.
    const retry = await prepareAttempt(deps, ref);
    expect(retry.kind).toBe("prepared");
    expect(usageRows(db)).toHaveLength(1);

    // A DIFFERENT attempt with no recorded decision measures the CURRENT input,
    // which is now above the platform ceiling.
    const freshDb = await newDatabase();
    seedFundedPaidWorkspace(freshDb);
    h.sandbox.diffReadStdout = oversizedDiffReadStdout();
    const freshDeps = await buildDeps(freshDb, { deploymentMode: "saas" });
    registerGitOpsCommands(h.sandbox, payload);
    const freshRef = makeRef(payload);
    await reserveAttemptHandoff(freshDb as never, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT_ID,
      payload,
      nowMs: Date.now(),
      createdMs: Date.now(),
      enqueuedMs: 0,
      deadlineMs: freshRef.deadlineMs,
    });
    const refused = await prepareAttempt(freshDeps, freshRef);
    expect(refused.kind).toBe("failed");
    if (refused.kind !== "failed") throw new Error(`the fresh attempt was not refused: ${refused.kind}`);
    expect(failureCodeOf(refused.failure)).toBe("review.input.oversized");
    expect(usageRows(freshDb)).toHaveLength(0);
    db.raw.close();
    freshDb.raw.close();
  });

  test("an admitted input keeps the existing charge behavior", async () => {
    const db = await newDatabase();
    seedFundedPaidWorkspace(db);
    const deps = await buildDeps(db, { deploymentMode: "saas" });
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;

    const step = await prepareAttempt(deps, makeRef(payload));

    expect(step.kind).toBe("prepared");
    expect(usageRows(db)).toHaveLength(1);
    expect(holdOf(db, `usage-attempt:${ATTEMPT_ID}`)).not.toMatchObject({ status: "released" });
    db.raw.close();
  });
});
