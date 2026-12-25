import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { providerKeyId } from "../../src/dashboard/app-config-store";
import { LLM_PROXY_ENABLED_KEY } from "../../src/dashboard/runtime-config-store";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import {
  TEST_APP_ID,
  TEST_KEY,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  createSeededTestD1,
  failingDb,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import type { AttemptRef, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

// `await import` keeps module evaluation AFTER the cloudflare-workers mock
// registers — the same loading-boundary idiom as paid-launch-fence.test.ts.
const {
  AttemptUnknownError,
  BudgetExhaustedError,
  claimReviewAttempt,
  readReviewLaunch,
  runReviewAttempt,
} = await import("../../src/pipeline/review-attempt");
const { prepareAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { TOKEN_USAGE_PATH } = await import("../../packages/shared/src/token-usage-wire");
const { RUNNER_PATH, readTokenUsageCommand } = await import("../../src/pipeline/gitops");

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

function tokenUsageOf(err: unknown): unknown {
  if (err === null || typeof err !== "object" || !("tokenUsage" in err)) return undefined;
  return err.tokenUsage;
}

type Warn = { fields: Record<string, unknown>; msg?: string };

type SandboxDouble = {
  events: string[];
  /** The nonce the attempt minted into its runner input. */
  tokenUsageNonce: string;
  /** The nonce the paid exec carried into the process evidence, as the launcher records it. */
  launchNonce: string | undefined;
  writeFile(marker: string, path: string, content: Uint8Array): Promise<{ kind: "written" }>;
  runMarked(
    marker: string,
    command: string,
    opts?: { stdin?: string },
    observe?: { launchNonce?: string },
  ): Promise<{ kind: "ran"; stdout: string; stderr: string; exitCode: number }>;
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
function sandboxDouble(
  usageDoc: string | null,
  runner?: { exitCode: number; stdout?: string; stderr?: string },
): SandboxDouble {
  const events: string[] = [];
  const state = {
    events,
    tokenUsageNonce: "",
    launchNonce: undefined as string | undefined,
    async writeFile(_marker: string, path: string, content: Uint8Array) {
      events.push(`writeFile:${path}`);
      const input = JSON.parse(new TextDecoder().decode(content)) as { tokenUsageNonce?: string };
      state.tokenUsageNonce = input.tokenUsageNonce ?? "";
      return { kind: "written" as const };
    },
    async runMarked(
      _marker: string,
      command: string,
      _opts?: { stdin?: string },
      observe?: { launchNonce?: string },
    ) {
      events.push(`marked:${command}`);
      // What the real launcher writes into the evidence: the paid call's nonce.
      if (observe?.launchNonce !== undefined) state.launchNonce = observe.launchNonce;
      if (runner !== undefined && command.includes(RUNNER_PATH)) {
        return {
          kind: "ran" as const,
          stdout: runner.stdout ?? "",
          stderr: runner.stderr ?? "",
          exitCode: runner.exitCode,
        };
      }
      if (command.includes(TOKEN_USAGE_PATH)) {
        const doc = usageDoc?.replace("__NONCE__", state.tokenUsageNonce) ?? null;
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
  return state;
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

  test("the paid exec's evidence nonce IS the runner-input tokenUsageNonce, so a preemption can trust the document", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);

    await runReviewAttempt(executionInput(sandbox, db));

    // The runner stamps the runner-input nonce into its document; the launcher
    // hands the evidence nonce to `settlePreemptedAttempt`'s gate. Two values
    // would refuse every preemption as `stopped-unusable` and drop its rows.
    expect(sandbox.tokenUsageNonce).toMatch(/^[0-9a-f-]{36}$/);
    expect(sandbox.launchNonce).toBe(sandbox.tokenUsageNonce);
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

  test("exit 124 reads the token document before throwing and the BudgetExhaustedError carries its buckets", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE, { exitCode: 124 });
    let caught: unknown;
    try {
      await runReviewAttempt(executionInput(sandbox, db));
    } catch (err) {
      caught = err;
    }
    if (!(caught instanceof BudgetExhaustedError)) throw new Error("expected a BudgetExhaustedError");
    expect(tokenUsageOf(caught)).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
      { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
    ]);
    expect(sandbox.events).toContain(`marked:${readTokenUsageCommand()}`);
  });

  test("a non-zero runner exit carries the token buckets on the thrown error", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE, { exitCode: 7, stderr: "runner failed\n" });
    let caught: unknown;
    try {
      await runReviewAttempt(executionInput(sandbox, db));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(BudgetExhaustedError);
    expect(typeof caught === "object" && caught !== null && Object.hasOwn(caught, "tokenUsage")).toBe(true);
    expect(tokenUsageOf(caught)).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
      { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
    ]);
    expect(sandbox.events).toContain(`marked:${readTokenUsageCommand()}`);
  });

  test("the budget signal carries the token buckets", async () => {
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    const signal = JSON.stringify({
      schema: "mstar.review-budget-exhausted/v1",
      seatsDispatched: 5,
      seatsStopped: 2,
    });
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE, { exitCode: 0, stdout: signal });
    let caught: unknown;
    try {
      await runReviewAttempt(executionInput(sandbox, db));
    } catch (err) {
      caught = err;
    }
    if (!(caught instanceof BudgetExhaustedError)) throw new Error("expected a BudgetExhaustedError");
    expect(tokenUsageOf(caught)).toEqual([
      { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
      { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
    ]);
    expect(sandbox.events).toContain(`marked:${readTokenUsageCommand()}`);
  });

  test("an absent or invalid document throws with tokenUsage undefined and the classification unchanged", async () => {
    for (const doc of [null, INVALID_DOC]) {
      const db = createMigratedTestD1();
      await claimedAttempt(db);
      const sandbox = sandboxDouble(doc, { exitCode: 124 });
      let caught: unknown;
      try {
        await runReviewAttempt(executionInput(sandbox, db));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BudgetExhaustedError);
      expect(tokenUsageOf(caught)).toBeUndefined();
      if (!(caught instanceof BudgetExhaustedError)) throw new Error("expected a BudgetExhaustedError");
      expect(caught.outcome.cause).toBe("sandbox-kill");
      expect(caught.outcome.budgetWindow).toBe("runner");
      expect(sandbox.events).toContain(`marked:${readTokenUsageCommand()}`);
    }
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
        data: { document: "applied_model", status: "read", applied_provider: "ark/deepseek-v4-flash", detail: null },
      }),
    ]);
    const pools = events.filter((event) => event.event === "workflow_credential_pool");
    expect(pools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ state: "accepted", key_count: 1 }) }),
        expect.objectContaining({ data: expect.objectContaining({ state: "dropped" }) }),
      ]),
    );
    const accepted = pools.find((event) => event.data?.state === "accepted");
    const keyIds = accepted?.data?.key_ids;
    expect(keyIds).toEqual([await providerKeyId("sk-opencode")]);
    expect(keyIds).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect(events.filter((event) => event.event === "workflow_credentials_assembled")).toEqual([
      expect.objectContaining({
        data: {
          config_source: "app",
          app_key_count: 1,
          custom_count: 0,
          model_chain: true,
        },
      }),
    ]);
  });
});


describe("runner document reads", () => {
  type Wire = { stdout?: string; code?: number; throws?: boolean };

  const REPORT_DOC = JSON.stringify({
    schema: "mstar.report/v1",
    headSha: SHA,
    overview: "overview",
    linkedIssueAc: "none",
    verified: "none",
    rejected: "none",
    planToFix: "none",
  });

  function answer(wire: Wire) {
    if (wire.throws === true) throw new Error("transport dropped the read reply");
    return { kind: "ran" as const, stdout: wire.stdout ?? "", stderr: "", exitCode: wire.code ?? 0 };
  }

  async function readEvents(
    applied: Wire,
    report?: Wire,
  ): Promise<Array<{ event: string; attempt_id?: string | null; data: Record<string, unknown> }>> {
    const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
    const { APPLIED_MODEL_PATH } = await import("../../packages/shared/src/runtime");
    const { REPORT_OUTPUT_PATH } = await import("../../packages/shared/src/report-wire");
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    drainSandboxDiagnostics(ATTEMPT);
    const sandbox = sandboxDouble(VALID_DOC_TEMPLATE);
    const runMarked = sandbox.runMarked.bind(sandbox);
    sandbox.runMarked = async (marker: string, command: string, opts?: { stdin?: string }) => {
      // Only the bounded reads start with the existence probe; the paid exec
      // mentions the report path as its output argument and must not match.
      if (command.startsWith("if [ -e '")) {
        if (command.includes(APPLIED_MODEL_PATH)) return answer(applied);
        if (command.includes(REPORT_OUTPUT_PATH)) return answer(report ?? { stdout: `${REPORT_DOC}\n0\n` });
      }
      return runMarked(marker, command, opts);
    };
    const input = {
      ...executionInput(sandbox, db),
      prContext: report === undefined ? undefined : { prBody: "pr body", issues: [] },
    };
    const run = runReviewAttempt(input);
    if (applied.throws === true || report?.throws === true) {
      await expect(run).rejects.toBeInstanceOf(AttemptUnknownError);
    } else {
      await run;
    }
    return drainSandboxDiagnostics(ATTEMPT)
      .flat()
      .filter((event) => event.event === "runner_document_read")
      .map((event) => ({ event: event.event, attempt_id: event.attempt_id, data: event.data as Record<string, unknown> }));
  }

  const appliedCases: Array<{ name: string; wire: Wire; status: string }> = [
    { name: "overflow", wire: { stdout: "{}\n3\n" }, status: "overflow" },
    { name: "unreadable", wire: { stdout: "", code: 1 }, status: "unreadable" },
    { name: "invalid_json", wire: { stdout: "not-json\n0\n" }, status: "invalid_json" },
    { name: "invalid_document", wire: { stdout: '{"appliedModel":123}\n0\n' }, status: "invalid_document" },
    { name: "read_failed", wire: { throws: true }, status: "read_failed" },
  ];
  for (const item of appliedCases) {
    test(`an applied-model ${item.name} read stores a status and a bounded detail`, async () => {
      const events = await readEvents(item.wire);
      const read = events.find((event) => event.data.document === "applied_model");
      expect(read).toBeDefined();
      expect(read!.attempt_id).toBe(ATTEMPT);
      expect(read!.data.status).toBe(item.status);
      expect(typeof read!.data.detail).toBe("string");
      expect((read!.data.detail as string).length).toBeGreaterThan(0);
      expect((read!.data.detail as string).length).toBeLessThanOrEqual(500);
    });
  }

  const reportCases: Array<{ name: string; wire: Wire; status: string }> = [
    { name: "overflow", wire: { stdout: "x\n3\n" }, status: "overflow" },
    { name: "unreadable", wire: { stdout: "", code: 1 }, status: "unreadable" },
    { name: "empty", wire: { stdout: "\n0\n" }, status: "empty" },
    { name: "invalid_json", wire: { stdout: "not-json\n0\n" }, status: "invalid_json" },
    { name: "invalid_document", wire: { stdout: '{"schema":"mstar.report/v1"}\n0\n' }, status: "invalid_document" },
    {
      name: "stale_head",
      wire: { stdout: `${REPORT_DOC.replace(SHA, "b".repeat(40))}\n0\n` },
      status: "stale_head",
    },
    { name: "read_failed", wire: { throws: true }, status: "read_failed" },
  ];
  for (const item of reportCases) {
    test(`a report ${item.name} read stores a status and a bounded detail`, async () => {
      const events = await readEvents({ stdout: `${JSON.stringify({ appliedModel: "ark/deepseek-v4-flash" })}\n0\n` }, item.wire);
      const read = events.find((event) => event.data.document === "report");
      expect(read).toBeDefined();
      expect(read!.attempt_id).toBe(ATTEMPT);
      expect(read!.data.status).toBe(item.status);
      expect(typeof read!.data.detail).toBe("string");
      expect((read!.data.detail as string).length).toBeGreaterThan(0);
      expect((read!.data.detail as string).length).toBeLessThanOrEqual(500);
    });
  }

  test("a clean report read stores the success status", async () => {
    const events = await readEvents({ stdout: `${JSON.stringify({ appliedModel: "ark/deepseek-v4-flash" })}\n0\n` }, { stdout: `${REPORT_DOC}\n0\n` });
    expect(events.find((event) => event.data.document === "report")?.data).toEqual({
      document: "report",
      status: "read",
      applied_provider: null,
      detail: null,
    });
  });

  test("an absent model chain is stored as boolean false and no selector is persisted", async () => {
    const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    drainSandboxDiagnostics(ATTEMPT);
    await runReviewAttempt({
      ...executionInput(sandboxDouble(VALID_DOC_TEMPLATE), db),
      appCfg: { keys: {}, modelChain: null },
    });
    const events = drainSandboxDiagnostics(ATTEMPT).flat();
    const assembled = events.filter((event) => event.event === "workflow_credentials_assembled");
    expect(assembled).toEqual([
      expect.objectContaining({
        data: { config_source: "app", app_key_count: 0, custom_count: 0, model_chain: false },
      }),
    ]);
    expect(JSON.stringify(assembled)).not.toContain("deepseek-v4-flash");
  });

  test("an empty custom provider pool is stored as such", async () => {
    const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    drainSandboxDiagnostics(ATTEMPT);
    const input = {
      ...executionInput(sandboxDouble(VALID_DOC_TEMPLATE), db),
      appCfg: { keys: {}, modelChain: null },
      customProviders: [
        {
          provider_id: "custom-empty",
          base_url: "https://example.test",
          api: "openai-completions" as const,
          model_ids: ["m"],
          api_keys: [],
        },
      ],
    };
    await runReviewAttempt(input);
    const pools = drainSandboxDiagnostics(ATTEMPT)
      .flat()
      .filter((event) => event.event === "workflow_credential_pool");
    expect(pools).toEqual([
      expect.objectContaining({
        data: { provider: "custom-empty", key_source: "custom", state: "empty", key_count: 0 },
      }),
    ]);
  });

  test("a launch-completion write that fails stores the side-store fault", async () => {
    const { drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
    const db = createMigratedTestD1();
    await claimedAttempt(db);
    drainSandboxDiagnostics(ATTEMPT);
    const broken = failingDb(db, "SET state = 'persisted'");
    await expect(
      runReviewAttempt({
        ...executionInput(sandboxDouble(VALID_DOC_TEMPLATE), db),
        targetId: undefined,
        usageWorkspaceId: undefined,
        deps: { log: logCapture(), env: { DB: broken, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } },
      }),
    ).rejects.toBeInstanceOf(AttemptUnknownError);
    const faults = drainSandboxDiagnostics(ATTEMPT)
      .flat()
      .filter((event) => event.event === "side_store_fault");
    expect(faults).toEqual([expect.objectContaining({ data: expect.objectContaining({ store: "launch", op: "write" }) })]);
  });
});

describe("proxy-mode prepare emits no upfront usage", () => {
  test("no usage-attempt row and no workflow_usage_applied event in proxy mode", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '1', ?, 'fixture')",
      )
      .run(LLM_PROXY_ENABLED_KEY, new Date().toISOString());
    const deps: ProcessDeps = {
      env: await h.makeEnv({ DB: db as never }),
      store: createArtifactStore(db as never),
      targets: createTargetsStore(db as never),
      failureStore: createFailureStore(db as never),
      appCommenters: new Map(),
      createAppCommenter: () => h.fakeCommenter,
      log: h.testLog,
      getSandbox: h.overrides.getSandbox,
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
      appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
      modelOverrides: undefined,
      customProviders: undefined,
    });
    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const ref: AttemptRef = {
      attemptId: ATTEMPT,
      payload,
      level: "default",
      roundStartedAt: Date.now(),
      budgetStartMs: Date.now(),
      deadlineMs: Date.now() + 900_000,
      githubAppId: 424242,
      usageWorkspaceId: "default",
      usageSource: "byok",
      checkBudgets: null,
      checkClaimSha: null,
      inflight: {
        key: {
          installation_id: 123,
          owner: TEST_OWNER,
          repo: TEST_REPO,
          pr_number: TEST_PR_NUMBER,
          workspace_id: "default",
        },
        attemptId: ATTEMPT,
        ttlSeconds: 900,
      },
      attempts: 1,
    };

    const step = await prepareAttempt(deps, ref);
    await Promise.allSettled(pending);

    expect(step.kind).toBe("prepared");
    if (step.kind !== "prepared") throw new Error(`prepare did not hand off: ${step.kind}`);
    expect(step.llmProxy?.enabled).toBe(true);
    expect(step.llmProxy?.plan?.attemptId).toBe(ATTEMPT);
    const usage = db.raw
      .query("SELECT COUNT(*) AS n FROM usage_events WHERE execution_token = ?")
      .get(`usage-attempt:${ATTEMPT}`) as { n: number };
    expect(usage.n).toBe(0);
    const events = db.raw
      .prepare(
        "SELECT event FROM review_attempt_events WHERE attempt_id = ? AND event = 'workflow_usage_applied'",
      )
      .all(ATTEMPT);
    expect(events).toEqual([]);
  });
});
