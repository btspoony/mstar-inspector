import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { TEST_KEY, failingDb } from "../helpers/consumer-fixtures";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

// `await import` keeps module evaluation AFTER the cloudflare-workers mock
// registers — the same loading-boundary idiom as paid-launch-fence.test.ts.
const {
  AttemptUnknownError,
  claimReviewAttempt,
  readReviewLaunch,
  runReviewAttempt,
} = await import("../../src/pipeline/review-attempt");
const { RUNNER_INPUT_PATH } = await import("../../src/pipeline/gitops");
const { TOKEN_USAGE_PATH } = await import("../../packages/shared/src/token-usage-wire");

const ATTEMPT = "2b0c4f8e-7a11-4a4e-9b1f-2a5f4f2f1c01";
const SHA = "a".repeat(40);
const TARGET = "target-id-1";
const WORKSPACE = "workspace-id-1";

// `__NONCE__` is the slot the sandbox double fills with the nonce the attempt
// minted into its runner input — the document the runner WOULD have written.
const VALID_DOC_TEMPLATE = JSON.stringify({
  version: 1,
  nonce: "__NONCE__",
  buckets: [
    { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
    { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
  ],
});

// A readable leftover from an earlier run: a well-formed document whose nonce
// is not the one this attempt minted.
const STALE_DOC = VALID_DOC_TEMPLATE.replace("__NONCE__", "an-older-run");

const INVALID_DOC = JSON.stringify({ version: 2, buckets: [] });

type Warn = { fields: Record<string, unknown>; msg?: string };

type SandboxDouble = {
  events: string[];
  runMarked(marker: string, command: string, opts?: { stdin?: string }): Promise<{ kind: "ran"; stdout: string; stderr: string; exitCode: number }>;
  runCommand(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
};

/**
 * `usageDoc`: the bytes the container's side document carries — `null` emits
 * the transport's absent proof (`\n2\n`), a string the document itself; the
 * `"__NONCE__"` slot is filled with the nonce the attempt wrote into its
 * runner input (captured off the input-write's stdin). Every other read
 * answers like `paid-launch-fence`'s double: the runner exec exits 0 with
 * empty stdout, the applied-model path parses as unreadable (harmless: it
 * only warns), and `rev-parse` answers the fixture head.
 */
function sandboxDouble(usageDoc: string | null): SandboxDouble {
  const events: string[] = [];
  let nonce = "";
  return {
    events,
    async runMarked(_marker: string, command: string, opts?: { stdin?: string }) {
      events.push(`marked:${command}`);
      if (command === `base64 -d > '${RUNNER_INPUT_PATH}'` && opts?.stdin !== undefined) {
        const input = JSON.parse(Buffer.from(opts.stdin, "base64").toString("utf8")) as { tokenUsageNonce?: string };
        nonce = input.tokenUsageNonce ?? "";
        return { kind: "ran" as const, stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes(TOKEN_USAGE_PATH)) {
        const doc = usageDoc?.replace("__NONCE__", nonce) ?? null;
        return {
          kind: "ran" as const,
          stdout: doc === null ? "\n2\n" : `${doc}\n0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        kind: "ran" as const,
        stdout: command.includes("rev-parse") ? `${SHA}\n` : "",
        stderr: "",
        exitCode: 0,
      };
    },
    async runCommand(command: string) {
      events.push(`run:${command}`);
      return command.includes("rev-parse")
        ? { stdout: `${SHA}\n`, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 };
    },
  };
}

function logCapture() {
  const warnings: Warn[] = [];
  return {
    warnings,
    info: () => {},
    warn: (fields: Record<string, unknown>, msg?: string) => {
      warnings.push({ fields, msg });
    },
  };
}

function executionInput(
  sandbox: SandboxDouble,
  db: TestD1,
  log: { info(f?: Record<string, unknown>, m?: string): void; warn(f?: Record<string, unknown>, m?: string): void } = {
    info: () => {},
    warn: () => {},
  },
) {
  return {
    deps: { log, env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } },
    deadlineMs: Date.now() + 600_000,
    sandbox: sandbox as never,
    headSha: SHA,
    token: "ghs_sandbox_read",
    level: "default" as const,
    appCfg: { keys: {}, modelChain: "ark/deepseek-v4-flash" },
    fields: {},
    reconFacts: [],
    modelOverrides: undefined,
    customProviders: undefined,
    recheckInput: undefined,
    recheckAssignmentMaxBytes: undefined,
    prContext: undefined,
    runnerAnchor: {
      kind: "allocated" as const,
      requestedBudgetMs: 600_000,
      effectiveBudgetMs: 600_000,
      execDeadlineMs: Date.now() + 600_000,
      limitedBy: "tier-ceiling" as const,
    },
    observedChangedLines: null,
    progress: {
      failureStage: "pipeline" as const,
      secretValues: [] as string[],
      runnerStartedAt: undefined,
      runnerReturned: false,
    },
    attemptId: ATTEMPT,
    targetId: TARGET,
    usageWorkspaceId: WORKSPACE,
  };
}

function usageRows(db: TestD1) {
  return db.raw
    .query("SELECT * FROM review_token_usage WHERE attempt_id = ? ORDER BY provider, model")
    .all(ATTEMPT) as Array<Record<string, unknown>>;
}

async function claimedAttempt(db: TestD1): Promise<void> {
  expect(await claimReviewAttempt(db, ATTEMPT, Date.now(), null)).toBe("claimed");
}

describe("the runner's token-usage side document", () => {
  test("a valid document lands one row per (provider, model) in the SAME write that settles the review", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);

    const execution = await runReviewAttempt(executionInput(sandbox, db));

    expect(execution.run.exitCode).toBe(0);
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("persisted");
    const rows = usageRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "ark",
      model: "deepseek-v4-flash",
      target_id: TARGET,
      workspace_id: WORKSPACE,
      input_tokens: 100,
      output_tokens: 40,
      cache_read_tokens: 10,
      cache_write_tokens: 5,
      total_tokens: 155,
      requests: 3,
      cost_usd: 0.0123,
    });
    expect(rows[1]).toMatchObject({ provider: "openai", model: "gpt-5.2", total_tokens: 10, requests: 1 });
    expect(typeof rows[0]!["occurred_at"]).toBe("string");
    // One bounded read of the side document — the same transport as the applied-model read.
    expect(sandbox.events.filter((event) => event.includes(TOKEN_USAGE_PATH))).toHaveLength(1);
  });

  test("a reply-lost usage read alone cannot abort the review — the launch still persists", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const log = logCapture();
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);
    const runMarked = sandbox.runMarked.bind(sandbox);
    sandbox.runMarked = async (marker: string, command: string, opts?: { stdin?: string }) => {
      if (command.includes(TOKEN_USAGE_PATH)) throw new Error("transport dropped the read reply");
      return runMarked(marker, command, opts);
    };

    const execution = await runReviewAttempt(executionInput(sandbox, db, log));

    expect(execution.run.exitCode).toBe(0);
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("persisted");
    expect(usageRows(db)).toEqual([]);
    const warnings = log.warnings.filter((warning) => warning.fields["token_usage"] === "read-failed");
    expect(warnings).toHaveLength(1);
  });

  test("an absent document writes nothing and still settles the review", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const log = logCapture();

    const execution = await runReviewAttempt(executionInput(sandboxDouble(null), db, log));

    expect(execution.run.exitCode).toBe(0);
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("persisted");
    expect(usageRows(db)).toEqual([]);
    expect(log.warnings.filter((warning) => "token_usage" in warning.fields)).toEqual([]);
  });

  test("an invalid document writes nothing, logs once, and the review still settles", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const log = logCapture();

    const execution = await runReviewAttempt(executionInput(sandboxDouble(INVALID_DOC), db, log));

    expect(execution.run.exitCode).toBe(0);
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("persisted");
    expect(usageRows(db)).toEqual([]);
    const warnings = log.warnings.filter((warning) => warning.fields["token_usage"] === "invalid-document");
    expect(warnings).toHaveLength(1);
  });
  test("a readable stale document with a foreign nonce writes no rows and still settles the review", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const log = logCapture();

    const execution = await runReviewAttempt(executionInput(sandboxDouble(STALE_DOC), db, log));

    expect(execution.run.exitCode).toBe(0);
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("persisted");
    expect(usageRows(db)).toEqual([]);
    const warnings = log.warnings.filter((warning) => warning.fields["token_usage"] === "foreign-nonce");
    expect(warnings).toHaveLength(1);
  });

  test("a usage write that cannot land is not recorded as finished — the completion batch rolls back", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const broken = failingDb(db, "INSERT INTO review_token_usage");
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);

    await expect(
      runReviewAttempt({ ...executionInput(sandbox, db), deps: { log: logCapture(), env: { DB: broken, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } } }),
    ).rejects.toBeInstanceOf(AttemptUnknownError);

    // Neither side landed: the row stays `launched` (the existing unknown-outcome
    // semantics decide the attempt, unchanged) and no usage rows survive.
    expect((await readReviewLaunch(db, ATTEMPT))?.state).toBe("launched");
    expect(usageRows(db)).toEqual([]);
  });
});

describe("the post-runner document and credential diagnostics", () => {
  test("a clean applied-model read and the assembled credential payload are buffered for the attempt", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
    const { APPLIED_MODEL_PATH } = await import("../../packages/shared/src/runtime");
    // Earlier cases in this file share the attempt id and left their batches
    // in the in-memory buffer; only THIS run's facts belong to the assertion.
    drainSandboxDiagnostics(ATTEMPT);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);
    const runMarked = sandbox.runMarked.bind(sandbox);
    sandbox.runMarked = async (marker: string, command: string, opts?: { stdin?: string }) => {
      if (command.includes(APPLIED_MODEL_PATH)) {
        return {
          kind: "ran" as const,
          stdout: `${JSON.stringify({ appliedModel: "ark/deepseek-v4-flash" })}\n0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      return runMarked(marker, command, opts);
    };

    const execution = await runReviewAttempt({
      ...executionInput(sandbox, db),
      appCfg: {
        keys: { opencode: ["sk-opencode"], "not-a-builtin": ["sk-other"] },
        modelChain: "opencode/deepseek-v4-flash",
      },
    });

    expect(execution.appliedProvider).toBe("ark/deepseek-v4-flash");
    const events = drainSandboxDiagnostics(ATTEMPT).flat();
    const reads = events.filter((event) => event.event === "runner_document_read");
    expect(reads).toEqual([
      expect.objectContaining({
        source: "runner",
        attempt_id: ATTEMPT,
        data: { document: "applied_model", status: "read", applied_provider: "ark/deepseek-v4-flash" },
      }),
    ]);
    const pools = events.filter((event) => event.event === "workflow_credential_pool");
    expect(pools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ state: "accepted", key_count: 1 }) }),
        expect.objectContaining({ data: expect.objectContaining({ state: "dropped" }) }),
      ]),
    );
    expect(events.filter((event) => event.event === "workflow_credentials_assembled")).toEqual([
      expect.objectContaining({
        data: {
          config_source: "app",
          app_key_count: 1,
          custom_count: 0,
          model_chain: "opencode/deepseek-v4-flash",
        },
      }),
    ]);
  });
});
